import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { relative, resolve, dirname } from 'node:path';
import { parseUnityFiles, type UnityReference } from './unity-yaml-parser.js';

export type WorkMode = 'NEW_UI' | 'MODIFY_EXISTING_UI';
export type BindingStatus = 'USED' | 'MISSING_BINDING' | 'WRONG_ASSET' | 'WRONG_TARGET' | 'WRONG_MATERIAL' | 'WRONG_TINT' | 'FORBIDDEN_USE' | 'UNDECLARED' | 'UNRESOLVED' | 'VISUAL_MISMATCH' | 'BLOCKED' | 'CURRENT_CORRECT' | 'PRE_EXISTING_WRONG_ASSET' | 'PRE_EXISTING_MISSING_BINDING' | 'PRE_EXISTING_VISUAL_MISMATCH' | 'EXPECTED_CHANGE' | 'INTRODUCED_WRONG_ASSET' | 'UNEXPECTED_BINDING_CHANGE';
export interface BindingExpectation { asset_id: string; state?: string; expected_path?: string; expected_guid?: string; expected_file_id?: string; source_file?: string; game_object_path?: string; component?: string; field_path?: string; material_path?: string; tint?: [number, number, number, number]; required?: boolean; }
export interface BindingEvidence extends BindingExpectation { actual_path?: string; actual_guid?: string; actual_file_id?: string; sprite_name?: string; actual_material_path?: string; actual_tint?: [number, number, number, number]; status: BindingStatus; confidence: number; evidence_path?: string; source_file?: string; game_object_path?: string; component?: string; field_path?: string; }
export interface RuntimeBinding { task_id: string; state: string; prefab_or_scene?: string; source_file?: string; game_object_path: string; component: string; field_path: string; sprite_path?: string; guid?: string; file_id?: string; sprite_name?: string; material_path?: string; tint?: [number, number, number, number]; active?: boolean; enabled?: boolean; source_controller?: string; source_method?: string; }
export interface BindingDiff { key: string; before?: BindingEvidence; after?: BindingEvidence; change: 'ADDED' | 'REMOVED' | 'CHANGED' | 'UNCHANGED'; status?: BindingStatus; in_scope: boolean; }
export interface WorkspaceFingerprint { sha256: string; files: string[]; }

const allAssetFiles = (root: string): string[] => { if (!existsSync(root)) return []; return readdirSync(root, { withFileTypes: true }).flatMap(entry => { const path = resolve(root, entry.name); return entry.isDirectory() ? allAssetFiles(path) : path; }); };
const keyFor = (row: Partial<BindingEvidence | RuntimeBinding>): string => [row.state ?? '', row.source_file ?? '', row.game_object_path ?? '', row.component ?? '', row.field_path ?? ''].join('|');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function workspaceFingerprint(projectRoot: string): WorkspaceFingerprint {
  const files = allAssetFiles(resolve(projectRoot, 'Assets')).filter(file => /\.(unity|prefab|asset|uxml)$/i.test(file)).sort();
  const hash = createHash('sha256'); for (const file of files) { hash.update(relative(projectRoot, file).replaceAll('\\', '/')); hash.update(readFileSync(file)); }
  return { sha256: hash.digest('hex'), files: files.map(file => relative(projectRoot, file).replaceAll('\\', '/')) };
}

export function serializedBindingInventory(projectRoot: string): UnityReference[] {
  const files = allAssetFiles(resolve(projectRoot, 'Assets')).filter(file => /\.(unity|prefab|asset|uxml)$/i.test(file));
  return parseUnityFiles(projectRoot, files.map(file => relative(projectRoot, file).replaceAll('\\', '/'))).references;
}

export function evaluateExpectedBinding(expectation: BindingExpectation, actual: UnityReference | undefined): BindingEvidence {
  const base = { ...expectation, source_file: actual?.source_file ?? expectation.source_file, game_object_path: actual?.game_object_path ?? expectation.game_object_path, component: actual?.component_type ?? expectation.component, field_path: actual?.field_path ?? expectation.field_path };
  if (!actual) return { ...base, status: expectation.required === false ? 'UNRESOLVED' : 'MISSING_BINDING', confidence: 1 };
  const targetOk = (!expectation.source_file || actual.source_file === expectation.source_file) && (!expectation.game_object_path || actual.game_object_path === expectation.game_object_path) && (!expectation.component || actual.component_type === expectation.component) && (!expectation.field_path || actual.field_path === expectation.field_path);
  const assetOk = (!expectation.expected_guid || actual.guid === expectation.expected_guid) && (!expectation.expected_file_id || actual.file_id === expectation.expected_file_id) && (!expectation.expected_path || actual.asset_path === expectation.expected_path);
  const status: BindingStatus = !targetOk ? 'WRONG_TARGET' : !assetOk ? 'WRONG_ASSET' : 'USED';
  return { ...base, actual_path: actual.asset_path, actual_guid: actual.guid, actual_file_id: actual.file_id, sprite_name: actual.sprite_name, status, confidence: 1 };
}

export function buildBindingEvidence(projectRoot: string, expectations: BindingExpectation[], evidencePath?: string): BindingEvidence[] {
  const actual = serializedBindingInventory(projectRoot);
  const rows = expectations.map(expectation => {
    const candidates = actual.filter(row => expectation.expected_guid ? row.guid === expectation.expected_guid : expectation.expected_path ? row.asset_path === expectation.expected_path : true);
    const match = candidates.find(row => (!expectation.source_file || row.source_file === expectation.source_file) && (!expectation.game_object_path || row.game_object_path === expectation.game_object_path) && (!expectation.component || row.component_type === expectation.component) && (!expectation.field_path || row.field_path === expectation.field_path)) ?? candidates[0];
    return evaluateExpectedBinding(expectation, match);
  });
  return rows.map(row => ({ ...row, evidence_path: evidencePath }));
}

export function captureRuntimeBindings(input: RuntimeBinding[] | { bindings?: RuntimeBinding[] }, outputPath?: string): RuntimeBinding[] {
  const rows = Array.isArray(input) ? input : input.bindings ?? [];
  const normalized = rows.map(row => ({ ...row, game_object_path: row.game_object_path.replaceAll('\\', '/'), field_path: row.field_path || 'm_Sprite' }));
  if (outputPath) { mkdirSync(dirname(outputPath), { recursive: true }); writeFileSync(outputPath, JSON.stringify({ schema_version: 1, bindings: normalized }, null, 2)); }
  return normalized;
}

export function compareBindingGraphs(before: BindingEvidence[], after: BindingEvidence[], changeScope: string[] = []): BindingDiff[] {
  const b = new Map(before.map(row => [keyFor(row), row])); const a = new Map(after.map(row => [keyFor(row), row]));
  const keys = [...new Set([...b.keys(), ...a.keys()])].sort();
  return keys.map(key => {
    const previous = b.get(key); const current = a.get(key); const scope = changeScope.some(item => key.includes(item) || item === current?.asset_id || item === previous?.asset_id);
    const changed = !previous || !current ? true : !same({ ...previous, status: undefined, evidence_path: undefined }, { ...current, status: undefined, evidence_path: undefined });
    const status = !changed ? 'CURRENT_CORRECT' : !previous ? 'EXPECTED_CHANGE' : !current ? (scope ? 'EXPECTED_CHANGE' : 'UNEXPECTED_BINDING_CHANGE') : scope ? (current.status === 'USED' ? 'EXPECTED_CHANGE' : 'INTRODUCED_WRONG_ASSET') : 'UNEXPECTED_BINDING_CHANGE';
    return { key, before: previous, after: current, change: !changed ? 'UNCHANGED' : !previous ? 'ADDED' : !current ? 'REMOVED' : 'CHANGED', status, in_scope: scope };
  });
}

export function classifyBaseline(rows: BindingEvidence[]): BindingEvidence[] {
  return rows.map(row => ({ ...row, status: row.status === 'WRONG_ASSET' ? 'PRE_EXISTING_WRONG_ASSET' : row.status === 'MISSING_BINDING' ? 'PRE_EXISTING_MISSING_BINDING' : row.status === 'VISUAL_MISMATCH' ? 'PRE_EXISTING_VISUAL_MISMATCH' : 'CURRENT_CORRECT' }));
}

export function gateBindingEvidence(workMode: WorkMode, rows: BindingEvidence[], diff: BindingDiff[] = [], requiredStates: string[] = []): { status: 'PASS' | 'BLOCKED' | 'FAIL'; reasons: string[] } {
  const reasons: string[] = [];
  if (!rows.length && requiredStates.length) reasons.push('BLOCKED: required binding evidence is missing.');
  for (const row of rows) if (['MISSING_BINDING', 'WRONG_ASSET', 'WRONG_TARGET', 'WRONG_MATERIAL', 'WRONG_TINT', 'UNDECLARED', 'UNRESOLVED', 'BLOCKED'].includes(row.status)) reasons.push(`${row.status}: ${row.asset_id} @ ${keyFor(row)}`);
  if (workMode === 'MODIFY_EXISTING_UI') for (const change of diff) if (change.status === 'UNEXPECTED_BINDING_CHANGE' || change.status === 'INTRODUCED_WRONG_ASSET') reasons.push(`${change.status}: ${change.key}`);
  return { status: reasons.some(reason => reason.startsWith('BLOCKED')) ? 'BLOCKED' : reasons.length ? 'FAIL' : 'PASS', reasons };
}

export function createBaseline(taskId: string, projectRoot: string, rows: BindingEvidence[], outputDir: string, runtime: RuntimeBinding[] = []): { fingerprint: WorkspaceFingerprint; serialized_path: string; runtime_path: string; workspace_path: string } {
  mkdirSync(outputDir, { recursive: true }); const fingerprint = workspaceFingerprint(projectRoot); const serializedPath = resolve(outputDir, 'asset-bindings.json'); const runtimePath = resolve(outputDir, 'runtime-bindings.json'); const workspacePath = resolve(outputDir, 'workspace-fingerprint.json');
  writeFileSync(serializedPath, JSON.stringify({ schema_version: 1, task_id: taskId, work_mode: 'MODIFY_EXISTING_UI', bindings: classifyBaseline(rows) }, null, 2));
  writeFileSync(runtimePath, JSON.stringify({ schema_version: 1, task_id: taskId, bindings: runtime }, null, 2)); writeFileSync(workspacePath, JSON.stringify(fingerprint, null, 2));
  return { fingerprint, serialized_path: serializedPath, runtime_path: runtimePath, workspace_path: workspacePath };
}

export function loadBindingRows(path: string): BindingEvidence[] { const data = JSON.parse(readFileSync(path, 'utf8')); return Array.isArray(data) ? data : data.bindings ?? []; }
export function loadRuntimeBindings(path: string): RuntimeBinding[] { const data = JSON.parse(readFileSync(path, 'utf8')); return Array.isArray(data) ? data : data.bindings ?? []; }
