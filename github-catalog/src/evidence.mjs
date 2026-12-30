import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import yauzl from 'yauzl';
import { parseRepositoryUrl, repositoryId } from './registry.mjs';

const maxArchive = 128 * 1024 ** 2;
const maxExpanded = 256 * 1024 ** 2;
const maxEntries = 8192;
const maxToc = 64 * 1024;
const maxManifest = 128 * 1024;
const maxReleases = 12;
const maxAssets = 24;
const maxFlavors = 24;
const maxFolders = 48;
const maxDependencies = 48;
const maxReads = 24;
const maxReadBytes = 256 * 1024 ** 2;
const decoder = new TextDecoder('utf-8', { fatal: true });
const invalid = () => { throw new Error('Unusable archive evidence'); };
const asciiOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const assetOrder = (a, b) => asciiOrder(a.name.toLowerCase(), b.name.toLowerCase()) || Number(a.id) - Number(b.id);
const restId = (id) => typeof id === 'number' && repositoryId(id);

// Portable subset: reject legacy non-ASCII paths, short-name aliases, Windows device/ADS
// paths, alternate ZIP names and source-checkout markers; never normalize them into a match.
function component(name) {
  return name.length > 0 && name.length <= 128 && /^[\x20-\x7e]+$/.test(name) &&
    !/[<>:"/\\|?*~%]|^[ ]|[ .]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)$/i.test(name.split('.')[0].trimEnd());
}

function tagName(tag) {
  return typeof tag === 'string' && Buffer.byteLength(tag) <= 200 && tag.length > 0 &&
    !/[\s\x00-\x1f\x7f~^:?*\[\\%#]|\.\.|@\{|\.$/u.test(tag) && tag !== '@' &&
    tag.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

function pathSegment(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function authorUrl(value, project, tag, name) {
  if (typeof value !== 'string' || value.length > 2048 || /[^\x21-\x7e]|[\\?#]/.test(value)) return null;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(value);
  if (!match || match[1].toLowerCase() !== project.owner.toLowerCase() ||
      match[2].toLowerCase() !== project.repo.toLowerCase()) return null;
  try {
    if (decodeURIComponent(match[3]) !== tag || decodeURIComponent(match[4]) !== name) return null;
    return `https://github.com/${project.owner}/${project.repo}/releases/download/${pathSegment(tag)}/${pathSegment(name)}`;
  } catch {
    return null;
  }
}

function normalizeAsset(project, tag, raw) {
  const id = restId(raw?.id);
  const { name, size, state, digest } = raw ?? {};
  if (!id || typeof name !== 'string' || !component(name) || state !== 'uploaded' ||
      !Number.isSafeInteger(size) || size <= 0) return null;
  const url = authorUrl(raw.browser_download_url, project, tag, name);
  if (!url) return null;
  const manifest = name === 'release.json';
  if (manifest ? size > maxManifest : size > maxArchive || !/\.zip$/i.test(name) ||
      /(?:^|[._ -])(?:source(?:s|[._ -]?code)?|no[._ -]?lib)(?=[._ -]|$)/i.test(name)) return null;
  if (digest != null && (typeof digest !== 'string' || !/^sha256:[a-fA-F0-9]{64}$/.test(digest) || digest.length !== 71)) return null;
  return { id, name, url, bytes: size, sha256: digest == null ? null : digest.slice(7).toLowerCase() };
}

function isoDate(value) {
  if (typeof value !== 'string') return null;
  const date = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!date || date[0] !== value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === `${date[1]}.${(date[2] ?? '').padEnd(3, '0')}Z` ? ms : null;
}

function unique(rows, ...keys) {
  const counts = keys.map(() => new Map());
  for (const row of rows) keys.forEach((key, i) => counts[i].set(key(row), 1 + (counts[i].get(key(row)) ?? 0)));
  return rows.filter((row) => keys.every((key, i) => counts[i].get(key(row)) === 1));
}

async function checkedBytes(readAsset, asset) {
  const bytes = await readAsset({ ...asset }, { limit: asset.bytes });
  if (!Buffer.isBuffer(bytes) || bytes.length !== asset.bytes) invalid();
  if (asset.sha256 && createHash('sha256').update(bytes).digest('hex') !== asset.sha256) invalid();
  return bytes;
}

// Official BigWigs fields and flavor strings (pinned release.sh:207-218,3300-3328):
// https://github.com/BigWigsMods/packager/blob/e45e037683fa92761a836be9f35833248e813c16/release.sh#L3300-L3328
const packagerFlavorNames = {
  retail: 'mainline', era: 'classic', anniversary: 'bcc', forever: 'forever', titan: 'titan',
};
const progressionNames = { 3: 'wrath', 4: 'cata', 5: 'mists' };

function interfaceFlavor(value) {
  if (!Number.isInteger(value)) return null;
  const track = Math.floor(value / 1000);
  if (track === 11) return 'era';
  if (track === 16) return 'forever';
  if (track === 20) return 'anniversary';
  if (track === 30 || track === 40 || track === 50) return 'classic-progression';
  if (value >= 38000 && value <= 38099) return 'titan';
  if (value >= 60000 && value < 130000) return 'retail';
  return null;
}

function manifestRows(bytes) {
  // Legacy/shorthand manifests do not provide evidence. Actual TOCs can still do so.
  let doc;
  try { doc = JSON.parse(decoder.decode(bytes)); } catch { return new Map(); }
  if (!Array.isArray(doc?.releases) || doc.releases.length > 100) return new Map();
  const rows = doc.releases.flatMap((row) => {
    if (typeof row?.filename !== 'string' || !component(row.filename) || !/\.zip$/i.test(row.filename) ||
        typeof row.name !== 'string' || !row.name.trim() || typeof row.version !== 'string' || !row.version.trim() ||
        typeof row.nolib !== 'boolean' || !Array.isArray(row.metadata) || !row.metadata.length || row.metadata.length > 64) return [];
    const versions = new Set();
    for (const meta of row.metadata) {
      const v = meta?.interface;
      const flavor = interfaceFlavor(v);
      if (!flavor) return [];
      const expected = flavor === 'classic-progression' ? progressionNames[Math.floor(v / 10000)] : packagerFlavorNames[flavor];
      if (meta.flavor !== expected) return [];
      versions.add(v);
    }
    return [{ name: row.filename, nolib: row.nolib, versions }];
  });
  return new Map(unique(rows, (row) => row.name).map((row) => [row.name, row]));
}

// This is an inspection index, not an extractor. Support ordinary single-disk ZIP32,
// stored/deflate, optional 32-bit data descriptors and harmless timestamp/UID extras.
function zipTrailer(bytes) {
  const end = bytes.length - 22;
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50 || bytes.readUInt32LE(end + 4) !== 0 ||
      bytes.readUInt16LE(end + 20) !== 0) invalid();
  const count = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12);
  const central = bytes.readUInt32LE(end + 16);
  if (!count || count > maxEntries || count !== bytes.readUInt16LE(end + 8) || central + centralSize !== end) invalid();
  return { count, central, centralSize };
}

function zipExtras(raw) {
  // In particular, reject Unicode path overrides, hardlink/symlink extras and ZIP64.
  const seen = new Set();
  for (let p = 0; p < raw.length;) {
    if (p + 4 > raw.length) invalid();
    const id = raw.readUInt16LE(p);
    if (seen.has(id) || ![0x5455, 0x7875, 0x000a].includes(id)) invalid();
    seen.add(id);
    p += 4 + raw.readUInt16LE(p + 2);
    if (p > raw.length) invalid();
  }
}

async function localSpan(zip, bytes, entry, central) {
  const start = entry.relativeOffsetOfLocalHeader;
  if (start + 30 > central) invalid();
  const local = await zip.readLocalFileHeaderPromise(entry);
  const flags = entry.generalPurposeBitFlag;
  if (!local.fileName.equals(entry.fileNameRaw) || flags !== local.generalPurposeBitFlag ||
      entry.compressionMethod !== local.compressionMethod) invalid();
  zipExtras(local.extraField);
  let end = local.fileDataStart + entry.compressedSize;
  if (end > central) invalid();
  const agrees = (crc, compressed, expanded) => crc === entry.crc32 && compressed === entry.compressedSize && expanded === entry.uncompressedSize;
  if (flags & 8) {
    if ((local.crc32 || local.compressedSize || local.uncompressedSize) &&
        !agrees(local.crc32, local.compressedSize, local.uncompressedSize)) invalid();
    const hasSignature = end + 16 <= central && bytes.readUInt32LE(end) === 0x08074b50;
    if (hasSignature) end += 4;
    if (end + 12 > central || !agrees(bytes.readUInt32LE(end), bytes.readUInt32LE(end + 4), bytes.readUInt32LE(end + 8))) invalid();
    end += 12;
  } else if (!agrees(local.crc32, local.compressedSize, local.uncompressedSize)) invalid();
  return [start, end];
}

const node = (name) => ({ name, entry: null, children: new Map() });
function addPath(root, entry) {
  const name = entry.fileNameRaw.toString('latin1');
  const directory = name.endsWith('/');
  const parts = (directory ? name.slice(0, -1) : name).split('/');
  const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
  const dos = entry.externalFileAttributes & 0xffff;
  if (name.length > 512 || parts.length > 16 || (dos & (0x08 | 0x400)) ||
      (directory ? (mode !== 0 && mode !== 0o040000) || entry.compressionMethod !== 0 || entry.uncompressedSize !== 0
        : (mode !== 0 && mode !== 0o100000) || (dos & 0x10))) invalid();
  let parent = root;
  for (const [i, part] of parts.entries()) {
    const key = part.toLowerCase();
    if (!component(part) || /^\.(?:git(?:hub|lab|ignore|attributes|modules)?|svn|hg|pkgmeta)(?:$|[.-])/.test(key)) invalid();
    let child = parent.children.get(key);
    if (!child) parent.children.set(key, child = node(part));
    if (child.name !== part || child.entry) invalid();
    if (i === parts.length - 1) {
      if (directory) {
        if (child.explicit) invalid();
        child.explicit = true;
      } else {
        if (child.explicit || child.children.size) invalid();
        child.entry = entry;
      }
    }
    parent = child;
  }
}

async function zipTree(zip, bytes, trailer) {
  if (zip.entryCount !== trailer.count) invalid();
  const root = node('');
  const spans = [];
  let expanded = 0;
  let indexed = 0;
  for await (const entry of zip.eachEntry()) {
    if (indexed + 46 > trailer.centralSize || bytes.readUInt16LE(trailer.central + indexed + 34) !== 0) invalid();
    expanded += entry.uncompressedSize;
    indexed += 46 + entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength;
    if (indexed > trailer.centralSize || expanded > maxExpanded || (entry.generalPurposeBitFlag & ~0x80e) ||
        (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)) invalid();
    zipExtras(entry.extraFieldRaw);
    addPath(root, entry);
    spans.push(await localSpan(zip, bytes, entry, trailer.central));
  }
  let next = 0;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (start !== next) invalid(); // No hidden local entries, prefix, padding or overlapping records.
    next = end;
  }
  if (indexed !== trailer.centralSize || next !== trailer.central) invalid();
  return root;
}

const suffixes = ['Standard', 'Mainline', 'Vanilla', 'Classic', 'BCC', 'TBC', 'Forever', 'Camelot',
  'Titan', 'Wrath', 'WotLKC', 'Cata', 'Mists'];
function tocNames(folder, choices) {
  const base = folder.name.toLowerCase();
  return [...choices.flatMap((suffix) => (suffix === 'BCC' ? ['-'] : ['-', '_'])
    .map((join) => `${base}${join}${suffix.toLowerCase()}.toc`)), `${base}.toc`];
}

function tocOrder(v) {
  switch (interfaceFlavor(v)) {
    case 'retail': return v >= 120105 ? ['Standard', 'Mainline'] : ['Mainline'];
    case 'era': return ['Vanilla', 'Classic'];
    case 'anniversary': return v >= 20501 && v <= 20504 ? ['BCC', 'TBC', 'Classic'] : ['TBC', 'Classic'];
    case 'forever': return ['Forever', 'Camelot', 'Mainline'];
    case 'titan': return ['Titan', 'Wrath', 'Classic'];
    case 'classic-progression': return ({ 3: ['Wrath', 'WotLKC', 'Classic'], 4: ['Cata', 'Classic'],
      5: ['Mists', 'Classic'] })[Math.floor(v / 10000)];
  }
}

function addonFolders(root) {
  // No loose files or unrelated directories at the install boundary; unwrap at most once.
  let folders = [...root.children.values()];
  const addon = (folder) => !folder.entry && tocNames(folder, suffixes).some((name) => folder.children.get(name)?.entry);
  if (folders.length === 1 && !folders[0].entry) {
    const inner = [...folders[0].children.values()];
    if (!addon(folders[0])) folders = inner;
    else if (inner.some(addon)) invalid(); // A wrapper and its child both look like the install root.
  }
  if (!folders.length || folders.length > maxFolders || !folders.every(addon)) invalid();
  return folders.sort((a, b) => asciiOrder(a.name.toLowerCase(), b.name.toLowerCase()));
}

async function readToc(zip, entry) {
  if (entry.uncompressedSize > maxToc) invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of await zip.openReadStreamPromise(entry)) {
    size += chunk.length;
    if (size > maxToc) invalid();
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (size !== entry.uncompressedSize || crc32(bytes) !== entry.crc32) invalid();
  const versions = new Set();
  const deps = new Set();
  let seen = false;
  const text = decoder.decode(bytes);
  if (text.includes('\0')) invalid();
  for (const line of text.split(/\r\n|\n|\r/)) {
    const match = /^##[ \t]*(Interface|Dependencies|RequiredDeps|RequiredDependencies|Depends)[ \t]*:[ \t]*(.*)$/i.exec(line);
    if (!match) continue;
    if (match[1].toLowerCase() === 'interface') {
      if (seen) return { versions: new Set(), deps };
      seen = true;
      const values = match[2].split(',').map((v) => v.trim());
      if (values.length <= 32 && values.every((v) => /^[1-9][0-9]{4,5}$/.test(v))) {
        for (const value of values.map(Number)) if (interfaceFlavor(value)) versions.add(value);
      }
    } else {
      for (const name of match[2].split(/[\s,]+/)) {
        if (name && !component(name)) invalid();
        if (name) deps.add(name);
      }
      if (deps.size > maxDependencies) invalid();
    }
  }
  return { versions, deps };
}

async function inspectZip(bytes, manifest) {
  const trailer = zipTrailer(bytes);
  const zip = await yauzl.fromBufferPromise(bytes, { autoClose: false, decodeStrings: false, validateEntrySizes: true });
  try {
    const folders = addonFolders(await zipTree(zip, bytes, trailer));
    const versions = new Set();
    const byFolder = [];
    let tocCount = 0;
    for (const folder of folders) {
      const files = new Map();
      byFolder.push(files);
      for (const name of tocNames(folder, suffixes)) {
        const entry = folder.children.get(name)?.entry;
        if (!entry) continue;
        if (++tocCount > 128) invalid();
        const toc = await readToc(zip, entry);
        files.set(name, toc);
        for (const version of toc.versions) versions.add(version);
      }
    }
    if (versions.size > 128) invalid();
    const dependencies = new Map();
    const flavors = [];
    for (const v of [...versions].sort((a, b) => a - b)) {
      if (manifest && !manifest.versions.has(v)) continue;
      const selected = folders.map((folder, i) => {
        const files = byFolder[i];
        return tocNames(folder, tocOrder(v)).map((name) => files.get(name)).find(Boolean);
      });
      if (!selected.every((toc) => toc?.versions.has(v))) continue;
      flavors.push({ flavor: interfaceFlavor(v), interface: v });
      for (const toc of selected) for (const name of toc.deps) {
        const key = name.toLowerCase();
        if (!dependencies.has(key)) dependencies.set(key, name);
      }
      if (flavors.length > maxFlavors || dependencies.size > maxDependencies) invalid();
    }
    return {
      flavors,
      folders: folders.map((folder) => folder.name),
      dependencies: [...dependencies].sort(([a], [b]) => asciiOrder(a, b)).map(([, name]) => name),
      evidence: flavors.length ? (manifest ? 'packager' : 'toc') : 'none',
    };
  } finally {
    zip.close();
  }
}

// The optional reader is the caller's synthetic adapter, not production transport.
// With no reader, emit safe author-link metadata only. With one, discard failed reads
// and unsafe archives while retaining the release's non-installable metadata.
// Don't claim flavor support without an actual loadable TOC in
// each folder. A matching Packager row narrows that evidence rather than replacing it.
export async function evaluateReleases(project, rawReleases, readAsset) {
  if (typeof project?.owner !== 'string' || typeof project?.repo !== 'string' || !repositoryId(project.repoId) ||
      !Array.isArray(rawReleases) || (readAsset !== undefined && typeof readAsset !== 'function')) return [];
  const path = parseRepositoryUrl(`https://github.com/${project.owner}/${project.repo}`);
  if (!path || path.owner !== project.owner || path.repo !== project.repo) return [];
  const candidates = [];
  for (const raw of rawReleases) {
    const id = restId(raw?.id);
    const time = isoDate(raw?.published_at);
    if (!id || time === null || raw.draft !== false || typeof raw.prerelease !== 'boolean' ||
        !tagName(raw.tag_name) || !Array.isArray(raw.assets) || raw.assets.length > 100) continue;
    const assets = unique(raw.assets.map((asset) => normalizeAsset(project, raw.tag_name, asset)).filter(Boolean),
      (asset) => asset.id, (asset) => asset.name.toLowerCase()).sort(assetOrder);
    candidates.push({ id, tag: raw.tag_name, publishedAt: raw.published_at, time,
      channel: raw.prerelease ? 'prerelease' : 'stable', assets });
  }
  candidates.sort((a, b) => b.time - a.time || Number(b.id) - Number(a.id));
  let remainingReads = maxReads;
  let remainingBytes = maxReadBytes;
  function reserve(asset) {
    if (!remainingReads || asset.bytes > remainingBytes) return false;
    // Failed and successful reads both consume the advertised cost; no retries here.
    remainingReads--;
    remainingBytes -= asset.bytes;
    return true;
  }
  const releases = [];
  for (const { time, assets, ...release } of unique(candidates, (row) => row.id, (row) => row.tag)) {
    let archives = assets.filter((asset) => asset.name !== 'release.json');
    const sidecar = assets.find((asset) => asset.name === 'release.json');
    let rows = new Map();
    let canInspect = Boolean(readAsset);
    if (archives.length && sidecar && canInspect) {
      canInspect = reserve(sidecar);
      if (canInspect) {
        try { rows = manifestRows(await checkedBytes(readAsset, sidecar)); } catch { archives = []; }
      }
    }
    const inspected = [];
    for (const asset of archives) {
      const row = rows.get(asset.name);
      if (row?.nolib) continue;
      if (canInspect && reserve(asset)) {
        try {
          const evidence = await inspectZip(await checkedBytes(readAsset, asset), row);
          inspected.push({ ...asset, ...evidence });
        } catch { /* Invalid or unavailable data cannot establish an install target. */ }
      } else {
        inspected.push({ ...asset, flavors: [], folders: [], dependencies: [], evidence: 'none' });
      }
      if (inspected.length >= maxAssets) break;
    }
    releases.push({ ...release, assets: inspected });
    if (releases.length >= maxReleases) break;
  }
  return releases;
}
