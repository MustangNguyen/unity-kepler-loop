import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/state/database.js';
import { drive } from './helpers/next.js';
import { setup, type Run } from './helpers/full-loop.js';

test('a task created before the new gates finishes under its original gates', t => {
  const f = setup(t);
  const db = openDatabase(f.database);
  db.exec("DELETE FROM events WHERE event_type='TASK_POLICY'; ALTER TABLE workspace_locks DROP COLUMN content_before");
  db.close();
  const trace = drive(f, slot => {
    if (slot.role === 'implementer') writeFileSync(join(f.checkout, 'README.md'), 'legacy');
    const run = { ...slot, report_path: join(f.resources, 'reports', `round-00${slot.round}`, `${slot.agent_id}.json`) } as Run;
    f.report({ round: slot.round, runs: [run], launchable: [] }, run);
  });
  assert.ok(!trace.includes('run-checks'));
  assert.deepEqual(trace.slice(-5), ['collect', 'integrate', 'record-sessions', 'verify', 'NONE']);
  assert.equal(f.exec('status', 'smoke').status, 'DONE');
});
