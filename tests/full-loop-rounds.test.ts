import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, type Batch } from './helpers/full-loop.js';

test('failed reviews can continue past three rounds until they pass', t => {
  const f = setup(t);
  let batch: Batch = f.exec('dispatch', 'smoke');
  for (const expected of [1, 2, 3, 4]) {
    assert.equal(batch.round, expected);
    f.execute(batch, run => run.role === 'reviewer' ? { status: 'FAIL', next_action: 'REPAIR' } : {});
    assert.equal(f.exec('collect', 'smoke', '--round', String(batch.round)).verdict.status, 'FAIL');
    if (expected < 4) {
      const repair = f.exec('repair', 'smoke', '--round', String(batch.round));
      assert.equal(repair.repair_count, expected);
      assert.equal('warning' in repair, expected >= 3);
      batch = repair;
      assert.deepEqual(new Set(batch.runs.map(run => run.role)), new Set(['implementer', 'tester', 'reviewer']));
    }
  }
  assert.equal(f.exec('status', 'smoke').status, 'REVIEWING');
  const next = f.exec('repair', 'smoke', '--round', '4');
  assert.equal(next.round, 5);
  assert.equal(next.repair_count, 4);
  assert.match(next.warning, /repair round 4/);
});
