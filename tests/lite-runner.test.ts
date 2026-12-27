import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { checkTask } from '../src/lite/check.js';
import { initTask } from '../src/lite/init.js';
import { initRunner, runnerFor, runnerLock } from '../src/lite/runner.js';
import { withLock } from '../src/lite/store.js';
import { liteProject } from './helpers/lite.js';

test('checks run on the snapshot in the runner, which keeps Library and drops leftovers', async t => {
  const p = liteProject(t);
  const path = join(p.temp, 'runner');
  p.write('local.cfg', 'secret');
  const made = await initRunner(p.controller, p.checkout, { path, copy: ['local.cfg'] });
  assert.deepEqual(made.copied, ['local.cfg']);
  mkdirSync(join(path, 'Library'));
  writeFileSync(join(path, 'Library/cache'), 'keep');
  await initTask(p.controller, p.checkout, p.task({ regression: [p.report('runner')], target_paths: ['Game', 'touch-tracked'] }));

  writeFileSync(join(path, 'leftover.txt'), 'old');
  p.write('Game/Tests/base.txt', 'Suite.Good=Passed\nSuite.Other(1)=Passed\nSuite.Added=Passed\n');
  p.write('touch-tracked', 'yes');
  const result = await checkTask(p.controller, p.checkout, 'demo');
  assert.equal(result.status, 'PASS');
  assert.equal(result.checks[0].tests?.total, 3, 'the runner used the uncommitted test');
  assert.deepEqual(result.warnings.find(item => item.code === 'RUNNER_FILES_CHANGED')?.files, ['outside.txt']);
  assert.equal(readFileSync(join(p.checkout, 'outside.txt'), 'utf8'), 'original\n');
  assert.equal(existsSync(join(path, 'leftover.txt')), false);
  assert.equal(readFileSync(join(path, 'Library/cache'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(path, 'local.cfg'), 'utf8'), 'secret');

  await withLock(runnerLock(runnerFor(p.controller, p.checkout)), 'The runner', async () => {
    await assert.rejects(checkTask(p.controller, p.checkout, 'demo'), /The runner is busy/);
  });
  p.git('-C', path, 'checkout', '-q', '-b', 'someone');
  await assert.rejects(checkTask(p.controller, p.checkout, 'demo'), /branch checked out/);
});

test('runner-init refuses unsafe locations and copies', async t => {
  const p = liteProject(t);
  const init = (path: string, copy: string[] = [], libraryFrom?: string) => initRunner(p.controller, p.checkout, { path, copy, libraryFrom });
  mkdirSync(join(p.temp, 'exists'));
  await assert.rejects(init(join(p.temp, 'exists')), /already exists/);
  await assert.rejects(init(p.checkout), /already exists/);
  await assert.rejects(init(join(p.checkout, 'inside')), /outside the checkout/);
  await assert.rejects(init(join(p.temp, 'runner'), ['Game']), /only for files Git ignores/);
  await assert.rejects(init(join(p.temp, 'runner'), ['../ticket']), /inside the checkout/);
  assert.throws(() => runnerFor(p.controller, p.checkout), /No runner is registered/);
  await init(join(p.temp, 'runner'));
  await assert.rejects(init(join(p.temp, 'second')), /already has a runner/);
});

test('runner-init copies a Unity Library without the parts Unity rebuilds', async t => {
  const p = liteProject(t);
  p.write('ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.0.0f1');
  p.git('add', '-A');
  p.git('commit', '-q', '-m', 'Unity project');
  p.write('Library/ArtifactDB', 'db');
  p.write('Library/Artifacts/00/a', 'artifact');
  p.write('Library/Bee/big', 'rebuilt');
  const path = join(p.temp, 'runner');
  const made = await initRunner(p.controller, p.checkout, { path, copy: [], libraryFrom: p.checkout });
  assert.deepEqual(made.warnings, []);
  assert.equal(readFileSync(join(path, 'Library/Artifacts/00/a'), 'utf8'), 'artifact');
  assert.equal(existsSync(join(path, 'Library/Bee')), false);

  p.write('.gitignore', '');
  p.git('worktree', 'remove', '--force', path);
  await assert.rejects(initRunner(p.controller, p.checkout, { path, copy: [] }), /does not ignore Library/);
});

test('a lock left by a dead process is taken over', async t => {
  const p = liteProject(t);
  const lock = join(p.temp, 'x.lock');
  const holder = (pid: number) => writeFileSync(lock, JSON.stringify({ token: 'old', pid, hostname: hostname(), started_at: new Date().toISOString() }));
  holder(process.pid);
  await assert.rejects(withLock(lock, 'It', async () => 1), /It is busy/);
  holder(2 ** 30);
  assert.equal(await withLock(lock, 'It', async () => 1), 1);
  assert.equal(existsSync(lock), false);
});
