import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabase } from '../src/state/database.js';
import { discoverWorkspace } from '../src/workspace/discovery.js';
import { workspaceFingerprint } from '../src/workspace/evidence.js';
import { setup } from './helpers/full-loop.js';

test('a wrong directory never changes the task, and a restored branch resumes it', t => {
  const f = setup(t);
  f.exec('dispatch', 'smoke');
  const nested = join(f.checkout, 'nested');
  mkdirSync(nested);
  assert.equal(f.at(nested, 'workspace-check', 'smoke').status, 0);
  const other = join(dirname(f.checkout), 'other');
  mkdirSync(other);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: other });
  for (const cwd of [other, dirname(f.checkout)]) {
    const wrong = f.at(cwd, 'workspace-check', 'smoke');
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /WRONG_CHECKOUT/);
    assert.ok(wrong.stderr.includes(f.checkout));
  }
  assert.equal(f.exec('status', 'smoke').status, 'DISPATCHING');

  execFileSync('git', ['branch', '-m', 'renamed'], { cwd: f.checkout });
  assert.match(f.fail('workspace-check', 'smoke').stderr, /WORKSPACE_CHANGED/);
  assert.equal(f.exec('status', 'smoke').status, 'BLOCKED');
  assert.match(f.fail('workspace-resume', 'smoke').stderr, /WORKSPACE_CHANGED/);
  execFileSync('git', ['branch', '-m', 'main'], { cwd: f.checkout });
  assert.match(f.fail('workspace-check', 'smoke').stderr, /workspace-resume smoke/);
  assert.equal(f.exec('workspace-resume', 'smoke').status, 'DISPATCHING');
  assert.equal(f.at(nested, 'workspace-check', 'smoke').status, 0);
});

test('a read-only role that edits an already dirty file is a violation, and cannot be resumed', t => {
  const f = setup(t);
  const readme = join(f.checkout, 'README.md');
  writeFileSync(readme, 'existing work');
  const batch = f.exec('dispatch', 'smoke');
  writeFileSync(join(f.resources, 'session-receipt-round-1.json'), JSON.stringify({ 'agent-001': 'planner-session' }));
  f.exec('record-sessions', 'smoke');
  const lock = f.exec('agent-lock', 'smoke', '--agent', 'agent-001');
  assert.equal(lock.mode, 'read');
  f.report(batch, batch.runs[0]);
  writeFileSync(readme, 'planner edit');
  assert.match(f.exec('agent-unlock', 'smoke', '--token', lock.token).violation, /Read-only agent changed checkout/);
  const task = f.exec('status', 'smoke');
  assert.deepEqual([task.status, task.reason], ['BLOCKED', 'ROLE_VIOLATION']);
  assert.match(f.fail('workspace-resume', 'smoke').stderr, /WORKSPACE_CHANGED/);
});

test('cancel ends an open task without deleting anything, but waits for locks', t => {
  const f = setup(t);
  const batch = f.exec('dispatch', 'smoke');
  writeFileSync(join(f.resources, 'session-receipt-round-1.json'), JSON.stringify({ 'agent-001': 'planner-session' }));
  f.exec('record-sessions', 'smoke');
  const lock = f.exec('agent-lock', 'smoke', '--agent', 'agent-001');
  assert.match(f.fail('cancel', 'smoke').stderr, /--reason/);
  assert.match(f.fail('cancel', 'smoke', '--reason', 'Scope dropped').stderr, /LOCK_BUSY/);
  f.report(batch, batch.runs[0]);
  f.exec('agent-unlock', 'smoke', '--token', lock.token);
  const cancelled = f.exec('cancel', 'smoke', '--reason', 'Scope dropped');
  assert.deepEqual([cancelled.status, cancelled.reason], ['CANCELLED', 'Scope dropped']);
  assert.ok(existsSync(batch.runs[0].report_path));
  assert.equal(f.fail('cancel', 'smoke', '--reason', 'Again').status, 1);
});

test('controller storage inside the checkout stays out of its fingerprint', t => {
  const f = setup(t, undefined, true);
  const { workspace } = discoverWorkspace(f.checkout, 'user');
  const before = workspaceFingerprint(workspace, ['.']);
  f.exec('dispatch', 'smoke');
  f.exec('recover', 'smoke');
  assert.equal(workspaceFingerprint(workspace, ['.']), before);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: f.checkout, encoding: 'utf8' }), '');
});

test('controller storage is left alone while an unfinished task uses that checkout', t => {
  const f = setup(t, undefined, true);
  const ignore = ['state', 'resources/tasks'].map(folder => join(f.controller, folder, '.gitignore'));
  const db = openDatabase(f.database);
  db.close();
  for (const file of ignore) execFileSync('git', ['clean', '-fdxq', '--', file], { cwd: f.checkout });
  assert.ok(ignore.every(file => !existsSync(file)));
  const result = f.exec('intake', 'second', '--ticket', f.ticket);
  assert.match(result.storage_warning, /not ignored/);
  assert.deepEqual(result.active_tasks, ['smoke']);
  assert.ok(ignore.every(file => !existsSync(file)));
});
