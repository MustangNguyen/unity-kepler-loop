import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskContractSchema, type TaskContract } from './validation/schemas.js';
import { openDatabase } from './state/database.js';

export type VisualQaStatus = 'PASS' | 'FAIL' | 'BLOCKED';
export interface VisualQaCase {
  case_id: string; figma_file_key: string; figma_revision: string; figma_node_id: string;
  reference_image: string; implementation_image: string;
  viewport: { width: number; height: number; scale: number };
  thresholds: { max_difference: number; min_similarity: number };
  required: boolean;
  unity_scene?: string; capture_mode?: string;
  asset_regions?: Array<{ figma_node_id:string; bbox:[number,number,number,number]; required_asset_id:string; min_similarity:number; required?:boolean }>;
}
export interface VisualQaResult {
  schema_version: 1; task_id: string; case_id: string; status: VisualQaStatus;
  tool: { name: string; version: string; source_revision: string };
  reference: { path: string; figma_file_key: string; figma_revision: string; figma_node_id: string; sha256?: string };
  implementation: { path: string; sha256?: string; unity_scene?: string; capture_mode?: string };
  metrics: { similarity: number | null; difference: number | null; threshold: number | null };
  asset_regions?: Array<{ figma_node_id:string; required_asset_id:string; similarity:number|null; threshold:number; status:VisualQaStatus; binding_status?:string; binding_location?:{ source_file?:string; game_object_path?:string; component?:string; field_path?:string }; actual_asset_path?:string; blocking_reason?:string }>;
  outputs: { diff_image?: string; heatmap?: string };
  blocking_reason: string | null;
}

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const toolRoot = resolve(packageRoot, 'tools');
const toolVersion = '1.0.0';
const toolRevision = () => {
  const hash = createHash('sha256');
  for (const file of ['cli.py', 'engine.py', 'requirements.txt']) {
    const path = resolve(toolRoot, 'visual_qa', file); if (existsSync(path)) hash.update(readFileSync(path));
  }
  return hash.digest('hex').slice(0, 16);
};
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as any;
const taskRoot = (stateRoot: string, taskId: string) => resolve(stateRoot, 'resources/tasks', taskId);

export function requiredVisualQaCases(contract: TaskContract, root: string): VisualQaCase[] {
  const fromContract = contract.visual_qa?.cases ?? contract.visual_qa_cases;
  if (fromContract?.length) return fromContract;
  const path = resolve(root, 'intake/visual-qa-cases.json');
  const fromFile = existsSync(path) ? readJson(path) : [];
  return Array.isArray(fromFile) ? fromFile : [];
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
      if (!Array.isArray(value)) reasons.push('visual-qa-cases.json must contain a JSON array.');
      else cases = value as VisualQaCase[];
    } catch { reasons.push('visual-qa-cases.json is not valid JSON.'); }
  }
  const requiredCases = cases.filter(item => item.required !== false);
  if (!requiredCases.length) reasons.push('No required visual QA cases found.');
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
function regionSimilarity(reference:string, implementation:string, bbox:[number,number,number,number]): number|null {
  try { const code='from PIL import Image; import sys; a=Image.open(sys.argv[1]).convert("RGBA"); b=Image.open(sys.argv[2]).convert("RGBA"); x,y,w,h=map(int,sys.argv[3:7]); a=a.crop((x,y,x+w,y+h)); b=b.crop((x,y,x+w,y+h));\nimport numpy as np\nif a.size!=b.size: print("nan")\nelse: print(float(np.mean(np.all(np.asarray(a)==np.asarray(b),axis=2))))'; const output=execFileSync('python3',['-c',code,reference,implementation,...bbox.map(String)],{encoding:'utf8',timeout:30000}); const n=Number(output.trim()); return Number.isFinite(n)?n:null; } catch { return null; }
}
function baseResult(taskId: string, item: VisualQaCase, reference: string, implementation: string): VisualQaResult {
  return { schema_version: 1, task_id: taskId, case_id: item.case_id, status: 'BLOCKED',
    tool: { name: 'kepler-loop-visual-qa', version: toolVersion, source_revision: toolRevision() },
    reference: { path: reference, figma_file_key: item.figma_file_key, figma_revision: item.figma_revision, figma_node_id: item.figma_node_id },
    implementation: { path: implementation, unity_scene: item.unity_scene, capture_mode: item.capture_mode },
    metrics: { similarity: null, difference: null, threshold: item.thresholds?.min_similarity ?? null }, outputs: {}, blocking_reason: null };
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
  const manifestPath = resolve(root, 'intake/figma-resource-manifest.json');
  if (visualQaRequired(contract, root) && (!existsSync(manifestPath) || readJson(manifestPath).status !== 'RESOLVED')) {
    result.blocking_reason = 'Figma resource manifest is missing or not RESOLVED.';
    writeFileSync(resolve(out, 'report.json'), JSON.stringify(result, null, 2)); return result;
  }
  if (!existsSync(refPath) || !existsSync(implPath)) { result.blocking_reason = 'Reference or implementation image is missing.'; writeFileSync(resolve(out, 'report.json'), JSON.stringify(result, null, 2)); return result; }
  result.reference.sha256 = sha256(refPath); result.implementation.sha256 = sha256(implPath);
  const referenceSize = imageSize(refPath), implementationSize = imageSize(implPath);
  if (!referenceSize || !implementationSize || referenceSize[0] !== implementationSize[0] || referenceSize[1] !== implementationSize[1]) {
    result.blocking_reason = 'Reference and implementation viewport resolution differ or cannot be read.';
    writeFileSync(resolve(out, 'report.json'), JSON.stringify(result, null, 2)); return result;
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
    result.status = raw.passed && (similarity === null || similarity >= item.thresholds.min_similarity) ? 'PASS' : 'FAIL';
    result.outputs = { diff_image: relative(root, resolve(out, 'annotated.png')), heatmap: relative(root, resolve(out, 'heatmap.png')) };
    result.blocking_reason = null;
    if (item.asset_regions?.length) {
      const bindingPath = resolve(root, 'evidence', `round-${String(overrides.round ?? 1).padStart(3, '0')}`, 'asset-bindings.json');
      const bindingData = existsSync(bindingPath) ? readJson(bindingPath) : null;
      result.asset_regions = item.asset_regions.map(region => { const similarity=regionSimilarity(refPath,implPath,region.bbox); const binding=bindingData?.bindings?.find((b:any)=>b.asset_id===region.required_asset_id&&b.evidence_path); const bindingStatus=binding?.status; const bound=!!binding&&bindingStatus==='USED'; const status=!binding?'BLOCKED':!bound?'FAIL':similarity!==null&&similarity>=region.min_similarity?'PASS':similarity===null?'BLOCKED':'FAIL'; return {figma_node_id:region.figma_node_id,required_asset_id:region.required_asset_id,similarity,threshold:region.min_similarity,status,binding_status:bindingStatus,binding_location:binding?{source_file:binding.source_file,game_object_path:binding.game_object_path??binding.game_object,component:binding.component,field_path:binding.field_path??binding.field}:undefined,actual_asset_path:binding?.actual_path,blocking_reason:status==='PASS'?undefined:!binding?'Required asset binding evidence is missing.':!bound?`Binding status is ${bindingStatus}.`:'Asset region similarity below threshold or unreadable.'}; });
      if (result.asset_regions.some(r=>r.status!=='PASS' && (item.asset_regions?.find(x=>x.required_asset_id===r.required_asset_id)?.required!==false))) result.status='FAIL';
    }
  }
  writeFileSync(resolve(out, 'report.json'), JSON.stringify(result, null, 2));
  const database = resolve(stateRoot, 'state/loop.db');
  try {
    const db = openDatabase(database); const roundId = `${taskId}-round-${String(overrides.round ?? 1)}`; const now = new Date().toISOString();
    for (const path of ['report.json', 'report.md', 'annotated.png', 'heatmap.png'].map(name => resolve(out, name)).filter(existsSync)) {
      db.prepare('INSERT INTO evidence(task_id,round_id,type,path,sha256,description,timestamp) VALUES (?,?,?,?,?,?,?)').run(taskId, roundId, path.endsWith('.json') || path.endsWith('.md') ? 'log' : 'diff', relative(root, path), sha256(path), `Visual QA ${item.case_id}`, now);
    }
    db.close();
  } catch { /* Evidence registration must not hide the QA result. */ }
  return result;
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
  if (!required) return { required, status: 'PASS' as const, cases: [] };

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
    const { diff_image, heatmap } = result.outputs ?? {};
    if (result.status === 'PASS' && (!diff_image || !heatmap || !existsSync(resolve(root, diff_image)) || !existsSync(resolve(root, heatmap)))) {
      return { case_id: item.case_id, report, status: 'BLOCKED', blocking_reason: 'Visual QA diff or heatmap missing.' };
    }
    return { case_id: item.case_id, report, status: result.status, blocking_reason: result.blocking_reason };
  });
  const status = cases.length && cases.every(item => item.status === 'PASS') ? 'PASS' : 'BLOCKED';
  return { required, status, cases, ...(cases.length ? {} : { blocking_reason: 'No required visual QA cases found.' }) };
}
