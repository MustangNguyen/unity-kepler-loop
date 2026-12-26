import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/state/database.js';
import { implementer, planner, prefab, reviewer, setup, taskId, tester } from './helpers/handoff.js';

test('retrying a legacy blocked implementer gates QA in the new round', t => {
  const f = setup(t, false, false);
  const legacy = f.exec('dispatch', taskId);
  assert.deepEqual(Object.keys(f.actions(legacy.manifest)), [planner]);
  // A prior CLI could confirm the entire roster before enforcing handoff order.
  const oldState = openDatabase(f.database);
  try {
    oldState.prepare("UPDATE agent_runs SET status='RUNNING',session_id='old-' || agent_id").run();
    oldState.prepare("UPDATE tasks SET status='EXECUTING' WHERE id=?").run(taskId);
  } finally { oldState.close(); }
  f.report(planner, 'planner');
  f.report(implementer, 'implementer', { status: 'BLOCKED', next_action: 'BLOCKED' });
  f.report(tester, 'tester', { status: 'BLOCKED', next_action: 'BLOCKED' });
  f.report(reviewer, 'reviewer', { status: 'BLOCKED', next_action: 'BLOCKED' });
  assert.equal(f.exec('collect', taskId).task.status, 'BLOCKED');
  const priorReport = join(f.resources, 'reports', 'round-001', `${implementer}.json`);
  const priorContent = readFileSync(priorReport, 'utf8');

  const retry = f.exec('retry-blocked', taskId);
  assert.equal(retry.round, 2);
  assert.deepEqual(retry.launchable, [planner]);
  assert.match(retry.storage_check, /storage-check/);
  f.receipt({ [planner]: 'retry-plan' }, 2);
  const plannerLock = f.lock(planner, '--round', '2');
  const planDigest = f.submitPlan([prefab], 1, 2);
  f.unlock(plannerLock.token);
  assert.deepEqual(f.handoff(2).launchable, [implementer]);
  f.receipt({ [implementer]: 'retry-write' }, 2);
  f.report(implementer, 'implementer', {
    status: 'BLOCKED', next_action: 'BLOCKED', summary: 'CONTROLLER_STORAGE_READONLY',
  }, 2);
  const blocked = f.handoff(2);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.reason, 'CONTROLLER_STORAGE_READONLY');
  f.reject('agent-lock', taskId, '--agent', tester, '--round', '2');

  const writerLock = f.lock(implementer, '--round', '2', '--unity');
  writeFileSync(join(f.checkout, prefab), 'Implemented UI\n');
  f.submitSelfCheck(implementer, planDigest, 2, 2);
  assert.equal(f.handoff(2).status, 'WAITING');
  f.unlock(writerLock.token);
  assert.deepEqual(f.handoff(2).launchable, [tester]);
  assert.equal(readFileSync(priorReport, 'utf8'), priorContent);
});
