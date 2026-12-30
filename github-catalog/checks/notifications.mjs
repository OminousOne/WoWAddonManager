import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initNotifications, pollNotifications } from '../src/notifications.mjs';

const NOW = Date.UTC(2025, 2, 10, 2, 0, 0);
const UPDATED = '2025-03-10T01:59:00Z';
const MODIFIED = 'Mon, 10 Mar 2025 01:59:05 GMT';
const ETAG = 'W/"fixture:opaque/one"';
const path = page => `/notifications?all=true&per_page=50&page=${page}`;
const next = page => `<https://api.github.com${path(page)}>; rel="next"`;

function rows(thread = '100', repo = 42, extra = {}) {
  return {
    id: thread, updated_at: UPDATED, repository: { id: repo, name: 'never-persist-name' },
    subject: { type: 'Release', title: 'never-persist-title', url: 'https://private.invalid/releases/1' },
    reason: 'subscribed', ...extra,
  };
}
function ok(payload = [], headers = {}) {
  return { status: 200, headers, body: JSON.stringify(payload) };
}
function dbFor(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initNotifications(db);
  return db;
}
function state(db) {
  return { ...db.prepare('SELECT * FROM notification_state').get() };
}
function queue(db) {
  return db.prepare('SELECT * FROM notification_queue ORDER BY repo_id').all().map(row => ({ ...row }));
}
function seen(db) {
  return db.prepare('SELECT count(*) AS n FROM notification_seen').get().n;
}
function poll(db, request, now = NOW, approvedIds = ['42']) {
  return pollNotifications(db, { now, approvedIds, request });
}

test('fixed paginated GETs, exact first-page validators, release type (not reason), and 304 cadence', async t => {
  const db = dbFor(t);
  const requests = [];
  const result = await poll(db, async req => {
    requests.push(req);
    if (req.path === path(1)) return ok([
      rows('100'), rows('101', 42, { reason: 'manual' }), rows('102', 99),
      rows('103', 42, { subject: { type: 'Issue' }, reason: 'release' }),
    ], {
      // GitHub JSON/headers may reorder query fields or include other link relations.
      link: '<https://api.github.com/notifications?page=2&all=true&per_page=50>; rel="next", ' +
        '<https://api.github.com/notifications?page=2&all=true&per_page=50>; rel="last"',
      'last-modified': MODIFIED, etag: ETAG, 'x-poll-interval': '75',
    });
    assert.equal(req.path, path(2));
    const second = ok([rows('104', 43, { reason: 'future-reason' }), rows('100')], {
      'last-modified': 'Mon, 10 Mar 2025 01:58:55 GMT', etag: '"not-the-first-page-validator"',
    });
    return { ...second, body: Buffer.from(second.body) };
  }, NOW, ['42', '43']);
  assert.deepEqual(requests, [1, 2].map(page => ({ path: path(page), headers: {} })));
  assert.deepEqual(result, { status: 'ok', nextPollAt: NOW + 75_000, queued: 2 });
  assert.deepEqual(queue(db), ['42', '43'].map(repo_id => ({ repo_id, queued_at: NOW, revision: 1 })));
  assert.equal(seen(db), 3);
  assert.deepEqual({ lastModified: state(db).last_modified, etag: state(db).etag }, { lastModified: MODIFIED, etag: ETAG });
  const stored = JSON.stringify(db.prepare('SELECT * FROM notification_seen').all());
  assert.doesNotMatch(stored, /never-persist|private\.invalid|updated_at|thread/);

  const checked = await poll(db, req => {
    assert.deepEqual(req, { path: path(1), headers: { 'if-modified-since': MODIFIED, 'if-none-match': ETAG } });
    return { status: 304, headers: { 'x-poll-interval': '90' }, body: '' };
  }, result.nextPollAt);
  assert.deepEqual(checked, { status: 'not-modified', nextPollAt: NOW + 165_000, queued: 0 });
  assert.equal(state(db).poll_interval_ms, 90_000);
  assert.equal(state(db).last_modified, MODIFIED);
  assert.equal(state(db).etag, ETAG);
  assert.equal(queue(db).length, 2);
  assert.deepEqual(await poll(db, () => assert.fail('not due'), checked.nextPollAt - 1),
    { status: 'not-due', nextPollAt: checked.nextPollAt });
});

test('malformed or foreign next links cannot drive requests or advance the checkpoint', async t => {
  const links = [
    '<https://external.invalid/notifications?all=true&per_page=50&page=2>; rel="next"',
    '<https://name:secret@api.github.com/notifications?all=true&per_page=50&page=2>; rel="next"',
    '<https://api.github.com:443/notifications?all=true&per_page=50&page=2>; rel="next"',
    '<https://api.github.com/other/../notifications?all=true&per_page=50&page=2>; rel="next"',
    '<https://api.github.com/notifications?all=true&per_page=50&page=2&token=secret>; rel="next"',
    '<https://api.github.com/notifications?all=true&per_page=50&page=2#fragment>; rel="next"',
    '<https://api.github.com/notifications?all=true&per_page=50&page=2&page=2>; rel="next"',
    '<https://api.github.com/notifications?all=true&per_page=50&page=02>; rel="next"',
    `${next(2)}, ${next(2)}`, next(1), next(3),
  ];
  for (const link of links) {
    const db = dbFor(t);
    let requests = 0;
    const result = await poll(db, () => {
      requests++;
      return ok([rows()], { etag: ETAG, link });
    });
    assert.equal(requests, 1);
    assert.equal(result.reason, 'invalid-link');
    assert.deepEqual(queue(db), []);
    assert.equal(seen(db), 0);
    assert.equal(state(db).etag, null);
  }
});

test('partial failure keeps prior validators and stages no work; retry starts at page one', async t => {
  const db = dbFor(t);
  const baseline = await poll(db, () => ok([], { etag: ETAG, 'last-modified': MODIFIED }));
  const attempt = [];
  const retried = await poll(db, req => {
    attempt.push(req);
    if (req.path === path(1)) return ok([rows()], { etag: '"new"', link: next(2), 'x-poll-interval': '120' });
    return { ...ok(), body: Buffer.from([0xff]) };
  }, baseline.nextPollAt);
  assert.deepEqual(attempt, [
    { path: path(1), headers: { 'if-modified-since': MODIFIED, 'if-none-match': ETAG } },
    { path: path(2), headers: {} },
  ]);
  assert.deepEqual(retried, { status: 'retry', reason: 'invalid-response', nextPollAt: NOW + 180_000 });
  assert.equal(state(db).etag, ETAG);
  assert.equal(state(db).last_modified, MODIFIED);
  assert.equal(state(db).poll_interval_ms, 120_000);
  assert.equal(seen(db), 0);
  assert.deepEqual(queue(db), []);
  const completed = await poll(db, ({ path: requested, headers }) => {
    if (requested === path(1)) {
      assert.equal(headers['if-none-match'], ETAG);
      return ok([rows()], { etag: '"new"', link: next(2) });
    }
    return ok([rows('101')]);
  }, retried.nextPollAt);
  assert.equal(completed.queued, 1);
  assert.equal(seen(db), 2);
  assert.equal(state(db).etag, '"new"');
  assert.equal(state(db).last_modified, null);
});

test('cursor, version dedupe and queue writes roll back together on SQLite failure', async t => {
  const db = dbFor(t);
  db.exec(`CREATE TRIGGER force_queue_error BEFORE INSERT ON notification_queue
    BEGIN SELECT RAISE(ABORT, 'fixture failed to enqueue'); END;`);
  await assert.rejects(poll(db, () => ok([rows()], { etag: ETAG })), /fixture failed to enqueue/);
  assert.equal(state(db).etag, null);
  assert.equal(state(db).failures, 1);
  assert.equal(seen(db), 0);
  assert.deepEqual(queue(db), []);
  db.exec('DROP TRIGGER force_queue_error');
  assert.equal((await poll(db, () => ok([rows()], { etag: ETAG }), state(db).next_poll_at)).queued, 1);
  assert.equal(state(db).etag, ETAG);
  assert.equal(state(db).failures, 0);
});

test('persisted dedupe survives real process restart; same-second threads and later versions still enqueue', async t => {
  const temp = mkdtempSync(join(import.meta.dirname, '.notifications-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, 'notifications.sqlite');
  const db = new DatabaseSync(file);
  try {
    initNotifications(db);
    assert.equal((await poll(db, () => ok([rows()], { etag: ETAG }))).queued, 1);
    assert.equal(queue(db)[0].revision, 1);
    db.prepare('DELETE FROM notification_queue WHERE repo_id=? AND revision=?').run('42', 1);
  } finally {
    db.close();
  }

  const moduleUrl = new URL('../src/notifications.mjs', import.meta.url).href;
  const worker = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { DatabaseSync } from 'node:sqlite';
    import { initNotifications, pollNotifications } from ${JSON.stringify(moduleUrl)};
    const db = new DatabaseSync(process.argv[1]);
    initNotifications(db);
    let now = ${NOW} + 60_000;
    const poll = body => pollNotifications(db, {
      now, approvedIds: ['42'], request: ({headers}) => {
        if (now === ${NOW} + 60_000) assert.equal(headers['if-none-match'], ${JSON.stringify(ETAG)});
        return {status: 200, headers: {}, body};
      },
    });
    assert.equal((await poll(${JSON.stringify(JSON.stringify([rows('100', 42, { updated_at: '2025-03-10T01:59:00.000Z' })]))})).queued, 0);
    now += 60_000;
    assert.equal((await poll(${JSON.stringify(JSON.stringify([rows('100'), rows('101')]))})).queued, 1);
    now += 60_000;
    assert.equal((await poll(${JSON.stringify(JSON.stringify([rows('100', 42, { updated_at: '2025-03-10T01:59:01Z' })]))})).queued, 1);
    const stale = db.prepare('DELETE FROM notification_queue WHERE repo_id=? AND revision=?');
    assert.equal(stale.run('42', 1).changes, 0);
    assert.equal(stale.run('42', 2).changes, 0);
    db.close();
  `, file], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(worker.status, 0, worker.stderr || String(worker.error));
  const reopened = new DatabaseSync(file);
  try {
    assert.equal(seen(reopened), 3);
    assert.deepEqual(queue(reopened), [{ repo_id: '42', queued_at: NOW + 120_000, revision: 3 }]);
  } finally {
    reopened.close();
  }
});

test('process interruption mid-pagination keeps the reservation but discards the staged page', async t => {
  const temp = mkdtempSync(join(import.meta.dirname, '.notifications-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, 'notifications.sqlite');
  const moduleUrl = new URL('../src/notifications.mjs', import.meta.url).href;
  const worker = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { initNotifications, pollNotifications } from ${JSON.stringify(moduleUrl)};
    const db = new DatabaseSync(process.argv[1]);
    initNotifications(db);
    await pollNotifications(db, {
      now: ${NOW}, approvedIds: ['42'],
      request: ({path}) => {
        if (path === ${JSON.stringify(path(2))}) process.exit(17);
        return ${JSON.stringify(ok([rows()], { etag: ETAG, link: next(2), 'x-poll-interval': '80' }))};
      },
    });
  `, file], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(worker.status, 17, worker.stderr || String(worker.error));
  const db = new DatabaseSync(file);
  try {
    assert.equal(state(db).etag, null);
    assert.equal(state(db).poll_interval_ms, 80_000);
    assert.equal(state(db).failures, 1);
    assert.equal(seen(db), 0);
    assert.deepEqual(queue(db), []);
    assert.deepEqual(await poll(db, () => assert.fail('reservation must survive'), NOW + 79_999),
      { status: 'not-due', nextPollAt: NOW + 80_000 });
    assert.equal((await poll(db, () => ok([rows()]), NOW + 80_000)).queued, 1);
  } finally {
    db.close();
  }
});

test('rate floors respect Retry-After seconds/date and exhaustion reset, even mid-pagination', async t => {
  const db = dbFor(t);
  let now = NOW;
  const rate = await poll(db, () => {
    now += 5_000; // relative delay is measured from the response, not the start of the request
    return { ...ok(), status: 429, headers: { 'retry-after': '180', 'x-poll-interval': '7' } };
  }, () => now);
  assert.deepEqual(rate, { status: 'retry', reason: 'rate-limit', nextPollAt: NOW + 185_000 });
  now = rate.nextPollAt;
  const untilDate = now + 240_000;
  const untilReset = now + 300_000;
  let requests = 0;
  const partial = await poll(db, () => {
    requests++;
    return ok([rows()], {
      link: next(2), etag: ETAG, 'retry-after': new Date(untilDate).toUTCString(),
      'x-ratelimit-reset': String(untilReset / 1000), 'x-ratelimit-remaining': '0',
    });
  }, now);
  assert.equal(requests, 1);
  assert.deepEqual(partial, { status: 'retry', reason: 'rate-limit', nextPollAt: untilReset });
  assert.equal(state(db).etag, null);
  assert.equal(seen(db), 0);
  const valid = await poll(db, () => ok([], {
    'retry-after': new Date(untilReset + 240_000).toUTCString(),
    'x-ratelimit-reset': String((untilReset + 600_000) / 1000), 'x-ratelimit-remaining': '1',
  }), untilReset);
  assert.deepEqual(valid, { status: 'ok', queued: 0, nextPollAt: untilReset + 240_000 });
  assert.equal(state(db).failures, 0);
});

test('backoff persists, is bounded, and one due successful probe clears degradation', async t => {
  const db = dbFor(t);
  const noPayload = { status: 503, headers: { 'x-poll-interval': '1' }, body: 'private error content' };
  let at = NOW;
  for (const [i, delay] of [30, 60, 120, 240, 480, 960, 1920, 3600, 3600].entries()) {
    const result = await poll(db, () => noPayload, at);
    assert.deepEqual(result, { status: i < 2 ? 'retry' : 'degraded', reason: 'http', nextPollAt: at + 1000 * delay });
    assert.equal(state(db).failures, Math.min(i + 1, 8));
    at = result.nextPollAt;
    assert.equal((await poll(db, () => assert.fail('not due'), at - 1)).status, 'not-due');
  }
  let finish;
  const probe = poll(db, () => new Promise(resolve => { finish = resolve; }), at);
  assert.deepEqual(await poll(db, () => assert.fail('concurrent'), at), { status: 'busy' });
  assert.equal(state(db).next_poll_at, at + 3_600_000);
  finish(ok());
  assert.deepEqual(await probe, { status: 'ok', nextPollAt: at + 1000, queued: 0 });
  assert.equal(state(db).failures, 0);
  assert.deepEqual(await poll(db, () => ({ status: 403, headers: {}, body: '' }), at + 1000),
    { status: 'retry', nextPollAt: at + 61_000, reason: 'rate-limit' });
});

test('item, byte and page caps and invalid data do not checkpoint', async t => {
  const db = dbFor(t);
  const unicodeTooLarge = ok([rows('101', 42, { title: 'é'.repeat(524_288) })]);
  assert.ok(unicodeTooLarge.body.length < 1_048_576);
  const invalid = [
    { ...ok(), body: 'null' }, { ...ok(), body: '{}' }, { ...ok(), body: '[malformed' },
    { ...ok(), body: Buffer.alloc(1_048_577, 0x20) }, unicodeTooLarge,
    ok(Array.from({ length: 51 }, () => rows())),
    ok([rows('0')]), ok([rows('100', '42')]), ok([rows('100', 42, { updated_at: '2025-02-30T01:59:00Z' })]),
    ok([], { etag: '"x"\r\nX-Credential: x' }), ok([], { 'last-modified': 'not a date' }),
    { status: 304, headers: {}, body: '' },
  ];
  let at = NOW;
  for (const response of invalid) {
    const result = await poll(db, () => response, at);
    assert.equal(result.reason, 'invalid-response');
    at = result.nextPollAt;
  }
  let requests = 0;
  const capped = await poll(db, ({ path: requested }) => {
    requests++;
    assert.equal(requested, path(requests));
    return ok([rows(String(requests))], { etag: ETAG, link: next(requests + 1) });
  }, at);
  assert.equal(requests, 10);
  assert.equal(capped.reason, 'page-limit');
  assert.equal(state(db).etag, null);
  assert.equal(seen(db), 0);
  assert.deepEqual(queue(db), []);
});

test('wire repository IDs use exact canonical decimal tokens, not rounded JS numbers', async t => {
  const db = dbFor(t);
  const result = await poll(db, () => ({ ...ok(), body: JSON.stringify([rows('100'), rows('101', 43)])
    .replace('"id":42', '"id":9007199254740993').replace('"id":43', '"id":9007199254740992') }), NOW,
  ['9007199254740993']);
  assert.equal(result.queued, 1);
  assert.equal(queue(db)[0].repo_id, '9007199254740993');
  assert.equal(seen(db), 1);
  await assert.rejects(poll(db, () => ok(), result.nextPollAt, ['00042']), /Invalid approved repository ID/);
});

test('dedupe retention is limited to the newest 10,000 inserted versions', async t => {
  const db = dbFor(t);
  db.exec(`WITH RECURSIVE versions(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM versions WHERE n<10000)
    INSERT INTO notification_seen(event_key) SELECT 'fixture-' || n FROM versions;`);
  await poll(db, () => ok([rows()]));
  assert.equal(seen(db), 10_000);
  assert.equal(db.prepare('SELECT min(sequence) AS n FROM notification_seen').get().n, 2);
});
