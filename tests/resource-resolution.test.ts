import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeExecutionContract, requirementContractSchema, figmaResourceManifestSchema } from '../src/validation/schemas.js';
import { resolveFigmaResources } from '../src/resources/figma-resolver.js';

const requirement = requirementContractSchema.parse({
  task_id: 'task-1', title: 'Shop', objective: 'Update shop', priority: 'medium', deadline: null,
  scope: ['Shop'], out_of_scope: [], acceptance_criteria: [{ id: 'AC-1', description: 'Works', verification: 'test', required: true }],
  validation_commands: [{ name: 'test', command: 'npm test', timeout_seconds: 300 }], required_evidence: ['test log'],
  design_reference: { required: true, figma_hints: { file_url: null, file_name: 'Game UI', frame_names: ['Shop'], node_names: ['Inventory Button'], descriptions: [], reference_images: [] } },
  readiness: 'READY',
});

test('resource resolver blocks without approved MCP access', () => {
  const manifest = resolveFigmaResources({ task_id: 'task-1', project_id: 'p', mcp: { required: true }, hints: requirement.design_reference.figma_hints });
  assert.equal(manifest.status, 'BLOCKED');
  assert.equal(manifest.candidates[0]?.reason, 'MCP_ACCESS_UNAVAILABLE');
});

test('resource resolver resolves one exact file/frame/node and records revision', () => {
  const manifest = resolveFigmaResources({ task_id: 'task-1', project_id: 'p', mcp: { required: true, server: 'figma', access_scope: 'approved' }, hints: requirement.design_reference.figma_hints }, {
    files: [{ file_key: 'abc', url: 'https://www.figma.com/design/abc', name: 'Game UI', revision: 'rev-42', access_verified: true,
      frames: [{ name: 'Shop', node_id: '12:34', nodes: [{ name: 'Inventory Button', node_id: '12:56', type: 'INSTANCE', parent_frame: '12:34' }] }] }],
  });
  assert.equal(manifest.status, 'RESOLVED');
  assert.equal(manifest.figma_files[0]?.revision, 'rev-42');
  assert.equal(manifest.nodes[0]?.node_id, '12:56');
  assert.doesNotThrow(() => figmaResourceManifestSchema.parse(manifest));
  const execution = mergeExecutionContract(requirement, manifest, { path: '/repo', base_branch: 'main', target_paths: ['Assets/UI'] });
  assert.equal(execution.figma.frames[0]?.node_id, '12:34');
});

test('resource resolver persists approved local Figma resources in the manifest', () => {
  const manifest = resolveFigmaResources({ task_id: 'task-1', project_id: 'p', mcp: { required: true, server: 'figma', access_scope: 'approved' }, hints: requirement.design_reference.figma_hints }, {
    files: [{ file_key: 'abc', url: 'https://www.figma.com/design/abc', name: 'Game UI', revision: 'rev-42', access_verified: true,
      resources: [{ id: 'shop-reference', kind: 'image', path: 'resources/figma/shop.png', sha256: 'a'.repeat(64), frame_name: 'Shop' }],
      frames: [{ name: 'Shop', node_id: '12:34', nodes: [{ name: 'Inventory Button', node_id: '12:56', type: 'INSTANCE', parent_frame: '12:34' }] }] }],
  });
  assert.equal(manifest.resources[0]?.path, 'resources/figma/shop.png');
  assert.equal(manifest.resources[0]?.revision, 'rev-42');
  assert.doesNotThrow(() => figmaResourceManifestSchema.parse(manifest));
});

test('ambiguous exact candidates are never auto-selected', () => {
  const manifest = resolveFigmaResources({ task_id: 'task-1', project_id: 'p', mcp: { required: true, server: 'figma', access_scope: 'approved' }, hints: requirement.design_reference.figma_hints }, {
    files: [
      { file_key: 'a', url: 'https://www.figma.com/design/a', name: 'Game UI', revision: '1', access_verified: true, frames: [] },
      { file_key: 'b', url: 'https://www.figma.com/design/b', name: 'Game UI', revision: '2', access_verified: true, frames: [] },
    ],
  });
  assert.equal(manifest.status, 'AMBIGUOUS');
});

test('non-Figma task resolves to NOT_REQUIRED without MCP', () => {
  const nonFigma = { ...requirement, design_reference: { ...requirement.design_reference, required: false } };
  const manifest = resolveFigmaResources({ task_id: 'task-1', project_id: 'p', mcp: { required: false }, hints: nonFigma.design_reference.figma_hints });
  assert.equal(manifest.status, 'NOT_REQUIRED');
  assert.doesNotThrow(() => mergeExecutionContract(nonFigma, manifest, { path: '/repo', base_branch: 'main', target_paths: ['src'] }));
});
