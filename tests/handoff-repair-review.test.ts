import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { implementer, planner, prefab, reviewer, setup, taskId, tester } from './helpers/handoff.js';

test('repair inherits the accepted plan, rechecks before opening the affected tester, and preserves slots on restart', t => {
  const f = setup(t, true);
  f.exec('dispatch', taskId);
  f.receipt({ [planner]: 'round-one-plan' });
  const planLock = f.lock(planner);
  const planDigest = f.submitPlan();
  f.unlock(planLock.token);
  assert.equal(f.handoff().status, 'READY');
  f.receipt({ [implementer]: 'round-one-implementer' });
  let writer = f.lock(implementer, '--unity');
  writeFileSync(join(f.checkout, prefab), 'UI opens and closes once\n');
  f.submitSelfCheck(implementer, planDigest, 1, 1, ['open-close']);
  f.unlock(writer.token);
  const incomplete = f.handoff();
  assert.equal(incomplete.status, 'REWORK');
  assert.match(incomplete.reason, /switch-tab/);
  writer = f.lock(implementer, '--unity');
  f.submitSelfCheck(implementer, planDigest, 2);
  f.unlock(writer.token);
  assert.equal(f.handoff().status, 'READY');

  f.receipt({ [tester]: 'round-one-tester' });
  const testLock = f.lock(tester);
  f.report(tester, 'tester', {
    status: 'FAIL', next_action: 'REPAIR',
    findings: [{ id: 'F-1', severity: 'high', category: 'test', file: prefab, line: 1,
      message: 'Reopening fails', suggested_action: 'Verify AC-1 after reopening the screen' }],
  });
  f.submitVisualQa();
  f.unlock(testLock.token);
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  f.receipt({ [reviewer]: 'round-one-reviewer' });
  const reviewLock = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  f.unlock(reviewLock.token);
  assert.equal(f.exec('collect', taskId).verdict.status, 'FAIL');

  const repair = f.exec('repair', taskId, '--round', '1');
  assert.equal(repair.round, 2);
  assert.deepEqual(repair.runs.map((run: { role: string }) => run.role), ['implementer', 'tester', 'reviewer']);
  const actions = f.actions(repair.manifest);
  const repairWriter = Object.keys(actions).find(id => actions[id].role === 'implementer');
  assert.ok(repairWriter);
  const repairTester = repair.runs.find((run: { role: string }) => run.role === 'tester').agent_id;
  assert.equal(actions[repairTester], undefined);
  assert.match(actions[repairWriter].prompt, /agent-001\.plan\.json/);
  f.reject('agent-lock', taskId, '--round', '2', '--agent', repairTester);
  f.file('session-receipt-round-2.json', { [repairWriter]: 'round-one-implementer' });
  f.reject('record-sessions', taskId, '--round', '2');
  f.receipt({ [repairWriter]: 'round-two-implementer' }, 2);

  const recovered = f.exec('recover', taskId).tasks[0];
  assert.equal(recovered.current_round, 2);
  assert.ok(recovered.handoff);
  assert.equal(recovered.runs.find((r: { agent_id: string }) => r.agent_id === repairWriter).session_id, 'round-two-implementer');
  const retried = f.exec('repair', taskId, '--round', '1');
  assert.deepEqual(retried.runs.map((r: { agent_id: string }) => r.agent_id), repair.runs.map((r: { agent_id: string }) => r.agent_id));
  assert.equal(f.handoff(2).status, 'WAITING');

  const repairLock = f.lock(repairWriter, '--round', '2', '--unity');
  writeFileSync(join(f.checkout, prefab), 'UI opens and closes repeatedly\n');
  f.submitSelfCheck(repairWriter, planDigest, 1, 2, ['open-close']);
  f.unlock(repairLock.token);
  const qa = f.handoff(2);
  assert.equal(qa.status, 'READY');
  assert.equal(f.actions(qa.manifest)[repairTester].role, 'tester');
  assert.match(f.actions(qa.manifest)[repairTester].prompt, /reports\/round-001/);
  f.receipt({ [repairTester]: 'round-two-tester' }, 2);
  const reTest = f.lock(repairTester, '--round', '2');
  f.report(repairTester, 'tester', {}, 2);
  f.submitVisualQa(2);
  f.unlock(reTest.token);
  const repairReviewer = repair.runs.find((run: { role: string }) => run.role === 'reviewer').agent_id;
  assert.deepEqual(f.handoff(2).launchable, [repairReviewer]);
  f.receipt({ [repairReviewer]: 'round-two-reviewer' }, 2);
  const reReview = f.lock(repairReviewer, '--round', '2');
  f.report(repairReviewer, 'reviewer', {}, 2);
  f.unlock(reReview.token);
  const verdict = f.exec('collect', taskId, '--round', '2');
  assert.equal(verdict.collected, 3);
  assert.equal(verdict.verdict.status, 'PASS');
});
