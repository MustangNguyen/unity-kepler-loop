import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReadiness, validateAgentReport } from '../src/validation/schemas.js';

const base = {
  task_id: 'task-1', title: 'UI task', objective: 'Build UI', priority: 'medium', deadline: null,
  repository: { path: '/repo', base_branch: 'main', target_paths: ['src'] },
  figma: { url: null, frames: [] }, scope: ['UI'], out_of_scope: [], acceptance_criteria: [{ id: 'AC-001', description: 'Works', verification: 'npm test', required: true }],
  validation_commands: [{ name: 'test', command: 'npm test', timeout_seconds: 300 }], required_evidence: ['test log'], assumptions: [], blocking_questions: [], readiness: 'READY',
};
test('readiness blocks missing UI frame', () => { const result = evaluateReadiness({ ...base }, { taskId: 'task-1', ui: true }); assert.equal(result.readiness, 'BLOCKED'); });
test('report rejects mismatched identity', () => { assert.throws(() => validateAgentReport({ task_id: 'x' }, { taskId: 'task-1', round: 1, agentId: 'a', resourcesDir: '.' })); });
