import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { validateRuntimeUguiEvidence } from '../src/assets/runtime-ugui-evidence.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
test('runtime UGUI evidence validates state tree and pinned digests', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-ugui-'));
  const value = { schema_version: 1, task_id: 'task', round: 1, run_id: '00000000-0000-4000-8000-000000000001', plan_sha256: 'a'.repeat(64), checkout_fingerprint: 'b'.repeat(64), states: [{ state_id: 'open', case_id: 'case', instances: [{ node_id: 'root', path: 'Canvas/root', parent_path: null, component: 'UnityEngine.UI.Image', active: true, sibling_index: 0 } ] }] };
  writeFileSync(join(root, 'runtime.json'), JSON.stringify(value));
  const result = validateRuntimeUguiEvidence({ resourcesRoot: root, artifactPath: 'runtime.json', taskId: 'task', round: 1, planSha256: 'a'.repeat(64), checkoutFingerprint: 'b'.repeat(64), expectedNodes: [{ id: 'root', game_object_path: 'Canvas/root', sibling_index: 0, components: ['UnityEngine.UI.Image'] }], requiredStates: [{ state_id: 'open', case_id: 'case' }] });
  assert.equal(result.valid, true);
});

test('runtime UGUI evidence rejects stale plan', () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-ugui-'));
  writeFileSync(join(root, 'runtime.json'), JSON.stringify({ schema_version: 1, task_id: 'task', round: 1, run_id: '00000000-0000-4000-8000-000000000001', plan_sha256: 'a'.repeat(64), checkout_fingerprint: 'b'.repeat(64), states: [{ state_id: 'open', case_id: 'case', instances: [] }] }));
  const result = validateRuntimeUguiEvidence({ resourcesRoot: root, artifactPath: 'runtime.json', taskId: 'task', round: 1, planSha256: 'c'.repeat(64), checkoutFingerprint: 'b'.repeat(64), expectedNodes: [] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(error => error.includes('plan digest')));
});
