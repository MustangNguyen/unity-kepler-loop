import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, type Batch } from './helpers/full-loop.js';

test('same Git status with changed bytes after integration cannot reach DONE', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch);
  f.exec('collect', 'smoke');
  const finalBatch = f.startIntegration();
  const candidate = join(f.checkout, 'README.md');
  writeFileSync(candidate, 'validated candidate');
  f.signOff(finalBatch);
  writeFileSync(candidate, 'changed after validation');
  const changed = f.verifyOpen();
  assert.equal(changed.status, 'REPAIR_REQUIRED');
  assert.match(changed.errors.join(), /tester \(CANDIDATE_CHANGED\), reviewer \(CANDIDATE_CHANGED\)/);
  assert.equal(f.exec('status', 'smoke').status, 'INTEGRATING');

  // The result only authorizes a repair of the content it inspected.
  writeFileSync(candidate, 'changed again');
  assert.match(f.fail('repair', 'smoke').stderr, /current candidate/);
  assert.equal(f.verifyOpen().status, 'REPAIR_REQUIRED');
  const repair: Batch = f.exec('repair', 'smoke');
  assert.equal(repair.round, 3);
  assert.deepEqual(repair.runs.map(run => run.role), ['implementer', 'tester', 'reviewer']);
  f.execute(repair);
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'PASS');
  f.signOff(f.startIntegration());
  // A commit of the reviewed bytes keeps both QA results.
  execFileSync('git', ['add', '--', 'README.md'], { cwd: f.checkout });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Reviewed'], { cwd: f.checkout });
  assert.equal(f.exec('verify', 'smoke').status, 'DONE');
});
