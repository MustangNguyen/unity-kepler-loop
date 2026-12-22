import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/state/database.js';
import { createTask } from '../src/state/state-machine.js';
import { calculateVerdict, collectReports, writeEvidenceManifest } from '../src/orchestration/verdict.js';
import type { AgentReport } from '../src/validation/schemas.js';

function report(id: string, role: AgentReport['role']): AgentReport {
  return {
    task_id: 'ticket', round: 1, agent_id: id, role, status: 'PASS', summary: 'Tested',
    findings: [], commands: [], evidence: [], changed_files: [],
    commit: null, next_action: 'INTEGRATE', created_at: '2026-01-01T00:00:00Z',
  };
}

test('round verdict routes blockers, command failures, and severe findings', () => {
  const clean = report('agent-001', 'tester');
  const failed = {
    ...clean, commands: [{ command: 'npm test', exit_code: 1, duration_ms: 10, log_path: 'test.log' }],
  };
  const reviewed: AgentReport = {
    ...report('agent-002', 'reviewer'),
    findings: [{ id: 'F1', severity: 'high', category: 'code', file: null, line: null, message: 'Failure', suggested_action: 'Fix' }],
  };
  assert.equal(calculateVerdict([clean]).status, 'PASS');
  assert.equal(calculateVerdict([clean], 2).status, 'BLOCKED');
  assert.equal(calculateVerdict([clean, { ...reviewed, status: 'BLOCKED' }]).status, 'BLOCKED');
  assert.deepEqual(calculateVerdict([failed, reviewed]).affected_agents, ['agent-001', 'agent-002']);
  assert.equal(calculateVerdict([failed, reviewed]).status, 'FAIL');
});

test('collection validates the whole round before writing and only accepts changed reports at a higher revision', t => {
  const root = mkdtempSync(join(tmpdir(), 'kepler-reports-'));
  const db = openDatabase(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true }); });
  const a = join(root, 'a.json');
  const b = join(root, 'b.json');
  const log = join(root, 'test.log');
  createTask(db, { id: 'ticket', title: 'Collect' });
  db.prepare('INSERT INTO rounds(id,task_id,number,status,created_at) VALUES (?,?,?,?,?)')
    .run('ticket-round-1', 'ticket', 1, 'EXECUTING', '2026-01-01');
  const insert = db.prepare(`INSERT INTO agent_runs(id,task_id,round_id,agent_id,role,status,report_path,session_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  insert.run('run-a', 'ticket', 'ticket-round-1', 'a', 'implementer', 'RUNNING', a, 'session-a', '2026-01-01', '2026-01-01');
  insert.run('run-b', 'ticket', 'ticket-round-1', 'b', 'tester', 'RUNNING', b, 'session-b', '2026-01-01', '2026-01-01');
  writeFileSync(log, 'passed\n');
  writeFileSync(a, JSON.stringify(report('a', 'implementer')));
  const tested = {
    ...report('b', 'tester'),
    commands: [{ command: 'npm test', exit_code: 0, duration_ms: 10, log_path: 'test.log' }],
  };
  writeFileSync(b, JSON.stringify({ ...tested, role: 'reviewer' }));
  assert.throws(() => collectReports(db, 'ticket', 1, root), /Report role/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM agent_runs WHERE status='PASS'").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE event_type='REPORT_ACCEPTED'").get()?.n, 0);

  writeFileSync(b, JSON.stringify(tested));
  assert.equal(collectReports(db, 'ticket', 1, root).length, 2);
  assert.equal(collectReports(db, 'ticket', 1, root).length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE event_type='REPORT_ACCEPTED'").get()?.n, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evidence').get()?.n, 1);

  const manifest = join(root, 'final', 'evidence-manifest.json');
  writeEvidenceManifest(db, 'ticket', 1, manifest);
  assert.match(JSON.parse(readFileSync(manifest, 'utf8')).evidence[0].sha256, /^[a-f0-9]{64}$/);
  const original = readFileSync(manifest, 'utf8');
  writeEvidenceManifest(db, 'ticket', 1, manifest);
  assert.equal(readFileSync(manifest, 'utf8'), original);
  writeFileSync(log, 'modified\n');
  assert.throws(() => writeEvidenceManifest(db, 'ticket', 1, manifest), /Evidence has changed/);
  assert.throws(() => collectReports(db, 'ticket', 1, root), /higher revision/);
  writeFileSync(b, JSON.stringify({ ...tested, revision: 2 }));
  collectReports(db, 'ticket', 1, root);
  writeEvidenceManifest(db, 'ticket', 1, manifest);
  assert.notEqual(readFileSync(manifest, 'utf8'), original);
});

test('collection rejects checkout changes reported by a read-only role', t => {
  const root = mkdtempSync(join(tmpdir(), 'kepler-read-only-'));
  const db = openDatabase(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const path = join(root, 'planner.json');
  createTask(db, { id: 'ticket', title: 'Read-only guard' });
  db.prepare('INSERT INTO rounds(id,task_id,number,status,created_at) VALUES (?,?,?,?,?)')
    .run('ticket-round-1', 'ticket', 1, 'EXECUTING', '2026-01-01');
  db.prepare(`INSERT INTO agent_runs(id,task_id,round_id,agent_id,role,status,report_path,session_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run('run-planner', 'ticket', 'ticket-round-1', 'planner', 'planner', 'RUNNING', path, 'session-planner', '2026-01-01', '2026-01-01');
  writeFileSync(path, JSON.stringify({ ...report('planner', 'planner'), changed_files: ['Assets/_Game/_Scenes/Home.unity'] }));
  assert.throws(() => collectReports(db, 'ticket', 1, root), /Read-only role reported changed files/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE event_type='REPORT_ACCEPTED'").get()?.n, 0);
});
