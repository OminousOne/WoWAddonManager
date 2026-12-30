import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApi } from '../src/api.mjs';
import { limits, markReady, openReader, openWriter, publish, remove, rotateEpoch } from '../src/store.mjs';

function project(id = '1', overrides = {}) {
  const repo = `Addon-${id}`;
  const repoUrl = `https://github.com/Example/${repo}`;
  return {
    id, owner: 'Example', repo, title: 'Compass', description: 'A test add-on.', author: 'Example team',
    license: 'MIT', policy: 'approved', repoUrl, releases: [{
      id: '11', tag: 'v1', publishedAt: '2026-02-01T01:02:03Z', channel: 'stable', assets: [{
        id: '21', name: 'Compass.zip', url: `${repoUrl}/releases/download/v1/Compass.zip`, bytes: 1024,
        sha256: null, flavors: [{ flavor: 'retail', interface: 120_000 }],
        folders: ['Compass'], dependencies: [], evidence: 'toc',
      }],
    }], ...overrides,
  };
}

function paths(t) {
  const root = mkdtempSync(join(tmpdir(), 'ledger-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return (...parts) => join(root, ...parts);
}

async function start(t, db) {
  const server = createApi(db);
  assert.equal(server.listening, false);
  assert.equal(server.maxHeaderSize, 8 * 1024);
  assert.equal(server.headersTimeout, 5_000);
  assert.equal(server.requestTimeout, 10_000);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const close = () => new Promise((resolve) => server.close(() => resolve()));
  t.after(() => server.listening ? close() : undefined);
  const get = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, text,
        body: text && res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : undefined,
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { get, close };
}

function memoryWriter(t) {
  const db = openWriter(':memory:');
  t.after(() => db.close());
  return db;
}

function encodeCursor(parts) {
  return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

function replaceRevision(cursor, revision) {
  const parts = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  parts[3] = revision;
  return encodeCursor(parts);
}

function assertError(reply, status, error) {
  assert.equal(reply.status, status);
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.deepEqual(reply.body, { error });
}

test('read-only startup, readiness, strict public projection and conditional snapshot survive reopen', async (t) => {
  const path = paths(t)('catalog.sqlite');
  assert.throws(() => openReader(path));
  assert.throws(() => openWriter());
  const writer = openWriter(path);
  t.after(() => writer.close());
  const reader = openReader(path);
  t.after(() => reader.close());
  assert.equal(writer.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  assert.equal(writer.prepare('PRAGMA synchronous').get().synchronous, 2);
  assert.throws(() => reader.exec('CREATE TABLE forbidden (id INTEGER)'), /readonly/i);

  const { get, close } = await start(t, reader);
  assert.deepEqual((await get('/healthz')).body, { status: 'ok' });
  const unready = await get('/readyz');
  assert.equal(unready.status, 503);
  assert.deepEqual(unready.body, { status: 'not_ready' });
  assertError(await get('/v1/catalog'), 503, 'not_ready');
  assertError(await get('/v1/search'), 503, 'not_ready');
  assert.throws(() => publish(writer, { ...project(), id: '1\n' }), /project id/);
  assert.equal((await get('/readyz')).status, 503);

  const expected = project();
  const input = project();
  input.provenance = 'operator-only';
  input.distribution = 'operator-only';
  Object.defineProperty(input, 'toJSON', { get() { throw new Error('must not be accessed'); } });
  input.releases[0].credential = 'operator-only';
  input.releases[0].assets[0].secret = 'operator-only';
  input.releases[0].assets[0].flavors[0].private = 'operator-only';
  input.releases[0].assets[0].sha256 = 'AB'.repeat(32);
  expected.releases[0].assets[0].sha256 = 'ab'.repeat(32);
  const cursor = publish(writer, input);
  assert.equal(publish(writer, expected), cursor);
  assert.deepEqual((await get('/readyz')).body, { status: 'ready' });

  const catalog = await get('/v1/catalog');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers['cache-control'], 'public, max-age=30, must-revalidate');
  assert.equal(catalog.headers['x-content-type-options'], 'nosniff');
  assert.ok(catalog.headers.etag);
  assert.deepEqual(catalog.body, { projects: [expected], cursor });
  assert.equal(catalog.text.includes('operator-only'), false);
  await close();
  const reopened = openReader(path);
  t.after(() => reopened.close());
  const next = await start(t, reopened);
  const unchanged = await next.get('/v1/catalog', { headers: { 'If-None-Match': `"other,tag", W/${catalog.headers.etag}` } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.text, '');
  assert.equal(unchanged.headers.etag, catalog.headers.etag);
  assert.equal(unchanged.headers['cache-control'], catalog.headers['cache-control']);
  assert.equal((await next.get('/v1/catalog', { headers: { 'If-None-Match': '*' } })).status, 304);
  assert.equal((await next.get('/v1/catalog', { headers: { 'If-None-Match': 'not-a-*' } })).status, 200);

  publish(writer, { ...expected, title: 'Revised' });
  const updated = await next.get('/v1/catalog', { headers: { 'If-None-Match': catalog.headers.etag } });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.etag, catalog.headers.etag);
  assert.equal(updated.body.projects[0].title, 'Revised');
});

test('empty readiness can be seeded; changes page through only current upserts and tombstones', async (t) => {
  const db = memoryWriter(t);
  const { get } = await start(t, db);
  const since = markReady(db);
  assert.deepEqual((await get('/v1/catalog')).body, { projects: [], cursor: since });
  assert.equal((await get('/readyz')).status, 200);
  const first = project('1');
  const second = project('2');
  publish(db, first);
  publish(db, second);
  const downgraded = publish(db, { ...first, policy: 'metadata-only' });
  const removed = remove(db, second.id);
  assert.equal(remove(db, second.id), removed);
  const safe = { ...first, policy: 'metadata-only', releases: [{ ...first.releases[0], assets: [] }] };
  const page1 = await get(`/v1/changes?since=${since}&limit=1`);
  assert.equal(page1.headers['cache-control'], 'no-store');
  assert.deepEqual(page1.body, { changes: [{ type: 'upsert', project: safe }], cursor: downgraded, hasMore: true });
  assert.equal(page1.text.includes('Compass.zip'), false);
  const page2 = await get(`/v1/changes?since=${page1.body.cursor}&limit=1`);
  assert.deepEqual(page2.body, { changes: [{ type: 'remove', id: second.id }], cursor: removed, hasMore: false });
  const page3 = await get(`/v1/changes?since=${removed}`);
  assert.deepEqual(page3.body, { changes: [], cursor: removed, hasMore: false });
  assert.deepEqual((await get('/v1/catalog')).body.projects, [safe]);
  assert.deepEqual((await get('/v1/search?flavor=retail')).body, { projects: [], nextCursor: null });
});

test('retention boundary, future revisions and foreign generation require a catalog resync', async (t) => {
  const db = memoryWriter(t);
  const { get } = await start(t, db);
  const initial = markReady(db);
  const first = publish(db, project());
  let current;
  for (let index = 0; index < limits.history; index += 1) {
    current = publish(db, project('1', { title: `Revision ${index}` }));
  }
  assertError(await get(`/v1/changes?since=${initial}`), 410, 'resync_required');
  const boundary = await get(`/v1/changes?since=${first}`);
  assert.equal(boundary.status, 200);
  assert.equal(boundary.body.changes.length, 1);
  assert.equal(boundary.body.cursor, current);
  assertError(await get(`/v1/changes?since=${replaceRevision(current, limits.history + 2)}`), 410, 'resync_required');
  assertError(await get(`/v1/changes?since=${replaceRevision(current, -1)}`), 400, 'invalid_cursor');
  const other = memoryWriter(t);
  assertError(await get(`/v1/changes?since=${markReady(other)}`), 410, 'resync_required');
});

test('offline restore rotates epoch before serving the backed-up catalog', async (t) => {
  const path = paths(t);
  const original = openWriter(path('original.sqlite'));
  const older = publish(original, project('1'));
  original.close();
  copyFileSync(path('original.sqlite'), path('backup.sqlite'));

  const newer = openWriter(path('original.sqlite'));
  const latest = publish(newer, project('2'));
  newer.close();
  assert.notEqual(latest, older);

  const restore = openWriter(path('backup.sqlite'));
  const newEpoch = rotateEpoch(restore);
  restore.close();
  const reader = openReader(path('backup.sqlite'));
  t.after(() => reader.close());
  const { get } = await start(t, reader);
  const catalog = await get('/v1/catalog');
  assert.equal(catalog.body.cursor, newEpoch);
  assert.deepEqual(catalog.body.projects, [project('1')]);
  assertError(await get(`/v1/changes?since=${older}`), 410, 'resync_required');
  assertError(await get(`/v1/changes?since=${latest}`), 410, 'resync_required');
  assert.deepEqual((await get(`/v1/changes?since=${newEpoch}`)).body, { changes: [], cursor: newEpoch, hasMore: false });
});

test('search ranks normalized matches, filters on evidence and paginates within one snapshot', async (t) => {
  const db = memoryWriter(t);
  const { get } = await start(t, db);
  const rows = [
    project('5', { title: 'Second descriptive result', description: 'Alpha' }),
    project('4', { title: 'Pure Alpha' }),
    project('3', { title: 'Alpha Prime' }),
    project('2', { title: 'Alpha' }),
    project('1', { title: 'Does not match' }),
    project('6', { title: 'Alpha', policy: 'metadata-only' }),
    project('7', { title: 'Alpha' }),
  ];
  rows[6].releases[0].assets[0].evidence = 'none';
  rows[6].releases[0].assets[0].flavors = [];
  for (const entry of rows) publish(db, entry);
  const first = await get('/v1/search?q=%20%EF%BC%A1LPHa%20&flavor=retail&limit=1');
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.deepEqual(first.body.projects.map(({ id }) => id), ['2']);
  const cursor = first.body.nextCursor;
  assert.ok(cursor);
  assertError(await get(`/v1/search?q=beta&flavor=retail&cursor=${cursor}`), 400, 'invalid_cursor');
  assertError(await get(`/v1/search?q=alpha&cursor=${cursor}`), 400, 'invalid_cursor');
  const next = await get(`/v1/search?q=alpha&flavor=retail&limit=2&cursor=${cursor}`);
  assert.deepEqual(next.body.projects.map(({ id }) => id), ['3', '4']);
  const end = await get(`/v1/search?q=alpha&flavor=retail&cursor=${next.body.nextCursor}`);
  assert.deepEqual(end.body.projects.map(({ id }) => id), ['5']);
  assert.equal(end.body.nextCursor, null);
  assert.deepEqual((await get('/v1/search?flavor=era')).body, { projects: [], nextCursor: null });
  assert.deepEqual((await get('/v1/search?q=%27%20OR%201%3D1')).body, { projects: [], nextCursor: null });
  assert.deepEqual((await get('/v1/search?q=alpha')).body.projects.slice(0, 3).map(({ id }) => id), ['2', '6', '7']);
  publish(db, project('1', { title: 'Still no match' }));
  assertError(await get(`/v1/search?q=alpha&flavor=retail&cursor=${cursor}`), 410, 'resync_required');
  const { cursor: feed } = (await get('/v1/catalog')).body;
  assertError(await get(`/v1/search?cursor=${feed}`), 400, 'invalid_cursor');
  assertError(await get(`/v1/changes?since=${cursor}`), 400, 'invalid_cursor');
});

test('public routes reject methods, request content, invalid query parameters and large requests', async (t) => {
  const db = memoryWriter(t);
  const { get } = await start(t, db);
  markReady(db);
  for (const method of ['POST', 'OPTIONS', 'PUT']) {
    const rejected = await get('/v1/catalog', { method });
    assertError(rejected, 405, 'method_not_allowed');
    assert.equal(rejected.headers.allow, 'GET');
    assert.equal(rejected.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await get('/v1/catalog', { method: 'HEAD' })).status, 405);
  assertError(await get('/v1/catalog', { body: 'a', headers: { 'Content-Length': 1 } }), 400, 'content_not_allowed');
  assertError(await get('/v1/catalog', { headers: { 'Content-Type': 'application/json' } }), 400, 'content_not_allowed');
  assertError(await get('/v1/catalog', { headers: { Expect: '100-continue' } }), 417, 'content_not_allowed');
  assertError(await get('/admin'), 404, 'not_found');
  assertError(await get('/v1/../readyz'), 404, 'not_found');
  for (const path of [
    '/healthz?unexpected=1', '/v1/catalog?cursor=a', '/v1/search?q=x&%71=y', '/v1/search?x=a',
    '/v1/search?q=%ED%A0%80', '/v1/search?q=%00', '/v1/search?q=%', '/v1/search?limit=0',
    '/v1/search?limit=51', '/v1/search?limit=01', '/v1/search?flavor=', '/v1/search?flavor=classic',
    '/v1/search?flavor=retail%27', `/v1/search?q=${'a'.repeat(limits.queryBytes + 1)}`,
  ]) assertError(await get(path), 400, 'invalid_query');
  assertError(await get('/v1/changes'), 400, 'invalid_cursor');
  assertError(await get('/v1/changes?since=not+a+cursor'), 400, 'invalid_cursor');
  assertError(await get(`/v1/search?q=${'a'.repeat(2_100)}`), 414, 'target_too_long');
  assert.equal((await get('/healthz', { headers: { 'X-Padding': 'a'.repeat(8_200) } })).status, 431);
});

test('publish revalidates input and canonicalizes author links without preserving URL extras', async (t) => {
  const db = memoryWriter(t);
  const { get } = await start(t, db);
  for (const mutate of [
    (value) => { value.repoUrl += '?token=not-public'; },
    (value) => { value.repoUrl = value.repoUrl.replace('github.com', 'example.com'); },
    (value) => { value.repo += '.git'; value.repoUrl += '.git'; },
    (value) => { value.releases[0].publishedAt = '2026-02-30T00:00:00Z'; },
    (value) => { value.releases[0].assets[0].url += '#token'; },
    (value) => { value.releases[0].assets[0].url = value.releases[0].assets[0].url.replace('/v1/', '/v2/'); },
    (value) => { value.releases[0].assets[0].url = value.releases[0].assets[0].url.replace('/v1/', '/v0/../v1/'); },
    (value) => { value.releases[0].assets[0].name = 'Compass.exe'; },
    (value) => { value.releases[0].assets[0].name = 'Compass:alt.zip'; },
    (value) => { value.releases[0].assets[0].bytes = 0; },
    (value) => { value.releases[0].assets[0].bytes = 128 * 1024 * 1024 + 1; },
    (value) => { value.releases[0].assets[0].flavors[0].interface = '120000'; },
    (value) => { value.releases[0].assets[0].flavors[0].interface = 16001; },
    (value) => { value.releases[0].assets[0].flavors[0].flavor = 'classic'; },
    (value) => { value.releases[0].assets[0].evidence = 'none'; },
    (value) => { value.releases[0].assets[0].folders = []; },
    (value) => { value.releases[0].assets[0].sha256 = `sha256:${'ab'.repeat(32)}`; },
    (value) => { value.releases[0].assets[0].sha256 = `${'ab'.repeat(32)}\n`; },
    (value) => { value.releases[0].assets[0].folders = Array(49).fill('Addon'); },
  ]) {
    const value = project();
    mutate(value);
    assert.throws(() => publish(db, value), TypeError);
  }
  assert.equal((await get('/readyz')).status, 503);
  const value = project();
  value.repoUrl = 'https://github.com/example/addon-1';
  value.releases[0].tag = 'series/v1';
  value.releases[0].assets[0].name = "Compass's build.zip";
  value.releases[0].assets[0].url = `${value.repoUrl}/releases/download/series/v1/Compass's%20build.zip`;
  publish(db, value);
  const { projects: [projection] } = (await get('/v1/catalog')).body;
  assert.equal(projection.repoUrl, 'https://github.com/Example/Addon-1');
  assert.equal(projection.releases[0].assets[0].url,
    'https://github.com/Example/Addon-1/releases/download/series%2Fv1/Compass%27s%20build.zip');
});

test('a failed change write rolls back project and flavor-index mutations', async (t) => {
  const db = memoryWriter(t);
  const initial = project();
  const cursor = publish(db, initial);
  db.exec(`CREATE TEMP TRIGGER reject_change BEFORE INSERT ON changes BEGIN
    SELECT RAISE(ABORT, 'synthetic change write failure');
  END`);
  assert.throws(() => publish(db, { ...initial, policy: 'metadata-only' }), /synthetic change write failure/);
  const { get } = await start(t, db);
  assert.deepEqual((await get('/v1/catalog')).body, { projects: [initial], cursor });
  assert.deepEqual((await get('/v1/search?flavor=retail')).body.projects, [initial]);
  assert.deepEqual((await get(`/v1/changes?since=${cursor}`)).body, { changes: [], cursor, hasMore: false });
});

function largeProject(id, itemCount) {
  const value = project(id);
  const base = value.releases[0].assets[0];
  value.releases[0].assets = Array.from({ length: 8 }, (_, index) => {
    const name = `Compass-${index}.zip`;
    return { ...base, id: String(index + 1), name, url: `${value.repoUrl}/releases/download/v1/${name}`,
      folders: Array(itemCount).fill('字'.repeat(53)), dependencies: Array(itemCount).fill('文'.repeat(53)) };
  });
  return value;
}

test('write limits cap project bytes, full snapshot bytes and entry count without advancing on failure', async (t) => {
  const byBytes = memoryWriter(t);
  const startCursor = markReady(byBytes);
  assert.throws(() => publish(byBytes, largeProject('1', 30)), /project exceeds byte limit/);
  assert.equal(markReady(byBytes), startCursor);
  let cursor;
  let count = 0;
  for (; count < limits.projects; count += 1) {
    const value = largeProject(String(count + 1), 20);
    try { cursor = publish(byBytes, value); } catch (error) {
      assert.match(error.message, /snapshot exceeds capacity/);
      break;
    }
  }
  assert.ok(count > 0 && count < limits.projects);
  assert.equal(markReady(byBytes), cursor);
  const { get } = await start(t, byBytes);
  const snapshot = await get('/v1/catalog');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.projects.length, count);
  assert.ok(Buffer.byteLength(snapshot.text) <= limits.catalogBytes);
  assert.equal(snapshot.body.cursor, cursor);

  const byCount = memoryWriter(t);
  for (let id = 1; id <= limits.projects; id += 1) publish(byCount, project(String(id), { releases: [] }));
  const before = markReady(byCount);
  assert.throws(() => publish(byCount, project(String(limits.projects + 1))), /snapshot exceeds capacity/);
  assert.equal(markReady(byCount), before);
  assert.notEqual(publish(byCount, project('1', { title: 'Replacement' })), before);
});
