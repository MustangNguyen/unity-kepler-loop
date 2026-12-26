import test from 'node:test';
import assert from 'node:assert/strict';
import { screen, setupUgui } from './helpers/ugui.js';

test('the UGUI gate decides from the approved plan, not from a handwritten audit', t => {
  const { plan, submit } = setupUgui(t);
  const forged = submit(screen(0.5), audit => ({ ...audit, status: 'PASS', checks: [] }));
  assert.equal(forged.audit.status, 'FAIL');
  assert.equal(forged.result.status, 'REWORK');
  assert.match(forged.result.reason, /UGUI audit must PASS.*rect_transform\.anchor_max FAIL/);
  const good = submit(screen(1));
  assert.deepEqual([good.audit.status, good.audit.round, good.audit.plan_sha256], ['PASS', 1, plan]);
  assert.equal(good.result.stage, 'QA');
});
