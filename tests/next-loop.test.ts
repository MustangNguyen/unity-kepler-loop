import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drive } from './helpers/next.js';
import { setup, type Run } from './helpers/full-loop.js';

test('a Controller that only follows next completes a round, a repair and the integration', t => {
  const f = setup(t);
  let failures = 1;
  const trace = drive(f, slot => {
    if (slot.role === 'implementer') writeFileSync(join(f.checkout, 'README.md'), `round ${slot.round}`);
    const run = { ...slot, report_path: join(f.resources, 'reports', `round-00${slot.round}`, `${slot.agent_id}.json`) } as Run;
    f.report({ round: slot.round, runs: [run], launchable: [] }, run,
      slot.role === 'tester' && failures-- > 0 ? { status: 'FAIL', next_action: 'REPAIR' } : {});
  });
  const slots = (count: number) => Array.from({ length: count }, (_, i) => i ? ['handoff-check', 'record-sessions'] : ['record-sessions']).flat();
  assert.deepEqual(trace, ['dispatch', ...slots(4), 'collect', 'repair', ...slots(3), 'collect', 'run-checks', 'integrate', 'record-sessions', 'verify', 'NONE']);
  assert.equal(f.exec('next', 'smoke').action, 'NONE');
  assert.equal(f.exec('status', 'smoke').status, 'DONE');
});
