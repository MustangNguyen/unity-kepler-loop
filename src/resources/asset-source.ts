import { z } from 'zod';
import { parseUnityFiles } from '../assets/unity-yaml-parser.js';
import { bindingFailure, compareSprite, createMappedLocatorReader, expectedSprite, type SpriteIdentity } from '../assets/mapped-binding.js';
import { createRuntimeObservationVerifier, type RuntimeCaptureRegistration } from '../assets/runtime-binding-capture.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import { buildAssetIndex, indexPath, projectIdFor, resolveAsset, type AssetIndex, type ResolveInput, type ResolveResult } from '../assets-resolver.js';
import { gitRead } from '../workspace/discovery.js';
import { resourceFile } from '../workspace/resource-file.js';
import { assetUsageManifestSchema, figmaResourceManifestSchema, referenceFrames,
  type TaskContract, type ImplementationPlan, type FigmaResourceManifest, type sourceAssetSchema, type BindingMap } from '../validation/schemas.js';
import { requiredVisualQaCases } from '../visual-qa.js';
import { bindingChecklist } from './binding-map.js';
import type { FigmaCatalog } from './figma-resolver.js';

export type BindingApproval = {
  map: BindingMap;
  sha256: string;
  checkout_fingerprint: string;
  states?: Readonly<Record<string, string>>;
  project?: string;
  registration?: RuntimeCaptureRegistration;
};
type Context = { resources: string; contract: TaskContract; plan?: ImplementationPlan; round?: number; bindingApproval?: BindingApproval };
type SubmittedEvidence = { path: string; sha256?: string };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const manifestName = 'intake/figma-resource-manifest.json';
const selectionName = 'intake/asset-source-selections.json';
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const selectionSchema = z.strictObject({
  path: z.string().startsWith('Assets/').refine(path => !path.includes('\\') &&
    path.split('/').every(part => part && part !== '.' && part !== '..')),
  source_sha256: digestSchema,
  meta_sha256: digestSchema,
  reason: z.string().min(1),
});
const selectionsSchema = z.record(z.string(), selectionSchema);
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
  const mapped = Boolean(context.plan?.binding_map_path || context.bindingApproval);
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
    const { required: legacyRequired, declared, cases, usage } = requirements(context);
    const manifest = existsSync(path) ? figmaResourceManifestSchema.parse(read(path)) : undefined;
    const assets = manifest?.schema_version === 2 ? manifest.assets : [];
    const required = mapped ? new Set(bindingChecklist(context).requiredAssets) : legacyRequired;
    if (!mapped) {
      for (const asset of assets) if (asset.required !== false) required.add(asset.asset_id);
      for (const item of manifest?.resources ?? []) {
        if (item.usage_policy === 'IMPLEMENTATION_REQUIRED') required.add(item.id);
      }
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
        if (!mapped && bindings.some(b => !asset.expected_usage.some(u => u.state === b.state && u.field_path === b.field_path &&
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
  const project = context.bindingApproval?.project ?? contract.repository.path;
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
      resolution: prior?.resolution, imported: prior?.imported, import_path: undefined as string | undefined,
    };
  });
  const indexFile = indexPath(stateRoot, projectId);
  const record = { task_id: contract.task_id, round: context.round ?? 1, new_import_folders: [] as string[], manifest_sha256: hash(readFileSync(resolve(resources, manifestName))),
    assets: rows, index: indexFile, index_sha256: '', evidence: [] as string[] };
  if (persist) save(evidence, record);
  return record;
}

function resolveSourceCandidate(resources: string, id: string, input: ResolveInput, index: AssetIndex, project: string) {
  const result = resolveAsset(input, index, project);
  const path = resolve(resources, selectionName);
  const choices = existsSync(path) ? selectionsSchema.parse(read(resourceFile(resources, selectionName).physical)) : {};
  const selection = Object.hasOwn(choices, id) ? choices[id] : undefined;
  if (!selection) return { ...result, selection };
  const candidate = result.candidates.find(item => item.path === selection.path && item.method === 'byte_sha256');
  const invalid = id + ': configured selection is not a verified byte-identical candidate';
  if (!candidate || hash(input.bytes) !== selection.source_sha256) throw new Error(invalid);
  const bytes = readFileSync(resourceFile(project, selection.path).physical);
  const meta = readFileSync(resourceFile(project, selection.path + '.meta').physical);
  const guid = meta.toString('utf8').match(/^guid:\s*([a-f0-9]{32})/im)?.[1];
  if (!guid || hash(bytes) !== selection.source_sha256 || hash(meta) !== selection.meta_sha256) throw new Error(invalid);
  return { ...result, status: 'MATCH' as const, selected_asset: { path: candidate.path, guid }, selection };
}

function importPath(assetId: string, sourcePath: string) {
  const name = /^[a-zA-Z0-9_-]+$/.test(assetId) ? assetId : hash(Buffer.from(assetId));
  const ext = extname(sourcePath).toLowerCase();
  if (!/^\.[a-z0-9]+$/.test(ext)) throw new Error('Invalid import file extension');
  return 'Assets/Figma/' + name + ext;
}

function preparedImport(resources: string, record: ReturnType<typeof recordSources>, row: ReturnType<typeof recordSources>['assets'][number]) {
  if ((row.resolution?.status !== 'NOT_FOUND' &&
      (row.resolution?.status !== 'MATCH' || row.resolution.selected_asset?.path !== row.import_path)) || !row.import_path ||
      row.import_path !== importPath(row.asset_id, row.source_path)) return;
  const folder = 'evidence/round-' + String(record.round).padStart(3, '0') + '/asset-sources';
  const log = folder + '/asset-resolve-' + hash(Buffer.from(row.asset_id)) + '.json';
  const proof = read(resourceFile(resources, log).physical);
  if (!record.index_sha256 || proof.index_sha256 !== record.index_sha256 ||
      proof.source_sha256 !== row.source_sha256 || proof.import_path !== row.import_path ||
      JSON.stringify(proof.result) !== JSON.stringify(row.resolution)) return;
  return row.import_path;
}

function verifiedSharedImport(resources: string, record: ReturnType<typeof recordSources>,
  row: ReturnType<typeof recordSources>['assets'][number], result: ResolveResult, project: string) {
  const path = result.selected_asset?.path;
  if (row.resolution?.status !== 'NOT_FOUND' || result.status !== 'MATCH' || !path ||
      !result.candidates.some(candidate => candidate.path === path && candidate.method === 'byte_sha256')) return false;
  const owner = record.assets.find(asset => asset.asset_id !== row.asset_id &&
    asset.source_sha256 === row.source_sha256 && asset.import_path === path);
  return !!owner && preparedImport(resources, record, owner) === path &&
    hash(readFileSync(resourceFile(project, path).physical)) === row.source_sha256;
}

function existingPath(project: string, path: string, directory = false) {
  const full = resolve(project, path);
  try {
    const stat = lstatSync(full);
    return (directory ? stat.isDirectory() : stat.isFile()) &&
      realpathSync(full) === resolve(realpathSync(project), path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

export function effectiveTargetPaths(resources: string, contract: TaskContract) {
  const base = contract.repository.target_paths;
  const path = resolve(resources, provenanceName);
  if (!existsSync(path)) return base;
  const record: ReturnType<typeof recordSources> = read(resourceFile(resources, provenanceName).physical);
  const manifestPath = resolve(resources, manifestName);
  if (record.task_id !== contract.task_id || !existsSync(manifestPath) ||
      record.manifest_sha256 !== hash(readFileSync(resourceFile(resources, manifestName).physical))) return base;
  const manifest = figmaResourceManifestSchema.parse(read(manifestPath));
  if (manifest.task_id !== contract.task_id || manifest.status !== 'RESOLVED' || manifest.schema_version !== 2) return base;
  const project = contract.repository.path;
  const imports = new Set<string>();
  for (const row of record.assets) {
    if (!row.import_path || row.import_path !== importPath(row.asset_id, row.source_path) ||
        !existingPath(project, row.import_path)) continue;
    const target = preparedImport(resources, record, row);
    const asset = manifest.assets.find(item => item.asset_id === row.asset_id);
    if (!target || !asset || asset.source.status !== 'LOCAL' || asset.source.path !== row.source_path ||
        asset.source.sha256 !== row.source_sha256 || asset.figma_node_id !== row.figma_node_id ||
        hash(readFileSync(resourceFile(project, target).physical)) !== row.source_sha256) continue;
    imports.add(target);
    if (existingPath(project, target + '.meta')) imports.add(target + '.meta');
  }
  if (imports.size) {
    const folder = 'Assets/Figma';
    if (record.new_import_folders?.includes(folder) && existingPath(project, folder, true) && existingPath(project, folder + '.meta') &&
        /^folderAsset: yes\r?$/m.test(readFileSync(resolve(project, folder + '.meta'), 'utf8'))) {
      imports.add(folder + '.meta');
    }
  }
  return [...base, ...[...imports].sort()];
}

export function resolveSelectedSource(resources: string, id: string, file: string, index: AssetIndex, project: string,
  provenance: { taskId: string; node?: string; fileKey?: string; revision?: string }) {
  const manifest = figmaResourceManifestSchema.parse(read(resourceFile(resources, manifestName).physical));
  const assets = manifest.schema_version === 2 ? manifest.assets.filter(asset => asset.asset_id === id) : [];
  const asset = assets[0];
  const approvedFile = asset && manifest.figma_files.find(item => item.file_key === provenance.fileKey &&
    (!asset.file_key || asset.file_key === item.file_key) && item.revision === provenance.revision);
  if (assets.length !== 1 || !approvedFile || approvedFile.access_verified === false ||
      manifest.task_id !== provenance.taskId || manifest.status !== 'RESOLVED' || asset.source.status !== 'LOCAL' ||
      asset.figma_node_id !== provenance.node || !asset.source.path) {
    throw new Error(id + ': selection requires approved source provenance');
  }
  const physical = resourceFile(resources, asset.source.path).physical;
  if (realpathSync(file) !== physical) throw new Error(id + ': file does not match the approved source path');
  const bytes = readFileSync(physical);
  if (hash(bytes) !== asset.source.sha256) throw new Error(id + ': approved source changed');
  const result = resolveSourceCandidate(resources, id, { bytes, fileName: physical, figma_node_id: asset.figma_node_id }, index, project);
  const record: ReturnType<typeof recordSources> = read(resourceFile(resources, provenanceName).physical);
  if (record.task_id !== provenance.taskId ||
      record.manifest_sha256 !== hash(readFileSync(resourceFile(resources, manifestName).physical))) {
    throw new Error(id + ': source provenance is stale; prepare sources before implementation');
  }
  const row = record.assets.find(item => item.asset_id === id);
  if (!row || row.source_path !== asset.source.path || row.source_sha256 !== asset.source.sha256 ||
      row.figma_node_id !== asset.figma_node_id || row.figma_file_key !== provenance.fileKey ||
      row.figma_revision !== provenance.revision) throw new Error(id + ': prepared source does not match');
  const import_path = preparedImport(resources, record, row);
  if (result.status === 'NOT_FOUND' && !import_path) throw new Error(id + ': no prepared import destination');
  if (result.status === 'MATCH' && result.selected_asset?.path !== (import_path ?? row.resolution?.selected_asset?.path) &&
      !verifiedSharedImport(resources, record, row, result, project)) {
    throw new Error(id + ': asset resolution changed after preparation');
  }
  if (JSON.stringify(result.selection) !== JSON.stringify(row.resolution?.selection)) {
    throw new Error(id + ': task selection changed after preparation');
  }
  return { result, import_path, sourceSha256: row.source_sha256 };
}

export function prepareSources(context: Context) {
  const { resources, contract } = context;
  const { report, sources } = sourcePreflight(context);
  if (report.status === 'BLOCKED') return report.blocking_reasons.join(' ');
  if (!sources.length) return;
  if (sources.some(item => !item.bytes)) return 'Run source-preflight to fetch approved resources before handoff.';
  const record = recordSources(context, sources, false);
  const { assets: rows, index: indexFile } = record;
  const project = context.bindingApproval?.project ?? contract.repository.path;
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
  const destinations = new Set<string>();
  if (existsSync(resolve(resources, selectionName))) record.evidence.push(selectionName);
  for (const row of rows) {
    const file = resourceFile(resources, row.source_path).physical;
    const bytes = readFileSync(file);
    if (hash(bytes) !== row.source_sha256) throw new Error('Source changed before asset-resolve');
    const result = resolveSourceCandidate(resources, row.asset_id, { bytes, fileName: file, figma_node_id: row.figma_node_id }, index, project);
    row.resolution = result;
    const destination = importPath(row.asset_id, row.source_path);
    const verifiedLegacy = result.status === 'MATCH' && result.selected_asset?.path === destination &&
      result.candidates.some(item => item.path === destination && item.method === 'byte_sha256') &&
      hash(readFileSync(resourceFile(project, destination).physical)) === row.source_sha256;
    if (result.status === 'NOT_FOUND' || verifiedLegacy) {
      if (destinations.has(destination) || (!verifiedLegacy && (existsSync(resolve(project, destination)) ||
          existsSync(resolve(project, destination + '.meta'))))) {
        reasons.push(row.asset_id + ': import destination already exists');
      } else {
        destinations.add(destination);
        row.import_path = destination;
      }
    }
    if (result.status === 'AMBIGUOUS' || result.status === 'ERROR') reasons.push(row.asset_id + ': ' + result.status);
    const log = folder + '/asset-resolve-' + hash(Buffer.from(row.asset_id)) + '.json';
    record.evidence.push(row.source_path, log);
    save(resolve(resources, log), {
      command: ['asset-resolve', '--project', project, '--file', file, '--node', row.figma_node_id,
        '--task', contract.task_id, '--asset-id', row.asset_id,
        '--file-key', row.figma_file_key, '--revision', row.figma_revision],
      source_sha256: row.source_sha256, index_sha256: record.index_sha256, import_path: row.import_path, result,
    });
  }
  if (destinations.size) {
    const folderMeta = 'Assets/Figma.meta';
    if (!existsSync(resolve(project, folderMeta)) ||
        (existsSync(resolve(project, '.git')) && !gitRead(project, 'ls-files', '--', folderMeta).trim())) {
      record.new_import_folders.push('Assets/Figma');
    }
  }
  save(resolve(resources, provenanceName), record);
  return reasons.join(' ') || undefined;
}

type ExpectedUsage = Sources[number]['asset']['expected_usage'][number];

function bindingAuditContext({ resources, contract, bindingApproval }: Context, round: number, persist: boolean) {
  const path = resolve(resources, provenanceName);
  const record = read(resourceFile(resources, provenanceName).physical) as ReturnType<typeof recordSources>;
  if (record.task_id !== contract.task_id || record.manifest_sha256 !== hash(readFileSync(resourceFile(resources, manifestName).physical))) {
    throw new Error('Figma manifest changed after handoff');
  }
  const snapshot = 'evidence/round-' + String(round).padStart(3, '0') + '/asset-sources/asset-index.json';
  if ((record.round !== undefined && record.round !== round) ||
      hash(readFileSync(resourceFile(resources, snapshot).physical)) !== record.index_sha256) {
    throw new Error('Unity asset index evidence changed after handoff or provenance belongs to another round');
  }
  const project = bindingApproval?.project ?? contract.repository.path;
  const index = buildAssetIndex(project, projectIdFor(project), resolve(resources, '../../..'), persist);
  return { resources, snapshot, project, index, record, path };
}

function resolveBindingSource(audit: ReturnType<typeof bindingAuditContext>, source: Sources[number]) {
  const { asset, bytes } = source;
  const { resources, project, record, snapshot, index } = audit;
  const row = record.assets.find(item => item.asset_id === asset.asset_id);
  if (!row || !bytes || row.source_sha256 !== hash(bytes) || !['MATCH','NOT_FOUND'].includes(row.resolution?.status)) {
    throw new Error('Missing source resolution for ' + asset.asset_id);
  }
  const log = dirname(snapshot) + '/asset-resolve-' + hash(Buffer.from(row.asset_id)) + '.json';
  const resolution = read(resourceFile(resources, log).physical);
  if (resolution.index_sha256 !== record.index_sha256 || resolution.source_sha256 !== row.source_sha256 || resolution.import_path !== row.import_path ||
      JSON.stringify(resolution.result) !== JSON.stringify(row.resolution)) {
    throw new Error('Asset resolution evidence changed for ' + row.asset_id);
  }
  const result = resolveSourceCandidate(resources, row.asset_id, {
    bytes, fileName: row.source_path, figma_node_id: row.figma_node_id,
  }, index, project);
  if (JSON.stringify(result.selection) !== JSON.stringify(row.resolution.selection)) {
    throw new Error('Asset selection changed after handoff for ' + row.asset_id);
  }
  const actual = result.selected_asset?.path;
  if (!actual || (row.resolution.status === 'MATCH' && row.resolution.selected_asset?.path !== actual)) {
    throw new Error('Unity asset mismatch for ' + asset.asset_id + ' (' + result.status + ')');
  }
  const sharedImport = verifiedSharedImport(resources, record, row, result, project);
  if (row.resolution.status === 'NOT_FOUND' && actual.startsWith('Assets/Figma/') &&
      actual !== preparedImport(resources, record, row) && !sharedImport) {
    throw new Error('Unexpected import path for ' + asset.asset_id);
  }
  resourceFile(project, actual);
  const guid = readFileSync(resourceFile(project, actual + '.meta').physical, 'utf8').match(/^guid:\s*([a-f0-9]{32})/im)?.[1];
  if (!guid) throw new Error('Missing Unity GUID for ' + actual);
  const imported = !sharedImport && (row.import_path === actual || row.resolution.status !== 'MATCH');
  row.imported = { path: actual, guid, action: imported ? 'IMPORT' : 'REUSE' };
  return { actual, guid };
}

function bindingTarget(contract: TaskContract, usage: ExpectedUsage) {
  return usage.prefab ?? usage.scene ?? contract.state_matrix?.find(state => state.state === usage.state)?.target;
}

function bindingResult(contract: TaskContract, assetId: string, usage: ExpectedUsage, source: { actual: string; guid: string }) {
  const target = bindingTarget(contract, usage);
  if (!target?.startsWith('Assets/') || target.includes('\\') || target.split('/').includes('..')) {
    return { ok: false as const, code: 'MISSING_TARGET', target, reason: 'Missing binding target for ' + assetId };
  }
  const project = contract.repository.path;
  try { resourceFile(project, target); }
  catch {
    return { ok: false as const, code: 'TARGET_UNAVAILABLE', target, reason: 'Binding target is missing or outside the checkout: ' + target };
  }
  const parsed = parseUnityFiles(project, [target]);
  if (parsed.diagnostics.length) {
    return { ok: false as const, code: 'INVALID_TARGET', target, reason: parsed.diagnostics.join(' ') };
  }
  const fields = parsed.references.filter(item => {
    const component = item.field === 'm_Sprite' ? 'Image' : item.component_type?.split('.').at(-1);
    const field = item.field_path?.replace(/^MonoBehaviour\./, '');
    const fullPath = item.game_object_path + '/' + component + '.' + field;
    return (!usage.game_object_path || usage.game_object_path === item.game_object_path) &&
      (!usage.component || usage.component === item.component_type || usage.component === component) &&
      (usage.field_path === fullPath || usage.field_path === item.field_path || usage.field_path === field);
  });
  const ref = fields.find(item => item.guid === source.guid && item.asset_path === source.actual);
  if (!ref) {
    const code = !fields.length ? 'MISSING_BINDING' : fields.some(item => item.guid === source.guid)
      ? 'WRONG_ASSET_PATH' : 'WRONG_GUID';
    const reason = code === 'MISSING_BINDING' ? 'Missing binding for ' + assetId + ' at ' + usage.field_path
      : code === 'WRONG_GUID' ? 'Serialized field contains a different GUID' : 'Serialized GUID resolves to a different or unavailable asset path';
    return { ok: false as const, code, target, reason, expected_guid: source.guid, expected_path: source.actual,
      observed: fields.map(item => ({ guid: item.guid, file_id: item.file_id, path: item.asset_path, game_object_path: item.game_object_path })) };
  }
  return { ok: true as const, binding: { ...ref, asset_id: assetId, state: usage.state, actual_path: source.actual,
    actual_guid: source.guid, status: 'USED', evidence_path: target } };
}

type BindingDiagnostic = {
  asset_id: string;
  state: string | null;
  field_path: string | null;
  status: 'VERIFIED_SERIALIZED' | 'BLOCKED' | 'UNRESOLVED';
  target?: string;
  game_object_path?: string;
  component?: string;
  code?: string;
  reason?: string;
  evidence?: Extract<ReturnType<typeof bindingResult>, { ok: true }>['binding'];
  expected_guid?: string;
  expected_path?: string;
  observed?: { guid?: string; file_id?: string; path?: string; game_object_path?: string }[];
};

export function diagnoseSourceBindings(context: Context, round: number, errors: string[] = []) {
  if (context.bindingApproval) return auditMappedBindings(context, context.bindingApproval, round, errors).diagnostic;
  const { resources, contract } = context;
  const { report, sources } = sourcePreflight(context, false);
  const ids = new Set(report.assets.map(asset => asset.asset_id));
  const usages = new Map<string, ExpectedUsage[]>();
  const addUsage = (id: string, usage: ExpectedUsage) => {
    const list = usages.get(id) ?? [];
    // Preflight joins approved usages by state and field; the manifest carries the mapped Unity hierarchy.
    if (!list.some(item => item.state === usage.state && item.field_path === usage.field_path &&
        (!usage.prefab || !item.prefab || usage.prefab === item.prefab) &&
        (!usage.scene || !item.scene || usage.scene === item.scene))) list.push(usage);
    usages.set(id, list);
  };
  const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
  const global = [...errors];
  try {
    const { required } = requirements(context);
    for (const id of required) ids.add(id);
  } catch (error) { global.push(errorMessage(error)); }
  try {
    const manifest = figmaResourceManifestSchema.parse(read(resourceFile(resources, manifestName).physical));
    if (manifest.schema_version === 2) {
      for (const asset of manifest.assets) if (asset.required !== false) ids.add(asset.asset_id);
      for (const asset of manifest.assets) {
        if (ids.has(asset.asset_id)) {
          const list = usages.get(asset.asset_id) ?? [];
          usages.set(asset.asset_id, [...list, ...asset.expected_usage]);
        }
      }
    }
    for (const item of manifest.resources) if (item.usage_policy === 'IMPLEMENTATION_REQUIRED') ids.add(item.id);
  } catch (error) { global.push(errorMessage(error)); }
  for (const asset of contract.design_reference?.assets ?? []) {
    if (asset.required !== false) ids.add(asset.asset_id);
    if (ids.has(asset.asset_id)) for (const usage of asset.expected_usage) addUsage(asset.asset_id, usage);
  }
  for (const state of contract.state_matrix ?? []) {
    for (const binding of state.bindings) {
      if (ids.has(binding.asset_id)) addUsage(binding.asset_id, { state: state.state, field_path: binding.field_path, prefab: state.target });
    }
  }
  global.push(...report.blocking_reasons.filter(reason => ![...ids].some(id => reason.startsWith(id + ': '))));
  let audit: ReturnType<typeof bindingAuditContext> | undefined;
  if (sources.length && !global.length) {
    try { audit = bindingAuditContext(context, round, false); }
    catch (error) { global.push(errorMessage(error)); }
  }
  const results = [...ids].flatMap<BindingDiagnostic>(id => {
    const source = sources.find(entry => entry.asset.asset_id === id);
    const checks = usages.get(id) ?? [];
    const sourceReason = report.blocking_reasons.find(reason => reason.startsWith(id + ': '));
    let resolved: ReturnType<typeof resolveBindingSource> | undefined;
    let resolutionError: string | undefined;
    if (audit && source) {
      try { resolved = resolveBindingSource(audit, source); }
      catch (error) { resolutionError = errorMessage(error); }
    }
    const blocked = (code: string, reason: string) => ({ status: 'BLOCKED' as const, code, reason });
    if (!checks.length) return [{ asset_id: id, state: null, field_path: null,
      ...blocked('MISSING_USAGE_MAPPING', sourceReason ?? 'No expected state/field usage is declared for this asset') }];
    return checks.map(usage => {
      const row = { asset_id: id, state: usage.state, field_path: usage.field_path,
        game_object_path: usage.game_object_path, component: usage.component,
        target: bindingTarget(contract, usage) };
      if (sourceReason) return { ...row, ...blocked('SOURCE_PREFLIGHT', sourceReason) };
      if (global.length) return { ...row, ...blocked('AUDIT_CONTEXT', global.join(' ')) };
      if (!source) return { ...row, ...blocked('MISSING_SOURCE', 'No verified implementation source for ' + id) };
      if (!resolved) return { ...row, ...blocked('SOURCE_RESOLUTION', resolutionError ?? 'Missing source resolution for ' + id) };
      try {
        const result = bindingResult(contract, id, usage, resolved);
        if (result.ok) return { ...row, status: 'VERIFIED_SERIALIZED' as const, evidence: result.binding };
        const { ok: _ok, ...failure } = result;
        return { ...row, ...failure, status: 'UNRESOLVED' as const };
      } catch (error) {
        return { ...row, ...blocked('TARGET_READ_ERROR', errorMessage(error)) };
      }
    });
  });
  const counts = { total: results.length, verified: 0, blocked: 0, unresolved: 0 };
  for (const result of results) {
    if (result.status === 'VERIFIED_SERIALIZED') counts.verified++;
    else if (result.status === 'BLOCKED') counts.blocked++;
    else counts.unresolved++;
  }
  return { task_id: contract.task_id, round, mode: 'diagnostic', counts, errors: [...new Set(global)], results };
}

export function verifySourceBindings(context: Context, round: number, evidence?: SubmittedEvidence[]) {
  if (context.bindingApproval) return verifyMappedBindings(context, context.bindingApproval, round, evidence);
  const { resources, contract } = context;
  const { report, sources } = sourcePreflight(context);
  if (report.status === 'BLOCKED') throw new Error(report.blocking_reasons.join(' '));
  if (!sources.length) {
    const snapshot = 'evidence/round-' + String(round).padStart(3, '0') + '/asset-sources/asset-index.json';
    if (existsSync(resolve(resources, snapshot))) throw new Error('Approved sources were removed after handoff');
    return [];
  }
  const auditContext = bindingAuditContext(context, round, true);
  const { record, index, path } = auditContext;
  const bindings = [];
  for (const source of sources) {
    const resolved = resolveBindingSource(auditContext, source);
    for (const usage of source.asset.expected_usage) {
      const result = bindingResult(contract, source.asset.asset_id, usage, resolved);
      if (!result.ok) throw new Error(result.reason);
      bindings.push(result.binding);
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

type MappedBinding = BindingMap['bindings'][number];
type MappedCheck = MappedBinding['state_checks'][number];
type BindingFailure = ReturnType<typeof bindingFailure>;

function auditMappedBindings(context: Context, approval: BindingApproval, round: number, errors: string[], evidence?: SubmittedEvidence[]) {
  const { resources, contract } = context;
  const { map, sha256, checkout_fingerprint, registration } = approval;
  const { report, sources } = sourcePreflight(context, false);
  const project = approval.project ?? contract.repository.path;
  const global = [...errors, ...report.blocking_reasons.filter(reason =>
    !report.assets.some(asset => reason.startsWith(asset.asset_id + ': ')))];
  const readLocator = createMappedLocatorReader(project);
  const verifyRuntime = createRuntimeObservationVerifier({ resources, project, taskId: contract.task_id, round,
    mappingSha256: sha256, checkoutFingerprint: checkout_fingerprint, registration, evidence });
  const paths = new Set<string>();
  let audit: ReturnType<typeof bindingAuditContext> | undefined;
  if (!global.length && sources.length) {
    try { audit = bindingAuditContext(context, round, false); }
    catch (error) { global.push((error as Error).message); }
  }
  const resolved = new Map<string, ReturnType<typeof resolveBindingSource> | BindingFailure>();
  function sourceFor(assetId: string) {
    const cached = resolved.get(assetId);
    if (cached) return cached;
    const source = sources.find(item => item.asset.asset_id === assetId);
    const preflightError = report.blocking_reasons.find(reason => reason.startsWith(assetId + ': '));
    let result: ReturnType<typeof resolveBindingSource> | BindingFailure;
    if (global.length) result = bindingFailure('AUDIT_CONTEXT', global.join(' '), true);
    else if (!audit || !source) result = bindingFailure('MISSING_SOURCE', preflightError ?? 'Missing approved asset source ' + assetId, true);
    else {
      try { result = resolveBindingSource(audit, source); }
      catch (error) { result = bindingFailure('SOURCE_RESOLUTION', (error as Error).message, true); }
    }
    resolved.set(assetId, result);
    return result;
  }
  function inspect(binding: MappedBinding) {
    const { asset_id, verification, target, expected_sprite } = binding;
    const located = readLocator(target.path, verification.kind === 'serialized' ? verification.locator : verification.source);
    if (!located.ok) return located;
    const source = sourceFor(asset_id);
    if ('ok' in source) return source;
    let expected;
    try { expected = expectedSprite(project, source.actual, source.guid.toLowerCase(), expected_sprite); }
    catch (error) { return bindingFailure('SPRITE_ID_UNAVAILABLE', (error as Error).message, true); }
    const { reference } = located;
    const checked = compareSprite(expected, { path: reference.asset_path, guid: reference.guid, file_id: reference.file_id });
    return { ...checked, expected, observed: reference };
  }
  function runtime(binding: MappedBinding, check: MappedCheck, expected: SpriteIdentity) {
    const result = verifyRuntime(binding, check, expected);
    if (result.ok) for (const path of result.evidencePaths) paths.add(path);
    return result;
  }

  const usesByBinding = new Map<string, BindingMap['usages']>();
  for (const usage of map.usages) {
    const uses = usesByBinding.get(usage.binding_id) ?? [];
    uses.push(usage);
    usesByBinding.set(usage.binding_id, uses);
  }
  const projected = new Map<string, Record<string, unknown> & { status: string }>();
  const groups = new Map<string, { code: string; reason: string; target: string; usage_ids: string[] }>();
  const bindings = map.bindings.map(binding => {
    const serialized = inspect(binding);
    const observations = new Map<string, ReturnType<typeof runtime> | BindingFailure>();
    for (const usage of usesByBinding.get(binding.id) ?? []) {
      const check = binding.state_checks.find(item => item.id === usage.state_check_id);
      const row = { usage_id: usage.usage_id, binding_id: binding.id, asset_id: binding.asset_id,
        state: approval.states?.[usage.usage_id] ?? check?.state ?? null, target: binding.target.path,
        state_check_id: usage.state_check_id };
      let result: typeof serialized | ReturnType<typeof runtime> = serialized;
      if (serialized.ok && binding.verification.kind === 'runtime') {
        const key = check?.id ?? '';
        const observed = observations.get(key) ?? (check && serialized.expected ? runtime(binding, check, serialized.expected) :
          bindingFailure('MISSING_VERIFICATION', 'Runtime usage has no approved state check'));
        observations.set(key, observed);
        result = observed;
      }
      if (result.ok) {
        projected.set(usage.usage_id, { ...row,
          status: binding.verification.kind === 'serialized' ? 'VERIFIED_SERIALIZED' : 'VERIFIED_RUNTIME' });
      } else {
        const key = JSON.stringify([binding.target.path, result.code, result.reason]);
        const group = groups.get(key) ?? { code: result.code, reason: result.reason, target: binding.target.path, usage_ids: [] };
        group.usage_ids.push(usage.usage_id);
        groups.set(key, group);
        projected.set(usage.usage_id, { ...row, status: result.blocked ? 'BLOCKED' : 'UNRESOLVED',
          code: result.code, reason: result.reason });
      }
    }
    return { id: binding.id, binding_id: binding.id, asset_id: binding.asset_id, target: binding.target.path,
      status: serialized.ok ? 'USED' : 'MISSING', serialized, observations: Object.fromEntries(observations) };
  });
  const results = map.usages.map(usage => projected.get(usage.usage_id) ?? {
    usage_id: usage.usage_id, binding_id: usage.binding_id, status: 'UNRESOLVED', code: 'MISSING_USAGE_MAPPING' });
  const counts = { total: results.length, verified: 0, blocked: 0, unresolved: 0,
    bindings: bindings.length, sources_total: report.assets.length, sources_verified: sources.filter(item => item.bytes).length };
  for (const result of results) {
    if (result.status.startsWith('VERIFIED_')) counts.verified++;
    else if (result.status === 'BLOCKED') counts.blocked++;
    else counts.unresolved++;
  }
  const artifact = { schema_version: 2, task_id: contract.task_id, round, binding_map_sha256: sha256,
    checkout_fingerprint, manifest_sha256: audit?.record.manifest_sha256, bindings, results, failures: [...groups.values()],
    summary: {
      sources: { total: counts.sources_total, verified: counts.sources_verified },
      usages: { total: counts.total, verified: counts.verified, blocked: counts.blocked, unresolved: counts.unresolved },
      physical_bindings: counts.bindings,
    } };
  return { artifact, audit, paths, diagnostic: { ...artifact, mode: 'diagnostic', counts, errors: [...new Set(global)] } };
}

function verifyMappedBindings(context: Context, approval: BindingApproval, round: number, evidence?: SubmittedEvidence[]) {
  const summary = auditMappedBindings(context, approval, round, [], evidence);
  const { artifact, diagnostic, audit, paths } = summary;
  if (!audit || diagnostic.errors.length || diagnostic.counts.verified !== diagnostic.counts.total) {
    const reasons = diagnostic.failures.map(group =>
      group.code + ': ' + group.reason + ' (' + group.usage_ids.join(', ') + ')');
    throw new Error([...diagnostic.errors, ...reasons].join('\n') || 'No verified binding audit context.');
  }
  const { resources } = context;
  const bindingPath = 'evidence/round-' + String(round).padStart(3, '0') + '/asset-bindings.json';
  const file = resolve(resources, bindingPath);
  const provenance = { ...audit.record, binding_map_sha256: approval.sha256, checkout_fingerprint: approval.checkout_fingerprint };
  const registered = [...new Set([...audit.record.evidence, bindingPath, ...paths])];
  if (!evidence) {
    mkdirSync(dirname(file), { recursive: true });
    save(file, artifact);
    save(audit.path, provenance);
  } else {
    if (JSON.stringify(artifact) !== JSON.stringify(read(resourceFile(resources, bindingPath).physical)) ||
        JSON.stringify(provenance) !== JSON.stringify(read(resourceFile(resources, provenanceName).physical))) {
      throw new Error('Binding or provenance evidence changed. Rerun source-audit on the approved candidate.');
    }
    for (const path of registered) {
      const entry = evidence.find(item => item.path === path);
      if (!entry || (entry.sha256 && entry.sha256 !== hash(readFileSync(resourceFile(resources, path).physical)))) {
        throw new Error('Register current ' + path + ' as evidence');
      }
    }
  }
  return registered;
}
