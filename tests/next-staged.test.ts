import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { implementer, planner, prefab, setup, taskId } from './helpers/handoff.js';
import { readNext } from './helpers/next.js';

test('next follows staged rework, blockers and lost prompts without repeating a finished step', t => {
  const f = setup(t);
  const next = () => readNext(f.database, taskId, f.resources);
  const step = () => { const { action, command, slots } = next(); return [action, command?.[0], slots?.[0].agent_id]; };
  assert.deepEqual(next().command, ['dispatch', taskId, '--round', '1']);
  f.exec('dispatch', taskId);
  const prepared = next();
  assert.deepEqual(step(), ['START_SESSION', 'record-sessions', planner]);
  unlinkSync(prepared.slots![0].prompt_path!);
  assert.deepEqual(next().command, ['handoff-check', taskId, '--round', '1']);
  f.handoff();
  f.receipt({ [planner]: 'session-plan' });
  assert.deepEqual(step(), ['WAIT', undefined, planner]);

  let lock = f.lock(planner);
  f.submitPlan(['ProjectSettings/OutsideScope.asset']);
  assert.equal(next().action, 'WAIT');
  f.unlock(lock.token);
  assert.deepEqual(step(), ['RUN', 'handoff-check', undefined]);
  assert.equal(f.handoff().status, 'REWORK');
  const rework = next();
  assert.deepEqual([rework.action, rework.slots], ['RESUME_SESSION', [{ agent_id: planner, role: 'planner', session_id: 'session-plan' }]]);
  assert.match(rework.reason, /outside approved scope/i);
  // The same rejected submission again is a new answer to a new release.
  lock = f.lock(planner);
  f.unlock(lock.token);
  assert.deepEqual(step(), ['RUN', 'handoff-check', undefined]);
  f.handoff();
  assert.equal(next().action, 'RESUME_SESSION');
  lock = f.lock(planner);
  const plan = f.submitPlan([prefab], 2);
  f.unlock(lock.token);
  f.handoff();
  assert.deepEqual(step(), ['START_SESSION', 'record-sessions', implementer]);

  f.receipt({ [implementer]: 'session-write' });
  lock = f.lock(implementer);
  writeFileSync(join(f.checkout, prefab), 'Blocked work\n');
  f.report(implementer, 'implementer', { plan_sha256: plan, status: 'BLOCKED', summary: 'License missing', next_action: 'BLOCKED', changed_files: [prefab],
    self_checks: [{ id: 'open-close', status: 'BLOCKED', reason: 'No editor' }] });
  f.unlock(lock.token);
  assert.deepEqual(step(), ['RUN', 'handoff-check', undefined]);
  f.handoff();
  assert.deepEqual(step(), ['ASK_USER', 'handoff-check', undefined]);
  assert.match(next().reason, /License missing/);
});
