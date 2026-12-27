import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fieldChanges } from '../src/lite/amend.js';
import { initRunner } from '../src/lite/runner.js';
import { liteDriver, liteProject, twoMilestones } from './helpers/lite.js';

const [one, two] = twoMilestones;

test('amend records what changed and voids the current result', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await d.init({ milestones: twoMilestones });
  p.write('Game/code.txt', 'two\n');
  await d.finish();
  p.write('Game/code.txt', 'three\n');
  await d.check();
  await d.review();
  assert.equal(d.status().next, 'ADVANCE');
  await assert.rejects(d.amend({ milestones: twoMilestones }), /changes nothing/);
  await assert.rejects(d.amend({ milestones: twoMilestones, task_id: 'other' }), /task_id must stay/);
  const kept = await d.amend({ milestones: [one, { ...two, goal: 'Clearer' }] });
  assert.deepEqual(kept.reopened, []);
  assert.deepEqual(kept.changes, [{ field: 'milestones[two].goal', from: 'Second', to: 'Clearer' }]);
  assert.equal(kept.next, 'CHECK');

  const opened = await d.amend({ milestones: [{ ...one, goal: 'New first' }, two] });
  assert.deepEqual(opened.reopened, ['one']);
  assert.equal(d.status().milestone?.id, 'one');
  const result = await d.check();
  assert.match(readFileSync(result.diff, 'utf8'), /-one\n\+three/, 'the reopened milestone starts from its own base');
  assert.equal(d.status().amendments, 2);
});

test('amend on a finished task asks for a new check', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await d.init();
  p.write('Game/code.txt', 'two\n');
  await d.finish();
  assert.equal((await d.amend({ removed_tests: [{ test: 'Suite.Other', reason: 'Gone' }] })).next, 'CHECK_FINAL');
  await d.check(true);
  await d.review({}, true);
  assert.equal(d.status().decision?.amendments.length, 1);
});

test('field changes follow IDs and report order', () => {
  assert.deepEqual(fieldChanges({ a: [{ id: 'x', v: 1 }, { id: 'y' }] }, { a: [{ id: 'n' }, { id: 'x', v: 2 }, { id: 'y' }] }),
    [{ field: 'a[x].v', from: 1, to: 2 }, { field: 'a[n]', to: { id: 'n' } }]);
  assert.deepEqual(fieldChanges([{ id: 'x' }, { id: 'y' }], [{ id: 'y' }, { id: 'x' }]), [{ field: ' (order)', from: ['x', 'y'], to: ['y', 'x'] }]);
});

test('a new runner regression is measured on the original code', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await initRunner(p.controller, p.checkout, { path: join(p.temp, 'runner'), copy: [] });
  await d.init();
  p.write('Game/Tests/base.txt', 'Suite.Good=Passed\nSuite.Other(1)=Failed\n');
  await d.amend({ regression: [p.report(), p.report('runner', 'more')] });
  const result = await d.check();
  assert.deepEqual(result.checks.map(item => [item.name, item.tests?.new_failures]), [['tests', ['Suite.Other(1)']], ['more', ['Suite.Other(1)']]]);
});

test('sync moves every base so the diff holds only this task', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await initRunner(p.controller, p.checkout, { path: join(p.temp, 'runner'), copy: [] });
  // Work already on the branch before init must not show up either.
  p.write('Game/earlier.txt', 'before init\n');
  d.commit('Earlier');
  await d.init({ regression: [p.report('runner')], milestones: [{ ...one, captures_baseline: true }, two] });
  p.write('Game/Tests/new.txt', 'Suite.Captured=Passed\n');
  await d.finish();
  p.write('Game/code.txt', 'mine\n');
  await d.check();
  await d.review();

  p.git('stash', '-q');
  p.git('checkout', '-q', 'main');
  p.write('Game/theirs.txt', 'theirs\n');
  p.write('outside.txt', 'theirs\n');
  p.write('Game/Tests/base.txt', 'Suite.Good=Passed\nSuite.FromMain=Passed\n');
  p.git('add', '-A');
  p.git('commit', '-q', '-m', 'Theirs');
  const main = p.git('rev-parse', 'HEAD');
  p.git('checkout', '-q', 'task');
  await assert.rejects(d.sync(main), /Merge that commit/);
  p.git('merge', '-q', '--no-edit', 'main');
  p.git('stash', 'pop', '-q');
  await assert.rejects(d.sync('HEAD'), /part of this task/);
  await assert.rejects(d.sync('missing'), /Not a commit/);
  const synced = await d.sync(main);
  assert.deepEqual(synced.warnings, []);
  assert.equal(synced.next, 'CHECK');
  await assert.rejects(d.sync(main), /already starts/);

  const result = await d.check();
  const diff = readFileSync(result.diff, 'utf8');
  assert.match(diff, /\+mine/);
  assert.doesNotMatch(diff, /theirs|before init|Captured/);
  assert.equal(result.status, 'PASS', 'a test removed on main is not blamed on the task');
  assert.deepEqual(result.warnings.map(item => item.code), []);
  p.write('Game/Tests/base.txt', '');
  p.write('Game/Tests/new.txt', '');
  assert.match((await d.check()).checks[0].reason!, /NO_TESTS/);
  p.write('Game/Tests/base.txt', 'Suite.Good=Passed\n');
  assert.deepEqual((await d.check()).checks[0].tests?.disappeared.sort(), ['Suite.Captured', 'Suite.FromMain']);
});

test('sync falls back to a wider diff when the bases conflict', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await d.init({ milestones: twoMilestones });
  p.write('Game/code.txt', 'mine\n');
  await d.finish();
  p.git('checkout', '-q', 'main');
  p.write('Game/code.txt', 'theirs\n');
  p.git('commit', '-qam', 'Theirs');
  p.git('checkout', '-q', 'task');
  assert.throws(() => p.git('merge', '-q', 'main'));
  p.write('Game/code.txt', 'both\n');
  p.git('commit', '-qam', 'Merge main');
  const synced = await d.sync('main');
  assert.ok(synced.warnings.some(item => /conflicts with the last milestone/.test(item)));
  assert.ok(synced.warnings.some(item => /baseline is still from before the merge: tests/.test(item)));
  assert.match(readFileSync((await d.check()).diff, 'utf8'), /-theirs\n\+both/);
});
