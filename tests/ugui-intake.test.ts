import test from 'node:test';
import assert from 'node:assert/strict';
import { validateUguiWorkflowArtifacts } from '../src/resources/ugui-intake.js';

test('UGUI artifact gate rejects unknown parent and sliced image without border', () => {
  const result = validateUguiWorkflowArtifacts({ taskId: 'task-1', exportRequest: {
    schema_version: 1, task_id: 'task-1', revision: 1, source_design_revision: 'r1', target_checkout: '/tmp', status: 'READY',
    assets: [{ asset_id: 'a', usage_ids: ['u'], state_ids: ['s'], file_key: 'f', revision: 'r1', node_id: 'n', unity_target: 'x', purpose: 'button', strategy: 'EXPORT', format: 'png', scale: 1, expected_size: { width: 10, height: 10 }, crop: { left: 0, top: 0, right: 0, bottom: 0 }, transparent: true, image_type: 'Sliced', border: null, source_path: null, source_sha256: null }],
  }, uguiSpec: {
    schema_version: 1, task_id: 'task-1', revision: 1, contract_revision: 1, scene_or_prefab: 'Assets/A.prefab', status: 'READY', canvas: { path: 'Canvas', scaler: 'CanvasScaler', reference_width: 1920, reference_height: 1080 },
    nodes: [{ node_id: 'n', parent_id: 'missing', locator: 'Canvas/n', action: 'CREATE', authoring: 'PREFAB', component: 'Image', sibling_index: 0, anchor_min: [0, 0], anchor_max: [1, 1], pivot: [0.5, 0.5], clipping: 'none', raycast_target: false, image_type: 'Sliced', border: null, binding_ids: [], acceptance_ids: ['a'], check_ids: ['c'] }],
  }});
  assert.equal(result.valid, false);
  assert.ok(result.errors.some(error => error.includes('unknown parent')));
  assert.ok(result.errors.some(error => error.includes('Sliced')));
});
