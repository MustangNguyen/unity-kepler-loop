import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toJSONSchema } from 'zod';
import { agentReportSchema, bindingMapSchema, evaluateReadiness, implementationPlanSchema, leaseReadySchema, leaseGrantedSchema, leaseDoneSchema, validateAgentReport } from '../src/validation/schemas.js';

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
    ['binding-map.json', bindingMapSchema],
    ['implementation-plan.json', implementationPlanSchema],
    ['agent-report.json', agentReportSchema],
    ['lease-ready.json', leaseReadySchema],
    ['lease-granted.json', leaseGrantedSchema],
    ['lease-done.json', leaseDoneSchema],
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

test('lease messages are separate from reports and completion requires Unity to be stopped', () => {
  const slot = { protocol_version: 1, task_id: 'task-1', round: 1, agent_id: 'agent-001',
    created_at: '2026-01-01T00:00:00Z' };
  const request_id = '018a6e1e-4a6d-4a1a-b745-9d2286b9d86d';
  const token = 'd3718fb9-9b9c-4865-9001-f7000c56920a';
  const workspace = { checkout: '/checkout', branch: 'main' };
  const ready = { ...slot, ...workspace, type: 'LEASE_READY', session_id: 'native', request_id, needs_unity: false };
  const granted = { ...slot, ...workspace, type: 'LEASE_GRANTED', request_id, token, mode: 'write' };
  const done = { ...slot, type: 'LEASE_DONE', session_id: 'native', token, unity_stopped: true,
    report_path: 'reports/round-001/agent-001.json', report_sha256: 'a'.repeat(64) };
  assert.ok(leaseReadySchema.safeParse(ready).success);
  assert.ok(leaseGrantedSchema.safeParse(granted).success);
  assert.ok(leaseDoneSchema.safeParse(done).success);
  assert.ok(!leaseReadySchema.safeParse({ ...ready, request_id: 'invalid' }).success);
  assert.ok(!leaseGrantedSchema.safeParse({ ...granted, mode: 'invalid' }).success);
  assert.ok(!leaseDoneSchema.safeParse({ ...done, unity_stopped: false }).success);
  for (const message of [ready, granted, done]) assert.ok(!agentReportSchema.safeParse(message).success);
});
