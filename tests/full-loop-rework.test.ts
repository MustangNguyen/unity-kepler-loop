import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, type Batch } from './helpers/full-loop.js';
import { readNext } from './helpers/next.js';

test('missing integration evidence is reworked in the same session before DONE', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch);
  f.exec('collect', 'smoke');
  const integrator = f.startIntegration();
  const proof = f.signOff(integrator);
  rmSync(proof);
  const missing = f.verifyOpen();
  assert.equal(missing.status, 'REWORK');
  const next = readNext(f.database, 'smoke', f.resources);
  assert.deepEqual([next.action, next.slots?.[0].role], ['RESUME_SESSION', 'integrator']);
  assert.equal(missing.next_action, 'FIX_REPORT_IN_CURRENT_SESSION');
  assert.match(missing.errors.join(), /evidence file is missing/i);
  assert.equal(f.exec('status', 'smoke').status, 'INTEGRATING');
  assert.equal(existsSync(join(f.resources, 'final', 'evidence-manifest.json')), false);

  f.signOff(integrator);
  assert.deepEqual(readNext(f.database, 'smoke', f.resources).command, ['verify', 'smoke']);
  writeFileSync(integrator.runs[0].report_path, '{ "status": "PASS", ');
  const invalid = f.verifyOpen();
  assert.equal(invalid.status, 'REWORK');
  assert.match(invalid.errors.join(), /invalid report/i);
  assert.equal(f.exec('recover', 'smoke').tasks[0].verify_result.status, 'REWORK');

  f.signOff(integrator, { status: 'BLOCKED', next_action: 'BLOCKED', summary: 'Needs a decision' });
  assert.equal(f.verifyOpen().reason, 'INTEGRATOR_BLOCKED');
  f.signOff(integrator, { acceptance_results: [] });
  assert.match(f.verifyOpen().errors.join(), /AC-1/);
  f.signOff(integrator);
  assert.equal(f.exec('verify', 'smoke').status, 'DONE');
});
