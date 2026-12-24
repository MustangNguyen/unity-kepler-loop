import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toJSONSchema } from 'zod';
import { agentReportSchema, evaluateReadiness, implementationPlanSchema, validateAgentReport } from '../src/validation/schemas.js';

const base = {
  task_id: 'task-1', title: 'UI task', objective: 'Build UI', priority: 'medium', deadline: null,
  repository: { path: '/repo', base_branch: 'main', target_paths: ['src'] },
  figma: { url: null, frames: [] }, scope: ['UI'], out_of_scope: [], acceptance_criteria: [{ id: 'AC-001', description: 'Works', verification: 'npm test', required: true }],
  validation_commands: [{ name: 'test', command: 'npm test', timeout_seconds: 300 }], required_evidence: ['test log'], assumptions: [], blocking_questions: [], readiness: 'READY',
};
test('readiness blocks missing UI frame', () => { const result = evaluateReadiness({ ...base }, { taskId: 'task-1', ui: true }); assert.equal(result.readiness, 'BLOCKED'); });
test('report rejects mismatched identity', () => { assert.throws(() => validateAgentReport({ task_id: 'x' }, { taskId: 'task-1', round: 1, agentId: 'a', resourcesDir: '.' })); });

test('published handoff and agent schemas match runtime validation', () => {
  for (const [filename, schema] of [
    ['implementation-plan.json', implementationPlanSchema],
    ['agent-report.json', agentReportSchema],
  ] as const) {
    const published = JSON.parse(readFileSync(new URL(`../schemas/${filename}`, import.meta.url), 'utf8'));
    assert.deepEqual(published, toJSONSchema(schema));
  }
});

test('self-check requires evidence for PASS and a reason when blocked', t => {
  const resourcesDir = mkdtempSync(join(tmpdir(), 'kepler-report-'));
  t.after(() => rmSync(resourcesDir, { recursive: true, force: true }));
  const context = { taskId: 'task-1', round: 1, agentId: 'a', resourcesDir };
  const report = {
    task_id: 'task-1', round: 1, agent_id: 'a', role: 'implementer', status: 'PASS',
    summary: 'Checked menu', findings: [], commands: [], evidence: [], changed_files: [],
    commit: null, next_action: 'DONE', created_at: '2026-01-01T00:00:00Z',
  };
  const check = { id: 'menu', status: 'PASS', evidence_path: 'capture.png' };
  assert.throws(() => validateAgentReport({ ...report, self_checks: [{ id: 'menu', status: 'PASS' }] }, context), /evidence_path/);
  assert.throws(() => validateAgentReport({ ...report, self_checks: [check] }, context), /missing or outside Resources/);
  writeFileSync(join(resourcesDir, 'capture.png'), 'capture');
  assert.deepEqual(validateAgentReport({ ...report, self_checks: [check] }, context).self_checks, [check]);
  assert.throws(() => validateAgentReport({ ...report, self_checks: [{ id: 'menu', status: 'BLOCKED' }] }, context), /reason/);
  const blocked = { id: 'menu', status: 'BLOCKED', reason: 'Target scene unavailable' };
  assert.deepEqual(validateAgentReport({ ...report, status: 'BLOCKED', self_checks: [blocked] }, context).self_checks, [blocked]);
});
