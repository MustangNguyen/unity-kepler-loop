import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, type Batch } from './helpers/full-loop.js';

test('failed review repairs affected roles, resumes across CLI processes, and can reach DONE', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch, run => run.role === 'reviewer' ? {
    findings: [{ id: 'F-1', severity: 'high', category: 'code', file: 'README.md', line: 1, message: 'Issue', suggested_action: 'Fix' }],
  } : {});
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'FAIL');
  assert.equal(f.fail('integrate', 'smoke').status, 1);
  const repair: Batch = f.exec('repair', 'smoke');
  assert.deepEqual(new Set(repair.runs.map(run => run.role)), new Set(['reviewer', 'implementer', 'tester']));
  const receipt = join(f.resources, `session-receipt-round-${repair.round}.json`);
  const oldSession = `test-session-${batch.round}-${batch.runs[0].agent_id}`;
  writeFileSync(receipt, JSON.stringify({
    [repair.launchable[0]]: oldSession,
  }));
  const rejected = f.fail('record-sessions', 'smoke', '--round', '2');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /belongs to round 1/);
  assert.deepEqual(f.exec('repair', 'smoke'), repair);
  assert.equal(f.exec('recover', 'smoke').tasks[0].runs.length, 3);
  f.execute(repair);
  assert.equal(f.exec('collect', 'smoke', '--round', '2').verdict.status, 'PASS');
  const integrator = f.startIntegration();
  assert.equal(integrator.round, 3);
  f.signOff(integrator);
  assert.equal(f.exec('verify', 'smoke').status, 'DONE');
});
