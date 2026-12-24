import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchSources, prepareSources, sourcePreflight, verifySourceBindings } from '../src/resources/asset-source.js';
import { resolveFigmaResources } from '../src/resources/figma-resolver.js';
import type { TaskContract } from '../src/validation/schemas.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const sha256 = createHash('sha256').update(png).digest('hex');
const asset = { asset_id: 'icon', figma_node_id: '2:3', expected_usage: [
  { state: 'LOCKED', prefab: 'Assets/Book.prefab', field_path: 'Book/Image.m_Sprite' },
] };
const file = { file_key: 'key', revision: 'rev', url: 'https://figma.com/design/key', name: 'Book', access_verified: true,
  frames: [{ name: 'Screen', node_id: '1:2' }] };
const hints = { file_url: file.url, file_name: null, frame_names: ['Screen'], node_names: [], descriptions: [], reference_images: [] };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'asset-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, 'resources/tasks/task');
  const project = join(root, 'project');
  const intake = join(resources, 'intake');
  const assets = join(project, 'Assets');
  mkdirSync(join(intake, 'figma-assets'), { recursive: true });
  mkdirSync(assets, { recursive: true });
  const contract = {
    task_id: 'task', repository: { path: project }, figma: { ...file, frames: file.frames },
    design_reference: { required: true, assets: [asset], figma_hints: hints },
  } as TaskContract;
  const context = { resources, contract, round: 1 };
  const manifest = join(intake, 'figma-resource-manifest.json');
  const provenance = join(intake, 'asset-source-provenance.json');
  const source = { kind: 'png', status: 'LOCAL', path: 'intake/figma-assets/icon.png', sha256 };
  const set = (entry?: object) => writeFileSync(manifest, JSON.stringify({
    schema_version: 2, status: 'RESOLVED', task_id: 'task',
    figma_files: [{ file_key: file.file_key, url: file.url, revision: file.revision }],
    references: [{ kind: 'frame', purpose: 'visual_qa', node_id: '1:2', path: 'intake/screen.png' }],
    assets: entry ? [{ ...asset, purpose: 'implementation', source: entry }] : [],
  }));
  const record = () => JSON.parse(readFileSync(provenance, 'utf8'));
  return { context, set, record, assets, intake, source, manifest };
}

test('reference resolution is independent of missing and ambiguous asset exports', () => {
  const input = { task_id: 'task', project_id: 'p', mcp: { required: true, server: 'figma', access_scope: 'approved' }, hints, assets: [asset] };
  const resource = { id: 'icon', kind: 'image' as const, node_id: '2:3', path: 'icon.png', sha256 };
  for (const [resources, expected] of [[[], 'MISSING'], [[resource], 'LOCAL'], [[resource, resource], 'AMBIGUOUS']] as const) {
    const result = resolveFigmaResources(input, { files: [{ ...file, resources: [...resources] }] });
    assert.equal(result.status, 'RESOLVED');
    assert.equal(result.references[0].purpose, 'visual_qa');
    assert.equal(result.assets[0].source.status, expected);
  }
});

test('missing source, incorrect hash and copied full-screen reference block before indexing', t => {
  const f = fixture(t);
  f.set();
  assert.match(prepareSources(f.context)!, /source is missing/);
  f.set(f.source);
  assert.match(prepareSources(f.context)!, /local source file is missing/);
  writeFileSync(join(f.intake, 'figma-assets/icon.png'), png);
  f.set({ ...f.source, sha256: '0'.repeat(64) });
  assert.match(prepareSources(f.context)!, /SHA-256/);
  f.set(f.source);
  writeFileSync(join(f.intake, 'screen.png'), png);
  assert.match(prepareSources(f.context)!, /reference image/);
  assert.equal(existsSync(join(f.context.resources, 'evidence')), false);
});

test('approved ID downloads before index and resolution, retaining provenance', async t => {
  const f = fixture(t);
  f.set({ kind: 'png', status: 'DOWNLOADABLE', resource_id: 'export', sha256: null });
  assert.equal(sourcePreflight(f.context).report.status, 'READY');
  assert.match(prepareSources(f.context)!, /fetch approved/);
  const url = 'https://example.test/icon.png';
  const catalog = { files: [{ ...file, resources: [{ id: 'export', node_id: '2:3', kind: 'image' as const, url }] }] };
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(png, { headers: { 'content-type': 'image/png' } }));
  assert.equal((await fetchSources(f.context, catalog)).status, 'READY');
  assert.equal(f.record().assets[0].source_sha256, sha256);
  assert.equal(prepareSources(f.context), undefined);
  assert.equal(f.record().assets[0].resolution.status, 'NOT_FOUND');
  assert.equal(f.record().assets[0].figma_revision, 'rev');
  assert.equal(f.record().assets[0].resource_id, 'export');
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(f.record().evidence.every((path: string) => existsSync(join(f.context.resources, path))));
});

test('bad response content type fails without writing an asset', async t => {
  const f = fixture(t);
  f.set({ kind: 'png', status: 'DOWNLOADABLE', url: 'https://example.test/icon.png' });
  t.mock.method(globalThis, 'fetch', async () => new Response(png, { headers: { 'content-type': 'text/html' } }));
  assert.equal((await fetchSources(f.context)).status, 'BLOCKED');
  assert.equal(existsSync(join(f.intake, 'asset-source-provenance.json')), false);
});

test('missing Unity project blocks, then refreshed index detects matches and ambiguity', t => {
  const f = fixture(t);
  f.set(f.source);
  writeFileSync(join(f.intake, 'figma-assets/icon.png'), png);
  rmSync(f.assets, { recursive: true });
  assert.match(prepareSources(f.context)!, /asset-index build/);
  mkdirSync(f.assets);
  writeFileSync(join(f.assets, 'icon.png'), png);
  assert.equal(prepareSources(f.context), undefined);
  assert.equal(f.record().assets[0].resolution.status, 'MATCH');
  writeFileSync(join(f.assets, 'other.png'), png);
  assert.match(prepareSources(f.context)!, /AMBIGUOUS/);
});

test('import audit verifies actual Unity GUID and field binding', t => {
  const f = fixture(t);
  f.set(f.source);
  writeFileSync(join(f.intake, 'figma-assets/icon.png'), png);
  assert.equal(prepareSources(f.context), undefined);
  const guid = 'a'.repeat(32);
  writeFileSync(join(f.assets, 'icon.png'), png);
  writeFileSync(join(f.assets, 'icon.png.meta'), 'guid: ' + guid);
  writeFileSync(join(f.assets, 'Book.prefab'), [
    '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Name: Book', '--- !u!114 &2', 'MonoBehaviour:',
    '  m_GameObject: {fileID: 1}', '  m_Sprite: {fileID: 21300000, guid: ' + guid + ', type: 3}',
  ].join('\n'));
  const paths = verifySourceBindings(f.context, 1);
  assert.deepEqual(verifySourceBindings(f.context, 1, paths.map(path => ({ path }))), paths);
  assert.throws(() => verifySourceBindings(f.context, 1, []), /Register/);
  assert.deepEqual(f.record().assets[0].imported, { path: 'Assets/icon.png', guid, action: 'IMPORT' });
  const binding = JSON.parse(readFileSync(join(f.context.resources, paths.at(-1)!), 'utf8')).bindings[0];
  assert.equal(binding.game_object_path, 'Book');
  assert.equal(binding.field_path, 'MonoBehaviour.m_Sprite');
  assert.equal(binding.actual_path, 'Assets/icon.png');
  assert.equal(binding.source_file, 'Assets/Book.prefab');
});
