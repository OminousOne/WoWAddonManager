import { createHash } from 'node:crypto';
import { mkdirSync, closeSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvedIndex, verifyReview } from './registry.mjs';
import { openWriter } from './store.mjs';
import { initWorker, runCycle } from './worker.mjs';

// A single stored, synthetic TOC: no executable addon code or live GitHub object.
const archive = Buffer.from("UEsDBBQAAAAAAAAAIQDMJLauLgAAAC4AAAAhAAAARml4dHVyZUNvbXBhc3MvRml4dHVyZUNvbXBhc3MudG9jIyMgSW50ZXJmYWNlOiAxNjAwMQojIyBUaXRsZTogRml4dHVyZSBDb21wYXNzClBLAQIUAxQAAAAAAAAAIQDMJLauLgAAAC4AAAAhAAAAAAAAAAAAAACkgQAAAABGaXh0dXJlQ29tcGFzcy9GaXh0dXJlQ29tcGFzcy50b2NQSwUGAAAAAAEAAQBPAAAAbQAAAAAA", "base64");
const sha256 = createHash('sha256').update(archive).digest('hex');
const repoUrl = 'https://github.com/LedgerCatalogFixture/Compass';
const identity = { id: 991001, html_url: repoUrl, full_name: 'LedgerCatalogFixture/Compass', private: false,
  fork: false, archived: false };
const review = { id: '991001', repoUrl, state: 'reviewed', policy: 'approved', directAuthorAssets: true,
  title: 'Fixture Compass', author: 'Fixture Team', license: 'MIT', provenance: 'Synthetic', distribution: 'Fixture-only',
  description: 'Synthetic metadata for local verification. Nothing is hosted.' };
const assetUrl = `${repoUrl}/releases/download/v2.1/FixtureCompass.zip`;
const release = { id: 991002, tag_name: 'v2.1', published_at: '2026-11-01T12:00:00Z', draft: false, prerelease: false,
  assets: [{ id: 991003, name: 'FixtureCompass.zip', size: archive.length, state: 'uploaded', digest: `sha256:${sha256}`,
    browser_download_url: assetUrl }] };
const response = (data, headers = {}) => ({ status: 200, headers, body: Buffer.from(JSON.stringify(data)) });

export function syntheticCatalog() {
  return {
    sha256, registry: approvedIndex([verifyReview(review, identity)]), now: Date.UTC(2026, 10, 1, 13),
    notifications({ path }) {
      if (path !== '/notifications?all=true&per_page=50&page=1') throw new Error('Unexpected fixture notification route');
      return response([{ id: '12345', repository: { id: 991001 }, updated_at: '2026-11-01T12:00:00Z',
        subject: { type: 'Release', title: 'Never include inbox data', url: 'https://private.invalid/release' } }],
      { etag: '"fixture"', 'x-poll-interval': '60' });
    },
    releases({ path }) {
      if (path === '/repos/LedgerCatalogFixture/Compass') return response(identity);
      if (path !== '/repos/LedgerCatalogFixture/Compass/releases?per_page=20&page=1') throw new Error('Unexpected fixture release route');
      return response([release], { etag: '"releases"' });
    },
    readAsset(asset, { limit }) {
      if (asset.url !== assetUrl || limit !== archive.length) throw new Error('Unexpected fixture asset');
      return Buffer.from(archive);
    },
  };
}

export async function seedFixture(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Never run against an existing database, even if supplied by mistake.
  closeSync(openSync(path, 'wx', 0o600));
  const db = openWriter(path);
  try {
    initWorker(db);
    const done = await runCycle(db, syntheticCatalog());
    if (done.refresh.status !== 'published') throw new Error('Fixture was not published');
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await seedFixture(process.env.LEDGER_CATALOG_DB ?? 'var/catalog.sqlite');
    console.log('Created a new synthetic catalogue database. No release asset is hosted.');
  } catch {
    console.error('Could not create a new fixture database; the helper refuses to overwrite an existing file');
    process.exitCode = 1;
  }
}
