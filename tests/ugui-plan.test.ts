import test from 'node:test';
import assert from 'node:assert/strict';
import { validateUguiPlan } from '../src/resources/ugui-plan.js';

test('UGUI planner schema rejects sliced image without border and missing parent', () => {
  const plan = {
    schema_version: 1, task_id: 'task', round: 1, planner_agent_id: 'planner', contract_sha256: 'a'.repeat(64),
    scene_or_prefabs: ['Assets/UI/Main.prefab'], canvas: { path: 'Canvas' },
    nodes: [{ id: 'root', locator: 'Canvas/root', scene_or_prefab: 'Assets/UI/Main.prefab', parent_id: 'missing', game_object_path: 'Canvas/root', operation: 'reuse', authoring: { kind: 'scene_or_prefab' }, components: ['UnityEngine.RectTransform'], images: [{ component: 'UnityEngine.UI.Image', field: 'm_Sprite', type: 'Sliced', binding_ids: [] }] }],
    states: [{ id: 'open', entry_point: 'Open', actions: ['open'], expected: 'visible', nodes: ['root'], acceptance_ids: [] }], exceptions: [],
  };
  const result = validateUguiPlan(plan, { contract: { task_id: 'task' } as never, plan: { task_id: 'task', round: 1, contract_sha256: 'a'.repeat(64) } as never });
  assert.ok(result.issues.some(issue => issue.code === 'MISSING_PARENT'));
  assert.ok(result.issues.some(issue => issue.code === 'MISSING_SLICED_BORDER'));
});
