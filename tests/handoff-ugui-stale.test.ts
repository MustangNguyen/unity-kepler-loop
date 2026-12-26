import test from 'node:test';
import assert from 'node:assert/strict';
import { screen, setupUgui } from './helpers/ugui.js';

test('the UGUI gate rejects an audit from another round, plan, candidate or task', t => {
  const { submit } = setupUgui(t);
  for (const [field, value] of [['round', 9], ['plan_sha256', '0'.repeat(64)], ['candidate_digest', '0'.repeat(64)], ['plan_sha256', undefined]] as const) {
    assert.match(submit(screen(1), audit => ({ ...audit, [field]: value })).result.reason, new RegExp(`UGUI audit is stale \\(${field}\\)`));
  }
  assert.match(submit(screen(1), ({ task_id, ...audit }) => audit).result.reason, /audit task does not match/);
});
