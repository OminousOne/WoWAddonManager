import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApi } from '../src/api.mjs';
import { syntheticCatalog } from '../src/fixture.mjs';
import { openReader, openWriter } from '../src/store.mjs';
import { initWorker, runCycle } from '../src/worker.mjs';


function localGet(port, path) {
  return new Promise((resolve, reject) => {
    const request = get({ hostname: '127.0.0.1', port, path, agent: false }, res => {
      const chunks = [];
      res.on('data', bytes => chunks.push(bytes));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    request.on('error', reject);
  });
}

test('a synthetic notification reaches a separate read API only after approved TOC evidence', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-catalog-worker-'));
  const path = join(directory, 'fixture.sqlite');
  const writer = openWriter(path);
  const reader = openReader(path);
  const server = createApi(reader).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    reader.close(); writer.close(); rmSync(directory, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const port = server.address().port;
  assert.equal((await localGet(port, '/v1/catalog')).status, 503);
  initWorker(writer);
  const fixture = syntheticCatalog();
  let assetsRead = 0;
  const result = await runCycle(writer, { ...fixture, readAsset(...args) {
    assetsRead++;
    return fixture.readAsset(...args);
  } });
  assert.equal(result.notification.queued, 1);
  assert.equal(result.refresh.status, 'published');
  assert.equal(assetsRead, 1);
  const snap = await localGet(port, '/v1/catalog');
  assert.equal(snap.status, 200);
  assert.equal(snap.body.projects[0].releases[0].assets[0].sha256, fixture.sha256);
  assert.deepEqual(snap.body.projects[0].releases[0].assets[0].flavors, [{ flavor: 'forever', interface: 16001 }]);
  assert.doesNotMatch(JSON.stringify(snap), /Never include|private\.invalid|"provenance"|"distribution"/);
  assert.equal(writer.prepare('SELECT COUNT(*) n FROM notification_queue').get().n, 0);
  assert.deepEqual((await localGet(port, '/v1/search?flavor=era')).body.projects, []);
  assert.equal((await localGet(port, '/v1/search?q=compass&flavor=forever')).body.projects[0].id, '991001');
});

test('operator revocation applies without a working upstream and does not replay an old approval', async t => {
  const writer = openWriter(':memory:');
  t.after(() => writer.close());
  initWorker(writer);
  const fixture = syntheticCatalog();
  assert.equal((await runCycle(writer, fixture)).refresh.status, 'published');
  const original = writer.prepare('SELECT json FROM projects').get().json;
  assert.match(original, /releases\/download/);
  const project = fixture.registry.get('991001');
  const registry = new Map([[project.id, { ...project, policy: 'metadata-only' }]]);
  const unavailable = () => { throw new Error('Synthetic outage'); };
  const options = { ...fixture, now: fixture.now + 1, registry, notifications: unavailable, releases: unavailable };
  await runCycle(writer, options);
  const downgraded = JSON.parse(writer.prepare('SELECT json FROM projects').get().json);
  assert.equal(downgraded.policy, 'metadata-only');
  assert.deepEqual(downgraded.releases[0].assets, []);
  writer.prepare('INSERT INTO notification_queue VALUES (?,?,?)').run(project.id, fixture.now + 1, 2);
  await runCycle(writer, { ...options, now: fixture.now + 2, registry: new Map() });
  assert.equal(writer.prepare('SELECT count(*) n FROM projects').get().n, 0);
  assert.equal(writer.prepare('SELECT count(*) n FROM notification_queue').get().n, 0);
  assert.equal(writer.prepare('SELECT type FROM changes WHERE id=?').get(project.id).type, 'remove');
});
