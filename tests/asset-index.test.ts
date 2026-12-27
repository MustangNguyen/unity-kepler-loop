import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { buildAssetIndex, indexPath, loadAssetIndex, resolveAsset } from '../src/assets-resolver.js';

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** An 8-bit PNG with unfiltered rows. Color type 0 is gray, 6 is RGBA. */
function png(width: number, height: number, color: 0 | 6, pixels: Buffer, options: { level?: number; transparent?: number } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = color;
  const stride = pixels.length / height;
  const rows = Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), pixels.subarray(y * stride, (y + 1) * stride)]));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    ...(options.transparent === undefined ? [] : [chunk('tRNS', Buffer.from([0, options.transparent]))]),
    chunk('IDAT', deflateSync(Buffer.concat(rows), { level: options.level ?? 6 })), chunk('IEND', Buffer.alloc(0))]);
}

const rgba = (change = 0) => Buffer.from(Array.from({ length: 16 * 16 * 4 }, (_, i) => (i * 7 + (i === 0 ? change : 0)) & 255));

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'asset-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'Assets'));
  const build = () => buildAssetIndex(root, 'project', root);
  return { root, build, write: (name: string, data: Buffer | string) => writeFileSync(join(root, 'Assets', name), data),
    find: (bytes: Buffer) => resolveAsset({ bytes, fileName: 'export.png' }, build(), root),
    record: (name: string) => build().assets.find(asset => asset.asset_path === 'Assets/' + name) };
}

test('PNG files match by pixels when their compression differs', t => {
  const f = fixture(t);
  const stored = png(16, 16, 6, rgba(), { level: 0 }), exported = png(16, 16, 6, rgba(), { level: 9 });
  assert.notDeepEqual(stored, exported);
  f.write('icon.png', stored);
  assert.deepEqual([f.record('icon.png')?.width, f.record('icon.png')?.height], [16, 16]);
  const result = f.find(exported);
  assert.equal(result.status, 'MATCH');
  assert.equal(result.selected_asset?.path, 'Assets/icon.png');
  assert.equal(result.candidates[0].method, 'normalized_sha256');
  assert.equal(f.find(png(16, 16, 6, rgba(1))).status, 'NOT_FOUND');
});

test('PNG pixels include gray transparency, and truncated image data is not decoded', t => {
  const f = fixture(t);
  const gray = Buffer.from([0, 80, 160, 240]);
  f.write('gray.png', png(2, 2, 0, gray));
  assert.equal(f.record('gray.png')?.width, 2);
  assert.equal(f.find(png(2, 2, 0, gray, { transparent: 80 })).status, 'NOT_FOUND');
  const short = Buffer.from(png(2, 1, 0, gray.subarray(0, 2)));
  short.writeUInt32BE(2, 20);
  f.write('short.png', short);
  assert.equal(f.record('short.png')?.width, undefined);
});

test('indexed GUIDs come from the current Unity metadata', t => {
  const f = fixture(t);
  f.write('icon.png', png(16, 16, 6, rgba()));
  assert.equal(f.record('icon.png')?.guid, undefined);
  for (const guid of ['a'.repeat(32), 'b'.repeat(32)]) {
    f.write('icon.png.meta', `fileFormatVersion: 2\nguid: ${guid}\n`);
    assert.equal(f.record('icon.png')?.guid, guid);
    assert.equal(f.find(png(16, 16, 6, rgba())).selected_asset?.guid, guid);
  }
});

test('an index from an older version is rejected until it is rebuilt without its cached values', t => {
  const f = fixture(t);
  f.write('icon.png', png(16, 16, 6, rgba()));
  f.build();
  const path = indexPath(f.root, 'project');
  const old = JSON.parse(readFileSync(path, 'utf8'));
  old.schema_version = 1;
  Object.assign(old.assets[0], { guid: 'c'.repeat(32), normalized_sha256: 'stale', source: 'figma_import' });
  writeFileSync(path, JSON.stringify(old));
  assert.throws(() => loadAssetIndex(path), /older version.*asset-index build/);
  const [asset] = f.build().assets;
  assert.equal(asset.guid, undefined);
  assert.notEqual(asset.normalized_sha256, 'stale');
  assert.equal(asset.source, 'figma_import');
  assert.equal(loadAssetIndex(path).schema_version, 2);
});
