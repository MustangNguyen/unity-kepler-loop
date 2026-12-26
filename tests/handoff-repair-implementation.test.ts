import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { implementer, planner, prefab, reviewer, setup, taskId, tester } from './helpers/handoff.js';

test('staged repair advances a released failed implementation and keeps QA gated', t => {
  const f = setup(t);
  f.exec('dispatch', taskId);
  f.receipt({ [planner]: 'repair-plan' });
  const planLock = f.lock(planner);
  const planDigest = f.submitPlan();
  f.unlock(planLock.token);
  assert.equal(f.handoff().status, 'READY');
  f.receipt({ [implementer]: 'repair-implementation' });
  const lock = f.lock(implementer);
  const writeReport = () => f.report(implementer, 'implementer', {
    status: 'FAIL', next_action: 'REPAIR', plan_sha256: planDigest,
    self_checks: [{ id: 'open-close', status: 'BLOCKED', reason: 'Needs another implementation round' }],
    changed_files: [prefab],
  });
  writeReport();
  assert.match(f.reject('repair', taskId), /LOCK_BUSY/);
  f.unlock(lock.token);
  assert.match(f.reject('repair', taskId), /recorded failed implementation handoff/);
  assert.equal(f.handoff().status, 'BLOCKED');
  const report = join(f.resources, 'reports/round-001/agent-002.json');
  const contents = readFileSync(report);
  writeFileSync(report, Buffer.concat([contents, Buffer.from('\n')]));
  assert.match(f.reject('repair', taskId), /Report changed/);
  writeFileSync(report, contents);
  writeFileSync(join(f.checkout, prefab), 'Changed after release\n');
  assert.match(f.reject('repair', taskId), /Checkout changed/);
  writeFileSync(join(f.checkout, prefab), 'Existing UI\n');

  const next = f.exec('repair', taskId, '--round', '1', '--adapter', 'manual');
  assert.equal(next.round, 2);
  assert.equal(next.stage, 'IMPLEMENT');
  assert.deepEqual(next.runs.map((run: { role: string }) => run.role), ['implementer', 'tester', 'reviewer']);
  assert.deepEqual(next.launchable, ['agent-001']);
  assert.match(f.actions(next.manifest)['agent-001'].prompt, new RegExp(planDigest));
  assert.deepEqual(f.exec('repair', taskId, '--round', '1').runs, next.runs);
  f.file('session-receipt-round-2.json', { 'agent-002': 'too-early-tester' });
  assert.match(f.reject('record-sessions', taskId, '--round', '2'), /HANDOFF_NOT_READY/);
  f.receipt({ 'agent-001': 'round-two-writer' }, 2);
  assert.match(f.reject('repair', taskId, '--round', '3'), /Use the current round/);
});
