import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { implementer, planFile, planner, prefab, reviewer, setup, taskId, tester } from './helpers/handoff.js';

test('report protocol validates and finalizes a staged manual workflow before each lease release', t => {
  const f = setup(t, false, true, true);
  const command = (name: string, agent: string, ...args: string[]) => [name, taskId, '--agent', agent, ...args];
  const register = (agent: string, path: string, ...args: string[]) =>
    f.exec(...command('evidence-add', agent, '--type', 'log', '--path', path, '--description', 'Validation evidence', ...args));
  const finalize = (agent: string, ...args: string[]) => f.exec(...command('report-finalize', agent, ...args));
  const dispatch = f.exec('dispatch', taskId);
  assert.match(f.actions(dispatch.manifest)[planner].prompt, /report-init/);
  f.receipt({ [planner]: 'plan-protocol' });
  const planLock = f.lock(planner);
  assert.equal(planLock.type, 'LEASE_GRANTED');
  f.exec(...command('report-init', planner, '--role', 'planner'));
  assert.equal(f.rework(...command('report-check', planner)).code, 'REPORT_DRAFT');
  assert.equal(f.rework(...command('evidence-add', planner, '--type', 'log', '--path', f.checkout, '--description', 'Outside')).code,
    'EVIDENCE_OUTSIDE_RESOURCES');

  f.submitPlan();
  assert.equal(f.rework(...f.releaseArgs(planLock.token)).code, 'EVIDENCE_UNREGISTERED');
  assert.equal(f.handoff().status, 'WAITING');
  register(planner, planFile);
  finalize(planner);
  f.submitPlan([prefab, 'src'], 1);
  assert.equal(f.rework(...command('report-check', planner)).code, 'EVIDENCE_CHANGED');
  register(planner, planFile);
  assert.equal(f.rework(...command('report-check', planner)).code, 'REPORT_REVISION');
  const planDigest = f.submitPlan([prefab, 'src'], 2);
  const plan = finalize(planner);
  assert.equal(f.rework(...f.releaseArgs(planLock.token, { ...plan, report_sha256: '0'.repeat(64) })).code, 'LEASE_DONE_MISMATCH');
  f.unlock(planLock.token, plan);
  assert.equal(f.handoff().stage, 'IMPLEMENT');

  f.receipt({ [implementer]: 'write-protocol' });
  const writeLock = f.lock(implementer);
  writeFileSync(join(f.checkout, prefab), 'Updated UI\n');
  f.report(implementer, 'implementer', { plan_sha256: planDigest });
  assert.equal(f.rework(...command('report-check', implementer)).path, 'self_checks');
  f.submitSelfCheck(implementer, planDigest);
  register(implementer, 'evidence/round-001/implementer-smoke.log');
  f.unlock(writeLock.token, finalize(implementer));
  assert.equal(f.handoff().stage, 'QA');

  f.receipt({ [tester]: 'test-protocol' });
  const visual = 'evidence/round-001/visual-qa/screen/report.json';
  const testLock = f.lock(tester);
  f.report(tester, 'tester');
  assert.equal(f.rework(...command('report-check', tester)).code, 'VISUAL_QA_REQUIRED');
  f.submitVisualQa();
  register(tester, visual);
  f.unlock(testLock.token, finalize(tester));
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  f.receipt({ [reviewer]: 'review-protocol' });
  const reviewLock = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  register(reviewer, visual);
  f.unlock(reviewLock.token, finalize(reviewer));
  const originalVisual = readFileSync(join(f.resources, visual));
  writeFileSync(join(f.resources, visual), Buffer.concat([originalVisual, Buffer.from('\n')]));
  assert.equal(f.rework('collect', taskId).code, 'EVIDENCE_CHANGED');
  writeFileSync(join(f.resources, visual), originalVisual);
  assert.equal(f.exec('collect', taskId).verdict.status, 'PASS');

  assert.equal(f.exec('run-checks', taskId).status, 'PASS');
  assert.equal(f.exec('integrate', taskId).round, 2);
  f.receipt({ [planner]: 'integrate-protocol' }, 2);
  const integrationLock = f.lock(planner, '--round', '2');
  f.report(planner, 'integrator', {}, 2);
  assert.equal(f.rework(...command('report-check', planner, '--round', '2')).code, 'ACCEPTANCE_REQUIRED');
  const log = 'evidence/round-002/integration.log';
  f.file(log, 'Passed smoke and diff checks.');
  register(planner, log, '--round', '2');
  f.report(planner, 'integrator', {
    acceptance_results: [{ id: 'AC-1', status: 'PASS', evidence_path: log }],
    commands: [{ command: 'git diff --check', exit_code: 0, duration_ms: 10, log_path: log }],
  }, 2);
  assert.equal(f.rework(...command('report-check', planner, '--round', '2')).code, 'REQUIRED_EVIDENCE');
  f.report(planner, 'integrator', {
    acceptance_results: [{ id: 'AC-1', status: 'PASS', evidence_path: log }],
    commands: [{ command: 'git diff --check', exit_code: 0, duration_ms: 10, log_path: log }],
    evidence_requirements: [{ requirement: 'UI smoke log', path: log }],
  }, 2);
  f.unlock(integrationLock.token, finalize(planner, '--round', '2'));
  assert.equal(f.exec('verify', taskId).status, 'DONE');
});
