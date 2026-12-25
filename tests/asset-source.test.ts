import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnoseSourceBindings, effectiveTargetPaths, fetchSources, prepareSources, resolveSelectedSource, sourcePreflight, verifySourceBindings } from '../src/resources/asset-source.js';
import { importAssetThroughGate, loadAssetIndex, indexPath, projectIdFor } from '../src/assets-resolver.js';
import { resolveFigmaResources } from '../src/resources/figma-resolver.js';
import { inspectMappedLocator } from '../src/assets/mapped-binding.js';
import { bindingMapSchema, type TaskContract } from '../src/validation/schemas.js';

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

test('external QA image requires a hash-verified local copy and stays barred as a source', t => {
  const f = fixture(t);
  const external = join(f.context.resources, '../../../screen.png');
  const local = join(f.intake, 'screen.png');
  const check = () => sourcePreflight(f.context).report;
  writeFileSync(external, png);
  writeFileSync(local, png);
  f.context.contract.design_reference!.figma_hints = { ...hints, reference_images: [external] };
  f.set({ kind: 'png', status: 'DOWNLOADABLE', resource_id: 'export' });
  assert.match(check().blocking_reasons[0], /outside Resources/);

  const manifest = JSON.parse(readFileSync(f.manifest, 'utf8'));
  manifest.references[0].sha256 = sha256;
  const saveManifest = () => writeFileSync(f.manifest, JSON.stringify(manifest));
  saveManifest();
  assert.equal(check().status, 'READY');
  writeFileSync(external, Buffer.concat([png, Buffer.from('different')]));
  assert.match(check().blocking_reasons[0], /outside Resources/);
  writeFileSync(external, png);
  writeFileSync(local, Buffer.concat([png, Buffer.from('different')]));
  assert.match(check().blocking_reasons[0], /outside Resources/);
  writeFileSync(local, png);
  manifest.assets[0].source = { kind: 'png', status: 'LOCAL', path: external, sha256 };
  saveManifest();
  assert.match(check().blocking_reasons[0], /reference image/);

  const unrelated = join(f.context.resources, '../../../unrelated.png');
  writeFileSync(unrelated, png);
  manifest.assets[0].source = { kind: 'png', status: 'LOCAL', path: unrelated, sha256: '0'.repeat(64) };
  saveManifest();
  assert.match(check().blocking_reasons[0], /outside Resources/);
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

test('task source selection reuses an exact candidate and rejects changed settings', t => {
  const f = fixture(t);
  f.set(f.source);
  writeFileSync(join(f.intake, 'figma-assets/icon.png'), png);
  writeFileSync(join(f.assets, 'icon.png'), png);
  writeFileSync(join(f.assets, 'other.png'), png);
  const guid = 'a'.repeat(32);
  const meta = 'guid: ' + guid;
  const metaPath = join(f.assets, 'icon.png.meta');
  writeFileSync(metaPath, meta);
  assert.match(prepareSources(f.context)!, /AMBIGUOUS/);
  const config = join(f.intake, 'asset-source-selections.json');
  const choice = { path: 'Assets/icon.png', source_sha256: sha256,
    meta_sha256: createHash('sha256').update(meta).digest('hex'), reason: 'Existing Collection icon' };
  writeFileSync(config, JSON.stringify({ icon: { ...choice, path: 'Assets/not-a-candidate.png' } }));
  assert.throws(() => prepareSources(f.context), /not a verified byte-identical candidate/);
  writeFileSync(config, JSON.stringify({ icon: choice }));
  assert.equal(prepareSources(f.context), undefined);
  assert.equal(f.record().assets[0].resolution.selected_asset.guid, guid);
  assert.deepEqual(f.record().assets[0].resolution.selection, choice);
  writeFileSync(join(f.assets, 'Book.prefab'), [
    '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Name: Book', '--- !u!114 &2', 'MonoBehaviour:',
    '  m_GameObject: {fileID: 1}', '  m_Sprite: {fileID: 21300000, guid: ' + guid + ', type: 3}',
  ].join('\n'));
  assert.ok(verifySourceBindings(f.context, 1).includes('intake/asset-source-selections.json'));
  assert.equal(f.record().assets[0].imported.action, 'REUSE');
  writeFileSync(metaPath, meta + '\nchanged settings');
  assert.throws(() => verifySourceBindings(f.context, 1), /not a verified byte-identical candidate/);
});

test('task import grants scope only to the prepared bytes and their own metadata', t => {
  const f = fixture(t);
  f.context.contract.repository.target_paths = ['Assets/Book.prefab'];
  f.set(f.source);
  const sourcePath = join(f.intake, 'figma-assets/icon.png');
  writeFileSync(sourcePath, png);
  assert.equal(prepareSources(f.context), undefined);
  assert.deepEqual(effectiveTargetPaths(f.context.resources, f.context.contract), ['Assets/Book.prefab']);
  const root = join(f.context.resources, '../../..');
  const project = f.context.contract.repository.path;
  const index = loadAssetIndex(indexPath(root, projectIdFor(project)));
  const selected = resolveSelectedSource(f.context.resources, 'icon', sourcePath, index, project, {
    taskId: 'task', node: asset.figma_node_id, fileKey: file.file_key, revision: file.revision,
  });
  assert.equal(selected.result.status, 'NOT_FOUND');
  assert.equal(selected.import_path, 'Assets/Figma/icon.png');
  const imported = importAssetThroughGate(sourcePath, project, index, {
    importPath: selected.import_path, sourceSha256: selected.sourceSha256,
    stateRoot: root, registryRoot: join(root, 'state/projects', index.project_id),
    fileKey: file.file_key, revision: file.revision, figma_node_id: asset.figma_node_id,
  });
  assert.equal(imported.result.status, 'MATCH');
  assert.equal(imported.imported_path, selected.import_path);
  assert.ok(loadAssetIndex(indexPath(root, index.project_id)).assets.some(a => a.asset_path === selected.import_path));
  assert.ok(existsSync(join(root, 'state/projects', index.project_id, 'figma/key/node-map.json')));
  const guid = 'a'.repeat(32);
  for (const folder of ['Figma']) {
    writeFileSync(join(f.assets, folder + '.meta'), 'folderAsset: yes\n');
  }
  writeFileSync(join(project, imported.imported_path! + '.meta'), 'guid: ' + guid);
  writeFileSync(join(f.assets, 'Figma/unrelated.png'), Buffer.from('unrelated'));
  assert.deepEqual(effectiveTargetPaths(f.context.resources, f.context.contract), [
    'Assets/Book.prefab', 'Assets/Figma.meta', 'Assets/Figma/icon.png', 'Assets/Figma/icon.png.meta',
  ]);
  writeFileSync(join(f.assets, 'Book.prefab'), [
    '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Name: Book', '--- !u!114 &2', 'MonoBehaviour:',
    '  m_GameObject: {fileID: 1}', '  m_Sprite: {fileID: 21300000, guid: ' + guid + ', type: 3}',
  ].join('\n'));
  assert.ok(verifySourceBindings(f.context, 1).length);
  assert.equal(f.record().assets[0].imported.action, 'IMPORT');
  assert.equal(prepareSources(f.context), undefined);
  assert.equal(f.record().assets[0].resolution.status, 'MATCH');
  assert.equal(f.record().assets[0].import_path, 'Assets/Figma/icon.png');
  assert.ok(effectiveTargetPaths(f.context.resources, f.context.contract).includes('Assets/Figma/icon.png.meta'));
  writeFileSync(join(project, imported.imported_path!), Buffer.from('different'));
  assert.deepEqual(effectiveTargetPaths(f.context.resources, f.context.contract), ['Assets/Book.prefab']);
});

test('byte-identical task sources share a verified prepared import across audit and reprepare', t => {
  const f = fixture(t);
  f.context.contract.repository.target_paths = ['Assets/Book.prefab'];
  f.set(f.source);
  writeFileSync(join(f.intake, 'figma-assets/icon.png'), png);
  const alias = { ...asset, asset_id: 'alias', figma_node_id: '2:4' };
  const aliasSource = { ...f.source, path: 'intake/figma-assets/alias.png' };
  const manifest = JSON.parse(readFileSync(f.manifest, 'utf8'));
  manifest.assets.push({ ...alias, purpose: 'implementation', source: aliasSource });
  writeFileSync(f.manifest, JSON.stringify(manifest));
  const aliasPath = join(f.context.resources, aliasSource.path);
  writeFileSync(aliasPath, png);
  assert.equal(prepareSources(f.context), undefined);

  const root = join(f.context.resources, '../../..');
  const project = f.context.contract.repository.path;
  const idx = indexPath(root, projectIdFor(project));
  const resolveAlias = () => resolveSelectedSource(f.context.resources, alias.asset_id, aliasPath,
    loadAssetIndex(idx), project, { taskId: 'task', node: alias.figma_node_id, fileKey: file.file_key, revision: file.revision });
  const imported = importAssetThroughGate(join(f.context.resources, f.source.path), project, loadAssetIndex(idx), {
    importPath: 'Assets/Figma/icon.png', sourceSha256: sha256, stateRoot: root,
  });
  assert.equal(imported.result.status, 'MATCH');
  assert.equal(resolveAlias().result.selected_asset?.path, imported.imported_path);
  const guid = 'a'.repeat(32);
  writeFileSync(join(project, imported.imported_path! + '.meta'), 'guid: ' + guid);
  writeFileSync(join(f.assets, 'Book.prefab'), [
    '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Name: Book', '--- !u!114 &2', 'MonoBehaviour:',
    '  m_GameObject: {fileID: 1}', '  m_Sprite: {fileID: 21300000, guid: ' + guid + ', type: 3}',
  ].join('\n'));

  const owner = f.record().assets.find((item: { asset_id: string }) => item.asset_id === asset.asset_id);
  const scopeLog = join(f.context.resources, 'evidence/round-001/asset-sources',
    'asset-resolve-' + createHash('sha256').update(owner.asset_id).digest('hex') + '.json');
  const proof = readFileSync(scopeLog, 'utf8');
  writeFileSync(scopeLog, JSON.stringify({ ...JSON.parse(proof), source_sha256: '0'.repeat(64) }));
  assert.throws(resolveAlias, /asset resolution changed after preparation/);
  writeFileSync(scopeLog, proof);

  for (const reprepare of [false, true]) {
    if (reprepare) assert.equal(prepareSources(f.context), undefined);
    assert.equal(resolveAlias().result.selected_asset?.path, imported.imported_path);
    assert.ok(verifySourceBindings(f.context, 1).length);
    const [first, second] = f.record().assets;
    assert.equal(first.imported.action, 'IMPORT');
    assert.deepEqual(second.imported, { path: imported.imported_path, guid, action: 'REUSE' });
    assert.ok(!effectiveTargetPaths(f.context.resources, f.context.contract).includes('Assets/Figma/alias.png'));
  }
});

test('diagnostics report every usage without publishing audit evidence', t => {
  const f = fixture(t);
  f.set(f.source);
  writeFileSync(join(f.intake, 'figma-assets/icon.png'), png);
  const manifest = JSON.parse(readFileSync(f.manifest, 'utf8'));
  manifest.assets[0].expected_usage.push(
    { state: 'WRONG', prefab: 'Assets/Wrong.prefab', field_path: 'Book/Image.m_Sprite' },
    { state: 'NO_TARGET', field_path: 'Book/Image.m_Sprite' },
    { state: 'MISSING_FIELD', prefab: 'Assets/Book.prefab', field_path: 'm_Other' },
  );
  f.context.contract.design_reference!.assets = [{
    ...asset, expected_usage: asset.expected_usage.map(usage => ({ ...usage, game_object_path: 'Design/Book' })),
  }];
  manifest.assets[0].expected_usage[0].game_object_path = 'Book';
  const secondPath = 'intake/figma-assets/broken.png';
  manifest.assets.push({ ...manifest.assets[0], asset_id: 'broken', figma_node_id: '2:4',
    source: { ...f.source, path: secondPath }, expected_usage: asset.expected_usage });
  writeFileSync(f.manifest, JSON.stringify(manifest));
  writeFileSync(join(f.context.resources, secondPath), png);
  assert.equal(prepareSources(f.context), undefined);
  const provenance = readFileSync(join(f.intake, 'asset-source-provenance.json'), 'utf8');
  const preflight = readFileSync(join(f.intake, 'asset-source-preflight.json'), 'utf8');
  const guid = 'a'.repeat(32);
  writeFileSync(join(f.assets, 'icon.png'), png);
  writeFileSync(join(f.assets, 'icon.png.meta'), 'guid: ' + guid);
  for (const [name, reference] of [['Book', guid], ['Wrong', 'b'.repeat(32)]]) {
    writeFileSync(join(f.assets, name + '.prefab'), [
      '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Name: Book', '--- !u!114 &2', 'MonoBehaviour:',
      '  m_GameObject: {fileID: 1}', '  m_Sprite: {fileID: 21300000, guid: ' + reference + ', type: 3}',
    ].join('\n'));
  }
  writeFileSync(join(f.context.resources, secondPath), Buffer.from('changed source'));
  const diagnostic = diagnoseSourceBindings(f.context, 1);
  assert.deepEqual(diagnostic.counts, { total: 5, verified: 1, blocked: 1, unresolved: 3 });
  assert.deepEqual(diagnostic.results.map(row => row.code ?? row.status),
    ['VERIFIED_SERIALIZED', 'WRONG_GUID', 'MISSING_TARGET', 'MISSING_BINDING', 'SOURCE_PREFLIGHT']);
  assert.equal(diagnostic.results[1].observed?.[0].guid, 'b'.repeat(32));
  assert.equal(readFileSync(join(f.intake, 'asset-source-provenance.json'), 'utf8'), provenance);
  assert.equal(readFileSync(join(f.intake, 'asset-source-preflight.json'), 'utf8'), preflight);
  assert.equal(existsSync(join(f.context.resources, 'evidence/round-001/asset-bindings.json')), false);
  const wrongRound = diagnoseSourceBindings(f.context, 2);
  assert.deepEqual(wrongRound.counts, { total: 5, verified: 0, blocked: 5, unresolved: 0 });
  assert.equal(wrongRound.results[0].code, 'AUDIT_CONTEXT');
  assert.throws(() => verifySourceBindings(f.context, 1), /broken: .*SHA-256/);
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

test('approved mapping audits shared sprite-sheet usage once and pins exact local fileID', t => {
  const f = fixture(t);
  f.set(f.source);
  writeFileSync(join(f.intake, 'figma-assets/icon.png'), png);
  assert.equal(prepareSources(f.context), undefined);
  const guid = 'a'.repeat(32);
  writeFileSync(join(f.assets, 'icon.png'), png);
  writeFileSync(join(f.assets, 'icon.png.meta'), [
    'guid: ' + guid, 'TextureImporter:', '  textureType: 8', '  spriteMode: 2',
    '  spriteSheet:', '    nameFileIdTable:', '      correct: -101', '      wrong: -102',
  ].join('\n'));
  const locator = { game_object_path: 'Book', component: 'Image', field: 'm_Sprite' };
  const target = 'Assets/Book.prefab';
  const map = bindingMapSchema.parse({
    schema_version: 1, task_id: 'task', round: 1,
    usages: [{ usage_id: 'first', binding_id: 'icon' }, { usage_id: 'second', binding_id: 'icon' }],
    bindings: [{ id: 'icon', asset_id: 'icon', target: { kind: 'create', path: target,
      creation: { step: 'prefab', self_check_id: 'sprite' } }, expected_sprite: { kind: 'named_sprite', name: 'correct' },
      verification: { kind: 'serialized', locator }, state_checks: [] }],
  });
  const context = { ...f.context, bindingApproval: { map, sha256: 'b'.repeat(64), checkout_fingerprint: 'c'.repeat(64),
    states: { first: 'LOCKED', second: 'UNLOCKED' } } };
  const diagnose = () => diagnoseSourceBindings(context, 1);
  const targetFile = join(f.assets, 'Book.prefab');
  const set = (fileId: number, spriteGuid = guid, duplicate = false) => {
    const component = (id: number) => ['--- !u!114 &' + id, 'MonoBehaviour:',
      '  m_GameObject: {fileID: 1}', '  m_Script: {fileID: 11500000, guid: fe87c0e1cc204ed48ad3b37840f39efc, type: 3}',
      '  m_Sprite: ' + (fileId ? '{fileID: ' + fileId + ', guid: ' + spriteGuid + ', type: 3}' : '{fileID: 0}')];
    writeFileSync(targetFile, [
      '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Component:', '  - component: {fileID: 2}',
      ...(duplicate ? ['  - component: {fileID: 3}'] : []),
      '  m_Name: Book', ...component(2), ...(duplicate ? component(3) : []),
    ].join('\n'));
  };
  assert.deepEqual(diagnose().results.map(row => row.code), ['MISSING_TARGET', 'MISSING_TARGET']);
  set(0);
  assert.deepEqual(diagnose().results.map(row => row.code), ['EMPTY_FIELD', 'EMPTY_FIELD']);
  set(-101, 'd'.repeat(32));
  assert.deepEqual(diagnose().results.map(row => row.code), ['WRONG_GUID', 'WRONG_GUID']);
  set(-102);
  const wrong = diagnose();
  assert.deepEqual(wrong.results.map(row => row.code), ['WRONG_FILE_ID', 'WRONG_FILE_ID']);
  assert.throws(() => verifySourceBindings(context, 1), /WRONG_FILE_ID/);
  assert.equal(existsSync(join(f.context.resources, 'evidence/round-001/asset-bindings.json')), false);
  set(-101, guid, true);
  assert.deepEqual(diagnose().results.map(row => row.code), ['AMBIGUOUS_LOCATOR', 'AMBIGUOUS_LOCATOR']);
  assert.equal(inspectMappedLocator(f.context.contract.repository.path, target, { ...locator, component_index: 1 }).ok, true);
  set(-101);
  assert.deepEqual(diagnose().results.map(row => row.status), ['VERIFIED_SERIALIZED', 'VERIFIED_SERIALIZED']);
  const paths = verifySourceBindings(context, 1);
  const evidence = paths.map(path => ({ path }));
  assert.deepEqual(verifySourceBindings(context, 1, evidence), paths);
  const artifactPath = join(f.context.resources, 'evidence/round-001/asset-bindings.json');
  const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));
  assert.equal(artifact.schema_version, 2);
  assert.equal(artifact.bindings.length, 1);
  assert.deepEqual(artifact.results.map((row: { state: string }) => row.state), ['LOCKED', 'UNLOCKED']);
  context.bindingApproval.checkout_fingerprint = 'd'.repeat(64);
  assert.throws(() => verifySourceBindings(context, 1, evidence), /Binding or provenance evidence changed/);
});
