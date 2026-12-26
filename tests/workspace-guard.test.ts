import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/state/database.js';
import { createTask, getTask, transitionTask } from '../src/state/state-machine.js';
import { discoverWorkspace } from '../src/workspace/discovery.js';
import { guardTaskWorkspace, storeWorkspace } from '../src/workspace/guard.js';
import { acquireWorkspaceLock, releaseWorkspaceLock, lockModeFor } from '../src/workspace/locks.js';

function git(root: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

function fixture(t: TestContext, beforeCleanup?: () => void) {
  const root = mkdtempSync(join(tmpdir(), 'workspace-guard-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial');
  t.after(() => {
    beforeCleanup?.();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('discovery identifies root and an externally prepared linked worktree without changing either', t => {
  const root = fixture(t);
  const linked = join(root, 'fixture-linked');
  git(root, 'worktree', 'add', '-q', '-b', 'linked', linked);
  writeFileSync(join(linked, 'dirty.txt'), 'existing work');
  const before = git(root, 'worktree', 'list', '--porcelain');
  assert.equal(discoverWorkspace(root, 'user').workspace.mode, 'root-branch');
  const snapshot = discoverWorkspace(linked, 'kepler');
  assert.equal(snapshot.workspace.mode, 'worktree');
  assert.equal(snapshot.workspace.managed_by, 'kepler');
  assert.equal(snapshot.workspace.branch, 'linked');
  assert.match(snapshot.status_short, /dirty.txt/);
  assert.equal(git(root, 'worktree', 'list', '--porcelain'), before);
});

test('external branch drift blocks a running task and does not restore checkout', t => {
  const root = fixture(t);
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  createTask(db, { id: 't', title: 'Task' });
  storeWorkspace(db, 't', discoverWorkspace(root, 'user'));
  transitionTask(db, 't', 'INTAKE', 'ticket', 'test');
  git(root, 'branch', '-m', 'externally-renamed');
  assert.throws(() => guardTaskWorkspace(db, 't', root), /WORKSPACE_CHANGED/);
  assert.equal(getTask(db, 't')?.status, 'BLOCKED');
  assert.equal(getTask(db, 't')?.reason, 'WORKSPACE_CHANGED');
  assert.equal(git(root, 'branch', '--show-current').trim(), 'externally-renamed');
});

test('paths must match and locks serialize writes and Unity across task IDs and connections', t => {
  const root = fixture(t, () => { db.close(); second.close(); });
  const other = fixture(t);
  const path = join(root, 'locks.db');
  const db = openDatabase(path);
  const second = openDatabase(path);
  for (const [id, checkout] of [['one', root], ['two', root], ['other', other], ['wrong', root]]) {
    createTask(db, { id, title: id });
    storeWorkspace(db, id, discoverWorkspace(checkout, 'user'));
  }
  assert.throws(() => guardTaskWorkspace(db, 'wrong', other), /WRONG_CHECKOUT/);
  assert.equal(getTask(db, 'wrong')?.status, 'CREATED');
  const lock = (taskId: string, agentId: string, mode: 'read' | 'write' | 'unity', sessionPath = root, connection = db) =>
    acquireWorkspaceLock(connection, { taskId, round: 1, agentId, mode, sessionPath });
  const readerOne = lock('one', 'a', 'read');
  const readerTwo = lock('two', 'b', 'read', root, second);
  assert.throws(() => lock('one', 'a', 'read', root, second), /LOCK_BUSY/);
  assert.throws(() => lock('two', 'c', 'write', root, second), /LOCK_BUSY/);
  assert.throws(() => lock('two', 'c', 'unity', root, second), /LOCK_BUSY/);
  assert.equal(releaseWorkspaceLock(second, 'two', readerOne.token), false);
  assert.ok(releaseWorkspaceLock(db, 'one', readerOne.token));
  assert.ok(releaseWorkspaceLock(second, 'two', readerTwo.token));
  const editor = lock('one', 'c', 'unity');
  assert.throws(() => lock('two', 'd', 'write', root, second), /LOCK_BUSY/);
  assert.throws(() => lock('other', 'e', 'unity', other, second), /LOCK_BUSY/);
  assert.ok(releaseWorkspaceLock(db, 'one', editor.token));
  const writer = lock('two', 'd', 'write', root, second);
  assert.throws(() => lock('one', 'c', 'read'), /LOCK_BUSY/);
  assert.ok(releaseWorkspaceLock(second, 'two', writer.token));
});

test('read-only roles cannot be upgraded to a Unity lock', () => {
  assert.equal(lockModeFor('ba', true), 'read');
  assert.equal(lockModeFor('planner', true), 'read');
  assert.equal(lockModeFor('reviewer', true), 'read');
  assert.equal(lockModeFor('tester', false), 'unity');
  assert.equal(lockModeFor('implementer', true), 'unity');
});
