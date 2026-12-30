import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { evaluateReleases } from '../src/evidence.mjs';

const project = { repoId: '45', owner: 'Owner', repo: 'AddOn' };
const baseUrl = 'https://github.com/Owner/AddOn/releases/download';
const maxZip = 128 * 1024 ** 2;
const zipName = 'Example+1.zip';
const digest = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

// Small, in-memory ZIP fixtures can deliberately disagree between local and central records.
function zip(items) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const spec of items) {
    const [filename, contents = '', opts = {}] = spec;
    const name = Buffer.from(filename);
    const localName = Buffer.from(opts.localName ?? filename);
    const data = Buffer.from(contents);
    const compressed = opts.deflate ? deflateRawSync(data) : data;
    const extra = opts.extra ?? Buffer.alloc(0);
    const flags = opts.flags ?? (opts.descriptor ? 8 : 0);
    const sum = opts.crc ?? crc32(data);
    const expanded = opts.expanded ?? data.length;
    const method = opts.deflate ? 8 : 0;
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(opts.localFlags ?? flags, 6);
    l.writeUInt16LE(method, 8);
    if (!opts.descriptor) {
      l.writeUInt32LE(sum, 14);
      l.writeUInt32LE(compressed.length, 18);
      l.writeUInt32LE(expanded, 22);
    }
    l.writeUInt16LE(localName.length, 26);
    l.writeUInt16LE(extra.length, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(0x314, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(sum, 16);
    c.writeUInt32LE(compressed.length, 20);
    c.writeUInt32LE(expanded, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt16LE(extra.length, 30);
    c.writeUInt32LE(opts.attributes ?? (filename.endsWith('/') ? 0x41ed0010 : 0x81a40000), 38);
    c.writeUInt32LE(offset, 42);
    const descriptor = Buffer.alloc(opts.descriptor ? 16 : 0);
    if (opts.descriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(sum, 4);
      descriptor.writeUInt32LE(opts.badDescriptor ? compressed.length + 1 : compressed.length, 8);
      descriptor.writeUInt32LE(expanded, 12);
    }
    local.push(l, localName, extra, compressed, descriptor);
    central.push(c, name, extra);
    offset += l.length + localName.length + extra.length + compressed.length + descriptor.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(central.reduce((size, b) => size + b.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const toc = (versions, extra = '') => `\uFEFF## Interface: ${versions}\r\n${extra}\r\nSome.lua\r\n`;
const validZip = zip([['Example/', ''], ['Example/Example.toc', toc(120105), { deflate: true, descriptor: true }],
  ['Example/Some.lua', 'error("Never execute this")']]);
const asset = (overrides = {}, tag = 'v1') => ({
  id: 10, name: zipName, state: 'uploaded', size: validZip.length, digest: digest(validZip),
  browser_download_url: `${baseUrl}/${encodeURIComponent(tag)}/${encodeURIComponent(zipName)}`, ...overrides,
});
const release = (overrides = {}) => ({
  id: 100, tag_name: 'v1', published_at: '2025-12-31T10:00:00Z', draft: false, prerelease: false,
  zipball_url: 'https://api.github.com/repos/Owner/AddOn/zipball/v1', assets: [asset()], ...overrides,
});
const check = (bytes, names = [zipName]) => async ({ name, bytes: advertised }, { limit }) => {
  assert.ok(names.includes(name));
  assert.equal(limit, advertised);
  return bytes;
};
const evidence = async (bytes, tag = 'v1') => (await evaluateReleases(project, [release({ tag_name: tag,
  assets: [asset({ size: bytes.length, digest: digest(bytes) }, tag)],
})], check(bytes)))[0]?.assets[0];

function manifest(rows) {
  const bytes = Buffer.from(JSON.stringify({ releases: rows }));
  return [asset({ name: 'release.json', id: 9,
    browser_download_url: `${baseUrl}/v1/release.json`, size: bytes.length, digest: digest(bytes) }), bytes];
}
const packagerRow = (filename, metadata, nolib = false) => ({ name: 'Example', version: 'v1', filename, nolib, metadata });
const withManifest = async (bytes, rows) => {
  const [sidecar, sidecarBytes] = manifest(rows);
  const archives = [asset({ size: bytes.length, digest: digest(bytes) }), sidecar];
  return (await evaluateReleases(project, [release({ assets: archives })], async ({ name, bytes: advertised }, { limit }) => {
    assert.equal(limit, advertised);
    return name === 'release.json' ? sidecarBytes : bytes;
  }))[0]?.assets[0];
};

const unavailableRelease = [{ id: '100', tag: 'v1', publishedAt: '2025-12-31T10:00:00Z', channel: 'stable', assets: [] }];

test('release metadata alone returns an author link but does not infer a flavor', async () => {
  assert.deepEqual(await evaluateReleases(project, [release()]), [{
    id: '100', tag: 'v1', publishedAt: '2025-12-31T10:00:00Z', channel: 'stable', assets: [{
      id: '10', name: zipName, url: `${baseUrl}/v1/${encodeURIComponent(zipName)}`, bytes: validZip.length,
      sha256: digest(validZip).slice(7), flavors: [], folders: [], dependencies: [], evidence: 'none',
    }],
  }]);
  const result = await evidence(validZip, 'build/v1+test');
  assert.deepEqual(result.flavors, [{ flavor: 'retail', interface: 120105 }]);
  assert.equal(result.evidence, 'toc');
  assert.deepEqual(result.folders, ['Example']);
  assert.equal(result.url, `${baseUrl}/build%2Fv1%2Btest/Example%2B1.zip`);
  const [rawPlus] = await evaluateReleases(project, [release({ tag_name: 'build/v1+test',
    assets: [asset({ browser_download_url: `${baseUrl}/build%2fv1+test/Example+1.zip` })],
  })]);
  assert.equal(rawPlus.assets[0].url, result.url);
});

test('release validation excludes drafts, malformed IDs and missing/invalid publishing metadata', async () => {
  for (const patch of [{ draft: true }, { prerelease: 'false' }, { draft: null }, { id: '100' }, { id: 0 },
    { id: Number.MAX_SAFE_INTEGER + 1 }, { published_at: null }, { published_at: '2025-02-29T10:00:00Z' },
    { tag_name: '..' }, { tag_name: 'v1\n' }, { tag_name: 'v1%2Fv2' }, { tag_name: 'v1\\abc' }, { assets: null }]) {
    assert.deepEqual(await evaluateReleases(project, [release(patch)]), [], JSON.stringify(patch));
  }
  assert.deepEqual(await evaluateReleases({ ...project, repoId: '045' }, [release()]), []);
  assert.deepEqual(await evaluateReleases({ ...project, owner: 'Elsewhere' }, [release()]), unavailableRelease);
  assert.deepEqual(await evaluateReleases(project, [release(), release()]), []);
  assert.equal((await evaluateReleases(project, [release({ prerelease: true })]))[0].channel, 'prerelease');
});

test('newest twelve releases deterministically sort by UTC timestamp and then numeric ID', async () => {
  const sample = Array.from({ length: 15 }, (_, i) => {
    const tag = `v${i}`;
    return release({ id: 100 + i, tag_name: tag, assets: [asset({ id: 10 + i }, tag)] });
  });
  sample[0].published_at = '2025-12-31T10:00:00.001Z';
  sample[14].published_at = '2025-12-30T10:00:00Z';
  sample[13].prerelease = true;
  const releases = await evaluateReleases(project, sample);
  assert.equal(releases.length, 12);
  assert.deepEqual(releases.map((r) => r.tag), ['v0', ...Array.from({ length: 11 }, (_, i) => `v${13 - i}`)]);
  assert.deepEqual(releases, await evaluateReleases(project, sample.reverse()));
  assert.equal(releases[1].channel, 'prerelease');
});

test('asset IDs, upload state, size, optional digest and exact author asset URLs fail closed', async () => {
  const file = encodeURIComponent(zipName);
  const untrusted = [
    `http://github.com/Owner/AddOn/releases/download/v1/${file}`,
    `https://github.com:443/Owner/AddOn/releases/download/v1/${file}`,
    `https://github.com@else.test/Owner/AddOn/releases/download/v1/${file}`,
    `https://github.com.evil.example/Owner/AddOn/releases/download/v1/${file}`,
    `https://else.test@github.com/Owner/AddOn/releases/download/v1/${file}`,
    `https://codeload.github.com/Owner/AddOn/zip/v1`,
    `https://github.com/Owner/AddOn/archive/refs/tags/${file}`,
    `https://api.github.com/repos/Owner/AddOn/zipball/${file}`,
    `https://github.com/Owner/Other/releases/download/v1/${file}`,
    `https://github.com/Owner/AddOn/releases/download/v2/${file}`,
    `${baseUrl}/v1/${file}?q=1`, `${baseUrl}/v1/${file}#`, `${baseUrl}/v1/${file}/`,
    `${baseUrl}/v1/a%2F${file}`, `${baseUrl}/v1/${file.replace('%2B', '%252B')}`,
    `${baseUrl}/v1/../${file}`, `${baseUrl}/v1/%`, `${baseUrl}/v1\\${file}`, `${baseUrl}/v1/${file}\n`,
  ];
  for (const url of untrusted) {
    assert.deepEqual(await evaluateReleases(project, [release({ assets: [asset({ browser_download_url: url })] })]), unavailableRelease, url);
  }
  for (const patch of [{ id: '10' }, { id: -10 }, { size: 0 }, { size: '10' }, { size: 11.2 }, { size: maxZip + 1 },
    { state: 'new' }, { digest: 'md5:a' }, { digest: `${digest(validZip)}\n` }, { digest: 'sha256:zz' }]) {
    assert.deepEqual(await evaluateReleases(project, [release({ assets: [asset(patch)] })]), unavailableRelease, JSON.stringify(patch));
  }
  for (const name of ['Example-Source.zip', 'Example-Source.Code.zip', 'Example-nolib.zip', 'release.json', 'Example.tar.gz']) {
    const row = asset({ name, browser_download_url: `${baseUrl}/v1/${name}` });
    assert.deepEqual(await evaluateReleases(project, [release({ assets: [row] })]), unavailableRelease, name);
  }
  assert.deepEqual(await evaluateReleases(project, [release({ assets: [] })]), unavailableRelease);
  assert.deepEqual(await evaluateReleases(project, [release({ assets: [asset(), asset()] })]), unavailableRelease);
  const [noDigest] = await evaluateReleases(project, [release({ assets: [asset({ size: maxZip, digest: null })] })]);
  assert.equal(noDigest.assets[0].sha256, null);
  assert.equal(noDigest.assets[0].bytes, maxZip);
});

test('a reader failure or bytes with the wrong size or digest do not return an asset', async () => {
  const corrupt = Buffer.from(validZip);
  corrupt[0] ^= 1;
  for (const read of [async () => { throw new Error('unavailable'); }, async () => null,
    check(validZip.subarray(1)), check(corrupt)]) {
    assert.deepEqual(await evaluateReleases(project, [release()], read), unavailableRelease);
  }
  const [sidecar] = manifest([packagerRow(zipName, [{ flavor: 'mainline', interface: 120105 }])]);
  assert.deepEqual(await evaluateReleases(project, [release({ assets: [asset(), sidecar] })], async () => validZip), unavailableRelease);
});

test('inspection call budget includes sidecars and keeps the remaining author links unclassified', async () => {
  const [sidecar, sidecarBytes] = manifest([]);
  const many = Array.from({ length: 24 }, (_, i) => {
    const name = `Variant${String(i).padStart(2, '0')}.zip`;
    return asset({ id: 100 + i, name, browser_download_url: `${baseUrl}/v1/${name}` });
  });
  const older = release({ id: 99, published_at: '2025-12-30T10:00:00Z', tag_name: 'old', assets: [asset({ id: 90 }, 'old')] });
  let reads = 0;
  const [newest, past] = await evaluateReleases(project, [older, release({ assets: [sidecar, ...many] })], async ({ name }) => {
    reads++;
    return name === sidecar.name ? sidecarBytes : validZip;
  });
  assert.equal(reads, 24);
  assert.equal(newest.assets.length, 24);
  assert.equal(newest.assets.filter((item) => item.evidence === 'toc').length, 23);
  assert.deepEqual(newest.assets[23].flavors, []);
  assert.equal(newest.assets[23].evidence, 'none');
  assert.equal(past.assets[0].evidence, 'none');
});

test('advertised bytes reserve the cumulative budget even if a read fails', async () => {
  const big = (name, id) => asset({ name, id, size: maxZip, browser_download_url: `${baseUrl}/v1/${name}` });
  const calls = [];
  const [row] = await evaluateReleases(project, [release({ assets: [big('A.zip', 11), big('B.zip', 12), asset()] })],
    async ({ name }, { limit }) => {
      calls.push([name, limit]);
      throw new Error('fixture is unavailable; do not allocate a big buffer');
    });
  assert.deepEqual(calls, [['A.zip', maxZip], ['B.zip', maxZip]]);
  assert.equal(row.assets.length, 1);
  assert.equal(row.assets[0].name, zipName);
  assert.equal(row.assets[0].evidence, 'none');
  assert.deepEqual(row.assets[0].folders, []);
});

test('pinned BigWigs manifest corroborates exact filename/interface without overriding archive evidence', async () => {
  const bytes = zip([['Example/Example.toc', toc('120105, 16001')]]);
  const mainline = { flavor: 'mainline', interface: 120105 };
  const forever = { flavor: 'forever', interface: 16001 };
  const item = await withManifest(bytes, [packagerRow(zipName, [forever, mainline])]);
  assert.equal(item.evidence, 'packager');
  assert.deepEqual(item.folders, ['Example']);
  assert.deepEqual(item.flavors, [forever, { flavor: 'retail', interface: 120105 }]);
  assert.deepEqual((await withManifest(bytes, [packagerRow(zipName, [forever])])).flavors, [forever]);
  assert.equal((await withManifest(bytes, [packagerRow('Other.zip', [forever])])).evidence, 'toc');
  assert.equal((await withManifest(bytes, [{ filename: zipName, metadata: [forever] }])).evidence, 'toc');
  assert.equal((await withManifest(bytes, [packagerRow(zipName, [{ flavor: 'forever', interface: '16001' }])])).evidence, 'toc');
  assert.equal((await withManifest(bytes, [packagerRow(zipName, [{ flavor: 'classic', interface: 16001 }])])).evidence, 'toc');
  assert.equal((await withManifest(bytes, [packagerRow(zipName, [{ flavor: 'mainline', interface: 120106 }])])).evidence, 'none');
  assert.equal(await withManifest(bytes, [packagerRow(zipName, [mainline], true)]), undefined);
  assert.equal(await withManifest(zip([['Example/Source.lua', '']]), [packagerRow(zipName, [mainline])]), undefined);
});

test('first actual TOC selected for each track wins; Forever is not Era or Retail', async () => {
  const bytes = zip([
    ['Release/Example/Example-Standard.toc', toc(120105, '## Dependencies: Standalone')],
    ['Release/Example/Example_Mainline.toc', toc(120105, '## Dependencies: MainlineShadowed')],
    ['Release/Example/Example-Forever.toc', toc(16001, '## RequiredDeps: LibOne, libTwo\r\n## OptionalDeps: Optional')],
    ['Release/Example/Example_Camelot.toc', toc(16001, '## Dependencies: CamelotShadowed')],
    ['Release/Example/Example-Vanilla.toc', toc(11508, '## RequiredDependencies: EraLib')],
    ['Release/Example/Example-BCC.toc', toc(20504, '## Depends: BccLib')],
    ['Release/Example/Example-TBC.toc', toc('20504, 20505', '## Depends: TbcLib')],
    ['Release/Example/Example-Titan.toc', toc(38001)],
    ['Release/Example/Example-Wrath.toc', toc(30403)],
    ['Release/Example/Example_Cata.toc', toc(40402)],
    ['Release/Example/Example-Mists.toc', toc(50504)],
    ['Release/Example/Example.toc', toc('11509, 120106, 16002', '## Dependencies: GenericShadowed')],
  ]);
  const item = await evidence(bytes);
  assert.deepEqual(item.folders, ['Example']);
  assert.deepEqual(item.flavors, [
    { flavor: 'era', interface: 11508 }, { flavor: 'forever', interface: 16001 },
    { flavor: 'anniversary', interface: 20504 }, { flavor: 'anniversary', interface: 20505 },
    { flavor: 'classic-progression', interface: 30403 }, { flavor: 'titan', interface: 38001 },
    { flavor: 'classic-progression', interface: 40402 }, { flavor: 'classic-progression', interface: 50504 },
    { flavor: 'retail', interface: 120105 },
  ]);
  assert.deepEqual(item.dependencies, ['BccLib', 'EraLib', 'LibOne', 'libTwo', 'Standalone', 'TbcLib']);
});

test('mixed addon groups only advertise exact interfaces shared by all folders', async () => {
  const result = await evidence(zip([
    ['Example/Example.toc', toc('11508, 120105', '## Dependencies: CommonLib')],
    ['Example_Config/Example_Config.toc', toc('120104, 120105', '## Dependencies: commonlib, UI')],
  ]));
  assert.deepEqual(result.folders, ['Example', 'Example_Config']);
  assert.deepEqual(result.flavors, [{ flavor: 'retail', interface: 120105 }]);
  assert.deepEqual(result.dependencies, ['CommonLib', 'UI']);
});

test('text hints, unknown versions, ambiguous Interface lines and a shadowed generic TOC cannot prove support', async () => {
  for (const replacement of ['## Interface-Forever: 16001', '## Title: WoW Forever', toc(900001),
    toc(120105, '## Interface: 16001'), toc('16001, invalid')]) {
    const result = await evidence(zip([['Example/Example.toc', replacement]]));
    assert.equal(result.evidence, 'none');
    assert.deepEqual(result.flavors, []);
  }
  const item = await evidence(zip([['Example/Example-Forever.toc', '## Title: Unknown'], ['Example/Example.toc', toc(16001)]]));
  assert.equal(item.evidence, 'none');
});

test('reject external/root-only TOCs, arbitrary nested archives and source checkouts', async () => {
  for (const items of [
    [['Example.toc', toc(120105)]], [['Example/RootOnly.toc', toc(120105)]],
    [['Outer/Wrapper/Example/Example.toc', toc(120105)]],
    [['Wrapper/Wrapper.toc', toc(120105)], ['Wrapper/Example/Example.toc', toc(120105)]],
    [['Wrapper/Example/Example.toc', toc(120105)], ['Wrapper/Unrelated/notes.txt', 'text']],
    [['Wrapper/Example/Example.toc', toc(120105)], ['Wrapper/.git/config', '']],
    [['Example/Example.toc', toc(120105)], ['readme.txt', 'text']],
  ]) assert.equal(await evidence(zip(items)), undefined, JSON.stringify(items));
});

test('archive paths, flags, modes, alternate names and overlapping records fail closed', async () => {
  const entries = [['Example/Example.toc', toc(120105)]];
  for (const name of ['/absolute.txt', '../escape.txt', 'Example/../escape', 'Example/./local', '//unc/file',
    'C:/evil.txt', 'C:stream', 'Example\\local', 'Example/a:stream', 'Example///aaa', 'Example/a.', 'Example/a ',
    'Example/COM1.txt', 'Example/NUL .txt', 'Example/conin$', 'Example/AUX.txt', 'Example/LPT0', 'Example/COM¹',
    'Example/SHORT~1.BIN', 'Example/%2eevil', 'Example/é.txt', 'Example/a\0b', 'example/Some.lua',
    'Example/example.TOC', 'Example/Example.toc/change', 'Example/Example.toc', 'Example/.pkgmeta',
    `Example/${'deep/'.repeat(16)}a`, `Example/${'abcdefg/'.repeat(12) + 'a'.repeat(129)}`]) {
    assert.equal(await evidence(zip([...entries, [name, 'bad']])), undefined, JSON.stringify(name));
  }
  for (const attrs of [0xa1ff0000, 0x11a40000, 0x21a40000, 0x61a40000, 0x81a40400, 0x81a40008]) {
    assert.equal(await evidence(zip([...entries, ['Example/bad', 'bad', { attributes: attrs }]])), undefined);
  }
  for (const options of [{ flags: 1 }, { flags: 64 }, { localFlags: 1 }, { localName: '../a/bad' },
    { extra: Buffer.from([0x75, 0x70, 0, 0]) }, { descriptor: true, badDescriptor: true }]) {
    assert.equal(await evidence(zip([...entries, ['Example/bad', 'bad', options]])), undefined);
  }
  const overlaps = zip([...entries, ['Example/bad', 'bad']]);
  const c2 = overlaps.readUInt32LE(overlaps.length - 6) + 46 + Buffer.byteLength(entries[0][0]);
  overlaps.writeUInt32LE(0, c2 + 42);
  assert.equal(await evidence(overlaps), undefined);
  assert.equal(await evidence(zip([...entries, ['Example/a', 'a'], ['Example/a/b', 'b']])), undefined);
  assert.equal(await evidence(zip([...entries, ['Example/a/', ''], ['Example/a', 'a']])), undefined);
});

test('expanded-size, entry count, TOC size/count and CRC limits are enforced', async () => {
  const entries = [['Example/Example.toc', toc(120105)]];
  const tooExpanded = zip([...entries, ['Example/bomb', '123', { deflate: true, expanded: 256 * 1024 ** 2 }]]);
  assert.equal(await evidence(tooExpanded), undefined);
  assert.equal(await evidence(zip([['Example/Example.toc', 'a'.repeat(65537), { deflate: true }]])), undefined);
  assert.equal(await evidence(zip([['Example/Example.toc', toc(120105), { crc: 123 }]])), undefined);
  const tooMany = zip([...entries, ...Array.from({ length: 8192 }, (_, i) => [`Example/${i}`, ''])]);
  assert.equal(await evidence(tooMany), undefined);
  const tocSuffixes = ['', '-Mainline', '-Standard'];
  const tooManyTocs = zip(Array.from({ length: 43 }, (_, i) => tocSuffixes.map((suffix) => [`A${i}/A${i}${suffix}.toc`, toc(120105)])).flat());
  assert.equal(await evidence(tooManyTocs), undefined);
});
