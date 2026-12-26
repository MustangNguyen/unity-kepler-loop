import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setup, type Batch } from './helpers/full-loop.js';

test('passing batch reaches DONE only after integration report, final validation and manifest', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch);
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'PASS');
  const integrator = f.startIntegration();
  f.signOff(integrator);
  const final = f.exec('verify', 'smoke');
  assert.equal(final.status, 'DONE');
  assert.equal(JSON.parse(readFileSync(final.integration_report, 'utf8')).role, 'integrator');
  assert.match(JSON.parse(readFileSync(final.manifest, 'utf8')).evidence[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(f.exec('verify', 'smoke').status, 'DONE');
});
