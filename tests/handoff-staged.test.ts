import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { implementer, planFile, planner, prefab, reviewer, setup, taskId, tester } from './helpers/handoff.js';

test('a staged UI round withholds QA until the Implementer fixes a failed self-check and hands off fresh evidence', t => {
  const f = setup(t);
  const planned = f.exec('dispatch', taskId);
  assert.deepEqual(Object.keys(f.actions(planned.manifest)), [planner]);
  const plannerPrompt = f.actions(planned.manifest)[planner].prompt;
  assert.match(plannerPrompt, /intake\/raw-ticket\.md/);
  assert.match(plannerPrompt, /intake\/figma-resource-manifest\.json/);
  assert.match(plannerPrompt, /Map each requested UI state to the existing component/);
  f.reject('workspace-check', taskId, '--agent', implementer);
  f.reject('agent-lock', taskId, '--agent', tester);
  f.reject('agent-lock', taskId, '--agent', planner);
  f.file('session-receipt-round-1.json', { [planner]: 'session-plan', [implementer]: 'session-early' });
  f.reject('record-sessions', taskId);
  f.receipt({ [planner]: 'session-plan' });
  assert.equal(f.handoff().status, 'WAITING');
  let planLock = f.lock(planner);
  f.submitPlan(['ProjectSettings/OutsideScope.asset']);
  assert.equal(f.handoff().status, 'WAITING');
  f.unlock(planLock.token);
  const invalidPlan = f.handoff();
  assert.equal(invalidPlan.status, 'REWORK');
  assert.match(invalidPlan.reason, /outside approved scope/i);
  f.reject('workspace-check', taskId, '--agent', implementer);
  planLock = f.lock(planner);
  const planDigest = f.submitPlan([prefab], 2);
  f.unlock(planLock.token);

  const implementation = f.handoff();
  assert.equal(implementation.status, 'READY');
  const implementationActions = f.actions(implementation.manifest);
  assert.match(implementationActions[implementer].prompt, /agent-001\.plan\.json/);
  assert.equal(implementationActions[tester], undefined);
  assert.equal(implementationActions[reviewer], undefined);
  assert.equal(f.handoff().manifest, implementation.manifest);
  const acceptedPlanPath = join(f.resources, planFile);
  const acceptedPlan = readFileSync(acceptedPlanPath);
  writeFileSync(acceptedPlanPath, Buffer.concat([acceptedPlan, Buffer.from('\n')]));
  f.reject('workspace-check', taskId, '--agent', implementer);
  writeFileSync(acceptedPlanPath, acceptedPlan);
  f.file('session-receipt-round-1.json', { [implementer]: 'session-plan' });
  f.reject('record-sessions', taskId);
  f.receipt({ [implementer]: 'session-write' });

  let writeLock = f.lock(implementer, '--unity');
  assert.equal(writeLock.mode, 'unity');
  writeFileSync(join(f.checkout, prefab), 'UI initially fails to close\n');
  f.report(implementer, 'implementer', {
    plan_sha256: planDigest, status: 'FAIL', next_action: 'REPAIR',
    self_checks: [{ id: 'open-close', status: 'FAIL', reason: 'Close action failed' }],
    changed_files: [prefab], revision: 1,
  });
  f.unlock(writeLock.token);
  assert.equal(f.handoff().status, 'REWORK');
  f.reject('workspace-check', taskId, '--agent', tester);
  f.reject('collect', taskId);

  writeLock = f.lock(implementer, '--unity');
  writeFileSync(join(f.checkout, prefab), 'Updated UI closes\n');
  f.submitSelfCheck(implementer, planDigest, 2);
  f.unlock(writeLock.token);
  const qa = f.handoff();
  assert.equal(qa.status, 'READY');
  assert.equal(f.actions(qa.manifest)[tester].role, 'tester');
  assert.equal(f.actions(qa.manifest)[reviewer], undefined);
  assert.match(f.actions(qa.manifest)[tester].prompt, /agent-002\.json/);
  assert.ok(f.actions(qa.manifest)[tester].prompt.includes(`visual-qa compare --task ${taskId} --round 1 --case CASE_ID --implementation SCREENSHOT`));
  const recovered = f.exec('recover', taskId).tasks[0];
  assert.equal(recovered.current_round, 1);
  assert.equal(recovered.runs.find((run: { agent_id: string }) => run.agent_id === implementer).session_id, 'session-write');

  f.receipt({ [tester]: 'session-test' });
  f.reject('workspace-check', taskId, '--agent', reviewer);
  f.file('session-receipt-round-1.json', { [reviewer]: 'session-review' });
  f.reject('record-sessions', taskId);
  const testerLock = f.lock(tester);
  f.report(tester, 'tester');
  f.submitVisualQa();
  assert.equal(f.handoff().status, 'WAITING');
  f.reject('workspace-check', taskId, '--agent', reviewer);
  assert.equal(f.exec('visual-qa', 'status', '--task', taskId, '--round', '1').status, 'PASS');
  assert.equal(f.exec('visual-qa', 'status', '--task', taskId, '--round', '2').status, 'BLOCKED');
  f.unlock(testerLock.token);
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  assert.match(f.actions(f.handoff().manifest)[reviewer].prompt, /read each report\.json under evidence\/round-001\/visual-qa/);
  assert.doesNotMatch(f.actions(f.handoff().manifest)[reviewer].prompt, /visual-qa (?:preflight|compare|batch|status)/);
  f.receipt({ [reviewer]: 'session-review' });
  const reviewerLock = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  f.unlock(reviewerLock.token);

  // Same Git status, different bytes: a stale report must block QA and collection.
  writeFileSync(join(f.checkout, prefab), 'Unexpected late edit\n');
  assert.match(f.reject('workspace-check', taskId, '--agent', tester), /checkout|fingerprint|changed/i);
  assert.match(f.reject('collect', taskId), /checkout|fingerprint|changed/i);

  writeLock = f.lock(implementer, '--unity');
  writeFileSync(join(f.checkout, prefab), 'Updated UI closes after late edit\n');
  f.submitSelfCheck(implementer, planDigest, 3);
  f.unlock(writeLock.token);
  assert.match(f.handoff().reason, /older handoff/);
  assert.deepEqual(f.handoff().launchable, []);
  assert.match(f.reject('collect', taskId), /older handoff/);

  // The same QA slots must recheck the new candidate before collection.
  const retest = f.lock(tester);
  f.report(tester, 'tester', { revision: 2 });
  f.submitVisualQa();
  f.unlock(retest.token);
  const rereview = f.lock(reviewer);
  f.report(reviewer, 'reviewer', { revision: 2 });
  f.unlock(rereview.token);

  const collected = f.exec('collect', taskId);
  assert.equal(collected.collected, 4);
  assert.equal(collected.verdict.status, 'PASS');
  assert.match(f.reject('integrate', taskId), /CHECKS_REQUIRED/);
  assert.equal(f.exec('run-checks', taskId).status, 'PASS');
  const integration = f.exec('integrate', taskId);
  assert.equal(integration.round, 2);
  assert.deepEqual(Object.values(f.actions(integration.manifest)).map(action => action.role), ['integrator']);
  f.receipt({ [planner]: 'session-integrate' }, 2);
  const integrationLock = f.lock(planner, '--round', '2');
  f.report(planner, 'integrator', {}, 2);
  f.unlock(integrationLock.token);
});
