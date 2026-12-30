import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initRefresh, planRefresh, refreshRepository } from '../src/reconcile.mjs';
import { approvedIndex } from '../src/registry.mjs';

const now = Date.UTC(2026, 7, 1);
const repo = '/repos/Fixture/AddOn';
const first = `${repo}/releases?per_page=20&page=1`;
const second = `${repo}/releases?per_page=20&page=2`;
const project = { id: '101', repoId: '101', repoUrl: 'https://github.com/Fixture/AddOn',
  owner: 'Fixture', repo: 'AddOn', policy: 'approved' };
const registry = approvedIndex([project]);
const identity = { id: 101, full_name: 'Fixture/AddOn', html_url: project.repoUrl, private: false, fork: false, archived: false };
const response = (status, data, headers = {}) => ({ status, headers, body: Buffer.from(JSON.stringify(data)) });

function harness(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  // The poller owns this durable table; stub only its queue interface here.
  db.exec('CREATE TABLE notification_queue (repo_id TEXT PRIMARY KEY, queued_at INTEGER, revision INTEGER) STRICT');
  initRefresh(db);
  const publications = [];
  const removals = [];
  const requests = [];
  const run = async (at, steps, options = {}) => {
    let unexpected;
    const result = await refreshRepository(db, {
      registry, now: at, job: planRefresh(db, registry, at),
      request(args) {
        const expected = steps.shift();
        requests.push(args);
        if (!expected || args.path !== expected[0]) { unexpected = args.path; throw new Error('Unexpected request'); }
        return expected[1];
      },
      async evaluate(_, rows) { return rows; },
      publish(_, next) { publications.push(next); },
      remove(_, id) { removals.push(id); }, ...options,
    });
    assert.equal(unexpected, undefined);
    assert.equal(steps.length, 0);
    return result;
  };
  return { db, publications, removals, requests, run };
}

test('reconciliation paginates within the pinned repository, checks ETag, and sweeps older pages', async t => {
  const { db, requests, publications, run } = harness(t);
  const more = '<https://api.github.com/repositories/101/releases?page=2&per_page=20>; rel="next"';
  db.prepare('INSERT INTO notification_queue VALUES (?,?,?)').run('101', now, 1);
  assert.equal((await run(now, [[repo, response(200, identity)], [first, response(200, [{ id: 90 }], { etag: '"one"', link: more })],
    [second, response(200, [{ id: 80 }])]])).status, 'published');
  assert.equal(publications[0].releases.length, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM notification_queue').get().n, 0);
  db.prepare('INSERT INTO notification_queue VALUES (?,?,?)').run('101', now + 1, 2);
  assert.equal((await run(now + 1, [[repo, response(200, identity)], [first, response(304, null)]])).status, 'not-modified');
  assert.equal(requests.at(-1).headers['if-none-match'], '"one"');
  assert.equal(publications.length, 1);
  assert.equal((await run(now + 86_400_000, [[repo, response(200, identity)], [first, response(200, [{ id: 90 }], { etag: '"one"' })]])).status, 'published');
  assert.deepEqual(requests.at(-1).headers, {});
  assert.deepEqual(publications.at(-1).releases, [{ id: 90 }]);
});

test('pagination/transport errors preserve last-good data and keep queued work', async t => {
  const { db, publications, run } = harness(t);
  db.prepare('INSERT INTO notification_queue VALUES (?,?,?)').run('101', now, 4);
  const unexpected = '<https://example.invalid/releases?page=2&per_page=20>; rel="next"';
  assert.equal((await run(now, [[repo, response(200, identity)], [first, response(200, [{ id: 90 }], { link: unexpected })]])).status, 'retry');
  assert.equal(publications.length, 0);
  assert.equal(db.prepare('SELECT revision FROM notification_queue').get().revision, 4);
  assert.equal(planRefresh(db, registry, now + 1000), null);
  const retry = now + 60_000;
  const headers = { 'retry-after': '100', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((now + 180_000) / 1000) };
  assert.equal((await run(retry, [[repo, response(429, null, headers)]])).status, 'retry');
  assert.equal(planRefresh(db, registry, now + 179_000), null);
  assert.notEqual(planRefresh(db, registry, now + 180_000), null);
});

test('confirmed missing or replaced identities withdraw without following alternate repositories', async t => {
  const { db, removals, run } = harness(t);
  assert.equal((await run(now, [[repo, response(404, null)]])).status, 'missing');
  assert.deepEqual(removals, []);
  assert.equal((await run(now + 15 * 60_000, [[repo, response(404, null)]])).status, 'withdrawn');
  assert.deepEqual(removals, ['101']);
  db.exec('DELETE FROM release_checkpoint');
  assert.equal((await run(now, [[repo, response(200, { ...identity, id: 102 })]])).status, 'review-required');
  assert.deepEqual(removals, ['101', '101']);
});

test('refresh acknowledgement cannot discard a new queued revision', async t => {
  const { db, run } = harness(t);
  db.prepare('INSERT INTO notification_queue VALUES (?,?,?)').run('101', now, 1);
  await run(now, [[repo, response(200, identity)], [first, response(200, [])]], {
    publish() { db.prepare('UPDATE notification_queue SET revision=? WHERE repo_id=?').run(2, '101'); },
  });
  assert.equal(planRefresh(db, registry, now + 1).revision, 2);
});
