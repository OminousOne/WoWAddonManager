import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const limits = Object.freeze({
  projects: 1_000,
  catalogBytes: 8 * 1024 * 1024,
  projectBytes: 64 * 1024,
  history: 256,
  page: 50,
  queryBytes: 160,
});
const schemaVersion = 1;
const flavors = new Set(['retail', 'classic-progression', 'era', 'anniversary', 'forever', 'titan']);

export function isId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value);
}

export function isFlavor(value) {
  return flavors.has(value);
}

function interfaceFlavor(version) {
  const major = Math.floor(version / 10_000);
  const minor = Math.floor(version / 100) % 100;
  if (major >= 6) return 'retail';
  if (major === 1) return minor >= 60 ? 'forever' : 'era';
  if (major === 2) return 'anniversary';
  if (major === 3 && minor >= 80) return 'titan';
  return 'classic-progression';
}

export function normalizeQuery(value) {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

function invalid(field) {
  throw new TypeError(`Invalid catalog ${field}`);
}

function record(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field);
  return value;
}

function at(object, key, field = key) {
  const property = Object.getOwnPropertyDescriptor(object, key);
  if (!property || !Object.hasOwn(property, 'value')) invalid(field);
  return property.value;
}

function text(value, field, maxBytes, { empty = false, multiline = false } = {}) {
  if (typeof value !== 'string' || value.length > maxBytes || !value.isWellFormed() || (!empty && !value.trim()) ||
      Buffer.byteLength(value) > maxBytes || (multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(value)) {
    invalid(field);
  }
  return value;
}

function boundedArray(value, field, max) {
  if (!Array.isArray(value) || value.length > max) invalid(field);
  return value;
}

function array(value, field, max, map) {
  boundedArray(value, field, max);
  return Array.from({ length: value.length }, (_, index) => map(at(value, index, field)));
}

function id(value, field) {
  if (!isId(value)) invalid(field);
  return value;
}

function distinct(rows, key, field) {
  if (new Set(rows.map(key)).size !== rows.length) invalid(field);
  return rows;
}

function integer(value, field, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(field);
  return value;
}

function oneOf(value, field, choices) {
  if (!choices.includes(value)) invalid(field);
  return value;
}

function fileName(value, field, max) {
  const name = text(value, field, max);
  if (name === '.' || name === '..' || /[:/\\]/.test(name)) invalid(field);
  return name;
}

function githubPath(value, field) {
  const raw = text(value, field, 2_048);
  if (!raw.startsWith('https://github.com/') || /[\s\\?#]/u.test(raw)) invalid(field);
  let url;
  try { url = new URL(raw); } catch { invalid(field); }
  // URL's normalization must not hide dot segments or otherwise change the path.
  if (url.href !== raw) invalid(field);
  return url.pathname;
}

function encodeSegment(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function assetUrl(value, repoPath, tag, name) {
  const path = githubPath(value, 'asset url');
  const route = '/releases/download/';
  if (path.slice(0, repoPath.length).toLowerCase() !== repoPath.toLowerCase() || !path.startsWith(route, repoPath.length)) {
    invalid('asset url');
  }
  const suffix = path.slice(repoPath.length + route.length);
  const slash = suffix.lastIndexOf('/');
  if (slash < 1) invalid('asset url');
  let urlTag, urlName;
  try {
    urlTag = decodeURIComponent(suffix.slice(0, slash));
    urlName = decodeURIComponent(suffix.slice(slash + 1));
  } catch { invalid('asset url'); }
  if (urlTag !== tag || urlName !== name) invalid('asset url');
  const url = `https://github.com${repoPath}${route}${encodeSegment(tag)}/${encodeSegment(name)}`;
  if (url.length > 2_048) invalid('asset url');
  return url;
}

function projectAsset(input, repoPath, tag) {
  const value = record(input, 'asset');
  const name = fileName(at(value, 'name'), 'asset name', 240);
  if (!/\.zip$/i.test(name)) invalid('asset name');
  const sha256 = at(value, 'sha256');
  if (sha256 !== null && (typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]{64}$/i.test(sha256))) invalid('sha256');
  const evidence = oneOf(at(value, 'evidence'), 'evidence', ['packager', 'toc', 'none']);
  const flavors = distinct(array(at(value, 'flavors'), 'flavors', 24, (entry) => {
    const pair = record(entry, 'flavor entry');
    const flavor = at(pair, 'flavor');
    const version = integer(at(pair, 'interface'), 'interface', 10_000, 999_999);
    if (interfaceFlavor(version) !== flavor) invalid('flavor');
    return { flavor, interface: version };
  }), ({ flavor, interface: version }) => `${flavor}:${version}`, 'flavors');
  const folders = array(at(value, 'folders'), 'folders', 48, (name) => fileName(name, 'folder', 160));
  if (flavors.length && (evidence === 'none' || !folders.length)) invalid('flavors without evidence');
  return {
    id: id(at(value, 'id'), 'asset id'),
    name,
    url: assetUrl(at(value, 'url'), repoPath, tag, name),
    bytes: integer(at(value, 'bytes'), 'asset bytes', 1, 128 * 1024 * 1024),
    sha256: sha256 === null ? null : sha256.toLowerCase(),
    flavors,
    folders,
    dependencies: array(at(value, 'dependencies'), 'dependencies', 48, (name) => fileName(name, 'dependency', 160)),
    evidence,
  };
}

function projectRelease(input, repoPath, policy) {
  const value = record(input, 'release');
  const tag = text(at(value, 'tag'), 'tag', 240);
  if (/[\s~^:?*\[\\]/u.test(tag) || tag.includes('..') || tag.split('/').some((part) => !part || part.startsWith('.'))) invalid('tag');
  const publishedAt = text(at(value, 'publishedAt'), 'publishedAt', 24);
  const date = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(publishedAt);
  const time = Date.parse(publishedAt);
  if (!date || !Number.isFinite(time) || new Date(time).toISOString() !== `${date[1]}.${(date[2] ?? '').padEnd(3, '0')}Z`) {
    invalid('publishedAt');
  }
  const assets = boundedArray(at(value, 'assets'), 'assets', 24);
  return {
    id: id(at(value, 'id'), 'release id'),
    tag,
    publishedAt,
    channel: oneOf(at(value, 'channel'), 'channel', ['stable', 'prerelease']),
    assets: policy === 'metadata-only' ? [] : distinct(array(assets, 'assets', 24,
      (entry) => projectAsset(entry, repoPath, tag)), (asset) => asset.id, 'asset ids'),
  };
}

function projectRecord(input) {
  const value = record(input, 'project');
  const owner = text(at(value, 'owner'), 'owner', 39);
  const repo = text(at(value, 'repo'), 'repo', 100);
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner)) invalid('owner');
  if (!/^[A-Za-z0-9._-]+$/.test(repo) || repo === '.' || repo === '..' || /\.git$/i.test(repo)) invalid('repo');
  const repoPath = `/${owner}/${repo}`;
  const repoUrl = at(value, 'repoUrl');
  if (githubPath(repoUrl, 'repoUrl').toLowerCase() !== repoPath.toLowerCase()) invalid('repoUrl');
  const policy = oneOf(at(value, 'policy'), 'policy', ['approved', 'metadata-only']);
  const license = at(value, 'license');
  return {
    id: id(at(value, 'id'), 'project id'),
    owner,
    repo,
    title: text(at(value, 'title'), 'title', 240),
    description: text(at(value, 'description'), 'description', 2_048, { empty: true, multiline: true }),
    author: text(at(value, 'author'), 'author', 240),
    license: license === null ? null : text(license, 'license', 128),
    policy,
    repoUrl: `https://github.com${repoPath}`,
    releases: distinct(array(at(value, 'releases'), 'releases', 20,
      (entry) => projectRelease(entry, repoPath, policy)), (release) => release.id, 'release ids'),
  };
}

function open(path, readOnly) {
  if (typeof path !== 'string' || !path) throw new TypeError('A catalog database path is required');
  const db = new DatabaseSync(path, { readOnly, enableForeignKeyConstraints: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function transaction(db, begin, run) {
  db.exec(begin);
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function inReadSnapshot(db, run) {
  return transaction(db, 'BEGIN', run);
}

function readSchemaVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

export function openWriter(path) {
  const db = open(path, false);
  try {
    const { journal_mode: mode } = db.prepare('PRAGMA journal_mode').get();
    if (mode !== 'delete' && !(path === ':memory:' && mode === 'memory')) {
      throw new Error('Catalog database requires DELETE journal mode');
    }
    db.exec('PRAGMA synchronous = FULL');
    transaction(db, 'BEGIN IMMEDIATE', () => {
      const version = readSchemaVersion(db);
      if (version === 0) {
        if (db.prepare('SELECT 1 FROM sqlite_schema WHERE name NOT LIKE \'sqlite_%\' LIMIT 1').get()) {
          throw new Error('Catalog database must not contain other application state');
        }
        db.exec(`
          CREATE TABLE catalog_state (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            epoch TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
            ready INTEGER NOT NULL CHECK (ready IN (0, 1))
          ) STRICT;
          CREATE TABLE projects (
            id TEXT PRIMARY KEY,
            json TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            search_title TEXT NOT NULL,
            search_repo TEXT NOT NULL,
            search_text TEXT NOT NULL
          ) STRICT;
          CREATE TABLE project_flavors (
            flavor TEXT NOT NULL,
            id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            PRIMARY KEY (flavor, id)
          ) WITHOUT ROWID, STRICT;
          CREATE INDEX flavors_by_project ON project_flavors(id);
          CREATE TABLE changes (
            revision INTEGER PRIMARY KEY,
            id TEXT NOT NULL UNIQUE,
            type TEXT NOT NULL CHECK (type IN ('upsert', 'remove'))
          ) STRICT;
          PRAGMA user_version = ${schemaVersion};
        `);
        db.prepare('INSERT INTO catalog_state VALUES (1, ?, 0, 0)').run(randomUUID());
      } else if (version !== schemaVersion) {
        throw new Error('Unsupported catalog database schema');
      }
      readState(db);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openReader(path) {
  const db = open(path, true);
  try {
    db.exec('PRAGMA query_only = ON');
    if (readSchemaVersion(db) !== schemaVersion || db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') {
      throw new Error('Unsupported catalog database schema or journal mode');
    }
    readState(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function readState(db) {
  const row = db.prepare('SELECT epoch, revision, ready FROM catalog_state WHERE singleton = 1').get();
  if (!row) throw new Error('Missing catalog state');
  return row;
}

export function feedCursor({ epoch, revision }) {
  return Buffer.from(JSON.stringify([1, 'c', epoch, revision])).toString('base64url');
}

function recordChange(db, state, projectId, type) {
  const revision = integer(state.revision + 1, 'revision', 1);
  // Retain only the latest event for an ID. Older approved payloads must not
  // survive in the public feed after a downgrade or takedown.
  db.prepare(`INSERT INTO changes VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, type = excluded.type`).run(revision, projectId, type);
  db.prepare('DELETE FROM changes WHERE revision <= ?').run(revision - limits.history);
  db.prepare('UPDATE catalog_state SET revision = ?, ready = 1 WHERE singleton = 1').run(revision);
  return feedCursor({ epoch: state.epoch, revision });
}

export function publish(db, input) {
  const project = projectRecord(input);
  const json = JSON.stringify(project);
  const bytes = Buffer.byteLength(json);
  if (bytes > limits.projectBytes) throw new RangeError('Catalog project exceeds byte limit');
  return transaction(db, 'BEGIN IMMEDIATE', () => {
    const state = readState(db);
    if (db.prepare('SELECT json FROM projects WHERE id = ?').get(project.id)?.json === json) return feedCursor(state);
    const totals = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM projects WHERE id <> ?').get(project.id);
    // Allow one comma per project plus a fixed envelope for keys and cursor.
    if (totals.count + 1 > limits.projects || totals.bytes + bytes + totals.count + 256 > limits.catalogBytes) {
      throw new RangeError('Catalog snapshot exceeds capacity');
    }
    db.prepare(`INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET json = excluded.json, bytes = excluded.bytes,
        search_title = excluded.search_title, search_repo = excluded.search_repo, search_text = excluded.search_text`).run(
      project.id, json, bytes, normalizeQuery(project.title), normalizeQuery(project.repo),
      normalizeQuery([project.owner, project.author, project.description].join(' ')),
    );
    db.prepare('DELETE FROM project_flavors WHERE id = ?').run(project.id);
    const addFlavor = db.prepare('INSERT OR IGNORE INTO project_flavors VALUES (?, ?)');
    for (const release of project.releases) {
      for (const asset of release.assets) {
        for (const { flavor } of asset.flavors) addFlavor.run(flavor, project.id);
      }
    }
    return recordChange(db, state, project.id, 'upsert');
  });
}

export function remove(db, projectId) {
  id(projectId, 'project id');
  return transaction(db, 'BEGIN IMMEDIATE', () => {
    const state = readState(db);
    if (!db.prepare('DELETE FROM projects WHERE id = ?').run(projectId).changes) return feedCursor(state);
    return recordChange(db, state, projectId, 'remove');
  });
}

export function markReady(db) {
  return transaction(db, 'BEGIN IMMEDIATE', () => {
    db.prepare('UPDATE catalog_state SET ready = 1 WHERE singleton = 1').run();
    return feedCursor(readState(db));
  });
}

// Offline restore/replacement must call this before the database is served.
export function rotateEpoch(db) {
  return transaction(db, 'BEGIN IMMEDIATE', () => {
    db.exec('DELETE FROM changes');
    db.prepare('UPDATE catalog_state SET epoch = ?, revision = 0 WHERE singleton = 1').run(randomUUID());
    return feedCursor(readState(db));
  });
}

export function catalogProjects(db) {
  return db.prepare('SELECT json FROM projects ORDER BY id').all().map(({ json }) => JSON.parse(json));
}

export function changesAfter(db, revision, limit) {
  return db.prepare(`SELECT c.revision, c.id, c.type, p.json FROM changes c LEFT JOIN projects p ON p.id = c.id
    WHERE c.revision > ? ORDER BY c.revision LIMIT ?`).all(revision, limit);
}

export function searchRows(db, q, flavor, rank, projectId, limit) {
  return db.prepare(`WITH matches AS (
    SELECT p.id, CASE
      WHEN ?1 = '' OR p.search_title = ?1 OR p.search_repo = ?1 THEN 0
      WHEN instr(p.search_title, ?1) = 1 OR instr(p.search_repo, ?1) = 1 THEN 1
      WHEN instr(p.search_title, ?1) > 0 OR instr(p.search_repo, ?1) > 0 THEN 2
      WHEN instr(p.search_text, ?1) > 0 THEN 3 END AS rank
    FROM projects p WHERE ?2 IS NULL OR EXISTS (
      SELECT 1 FROM project_flavors f WHERE f.flavor = ?2 AND f.id = p.id
    )
  )
    SELECT m.id, m.rank, p.json FROM matches m JOIN projects p ON p.id = m.id
    WHERE m.rank > ?3 OR (m.rank = ?3 AND m.id > ?4)
    ORDER BY m.rank, m.id LIMIT ?5`).all({ '?1': q, '?2': flavor, '?3': rank, '?4': projectId, '?5': limit });
}
