import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/state/database.js';
import { setup, type Batch } from './helpers/full-loop.js';

test('repaired code cannot integrate without a Reviewer pass on that content', t => {
  const f = setup(t);
  const edit = (content: string, tester = {}) => (run: { role: string }) => {
    if (run.role === 'implementer') writeFileSync(join(f.checkout, 'README.md'), content);
    return run.role === 'tester' ? tester : {};
  };
  f.execute(f.exec('dispatch', 'smoke'), edit('first', { status: 'FAIL', next_action: 'REPAIR' }));
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'FAIL');
  const repair: Batch = f.exec('repair', 'smoke');
  // Reproduce the roster that older versions prepared.
  const db = openDatabase(f.database);
  db.prepare("DELETE FROM agent_runs WHERE round_id='smoke-round-2' AND role='reviewer'").run();
  db.close();
  f.execute({ ...repair, runs: repair.runs.filter(run => run.role !== 'reviewer') }, edit('second'));
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'PASS');
  assert.match(f.fail('integrate', 'smoke').stderr, /QA_COVERAGE_MISSING.*reviewer \(CANDIDATE_CHANGED\)/);
  const next: Batch = f.exec('repair', 'smoke');
  assert.deepEqual(next.runs.map(run => run.role), ['implementer', 'tester', 'reviewer']);
});

test('an unchanged candidate keeps its earlier Reviewer pass when only the Tester was blocked', t => {
  const f = setup(t);
  f.execute(f.exec('dispatch', 'smoke'), run => run.role === 'tester' ? { status: 'BLOCKED', next_action: 'BLOCKED' } : {});
  assert.equal(f.exec('collect', 'smoke').task.status, 'BLOCKED');
  const retry: Batch = f.exec('retry-blocked', 'smoke');
  assert.deepEqual(retry.runs.map(run => run.role), ['tester']);
  f.execute(retry);
  f.exec('collect', 'smoke');
  f.signOff(f.startIntegration());
  assert.equal(f.exec('verify', 'smoke').status, 'DONE');
});
