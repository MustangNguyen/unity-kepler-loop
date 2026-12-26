import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskContractSchema, visualQaCaseSchema, type TaskContract } from './validation/schemas.js';
import type { z } from 'zod';
import { openDatabase } from './state/database.js';
import { approvedBindingMap } from './orchestration/handoff.js';
import { runtimeFixtureCaptured } from './assets/runtime-binding-capture.js';

export type VisualQaStatus = 'PASS' | 'FAIL' | 'BLOCKED';
export type VisualQaCase = z.infer<typeof visualQaCaseSchema>;
type Bbox = [number, number, number, number];
type RegionResult = {
  id: string; bbox: Bbox; similarity: number | null; threshold: number | null;
  status: VisualQaStatus | 'REPORT_ONLY'; reason?: string;
  effective_pixels?: number; diff_image?: string; mask_image?: string;
};
export interface VisualQaResult {
  schema_version: 1 | 2; task_id: string; case_id: string; status: VisualQaStatus;
  tool: { name: string; version: string; source_revision: string };
  reference: { path: string; figma_file_key: string; figma_revision: string; figma_node_id: string; sha256?: string };
  implementation: { path: string; sha256?: string; unity_scene?: string; capture_mode?: string };
  metrics: { similarity: number | null; difference: number | null; threshold: number | null };
  case_sha256?: string;
  output_sha256?: Record<string, string>;
  binding_evidence_sha256?: string;
  whole_image?: { status: VisualQaStatus; required: boolean };
  static_regions?: RegionResult[];
  dynamic_regions?: RegionResult[];
  asset_regions?: Array<{
    figma_node_id: string; required_asset_id: string; usage_id?: string; binding_id?: string; state?: string;
    similarity: number | null; threshold: number; status: VisualQaStatus; binding_status: VisualQaStatus;
    binding_observation?: string; blocking_reason?: string;
  }>;
  outputs: { diff_image?: string; heatmap?: string };
  blocking_reason: string | null;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const toolRoot = resolve(packageRoot, 'tools');
const toolVersion = '1.1.0';
const toolRevision = () => {
  const hash = createHash('sha256');
  for (const file of ['cli.py', 'engine.py', 'regions.py', 'requirements.txt']) {
    const path = resolve(toolRoot, 'visual_qa', file); if (existsSync(path)) hash.update(readFileSync(path));
  }
  return hash.digest('hex').slice(0, 16);
};
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as any;
const taskRoot = (stateRoot: string, taskId: string) => resolve(stateRoot, 'resources/tasks', taskId);
const caseDigest = (item: VisualQaCase) => createHash('sha256').update(JSON.stringify(item)).digest('hex');

function intersection(a: Bbox, b: Bbox): Bbox | undefined {
  const x = Math.max(a[0], b[0]), y = Math.max(a[1], b[1]);
  const width = Math.min(a[0] + a[2], b[0] + b[2]) - x;
  const height = Math.min(a[1] + a[3], b[1] + b[3]) - y;
  return width > 0 && height > 0 ? [x, y, width, height] : undefined;
}

function isCovered(box: Bbox, masks: Bbox[]) {
  const clipped = masks.flatMap(mask => {
    const overlap = intersection(box, mask);
    return overlap ? [overlap] : [];
  });
  const [x, y, width, height] = box;
  const edges = [...new Set([x, x + width, ...clipped.flatMap(mask => [mask[0], mask[0] + mask[2]])])].sort((a, b) => a - b);
  return edges.slice(0, -1).every(left => {
    const spans = clipped.filter(mask => mask[0] <= left && mask[0] + mask[2] > left).sort((a, b) => a[1] - b[1]);
    let end = y;
    for (const span of spans) {
      if (span[1] > end) break;
      end = Math.max(end, span[1] + span[3]);
    }
    return end >= y + height;
  });
}

function geometryError(item: VisualQaCase, viewport: [number, number]) {
  const regions = item.regions;
  if (regions && (viewport[0] !== item.viewport.width * item.viewport.scale || viewport[1] !== item.viewport.height * item.viewport.scale)) {
    return 'Image dimensions differ from the approved viewport.';
  }
  const withinViewport = ([x, y, width, height]: Bbox) => x + width <= viewport[0] && y + height <= viewport[1];
  const rects = [...(regions?.static ?? []), ...(regions?.dynamic ?? [])];
  if (new Set(rects.map(region => region.id)).size !== rects.length) return 'Duplicate region IDs.';
  if (![...rects, ...(item.asset_regions ?? [])].every(region => withinViewport(region.bbox))) return 'Region outside the viewport.';
  for (const region of regions?.static ?? []) {
    const masks = region.masks ?? [];
    if (!masks.every(withinViewport)) return `${region.id}: mask outside the viewport.`;
    if (isCovered(region.bbox, masks)) return `${region.id}: static region has no unmasked pixels.`;
    for (const dynamic of regions?.dynamic ?? []) {
      const overlap = intersection(region.bbox, dynamic.bbox);
      if (overlap && !isCovered(overlap, masks)) return `${region.id}: mask must cover overlapping dynamic region ${dynamic.id}.`;
    }
  }
  if (regions && !regions.whole_image_required && !regions.static.length &&
      !regions.dynamic.some(region => region.strategy === 'fixture') && !item.asset_regions?.some(region => region.required !== false)) {
    return 'No required image criterion in the partitioned case.';
  }
}

export function requiredVisualQaCases(contract: TaskContract, root: string): VisualQaCase[] {
  const fromContract = contract.visual_qa?.cases ?? contract.visual_qa_cases;
  const path = resolve(root, 'intake/visual-qa-cases.json');
  const cases = fromContract?.length ? fromContract : visualQaCaseSchema.array().parse(existsSync(path) ? readJson(path) : []);
  if (new Set(cases.map(item => item.case_id)).size !== cases.length) throw new Error('Duplicate visual QA case IDs.');
  if (!fromContract?.length && cases.some(item => item.regions || item.asset_regions?.some(region => region.usage_id || region.binding_id))) {
    throw new Error('Partitioned cases and mapped asset regions require the approved task contract.');
  }
  return cases;
}

function requiredCases(contract: TaskContract, root: string): VisualQaCase[] {
  return requiredVisualQaCases(contract, root);
}

export function validateVisualQaCaseArtifact(contract: TaskContract, root: string, requireFile = false) {
  const path = resolve(root, 'intake/visual-qa-cases.json');
  const required = visualQaRequired(contract, root);
  const reasons: string[] = [];
  if (!required) return { required, path, cases: [] as VisualQaCase[], reasons };
  if (requireFile && !existsSync(path)) return { required, path, cases: [] as VisualQaCase[], reasons: ['visual-qa-cases.json is required when design_reference.required=true.'] };
  let cases: VisualQaCase[] = [];
  if (existsSync(path)) {
    try {
      const value = readJson(path);
      cases = visualQaCaseSchema.array().parse(value);
      const approved = contract.visual_qa?.cases ?? contract.visual_qa_cases;
      for (const item of cases) {
        if ((item.regions || item.asset_regions?.some(region => region.usage_id || region.binding_id)) &&
            !approved?.some(candidate => caseDigest(candidate) === caseDigest(item))) {
          reasons.push(`${item.case_id}: partitioned cases and mapped regions must match the approved task contract.`);
        }
      }
    } catch (error) { reasons.push(`Invalid visual-qa-cases.json: ${(error as Error).message}`); }
  }
  const requiredCases = cases.filter(item => item.required !== false);
  if (!requiredCases.length) reasons.push('No required visual QA cases found.');
  if (new Set(cases.map(item => item.case_id)).size !== cases.length) reasons.push('Duplicate visual QA case IDs.');
  for (const item of requiredCases) {
    if (!item.regions) continue;
    const { width, height, scale } = item.viewport;
    const error = geometryError(item, [width * scale, height * scale]);
    if (error) reasons.push(`${item.case_id}: ${error}`);
  }
  return { required, path, cases, reasons };
}
function contractAt(stateRoot: string, taskId: string) {
  const path = resolve(taskRoot(stateRoot, taskId), 'intake/task-contract.json');
  if (!existsSync(path)) throw new Error(`Task contract not found: ${path}`);
  return { contract: taskContractSchema.parse(readJson(path)), root: taskRoot(stateRoot, taskId) };
}
export function visualQaRequired(contract: TaskContract, root: string) {
  const requirement = resolve(root, 'intake/requirement-contract.json');
  return contract.design_reference?.required ??
    (existsSync(requirement) && readJson(requirement).design_reference?.required === true);
}

function caseAt(contract: TaskContract, root: string, id: string) {
  const item = requiredCases(contract, root).find(value => value.case_id === id || (value as any).figma_node_id === id);
  if (!item) throw new Error(`Visual QA case not found: ${id}`);
  return item;
}
function logical(root: string, path: string) { return resolve(root, path); }
function toolCommand(args: string[], timeoutMs: number) {
  try {
    const output = execFileSync('python3', ['-m', 'tools.visual_qa', ...args], {
      cwd: packageRoot, env: { ...process.env, PYTHONPATH: packageRoot }, timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, stdout: output, stderr: '' };
  } catch (error: any) {
    return { exitCode: typeof error.status === 'number' ? error.status : 124, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? error.message ?? '') };
  }
}
function imageSize(path: string): [number, number] | null {
  try {
    const output = execFileSync('python3', ['-c', 'from PIL import Image; import sys; im=Image.open(sys.argv[1]); print(im.width, im.height)', path], { encoding: 'utf8', timeout: 10000 });
    const [width, height] = output.trim().split(/\s+/).map(Number); return Number.isFinite(width) && Number.isFinite(height) ? [width, height] : null;
  } catch { return null; }
}
function regionMeasurements(item: VisualQaCase, reference: string, implementation: string, out: string, timeout: number) {
  const rows = [
    ...(item.regions?.static ?? []).map(region => ({ ...region, id: `static-${region.id}`, save_diff: true })),
    ...(item.regions?.dynamic ?? []).map(region => ({ ...region, id: `dynamic-${region.id}`, save_diff: true })),
    ...(item.asset_regions ?? []).map((region, index) => ({ id: `asset-${index}`, bbox: region.bbox, save_diff: false })),
  ];
  type Measurement = Pick<RegionResult, 'id' | 'similarity' | 'effective_pixels' | 'diff_image' | 'mask_image'>;
  if (!rows.length) return new Map<string, Measurement>();
  const config = resolve(out, 'region-config.json');
  writeFileSync(config, JSON.stringify(rows));
  const output = execFileSync('python3', ['-m', 'tools.visual_qa.regions', reference, implementation, out, config], {
    cwd: packageRoot, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const measurements = JSON.parse(output) as Measurement[];
  return new Map(measurements.map(row => [row.id, row]));
}
function baseResult(taskId: string, item: VisualQaCase, reference: string, implementation: string): VisualQaResult {
  return { schema_version: 2, task_id: taskId, case_id: item.case_id, status: 'BLOCKED', case_sha256: caseDigest(item),
    tool: { name: 'kepler-loop-visual-qa', version: toolVersion, source_revision: toolRevision() },
    reference: { path: reference, figma_file_key: item.figma_file_key, figma_revision: item.figma_revision, figma_node_id: item.figma_node_id },
    implementation: { path: implementation, unity_scene: item.unity_scene, capture_mode: item.capture_mode },
    metrics: { similarity: null, difference: null, threshold: item.thresholds?.min_similarity ?? null }, outputs: {}, blocking_reason: null };
}

function approvedVisualBindings(stateRoot: string, context: Parameters<typeof approvedBindingMap>[1], path: string) {
  const database = resolve(stateRoot, 'state/loop.db');
  if (!existsSync(database)) return;
  const db = openDatabase(database);
  try {
    const approved = approvedBindingMap(db, context, false);
    const data = existsSync(path) ? readJson(path) : undefined;
    const valid = data?.schema_version === 2 && data.task_id === context.taskId && data.round === context.round &&
      data.binding_map_sha256 === approved.sha256 && data.checkout_fingerprint === approved.checkout_fingerprint &&
      Array.isArray(data.results) && data.failures?.length === 0;
    return {
      data: valid ? data : undefined,
      fixtureCaptured(caseId: string, state: string, fixture: string, imageSha256: string) {
        const captureDb = openDatabase(database);
        try {
          return runtimeFixtureCaptured(captureDb, context, { caseId, state, fixture, imageSha256,
            mappingSha256: approved.sha256, checkoutFingerprint: approved.checkout_fingerprint });
        } finally { captureDb.close(); }
      },
    };
  } catch { return; }
  finally { db.close(); }
}

function assessRegions(
  result: VisualQaResult, item: VisualQaCase,
  measurements: ReturnType<typeof regionMeasurements>, root: string, out: string,
  bindings: ReturnType<typeof approvedVisualBindings>, legacy: unknown,
) {
  const status = (score: number | null, threshold: number): VisualQaStatus =>
    score === null ? 'BLOCKED' : score >= threshold ? 'PASS' : 'FAIL';
  const regionResult = (kind: string, region: { id: string; bbox: Bbox }, threshold: number | null): RegionResult => {
    const measurement = measurements.get(`${kind}-${region.id}`);
    const score = measurement?.similarity ?? null;
    return { ...measurement, ...region, similarity: score, threshold,
      status: threshold === null ? 'REPORT_ONLY' : status(score, threshold),
      diff_image: measurement?.diff_image && relative(root, resolve(out, measurement.diff_image)),
      mask_image: measurement?.mask_image && relative(root, resolve(out, measurement.mask_image)) };
  };
  if (item.regions) {
    result.static_regions = item.regions.static.map(region => regionResult('static', region, region.min_similarity));
    result.dynamic_regions = item.regions.dynamic.map(region => {
      if (region.strategy === 'report_only') return { ...regionResult('dynamic', region, null), reason: region.reason };
      const row = regionResult('dynamic', region, region.min_similarity);
      if (result.implementation.sha256 && bindings?.fixtureCaptured(item.case_id, region.state, region.fixture, result.implementation.sha256)) return row;
      return { ...row, status: 'BLOCKED', reason: `Approved screenshot capture for fixture ${region.fixture} and state ${region.state} is missing.` };
    });
  }
  if (item.asset_regions?.length) {
    type Usage = { asset_id: string; usage_id?: string; binding_id?: string; state?: string; status: string };
    const old = legacy as { bindings?: Array<Usage & { evidence_path?: string }> } | undefined;
    result.asset_regions = item.asset_regions.map((region, index) => {
      const similarity = measurements.get(`asset-${index}`)?.similarity ?? null;
      const matched: Usage[] = bindings?.data
        ? bindings.data.results.filter((usage: Usage) => usage.asset_id === region.required_asset_id &&
          (!region.state || region.state === usage.state) && (!region.usage_id || region.usage_id === usage.usage_id) &&
          (!region.binding_id || region.binding_id === usage.binding_id))
        : region.usage_id || region.binding_id ? [] : old?.bindings?.filter(binding => binding.evidence_path &&
          binding.asset_id === region.required_asset_id && (!region.state || region.state === binding.state)) ?? [];
      const sameBindingState = !!region.binding_id && matched.length > 0 &&
        matched.every(usage => usage.binding_id === region.binding_id && usage.state === region.state && usage.status === matched[0].status);
      const selected = matched.length === 1 || sameBindingState ? matched[0] : undefined;
      const bindingStatus = selected ? ['USED', 'VERIFIED_SERIALIZED', 'VERIFIED_RUNTIME'].includes(selected.status) ? 'PASS' : 'FAIL' : 'BLOCKED';
      return { figma_node_id: region.figma_node_id, required_asset_id: region.required_asset_id, similarity,
        usage_id: region.usage_id ?? (matched.length === 1 ? selected?.usage_id : undefined), binding_id: region.binding_id ?? selected?.binding_id,
        state: region.state ?? selected?.state, threshold: region.min_similarity, status: status(similarity, region.min_similarity),
        binding_status: bindingStatus, binding_observation: selected?.status,
        blocking_reason: !matched.length ? 'Required asset binding evidence is missing.' : !selected ? 'Asset binding is ambiguous.' : undefined };
    });
  }
  const required = [
    ...(result.whole_image?.required ? [result.whole_image.status] : []),
    ...(result.static_regions ?? []).map(row => row.status),
    ...(result.dynamic_regions ?? []).filter(row => row.status !== 'REPORT_ONLY').map(row => row.status),
    ...(result.asset_regions ?? []).flatMap((row, index) =>
      item.asset_regions?.[index]?.required === false ? [] : [row.status, row.binding_status]),
  ];
  result.status = required.includes('FAIL') ? 'FAIL' : required.includes('BLOCKED') ? 'BLOCKED' : 'PASS';
}
export function visualQaPreflight(stateRoot: string, taskId: string) {
  const { contract, root } = contractAt(stateRoot, taskId);
  const required = visualQaRequired(contract, root);
  const cases = requiredCases(contract, root).filter(item => item.required !== false);
  const result = { task_id: taskId, required, tool: resolve(toolRoot, 'visual_qa'), cases: cases.length, case_details: cases, status: 'PASS' as VisualQaStatus, blocking_reasons: [] as string[] };
  if (!required) return result;
  if (!existsSync(resolve(toolRoot, 'visual_qa/cli.py'))) result.blocking_reasons.push('Vendored visual_qa tool is missing.');
  if (toolCommand(['--help'], 30000).exitCode !== 0) result.blocking_reasons.push('Python/dependencies for visual_qa are unavailable.');
  const manifestPath = resolve(root, 'intake/figma-resource-manifest.json');
  if (!existsSync(manifestPath)) result.blocking_reasons.push('Figma resource manifest is missing.');
  else if (readJson(manifestPath).status !== 'RESOLVED') result.blocking_reasons.push('Figma resource manifest is not RESOLVED.');
  if (!cases.length) result.blocking_reasons.push('No required visual QA cases found.');
  for (const item of cases) {
    if (!item.reference_image || !item.implementation_image) result.blocking_reasons.push(`${item.case_id}: reference/implementation path missing.`);
    else {
      if (!existsSync(logical(root, item.reference_image))) result.blocking_reasons.push(`${item.case_id}: reference image missing.`);
      if (!existsSync(logical(root, item.implementation_image))) result.blocking_reasons.push(`${item.case_id}: implementation image missing.`);
      const referenceSize = existsSync(logical(root, item.reference_image)) ? imageSize(logical(root, item.reference_image)) : null;
      const implementationSize = existsSync(logical(root, item.implementation_image)) ? imageSize(logical(root, item.implementation_image)) : null;
      if (referenceSize && implementationSize && (referenceSize[0] !== implementationSize[0] || referenceSize[1] !== implementationSize[1])) result.blocking_reasons.push(`${item.case_id}: reference and implementation viewport resolution differ.`);
      if (referenceSize) {
        const error = geometryError(item, referenceSize);
        if (error) result.blocking_reasons.push(`${item.case_id}: ${error}`);
        if (item.regions && sha256(logical(root, item.reference_image)) !== item.regions.reference_sha256) {
          result.blocking_reasons.push(`${item.case_id}: reference image differs from the approved SHA-256.`);
        }
      }
    }
    if (!item.figma_file_key || !item.figma_revision || !item.figma_node_id) result.blocking_reasons.push(`${item.case_id}: Figma provenance missing.`);
  }
  if (result.blocking_reasons.length) result.status = 'BLOCKED';
  return result;
}
export function runVisualQaCompare(stateRoot: string, taskId: string, caseId: string, overrides: { reference?: string; implementation?: string; round?: number; timeoutMs?: number } = {}) {
  const { contract, root } = contractAt(stateRoot, taskId); const item = caseAt(contract, root, caseId);
  const reference = overrides.reference ?? item.reference_image; const implementation = overrides.implementation ?? item.implementation_image;
  const out = resolve(root, 'evidence', `round-${String(overrides.round ?? 1).padStart(3, '0')}`, 'visual-qa', item.case_id);
  const result = baseResult(taskId, item, reference, implementation); mkdirSync(out, { recursive: true });
  const refPath = logical(root, reference), implPath = logical(root, implementation);
  const notCompared = (reason: string) => {
    result.blocking_reason = reason;
    writeFileSync(resolve(out, 'report.json'), JSON.stringify(result, null, 2));
    return { ...result, evidence_registered: false, evidence_error: 'The images were not compared.' };
  };
  const manifestPath = resolve(root, 'intake/figma-resource-manifest.json');
  if (visualQaRequired(contract, root) && (!existsSync(manifestPath) || readJson(manifestPath).status !== 'RESOLVED')) {
    return notCompared('Figma resource manifest is missing or not RESOLVED.');
  }
  if (!existsSync(refPath) || !existsSync(implPath)) return notCompared('Reference or implementation image is missing.');
  result.reference.sha256 = sha256(refPath); result.implementation.sha256 = sha256(implPath);
  const referenceSize = imageSize(refPath), implementationSize = imageSize(implPath);
  if (!referenceSize || !implementationSize || referenceSize[0] !== implementationSize[0] || referenceSize[1] !== implementationSize[1]) {
    return notCompared('Reference and implementation viewport resolution differ or cannot be read.');
  }
  const geometry = geometryError(item, referenceSize);
  if (geometry || (item.regions && item.regions.reference_sha256 !== result.reference.sha256)) {
    return notCompared(geometry ?? 'Reference image differs from the approved SHA-256.');
  }
  const config = resolve(out, 'thresholds.json'); writeFileSync(config, JSON.stringify({ pass_changed_fraction: item.thresholds.max_difference }));
  const rawPath = resolve(out, 'report.json');
  rmSync(rawPath, { force: true });
  const run = toolCommand(['compare', '--reference', refPath, '--implementation', implPath, '--output', out, '--config', config], overrides.timeoutMs ?? 300000);
  if (run.exitCode === 124) { result.blocking_reason = 'visual_qa timeout'; }
  else if (!existsSync(rawPath)) { result.blocking_reason = `visual_qa crashed: ${run.stderr || run.stdout}`; }
  else {
    const raw = readJson(rawPath); const difference = Number(raw.summary?.changed_fraction ?? NaN); const similarity = Number.isFinite(difference) ? 1 - difference : null;
    result.metrics = { similarity, difference: Number.isFinite(difference) ? difference : null, threshold: item.thresholds.min_similarity };
    result.whole_image = {
      required: item.regions?.whole_image_required ?? true,
      status: similarity === null ? 'BLOCKED' : raw.passed && similarity >= item.thresholds.min_similarity ? 'PASS' : 'FAIL',
    };
    result.outputs = { diff_image: relative(root, resolve(out, 'annotated.png')), heatmap: relative(root, resolve(out, 'heatmap.png')) };
    try {
      const round = overrides.round ?? 1;
      const bindingPath = resolve(root, 'evidence', `round-${String(round).padStart(3, '0')}`, 'asset-bindings.json');
      const bindingData = item.asset_regions?.length && existsSync(bindingPath) ? readJson(bindingPath) : undefined;
      const fixtureRequired = item.regions?.dynamic.some(row => row.strategy === 'fixture');
      const bindings = bindingData?.schema_version === 2 || fixtureRequired
        ? approvedVisualBindings(stateRoot, { taskId, round, resources: root, contract }, bindingPath) : undefined;
      const legacy = bindingData?.schema_version === 2 ? undefined : bindingData;
      const measurements = regionMeasurements(item, refPath, implPath, out, overrides.timeoutMs ?? 300000);
      assessRegions(result, item, measurements, root, out, bindings, legacy);
      if (bindingData && item.asset_regions?.length) result.binding_evidence_sha256 = sha256(bindingPath);
      const rows = [...(result.static_regions ?? []), ...(result.dynamic_regions ?? [])];
      const paths = [...Object.values(result.outputs), ...rows.flatMap(row => [row.diff_image, row.mask_image])].filter((path): path is string => !!path);
      result.output_sha256 = Object.fromEntries(paths.map(path => [path, sha256(resolve(root, path))]));
    } catch (error) {
      result.status = 'BLOCKED';
      result.blocking_reason = `Visual QA region comparison failed: ${(error as Error).message}`;
    }
  }
  writeFileSync(resolve(out, 'report.json'), JSON.stringify(result, null, 2));
  const paths = [...['report.json', 'report.md'].map(name => resolve(out, name)),
    ...Object.keys(result.output_sha256 ?? {}).map(path => resolve(root, path))].filter(existsSync);
  const evidence_error = registerEvidence(stateRoot, taskId, overrides.round ?? 1, item.case_id, root, paths);
  return { ...result, evidence_registered: evidence_error === undefined, ...(evidence_error === undefined ? {} : { evidence_error }) };
}

/** A registration failure is reported beside the image verdict, which stays valid on its own. */
function registerEvidence(stateRoot: string, taskId: string, round: number, caseId: string, root: string, paths: string[]) {
  let db: ReturnType<typeof openDatabase> | undefined;
  try {
    db = openDatabase(resolve(stateRoot, 'state/loop.db'));
    const now = new Date().toISOString();
    const insert = db.prepare('INSERT INTO evidence(task_id,round_id,type,path,sha256,description,timestamp) VALUES (?,?,?,?,?,?,?)');
    db.exec('BEGIN IMMEDIATE');
    for (const path of paths) {
      insert.run(taskId, `${taskId}-round-${round}`, /\.(json|md)$/.test(path) ? 'log' : 'diff', relative(root, path), sha256(path), `Visual QA ${caseId}`, now);
    }
    db.exec('COMMIT');
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally { db?.close(); }
}
export function visualQaBatch(stateRoot: string, taskId: string, round = 1) {
  const { contract, root } = contractAt(stateRoot, taskId); const cases = requiredCases(contract, root).filter(item => item.required !== false);
  if (visualQaRequired(contract, root) && !cases.length) throw new Error('No required visual QA cases found.');
  return cases.map(item => runVisualQaCompare(stateRoot, taskId, item.case_id, { round }));
}
export function visualQaStatus(stateRoot: string, taskId: string, round?: number) {
  return { task_id: taskId, ...visualQaGate(stateRoot, taskId, taskRoot(stateRoot, taskId), round) };
}

export function visualQaGate(stateRoot: string, taskId: string, resources: string, round?: number) {
  const { contract, root } = contractAt(stateRoot, taskId);
  const required = visualQaRequired(contract, root);
  if (!required) return { required, status: 'PASS' as const, cases: [], counts: { total: 0, passed: 0, dynamic_regions: 0 } };

  const evidence = resolve(resources, 'evidence');
  const rounds = round === undefined
    ? (existsSync(evidence) ? readdirSync(evidence, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^round-\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6))) : [])
    : [`round-${String(round).padStart(3, '0')}`];
  const cases = requiredCases(contract, root).filter(item => item.required !== false).map(item => {
    const report = rounds.map(name => resolve(evidence, name, 'visual-qa', item.case_id, 'report.json')).filter(existsSync).at(-1);
    if (!report) return { case_id: item.case_id, status: 'BLOCKED', blocking_reason: 'Visual QA report missing.' };
    const result: VisualQaResult = readJson(report);
    const blocked = (blocking_reason: string) => ({ case_id: item.case_id, report, status: 'BLOCKED' as const, blocking_reason });
    if (result.task_id !== taskId || result.case_id !== item.case_id ||
        (result.schema_version !== 1 && result.schema_version !== 2)) return blocked('Visual QA report identity is invalid.');
    if (result.schema_version === 1 && (item.regions || item.asset_regions?.some(region => region.usage_id || region.binding_id))) {
      return blocked('Visual QA report predates the approved case criteria.');
    }
    const { diff_image, heatmap } = result.outputs ?? {};
    if (result.status === 'PASS' && (!diff_image || !heatmap || !existsSync(resolve(root, diff_image)) || !existsSync(resolve(root, heatmap)))) {
      return { case_id: item.case_id, report, status: 'BLOCKED', blocking_reason: 'Visual QA diff or heatmap missing.' };
    }
    if (result.schema_version === 2 && result.status === 'PASS') {
      const current = (path: string, digest?: string) => digest && existsSync(resolve(root, path)) && sha256(resolve(root, path)) === digest;
      const rows = [...(result.static_regions ?? []), ...(result.dynamic_regions ?? [])];
      if (result.case_sha256 !== caseDigest(item) || !current(result.reference.path, result.reference.sha256) ||
          !current(result.implementation.path, result.implementation.sha256) ||
          ![diff_image!, heatmap!, ...rows.flatMap(row => [row.diff_image, row.mask_image]).filter((path): path is string => !!path)]
            .every(path => current(path, result.output_sha256?.[path]))) {
        return blocked('Visual QA inputs or image evidence changed after comparison.');
      }
      const bindingPath = resolve(report, '../../../asset-bindings.json');
      if (result.binding_evidence_sha256 && !current(bindingPath, result.binding_evidence_sha256)) {
        return blocked('Asset binding evidence changed after visual QA.');
      }
      const fixtures = item.regions?.dynamic.filter(region => region.strategy === 'fixture') ?? [];
      if (fixtures.length) {
        const evidenceRound = Number(basename(dirname(dirname(dirname(report)))).slice(6));
        const bindings = approvedVisualBindings(stateRoot, { taskId, round: evidenceRound, resources: root, contract }, bindingPath);
        if (!fixtures.every(region => bindings?.fixtureCaptured(item.case_id, region.state, region.fixture, result.implementation.sha256!))) {
          return blocked('Visual fixture capture is stale or missing.');
        }
      }
    }
    return { case_id: item.case_id, report, status: result.status, blocking_reason: result.blocking_reason,
      whole_image: result.whole_image, static_regions: result.static_regions, dynamic_regions: result.dynamic_regions };
  });
  const status = cases.length && cases.every(item => item.status === 'PASS') ? 'PASS' : 'BLOCKED';
  const counts = { total: cases.length, passed: cases.filter(item => item.status === 'PASS').length,
    dynamic_regions: cases.reduce((total, item) => total + ('dynamic_regions' in item ? item.dynamic_regions?.length ?? 0 : 0), 0) };
  return { required, status, cases, counts, ...(cases.length ? {} : { blocking_reason: 'No required visual QA cases found.' }) };
}
