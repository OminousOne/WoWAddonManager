import { isUtf8 } from 'node:buffer';
import { hash } from 'node:crypto';

const PAGE_SIZE = 50;
const MAX_PAGES = 10;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SEEN = 10_000;
const DEFAULT_POLL_MS = 60_000;
const MAX_TIME = 8_640_000_000_000_000;
const MAX_FAILURES = 8;
const inFlight = new WeakSet();

export function initNotifications(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notification_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      last_modified TEXT, etag TEXT,
      poll_interval_ms INTEGER NOT NULL DEFAULT ${DEFAULT_POLL_MS},
      next_poll_at INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      queue_revision INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT OR IGNORE INTO notification_state(singleton) VALUES (1);
    CREATE TABLE IF NOT EXISTS notification_seen (
      sequence INTEGER PRIMARY KEY, event_key TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS notification_queue (
      repo_id TEXT PRIMARY KEY, queued_at INTEGER NOT NULL, revision INTEGER NOT NULL
    ) STRICT;
  `);
}

// Single poller, no caller-held transaction. The caller owns the approval snapshot and
// must recheck it before consuming work. No replays/backfill are promised on approval changes.
// Consume by (repo_id, revision), then DELETE WHERE repo_id=? AND revision=? after success.
// queued_at is when the pending row was first created; coalescing changes only revision.
// The newest 10,000 inserted versions are remembered; evicted versions can enqueue again.
// A complete poll atomically writes first-page validators, dedupe and queue work. Reserving
// the attempt before I/O also preserves the retry/probe cadence if the worker is interrupted.
export async function pollNotifications(db, { request, now, approvedIds }) {
  if (inFlight.has(db)) return { status: 'busy' };
  const start = time(now);
  const state = db.prepare('SELECT * FROM notification_state WHERE singleton = 1').get();
  if (start < state.next_poll_at) return { status: 'not-due', nextPollAt: state.next_poll_at };
  if (typeof request !== 'function' || approvedIds == null) throw new TypeError('Missing poll inputs');
  const approved = new Set(approvedIds);
  for (const id of approved) if (!decimalId(id)) throw new TypeError('Invalid approved repository ID');

  const conditional = {};
  if (state.last_modified !== null) conditional['if-modified-since'] = state.last_modified;
  if (state.etag !== null) conditional['if-none-match'] = state.etag;
  const failures = Math.min(state.failures + 1, MAX_FAILURES);
  const backoff = Math.min(30_000 * 2 ** (failures - 1), 3_600_000);
  let advertisedInterval;
  let notBefore = 0;
  let at = start;
  const interval = () => advertisedInterval ?? state.poll_interval_ms;
  const next = delay => Math.max(addTime(at, Math.max(interval(), delay)), notBefore);
  const saveAttempt = db.prepare(`UPDATE notification_state SET poll_interval_ms=?, next_poll_at=?, failures=?
    WHERE singleton=1`);
  const fail = reason => {
    const nextPollAt = next(backoff);
    saveAttempt.run(interval(), nextPollAt, failures);
    return { status: failures >= 3 ? 'degraded' : 'retry', reason, nextPollAt };
  };

  inFlight.add(db);
  try {
    saveAttempt.run(interval(), next(backoff), failures);
    const events = new Map();
    let cursor;
    for (let page = 1; page <= MAX_PAGES; page++) {
      let response;
      try {
        response = await request({ path: notificationPath(page), headers: page === 1 ? { ...conditional } : {} });
      } catch {
        at = Math.max(at, time(now));
        return fail('transport');
      }
      at = Math.max(at, time(now));
      if (!response || !Number.isInteger(response.status) || !record(response.headers)) {
        return fail('invalid-response');
      }

      const { status, headers } = response;
      const advertised = seconds(headers['x-poll-interval']);
      if (advertised > 0) advertisedInterval = Math.max(advertisedInterval ?? 0, advertised);
      const rateError = status === 403 || status === 429;
      const retry = retryAfter(headers['retry-after'], at);
      const reset = headers['x-ratelimit-remaining'] === '0' ? seconds(headers['x-ratelimit-reset']) : null;
      const responseFloor = Math.max(retry ?? 0, reset ?? 0,
        rateError && retry === null && reset === null ? addTime(at, DEFAULT_POLL_MS) : 0);
      notBefore = Math.max(notBefore, responseFloor);
      // Persist timing before another await; this never changes the inbox checkpoint.
      saveAttempt.run(interval(), next(backoff), failures);

      if (rateError) return fail('rate-limit');
      if (status !== 200 && status !== 304) return fail('http');
      if (page === 1) {
        cursor = validators(headers, status === 304 ? state : null);
        if (!cursor) return fail('invalid-response');
      }
      if (status === 304) {
        const empty = response.body === '' || (Buffer.isBuffer(response.body) && response.body.length === 0);
        if (page !== 1 || !Object.keys(conditional).length || !empty) return fail('invalid-response');
        const nextPollAt = next(0);
        commit(db, cursor, interval(), nextPollAt, at, state.queue_revision, events);
        return { status: 'not-modified', nextPollAt, queued: 0 };
      }

      if (!collectPage(response.body, approved, events)) return fail('invalid-response');
      const link = nextLink(headers.link, page);
      if (link === undefined) return fail('invalid-link');
      if (link === null) {
        const nextPollAt = next(0);
        const queued = commit(db, cursor, interval(), nextPollAt, at, state.queue_revision, events);
        return { status: 'ok', nextPollAt, queued };
      }
      if (responseFloor > at) return fail('rate-limit');
      if (page === MAX_PAGES) return fail('page-limit');
    }
  } finally {
    inFlight.delete(db);
  }
}

function commit(db, cursor, interval, nextAt, at, revision, events) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const repos = new Set();
    if (events.size) {
      const seen = db.prepare('INSERT OR IGNORE INTO notification_seen(event_key) VALUES (?)');
      for (const [key, id] of events) if (seen.run(key).changes) repos.add(id);
      db.prepare(`DELETE FROM notification_seen WHERE sequence <= (
        SELECT sequence FROM notification_seen ORDER BY sequence DESC LIMIT 1 OFFSET ?)`).run(MAX_SEEN);
    }
    if (repos.size) {
      revision++;
      const enqueue = db.prepare(`INSERT INTO notification_queue(repo_id, queued_at, revision) VALUES (?, ?, ?)
        ON CONFLICT(repo_id) DO UPDATE SET revision=excluded.revision`);
      for (const id of repos) enqueue.run(id, at, revision);
    }
    db.prepare(`UPDATE notification_state SET last_modified=?, etag=?, poll_interval_ms=?, next_poll_at=?,
      failures=0, queue_revision=? WHERE singleton=1`).run(cursor.lastModified, cursor.etag, interval, nextAt, revision);
    db.exec('COMMIT');
    return repos.size;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decimalId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value);
}

function eventTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z(?![\s\S])/.test(value)) return null;
  const normalized = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction = '') => `.${fraction.padEnd(3, '0')}Z`);
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && new Date(ms).toISOString() === normalized ? normalized : null;
}

function collectPage(body, approved, events) {
  if (Buffer.isBuffer(body)) {
    if (body.byteLength > MAX_BODY_BYTES || !isUtf8(body)) return false;
    body = body.toString('utf8');
  } else if (typeof body !== 'string' || body.length > MAX_BODY_BYTES || Buffer.byteLength(body) > MAX_BODY_BYTES) {
    return false;
  }
  let rows;
  try {
    // Preserve numeric repository IDs before JSON's Number rounding. Wire IDs must be integer tokens.
    rows = JSON.parse(body, (key, value, context) => key === 'id' && typeof value === 'number'
      ? (decimalId(context.source) ? BigInt(context.source) : null) : value);
  } catch {
    return false;
  }
  if (!Array.isArray(rows) || rows.length > PAGE_SIZE) return false;
  for (const row of rows) {
    if (!record(row) || !decimalId(row.id) || !record(row.repository) || typeof row.repository.id !== 'bigint' ||
        !record(row.subject) || typeof row.subject.type !== 'string' || row.subject.type.length === 0 ||
        row.subject.type.length > 64) return false;
    const updated = eventTime(row.updated_at);
    if (updated === null) return false;
    const id = String(row.repository.id);
    // GitHub reason describes why the thread was delivered, not what the subject is.
    if (row.subject.type === 'Release' && approved.has(id)) {
      events.set(hash('sha256', `${row.id}\0${updated}`), id);
    }
  }
  return true;
}

function notificationPath(page) {
  return `/notifications?all=true&per_page=${PAGE_SIZE}&page=${page}`;
}

// Never send a received URL to the transport. Only a canonical GitHub next relation
// for this exact query may increment the local page counter.
function nextLink(link, page) {
  if (link === undefined) return null;
  if (typeof link !== 'string' || link.length > 4096) return undefined;
  const seen = new Set();
  let next = null;
  for (const field of link.split(',')) {
    const match = /^[ \t]*<([^<>\s]+)>[ \t]*;[ \t]*rel="(next|prev|first|last)"[ \t]*(?![\s\S])/.exec(field);
    if (!match || seen.has(match[2])) return undefined;
    const [, url, relation] = match;
    seen.add(relation);
    if (relation !== 'next') continue;
    const parsed = /^https:\/\/api\.github\.com\/notifications\?([a-z_0-9=&]+)(?![\s\S])/.exec(url);
    if (!parsed) return undefined;
    const expected = notificationPath(page + 1).split('?')[1];
    if (parsed[1].split('&').sort().join('&') !== expected.split('&').sort().join('&')) return undefined;
    next = page + 1;
  }
  return next;
}

function time(now) {
  const ms = typeof now === 'function' ? now() : now;
  if (!Number.isSafeInteger(ms) || ms < 0 || ms >= MAX_TIME) throw new TypeError('Invalid poll clock');
  return ms;
}

function addTime(at, delay) {
  return Math.min(MAX_TIME, at + delay);
}

function seconds(value) {
  return typeof value === 'string' && /^[0-9]{1,16}(?![\s\S])/.test(value)
    ? Math.min(MAX_TIME, Number(value) * 1000) : null;
}

function httpDate(value) {
  if (typeof value !== 'string' || value.length !== 29) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toUTCString() === value ? parsed : null;
}

function retryAfter(value, at) {
  const delay = seconds(value);
  return delay === null ? httpDate(value) : addTime(at, delay);
}

function validators(headers, previous) {
  const lastModified = headers['last-modified'];
  const etag = headers.etag;
  if (lastModified !== undefined && httpDate(lastModified) === null || etag !== undefined && (
    typeof etag !== 'string' || etag.length > 1024 || !/^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"(?![\s\S])/.test(etag))) return null;
  return { lastModified: lastModified ?? previous?.last_modified ?? null, etag: etag ?? previous?.etag ?? null };
}
