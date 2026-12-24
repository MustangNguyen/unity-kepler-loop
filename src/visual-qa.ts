import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
}
export interface VisualQaResult {
  schema_version: 1; task_id: string; case_id: string; status: VisualQaStatus;
  tool: { name: string; version: string; source_revision: string };
  reference: { path: string; figma_file_key: string; figma_revision: string; figma_node_id: string; sha256?: string };
  implementation: { path: string; sha256?: string; unity_scene?: string; capture_mode?: string };
  metrics: { similarity: number | null; difference: number | null; threshold: number | null };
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

function requiredCases(contract: TaskContract, root: string): VisualQaCase[] {
  const fromContract = (contract as any).visual_qa?.cases ?? (contract as any).visual_qa_cases;
  const path = resolve(root, 'intake/visual-qa-cases.json');
  const fromFile = existsSync(path) ? readJson(path) : [];
  return (Array.isArray(fromContract) ? fromContract : Array.isArray(fromFile) ? fromFile : []) as VisualQaCase[];
}
function contractAt(stateRoot: string, taskId: string) {
  const path = resolve(taskRoot(stateRoot, taskId), 'intake/task-contract.json');
  if (!existsSync(path)) throw new Error(`Task contract not found: ${path}`);
  return { contract: taskContractSchema.parse(readJson(path)), root: taskRoot(stateRoot, taskId) };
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
function baseResult(taskId: string, item: VisualQaCase, reference: string, implementation: string): VisualQaResult {
  return { schema_version: 1, task_id: taskId, case_id: item.case_id, status: 'BLOCKED',
    tool: { name: 'kepler-loop-visual-qa', version: toolVersion, source_revision: toolRevision() },
    reference: { path: reference, figma_file_key: item.figma_file_key, figma_revision: item.figma_revision, figma_node_id: item.figma_node_id },
    implementation: { path: implementation, unity_scene: item.unity_scene, capture_mode: item.capture_mode },
    metrics: { similarity: null, difference: null, threshold: item.thresholds?.min_similarity ?? null }, outputs: {}, blocking_reason: null };
}
export function visualQaPreflight(stateRoot: string, taskId: string) {
  const { contract, root } = contractAt(stateRoot, taskId);
  const required = !!(contract as any).design_reference?.required;
  const cases = requiredCases(contract, root).filter(item => item.required !== false);
  const result = { task_id: taskId, required, tool: resolve(toolRoot, 'visual_qa'), cases: cases.length, status: 'PASS' as VisualQaStatus, blocking_reasons: [] as string[] };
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
  if ((contract as any).design_reference?.required && (!existsSync(manifestPath) || readJson(manifestPath).status !== 'RESOLVED')) {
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
  const run = toolCommand(['compare', '--reference', refPath, '--implementation', implPath, '--output', out, '--config', config], overrides.timeoutMs ?? 300000);
  const rawPath = resolve(out, 'report.json');
  if (run.exitCode === 124) { result.blocking_reason = 'visual_qa timeout'; }
  else if (!existsSync(rawPath)) { result.blocking_reason = `visual_qa crashed: ${run.stderr || run.stdout}`; }
  else {
    const raw = readJson(rawPath); const difference = Number(raw.summary?.changed_fraction ?? NaN); const similarity = Number.isFinite(difference) ? 1 - difference : null;
    result.metrics = { similarity, difference: Number.isFinite(difference) ? difference : null, threshold: item.thresholds.min_similarity };
    result.status = raw.passed && (similarity === null || similarity >= item.thresholds.min_similarity) ? 'PASS' : 'FAIL';
    result.outputs = { diff_image: relative(root, resolve(out, 'annotated.png')), heatmap: relative(root, resolve(out, 'heatmap.png')) };
    result.blocking_reason = null;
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
  return cases.map(item => runVisualQaCompare(stateRoot, taskId, item.case_id, { round }));
}
export function visualQaStatus(stateRoot: string, taskId: string) {
  const { contract, root } = contractAt(stateRoot, taskId); const cases = requiredCases(contract, root).filter(item => item.required !== false);
  const reports = cases.map(item => { const path = resolve(root, 'evidence'); const matches = readdirSync(path, { withFileTypes: true, encoding: 'utf8' }).filter(entry => entry.isDirectory() && entry.name.startsWith('round-')).sort().map(entry => resolve(path, entry.name, 'visual-qa', item.case_id, 'report.json')).filter(existsSync); return { case_id: item.case_id, report: matches.at(-1), status: matches.length ? readJson(matches.at(-1)!).status : 'BLOCKED' }; });
  return { task_id: taskId, required: !!(contract as any).design_reference?.required, status: reports.every(item => item.status === 'PASS') ? 'PASS' : 'BLOCKED', cases: reports };
}
export function visualQaGate(stateRoot: string, taskId: string, resources: string) {
  const { contract, root } = contractAt(stateRoot, taskId); if (!(contract as any).design_reference?.required) return { required: false, status: 'PASS' as const, cases: [] };
  const cases = requiredCases(contract, root).filter(item => item.required !== false); const evidenceRoot = resolve(resources, 'evidence'); const rounds = existsSync(evidenceRoot) ? readdirSync(evidenceRoot, { withFileTypes: true, encoding: 'utf8' }).filter(entry => entry.isDirectory() && entry.name.startsWith('round-')).sort() : []; const reports = cases.map(item => { const dirs = rounds.map(round => resolve(evidenceRoot, round.name, 'visual-qa', item.case_id, 'report.json')).filter(existsSync); return dirs.length ? readJson(dirs.at(-1)!) : null; });
  const status = reports.length === cases.length && reports.every(item => item?.status === 'PASS' && item.outputs?.diff_image && item.outputs?.heatmap && existsSync(resolve(root, item.outputs.diff_image)) && existsSync(resolve(root, item.outputs.heatmap))) ? 'PASS' : 'BLOCKED';
  return { required: true, status, cases: reports.map((item, i) => ({ case_id: cases[i]?.case_id, status: item?.status ?? 'BLOCKED', blocking_reason: item?.blocking_reason ?? 'Visual QA report missing.' })) };
}
