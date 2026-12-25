import { parseUnityFiles } from '../assets/unity-yaml-parser.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import { buildAssetIndex, indexPath, projectIdFor, resolveAsset } from '../assets-resolver.js';
import { resourceFile } from '../orchestration/verdict.js';
import { assetUsageManifestSchema, figmaResourceManifestSchema, referenceFrames,
  type TaskContract, type ImplementationPlan, type FigmaResourceManifest, type sourceAssetSchema } from '../validation/schemas.js';
import { requiredVisualQaCases } from '../visual-qa.js';
import type { FigmaCatalog } from './figma-resolver.js';

type Context = { resources: string; contract: TaskContract; plan?: ImplementationPlan; round?: number };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const manifestName = 'intake/figma-resource-manifest.json';
const provenanceName = 'intake/asset-source-provenance.json';
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

function save(path: string, value: unknown) {
  const json = JSON.stringify(value, null, 2);
  if (existsSync(path) && readFileSync(path, 'utf8') === json) return;
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, json, { flag: 'wx' });
  renameSync(temp, path);
}

function contentType(bytes: Buffer, path: string, kind: string) {
  const ext = extname(path).toLowerCase().slice(1);
  const signatures: Record<string, [string, boolean]> = {
    png: ['image/png', bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      bytes.toString('ascii', 12, 16) === 'IHDR' && bytes.subarray(-8, -4).toString('ascii') === 'IEND'],
    svg: ['image/svg+xml', /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(bytes.toString('utf8'))],
    jpg: ['image/jpeg', bytes.subarray(0, 3).toString('hex') === 'ffd8ff'],
    webp: ['image/webp', bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'],
    gif: ['image/gif', /^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))],
    bmp: ['image/bmp', bytes.toString('ascii', 0, 2) === 'BM'],
  };
  const format = ext === 'jpeg' ? 'jpg' : ext;
  const signature = signatures[format];
  if (!signature?.[1] || !['image','file','texture',ext,format].includes(kind)) {
    throw new Error('invalid source content type');
  }
  return signature[0];
}

function localFontType(bytes: Buffer, path: string, kind: string) {
  const ext = extname(path).toLowerCase();
  if (!['file', 'font', ext.slice(1)].includes(kind)) return;
  if (ext === '.ttf' && bytes.length >= 12 && bytes.readUInt32BE(0) === 0x00010000) {
    const count = bytes.readUInt16BE(4);
    const directoryEnd = 12 + count * 16;
    if (directoryEnd > bytes.length) return;
    const tags = new Set<string>();
    for (let entry = 12; entry < directoryEnd; entry += 16) {
      const offset = bytes.readUInt32BE(entry + 8);
      const length = bytes.readUInt32BE(entry + 12);
      if (offset < directoryEnd || offset + length > bytes.length) return;
      tags.add(bytes.toString('ascii', entry, entry + 4));
    }
    if (['cmap', 'glyf', 'head', 'loca', 'maxp'].every(tag => tags.has(tag))) return 'font/ttf';
  }
  if (ext === '.asset') {
    const yaml = bytes.toString('utf8');
    if (!/^%YAML 1\.1\r?\n%TAG !u! tag:unity3d\.com,2011:/m.test(yaml)) return;
    const tmp = yaml.split(/^--- /m).find(doc =>
      /^!u!114 &-?\d+\r?\nMonoBehaviour:\r?\n/.test(doc) &&
      /^  m_Script: \{fileID: 11500000, guid: 71c1514a6bd24e1e882cebbe1904ce04, type: 3\}\r?$/m.test(doc));
    if (tmp && ['m_FaceInfo', 'm_GlyphTable', 'm_CharacterTable', 'm_AtlasTextures', 'm_AtlasRenderMode']
      .every(field => tmp.includes('\n  ' + field + ':'))) return 'application/x-unity-tmp-font-asset';
  }
}

function requirements({ resources, contract, plan }: Context) {
  const required = new Set<string>();
  const declared = contract.design_reference?.assets ?? [];
  for (const asset of declared) if (asset.required !== false) required.add(asset.asset_id);
  const usagePath = resolve(resources, 'intake/asset-usage-manifest.json');
  const usage = existsSync(usagePath) ? assetUsageManifestSchema.parse(read(usagePath)) : undefined;
  if (usage && usage.task_id !== contract.task_id) throw new Error('Asset usage task mismatch');
  const assets = [...(plan?.asset_plan ?? []), ...(usage?.assets ?? [])];
  for (const asset of assets) {
    if (asset.usage_policy === 'IMPLEMENTATION_REQUIRED' ||
        (asset.required && asset.usage_policy === 'IMPLEMENTATION_OPTIONAL')) required.add(asset.asset_id);
  }
  for (const state of contract.state_matrix ?? []) {
    for (const binding of state.bindings) {
      const policy = assets.find(item => item.asset_id === binding.asset_id)?.usage_policy;
      if (!policy || policy.startsWith('IMPLEMENTATION_')) required.add(binding.asset_id);
    }
  }
  const cases = requiredVisualQaCases(contract, resources);
  for (const item of cases) {
    for (const region of item.asset_regions ?? []) if (region.required !== false) required.add(region.required_asset_id);
  }
  return { required, declared, cases, usage };
}

export function sourcePreflight(context: Context, persist = true) {
  const { resources, contract } = context;
  const path = resolve(resources, manifestName);
  const report = {
    task_id: contract.task_id, status: 'READY' as 'READY' | 'BLOCKED',
    assets: [] as { asset_id: string; source_status: string; path?: string }[],
    blocking_reasons: [] as string[],
  };
  const sources: {
    asset: import('zod').infer<typeof sourceAssetSchema>;
    file: FigmaResourceManifest['figma_files'][number];
    bytes?: Buffer; type?: string; referenceHashes: Set<string>;
  }[] = [];
  try {
    const { required, declared, cases, usage } = requirements(context);
    const manifest = existsSync(path) ? figmaResourceManifestSchema.parse(read(path)) : undefined;
    const assets = manifest?.schema_version === 2 ? manifest.assets : [];
    for (const asset of assets) if (asset.required !== false) required.add(asset.asset_id);
    for (const item of manifest?.resources ?? []) {
      if (item.usage_policy === 'IMPLEMENTATION_REQUIRED') required.add(item.id);
    }
    if (!required.size) return { report, sources };
    if (!manifest || manifest.task_id !== contract.task_id || manifest.status !== 'RESOLVED') {
      throw new Error('Missing or unresolved Figma resource manifest');
    }
    const frames = new Set([...referenceFrames(manifest), ...contract.figma.frames, ...manifest.frames].map(f => f.node_id));
    const manifestReferences = manifest.schema_version === 2 ? manifest.references : [];
    const qaPaths = new Set([
      ...cases.map(item => item.reference_image),
      ...(contract.design_reference?.figma_hints.reference_images ?? []),
    ]);
    const declaredReferences = [
      ...manifestReferences,
      ...manifest.resources.filter(item => item.frame_name || item.usage_policy === 'REFERENCE_ONLY' ||
        (item.node_id && frames.has(item.node_id))),
    ];
    const references = [...declaredReferences, ...[...qaPaths].map(path => ({ path }))];
    const referenceHashes = new Set<string>();
    const verifiedQaCopies = new Map<string, Set<string>>();
    for (const ref of declaredReferences) {
      if ('sha256' in ref && ref.sha256) referenceHashes.add(ref.sha256);
      if (ref.path && existsSync(resolve(resources, ref.path))) {
        const bytes = readFileSync(resourceFile(resources, ref.path).physical);
        const digest = hash(bytes);
        referenceHashes.add(digest);
        if ('purpose' in ref && ref.purpose === 'visual_qa' && ref.sha256 === digest) {
          const name = basename(ref.path);
          const copies = verifiedQaCopies.get(name) ?? new Set<string>();
          copies.add(digest);
          verifiedQaCopies.set(name, copies);
        }
      }
    }
    for (const qaPath of qaPaths) {
      if (!qaPath || !existsSync(resolve(resources, qaPath))) continue;
      let physical: string;
      try {
        physical = resourceFile(resources, qaPath).physical;
      } catch (error) {
        const copies = verifiedQaCopies.get(basename(qaPath));
        if (!isAbsolute(qaPath) || !copies || realpathSync(qaPath) !== qaPath || !statSync(qaPath).isFile()) throw error;
        const bytes = readFileSync(qaPath);
        if (!copies.has(hash(bytes))) throw error;
        contentType(bytes, qaPath, 'image');
        continue;
      }
      referenceHashes.add(hash(readFileSync(physical)));
    }
    for (const id of required) {
      const matches = assets.filter(a => a.asset_id === id);
      const asset = matches[0];
      const row = { asset_id: id, source_status: asset?.source.status ?? 'MISSING', path: asset?.source.path };
      report.assets.push(row);
      try {
        if (!asset || asset.source.status === 'MISSING') throw new Error('implementation asset source is missing');
        if (matches.length > 1 || asset.source.status === 'AMBIGUOUS') {
          row.source_status = 'AMBIGUOUS';
          throw new Error('ambiguous implementation asset source');
        }
        const { source, figma_node_id: node } = asset;
        if (source.status === 'ERROR') throw new Error('approved Figma source could not be fetched or verified');
        const files = manifest.figma_files.filter(f => !asset.file_key || f.file_key === asset.file_key);
        const file = files[0];
        if (files.length !== 1 || file.access_verified === false ||
            (contract.figma.file_key && contract.figma.file_key !== file.file_key) ||
            (contract.figma.revision && contract.figma.revision !== file.revision)) {
          throw new Error('missing or ambiguous Figma provenance');
        }
        const expected = declared.find(a => a.asset_id === id);
        const usageEntry = usage?.assets.find(a => a.asset_id === id);
        if ((expected && expected.figma_node_id !== node) ||
            (usageEntry?.figma_node_id && usageEntry.figma_node_id !== node) ||
            (usageEntry?.figma_revision && usageEntry.figma_revision !== file.revision) ||
            (usageEntry?.figma_file_key && usageEntry.figma_file_key !== file.file_key)) {
          throw new Error('source does not match approved asset identity');
        }
        const bindings = [...(expected?.expected_usage ?? []), ...(contract.state_matrix ?? []).flatMap(state =>
          state.bindings.filter(b => b.asset_id === id).map(b => ({ state: state.state, field_path: b.field_path, prefab: state.target })))];
        if (bindings.some(b => !asset.expected_usage.some(u => u.state === b.state && u.field_path === b.field_path &&
            (!b.prefab || !u.prefab || b.prefab === u.prefab) && (!('scene' in b) || !b.scene || b.scene === u.scene)))) {
          throw new Error('missing expected state or field path');
        }
        if (frames.has(node) || references.some(ref =>
            ('resource_id' in ref && ref.resource_id && ref.resource_id === source.resource_id) ||
            ('id' in ref && ref.id === source.resource_id) ||
            (ref.path && source.path && resolve(resources, ref.path) === resolve(resources, source.path))) ||
            (source.sha256 && referenceHashes.has(source.sha256))) {
          throw new Error('reference image cannot be used as implementation asset source');
        }
        if (source.status === 'DOWNLOADABLE' && !source.resource_id && !source.url) throw new Error('missing approved resource ID');
        if (source.status === 'DOWNLOADABLE' && source.path && !/^intake\/figma-assets\/[a-zA-Z0-9_.-]+$/.test(source.path)) {
          throw new Error('invalid download destination');
        }
        if (source.status === 'LOCAL' && !source.path) throw new Error('missing source path');
        const local = source.path && existsSync(resolve(resources, source.path));
        const bytes = local ? readFileSync(resourceFile(resources, source.path!).physical) : undefined;
        if (!bytes && source.status === 'LOCAL') throw new Error('local source file is missing');
        const digest = bytes && hash(bytes);
        if (digest && referenceHashes.has(digest)) throw new Error('reference image cannot be used as implementation asset source');
        if (bytes && (!source.sha256 || source.sha256 !== digest)) throw new Error('missing or mismatched source SHA-256');
        if (bytes) row.source_status = 'LOCAL';
        const type = bytes && ((source.status === 'LOCAL' && localFontType(bytes, source.path!, source.kind)) ||
          contentType(bytes, source.path!, source.kind));
        sources.push({ asset, file, bytes, type, referenceHashes });
      } catch (error) {
        if (row.source_status === 'LOCAL' || row.source_status === 'DOWNLOADABLE') row.source_status = 'ERROR';
        report.blocking_reasons.push(id + ': ' + (error as Error).message);
      }
    }
  } catch (error) {
    report.blocking_reasons.push((error as Error).message);
  }
  if (report.blocking_reasons.length) report.status = 'BLOCKED';
  if (persist) save(resolve(resources, 'intake/asset-source-preflight.json'), report);
  return { report, sources };
}

export async function fetchSources(context: Context, catalog?: FigmaCatalog) {
  const { report, sources } = sourcePreflight(context);
  if (report.status === 'BLOCKED') return report;
  if (!sources.length) return report;
  const path = resolve(context.resources, manifestName);
  let original = readFileSync(path, 'utf8');
  for (const { asset, file, bytes, referenceHashes } of sources) {
    if (bytes) continue;
    const source = asset.source;
    try {
      const approved = catalog?.files.filter(item => item.access_verified && item.file_key === file.file_key &&
        item.revision === file.revision).flatMap(item => item.resources ?? []).filter(item =>
          item.id === source.resource_id && item.node_id === asset.figma_node_id && !item.frame_name && item.usage_policy !== 'REFERENCE_ONLY');
      if (approved && approved.length > 1) throw new Error('Ambiguous approved resource ID');
      const url = source.url ?? approved?.[0]?.url;
      if (!url) throw new Error('Resource ID has no approved download URL');
      if (new URL(url).protocol !== 'https:') throw new Error('Expected HTTPS resource URL');
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = Buffer.from(await response.arrayBuffer());
      const digest = hash(data);
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      const ext = mime === 'image/svg+xml' ? 'svg' : mime?.split('/')[1];
      const target = source.path ?? 'intake/figma-assets/' + digest + '.' + ext;
      const type = contentType(data, target, source.kind);
      if (mime !== type ||
          (source.sha256 && source.sha256 !== digest) ||
          (approved?.[0]?.sha256 && approved[0].sha256 !== digest)) throw new Error('content type or SHA-256 mismatch');
      if (referenceHashes.has(digest)) throw new Error('reference image cannot be used as implementation asset source');
      if (!/^intake\/figma-assets\/[a-zA-Z0-9_.-]+$/.test(target)) throw new Error('invalid download destination');
      const dest = resolve(context.resources, target);
      mkdirSync(dirname(dest), { recursive: true });
      if (realpathSync(dirname(dest)) !== resolve(realpathSync(context.resources), 'intake/figma-assets')) {
        throw new Error('Download directory is outside task resources');
      }
      if (existsSync(dest)) {
        if (hash(readFileSync(resourceFile(context.resources, target).physical)) !== digest) {
          throw new Error('destination contains a different artifact');
        }
      } else {
        writeFileSync(dest, data, { flag: 'wx' });
      }
      if (readFileSync(path, 'utf8') !== original) throw new Error('Manifest changed during fetch');
      Object.assign(source, { path: target, sha256: digest, status: 'LOCAL' });
      save(path, readManifestWithSources(path, sources));
      original = readFileSync(path, 'utf8');
      recordSources(context, sourcePreflight(context).sources);
    } catch (error) {
      report.status = 'BLOCKED';
      report.assets.find(row => row.asset_id === asset.asset_id)!.source_status = 'ERROR';
      report.blocking_reasons.push(asset.asset_id + ': approved Figma source could not be fetched or verified. ' + (error as Error).message);
      save(resolve(context.resources, 'intake/asset-source-preflight.json'), report);
      return report;
    }
  }
  const checked = sourcePreflight(context);
  if (checked.report.status === 'READY' && sources.some(item => !item.bytes)) recordSources(context, checked.sources);
  return checked.report;
}

type Sources = ReturnType<typeof sourcePreflight>['sources'];

function readManifestWithSources(path: string, sources: Sources) {
  const manifest = figmaResourceManifestSchema.parse(read(path));
  if (manifest.schema_version !== 2) throw new Error('Expected manifest v2');
  for (const { asset } of sources) {
    const current = manifest.assets.find(item => item.asset_id === asset.asset_id);
    if (!current || current.figma_node_id !== asset.figma_node_id) throw new Error('Manifest changed during fetch');
    current.source = asset.source;
  }
  return manifest;
}

function recordSources(context: Context, sources: Sources, persist = true) {
  const { resources, contract } = context;
  const project = contract.repository.path;
  const stateRoot = resolve(resources, '../../..');
  const projectId = projectIdFor(project);
  const evidence = resolve(resources, provenanceName);
  const previous = existsSync(evidence) ? read(evidence).assets : [];
  const rows = sources.filter(item => item.bytes).map(({ asset, file, bytes, type }) => {
    const source = asset.source;
    const prior = previous.find((item: { asset_id: string; source_sha256: string; figma_revision: string; figma_node_id: string; figma_file_key: string }) =>
      item.asset_id === asset.asset_id && item.source_sha256 === source.sha256 &&
      item.figma_revision === file.revision && item.figma_node_id === asset.figma_node_id && item.figma_file_key === file.file_key);
    return {
      asset_id: asset.asset_id, source_path: source.path!, source_sha256: source.sha256!,
      figma_file_key: file.file_key, figma_revision: file.revision, figma_node_id: asset.figma_node_id,
      resource_id: source.resource_id ?? null, size: bytes!.length, content_type: type,
      fetched_at: prior?.fetched_at ?? new Date().toISOString(),
      resolution: prior?.resolution, imported: prior?.imported,
    };
  });
  const indexFile = indexPath(stateRoot, projectId);
  const record = { task_id: contract.task_id, manifest_sha256: hash(readFileSync(resolve(resources, manifestName))),
    assets: rows, index: indexFile, index_sha256: '', evidence: [] as string[] };
  if (persist) save(evidence, record);
  return record;
}

export function prepareSources(context: Context) {
  const { resources, contract } = context;
  const { report, sources } = sourcePreflight(context);
  if (report.status === 'BLOCKED') return report.blocking_reasons.join(' ');
  if (!sources.length) return;
  const record = recordSources(context, sources);
  if (sources.some(item => !item.bytes)) return 'Run source-preflight to fetch approved resources before handoff.';
  const { assets: rows, index: indexFile } = record;
  const project = contract.repository.path;
  const projectId = projectIdFor(project);
  const stateRoot = resolve(resources, '../../..');
  if (!existsSync(resolve(project, 'Assets'))) return 'Unity asset index not found. Run asset-index build first.';
  const index = buildAssetIndex(project, projectId, stateRoot);
  record.index_sha256 = hash(readFileSync(indexFile));
  const folder = 'evidence/round-' + String(context.round ?? 1).padStart(3, '0') + '/asset-sources';
  mkdirSync(resolve(resources, folder), { recursive: true });
  const snapshot = folder + '/asset-index.json';
  writeFileSync(resolve(resources, snapshot), readFileSync(indexFile));
  record.evidence.push(manifestName, 'intake/asset-source-preflight.json', provenanceName, snapshot);
  const reasons = [];
  for (const row of rows) {
    const file = resourceFile(resources, row.source_path).physical;
    const bytes = readFileSync(file);
    if (hash(bytes) !== row.source_sha256) throw new Error('Source changed before asset-resolve');
    const result = resolveAsset({ bytes, fileName: file, figma_node_id: row.figma_node_id }, index, project);
    row.resolution = result;
    if (result.status === 'AMBIGUOUS' || result.status === 'ERROR') reasons.push(row.asset_id + ': ' + result.status);
    const log = folder + '/asset-resolve-' + hash(Buffer.from(row.asset_id)) + '.json';
    record.evidence.push(row.source_path, log);
    save(resolve(resources, log), {
      command: ['asset-resolve', '--project', project, '--file', file, '--node', row.figma_node_id,
        '--file-key', row.figma_file_key, '--revision', row.figma_revision],
      source_sha256: row.source_sha256, index_sha256: record.index_sha256, result,
    });
  }
  save(resolve(resources, provenanceName), record);
  return reasons.join(' ') || undefined;
}

export function verifySourceBindings(context: Context, round: number, evidence?: { path: string }[]) {
  const { resources, contract } = context;
  const { report, sources } = sourcePreflight(context);
  if (report.status === 'BLOCKED') throw new Error(report.blocking_reasons.join(' '));
  if (!sources.length) {
    const snapshot = 'evidence/round-' + String(round).padStart(3, '0') + '/asset-sources/asset-index.json';
    if (existsSync(resolve(resources, snapshot))) throw new Error('Approved sources were removed after handoff');
    return [];
  }
  const path = resolve(resources, provenanceName);
  const record = read(path) as ReturnType<typeof recordSources>;
  if (record.manifest_sha256 !== hash(readFileSync(resolve(resources, manifestName)))) {
    throw new Error('Figma manifest changed after handoff');
  }
  const snapshot = 'evidence/round-' + String(round).padStart(3, '0') + '/asset-sources/asset-index.json';
  if (hash(readFileSync(resourceFile(resources, snapshot).physical)) !== record.index_sha256) {
    throw new Error('Unity asset index evidence changed after handoff');
  }
  const project = contract.repository.path;
  const index = buildAssetIndex(project, projectIdFor(project), resolve(resources, '../../..'));
  const bindings = [];
  for (const { asset, bytes } of sources) {
    const row = record.assets.find(item => item.asset_id === asset.asset_id);
    if (!row || !bytes || row.source_sha256 !== hash(bytes) || !['MATCH','NOT_FOUND'].includes(row.resolution?.status)) {
      throw new Error('Missing source resolution for ' + asset.asset_id);
    }
    const log = dirname(snapshot) + '/asset-resolve-' + hash(Buffer.from(row.asset_id)) + '.json';
    const resolution = read(resourceFile(resources, log).physical);
    if (resolution.index_sha256 !== record.index_sha256 || resolution.source_sha256 !== row.source_sha256 ||
        JSON.stringify(resolution.result) !== JSON.stringify(row.resolution)) {
      throw new Error('Asset resolution evidence changed for ' + row.asset_id);
    }
    const result = resolveAsset({ bytes, fileName: row.source_path, figma_node_id: row.figma_node_id }, index, project);
    const actual = result.selected_asset?.path;
    if (!actual || (row.resolution.status === 'MATCH' && row.resolution.selected_asset?.path !== actual)) {
      throw new Error('Unity asset mismatch for ' + asset.asset_id);
    }
    const guid = readFileSync(resolve(project, actual + '.meta'), 'utf8').match(/^guid:\s*([a-f0-9]{32})/im)?.[1];
    if (!guid) throw new Error('Missing Unity GUID for ' + actual);
    row.imported = { path: actual, guid, action: row.resolution.status === 'MATCH' ? 'REUSE' : 'IMPORT' };
    for (const usage of asset.expected_usage) {
      const target = usage.prefab ?? usage.scene ?? contract.state_matrix?.find(s => s.state === usage.state)?.target;
      if (!target?.startsWith('Assets/') || target.split('/').includes('..')) throw new Error('Missing binding target for ' + asset.asset_id);
      const parsed = parseUnityFiles(project, [target]);
      const ref = parsed.references.find(item => {
        const component = item.field === 'm_Sprite' ? 'Image' : item.component_type?.split('.').at(-1);
        const field = item.field_path?.replace(/^MonoBehaviour\./, '');
        const fullPath = item.game_object_path + '/' + component + '.' + field;
        return item.guid === guid && item.asset_path === actual &&
          (!usage.game_object_path || usage.game_object_path === item.game_object_path) &&
          (!usage.component || usage.component === item.component_type || usage.component === component) &&
          (usage.field_path === fullPath || usage.field_path === item.field_path || usage.field_path === field);
      });
      if (!ref || parsed.diagnostics.length) throw new Error('Missing binding for ' + asset.asset_id + ' at ' + usage.field_path);
      bindings.push({ ...ref, asset_id: asset.asset_id, state: usage.state, actual_path: actual,
        actual_guid: guid, status: 'USED', evidence_path: target });
    }
  }
  const bindingPath = 'evidence/round-' + String(round).padStart(3, '0') + '/asset-bindings.json';
  const file = resolve(resources, bindingPath);
  mkdirSync(dirname(file), { recursive: true });
  const existing = existsSync(resolve(resources, 'intake/asset-usage-manifest.json')) && existsSync(file) ? read(file).bindings ?? [] : [];
  const other = existing.filter((item: { asset_id: string }) => !sources.some(s => s.asset.asset_id === item.asset_id));
  const audit = { schema_version: 1, task_id: contract.task_id, manifest_sha256: record.manifest_sha256,
    bindings: [...other, ...bindings], failures: [] };
  if (!evidence) save(file, audit);
  else if (JSON.stringify(audit) !== JSON.stringify(read(file))) throw new Error('Binding evidence changed after source-audit');
  const verified = { ...record, verified_index_sha256: hash(readFileSync(indexPath(resolve(resources, '../../..'), index.project_id))) };
  if (!evidence) save(path, verified);
  else if (!('verified_index_sha256' in record) || JSON.stringify(record) !== JSON.stringify(read(path))) {
    throw new Error('Run source-audit and register the current provenance before submitting PASS');
  }
  const paths = [...new Set([...record.evidence, bindingPath])];
  for (const item of paths) {
    if (evidence && !evidence.some(entry => entry.path === item)) throw new Error('Register ' + item + ' as evidence');
  }
  return paths;
}
