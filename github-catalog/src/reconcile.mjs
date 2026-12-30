import { approvedIndex, parseRepositoryUrl, repositoryId } from './registry.mjs';

const minute = 60_000;
const day = 1_440 * minute;
const pageSize = 20;
const releasePages = 3;
const maxJson = 2 * 1024 * 1024;
export const MAX_RELEASE_BODY = maxJson;

export function initRefresh(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS release_checkpoint (
    id TEXT PRIMARY KEY, origin TEXT NOT NULL, etag TEXT, next_due INTEGER NOT NULL,
    last_full INTEGER, missing INTEGER NOT NULL, failures INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS release_budget (id INTEGER PRIMARY KEY CHECK(id=1), not_before INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO release_budget VALUES (1,0);`);
}

function header(reply, name) {
  const value = reply?.headers?.[name];
  return typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
}

function etag(reply) {
  const value = header(reply, 'etag');
  return value && /^(?:W\/)?"[!#-~]{0,128}"$/.test(value) ? value : null;
}

function json(reply) {
  if (!Buffer.isBuffer(reply.body) || reply.body.length > maxJson) throw new Error('Invalid release payload');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(reply.body));
}

function nextPage(reply, path, id, page) {
  if (reply?.headers?.link == null) return false;
  const value = header(reply, 'link');
  if (!value) throw new Error('Invalid pagination metadata');
  let next = false;
  for (const entry of value.split(',')) {
    const link = /^\s*<([^<>]+)>; rel="(next|prev|first|last)"\s*$/.exec(entry);
    if (!link) throw new Error('Invalid pagination metadata');
    if (link[2] !== 'next') continue;
    const targets = [path, `/repositories/${id}/releases`].flatMap(route => [
      `https://api.github.com${route}?per_page=${pageSize}&page=${page + 1}`,
      `https://api.github.com${route}?page=${page + 1}&per_page=${pageSize}`,
    ]);
    if (next || !targets.includes(link[1])) {
      throw new Error('Unexpected release pagination target');
    }
    // The link is only a continuation signal. Never request its raw target.
    next = true;
  }
  return next;
}

function retryAt(reply, now, failures) {
  const delay = Math.min(360 * minute, 2 ** Math.min(failures, 9) * minute);
  let deadline = now + delay;
  const retry = header(reply, 'retry-after');
  if (retry) {
    if (/^[0-9]{1,8}$/.test(retry)) deadline = Math.max(deadline, now + Number(retry) * 1000);
    else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retry)) {
      deadline = Math.max(deadline, Date.parse(retry) || 0);
    }
  }
  const reset = header(reply, 'x-ratelimit-reset');
  if (header(reply, 'x-ratelimit-remaining') === '0' && reset && /^[0-9]{1,12}$/.test(reset)) {
    deadline = Math.max(deadline, Number(reset) * 1000);
  }
  return deadline;
}

function limited(reply) {
  return reply?.status === 429 || reply?.status === 403 || header(reply, 'x-ratelimit-remaining') === '0';
}

function save(db, s) {
  db.prepare(`INSERT INTO release_checkpoint VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET origin=excluded.origin, etag=excluded.etag, next_due=excluded.next_due,
      last_full=excluded.last_full, missing=excluded.missing, failures=excluded.failures`)
    .run(s.id, s.origin, s.etag, s.next_due, s.last_full, s.missing, s.failures);
}

function scoped(db, project, now) {
  const previous = db.prepare('SELECT * FROM release_checkpoint WHERE id=?').get(project.id);
  const origin = `${project.repoUrl}:${project.policy}`;
  return previous?.origin === origin ? previous :
    { id: project.id, origin, etag: null, next_due: now, last_full: null, missing: 0, failures: 0 };
}

// One synchronous scheduler decision; the caller runs the chosen async job serially.
// Leave a failed notification job queued; compare revisions before acknowledgement.
export function planRefresh(db, registry, now, activeIds = new Set()) {
  if (db.prepare('SELECT not_before FROM release_budget WHERE id=1').get().not_before > now) return null;
  const queue = db.prepare('SELECT * FROM notification_queue WHERE repo_id=?');
  const due = [];
  for (const project of registry.values()) {
    const checkpoint = scoped(db, project, now);
    if (checkpoint.next_due > now && checkpoint.failures > 0) continue;
    const notification = queue.get(project.id);
    const reconcile = checkpoint.last_full === null || now - checkpoint.last_full >= day;
    if (!notification && !reconcile && checkpoint.next_due > now) continue;
    due.push({ project, revision: notification?.revision ?? null, full: reconcile, next: checkpoint.next_due,
      priority: notification ? 0 : reconcile ? 1 : activeIds.has(project.id) ? 2 : 3 });
  }
  due.sort((a, b) => a.priority - b.priority || a.next - b.next || a.project.id.localeCompare(b.project.id));
  return due[0] ?? null;
}

// Request is deliberately injected; the prototype supplies no GitHub HTTP adapter.
// Confirm the repo ID/visibility at the current canonical path before reading releases.
export async function refreshRepository(db, { registry, job, request, evaluate, publish, remove, now, activeIds = new Set() }) {
  const project = registry.get(job?.project?.id);
  if (!project || project !== job.project || !approvedIndex([project]).has(project.id)) return { status: 'not-approved' };
  if (db.prepare('SELECT not_before FROM release_budget WHERE id=1').get().not_before > now) return { status: 'not-due' };
  const state = scoped(db, project, now);
  if (state.next_due > now && state.failures > 0) return { status: 'not-due' };
  const base = `/repos/${project.owner}/${project.repo}`;
  const normalDelay = activeIds.has(project.id) ? 15 * minute : 6 * 60 * minute;
  let response;
  let notBefore = 0;
  const get = async (path, headers = {}) => {
    response = await request({ path, headers, limit: maxJson });
    if (limited(response) || header(response, 'retry-after')) {
      notBefore = retryAt(response, now, state.failures);
      db.prepare('UPDATE release_budget SET not_before=max(not_before,?) WHERE id=1').run(notBefore);
    }
    return response;
  };
  const acknowledge = () => {
    if (job.revision !== null) db.prepare('DELETE FROM notification_queue WHERE repo_id=? AND revision=?')
      .run(project.id, job.revision);
  };
  try {
    const identity = await get(base);
    if (identity?.status === 404 || identity?.status === 410) {
      // An ambiguity (withdrawn/private/deleted) is not a transient stub or an
      // instruction to follow a transferred URL. Allow one delayed reconfirmation.
      state.missing += 1;
      if (state.missing >= 2) { remove(db, project.id); acknowledge(); }
      state.next_due = now + (state.missing >= 2 ? day : 15 * minute);
      state.failures = 1;
      state.etag = null;
      save(db, state);
      return { status: state.missing >= 2 ? 'withdrawn' : 'missing' };
    }
    if (identity?.status !== 200) throw new Error('Repo lookup failed');
    const raw = json(identity);
    const live = parseRepositoryUrl(raw?.html_url);
    if (live?.repoUrl !== project.repoUrl || raw.full_name !== `${project.owner}/${project.repo}` ||
        repositoryId(raw.id) !== project.id || raw.private !== false || raw.fork !== false ||
        (project.policy === 'approved' && raw.archived !== false)) {
      // Definitive identity/visibility mismatch: withdraw instead of moving authority.
      remove(db, project.id);
      acknowledge();
      state.etag = null; state.failures = 1; state.next_due = now + day;
      save(db, state);
      return { status: 'review-required' };
    }
    state.missing = 0;
    if (notBefore > now) throw new Error('Rate budget exhausted');
    const path = `${base}/releases`;
    const all = new Map();
    let newTag = null;
    const full = job.full || state.last_full === null || now - state.last_full >= day;
    for (let page = 1; page <= releasePages; page += 1) {
      const headers = !full && page === 1 && state.etag ? { 'if-none-match': state.etag } : {};
      const reply = await get(`${path}?per_page=${pageSize}&page=${page}`, headers);
      if (reply?.status === 304 && headers['if-none-match']) {
        state.failures = 0; state.next_due = now + normalDelay;
        save(db, state); acknowledge();
        return { status: 'not-modified' };
      }
      if (reply?.status !== 200) throw new Error('Release lookup failed');
      if (page === 1) newTag = etag(reply);
      const releases = json(reply);
      if (!Array.isArray(releases) || releases.length > pageSize) throw new Error('Invalid release list');
      for (const row of releases) {
        const id = repositoryId(row?.id);
        if (!id || all.has(id)) throw new Error('Duplicate or invalid release ID');
        all.set(id, row);
      }
      const more = nextPage(reply, path, project.id, page);
      if (!more || page === releasePages) break; // Authoritative only for the recent 60-entry window.
      if (notBefore > now) throw new Error('Rate budget exhausted');
    }
    const releases = await evaluate(project, [...all.values()]);
    // Publish first. If interrupted before the checkpoint/ack, the next pass
    // repeats idempotently; never acknowledge an unpublished refresh.
    publish(db, { ...project, releases });
    state.etag = newTag;
    state.last_full = now;
    state.next_due = now + normalDelay;
    state.failures = 0;
    save(db, state);
    acknowledge();
    return { status: 'published' };
  } catch {
    state.failures = Math.min(state.failures + 1, 1024);
    state.next_due = Math.max(notBefore, retryAt(response, now, state.failures - 1));
    save(db, state);
    return { status: 'retry' };
  }
}
