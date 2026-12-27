import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liteDriver, liteProject, twoMilestones } from './helpers/lite.js';

test('a two-milestone task runs to accepted using only status and files on disk', async t => {
  const p = liteProject(t), d = liteDriver(p);
  // Every step is a new process, as it would be for a new session.
  const lite = (...args: string[]) => {
    const run = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/index.ts', import.meta.url)),
      '--controller-root', p.controller, 'lite', ...args], { cwd: p.checkout, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  lite('init', '--file', p.task({ milestones: twoMilestones }));
  const seen: string[] = [];
  const reviewFile = join(p.temp, 'review.json');
  let edits = 0;
  for (let step = 0; step < 20; step++) {
    const now = lite('status', 'demo');
    seen.push(now.next);
    if (now.next === 'WORK') p.write('Game/code.txt', `edit ${++edits}\n`);
    else if (now.next === 'CHECK') lite('check', 'demo');
    else if (now.next === 'CHECK_FINAL') lite('check', 'demo', '--final');
    else if (now.next.startsWith('REVIEW')) {
      writeFileSync(reviewFile, JSON.stringify({ run: now.review_needs.run, candidate_digest: now.review_needs.candidate_digest, status: 'PASS',
        acceptance: now.review_needs.criteria.map((id: string) => ({ id, status: 'PASS', basis: 'read' })), accepted_warnings: [], findings: [] }));
      lite('review', 'demo', '--file', reviewFile, ...(now.next === 'REVIEW_FINAL' ? ['--final'] : []));
    } else if (now.next === 'ADVANCE') { d.commit(); lite('advance', 'demo'); }
    else if (now.next === 'USER_DECISION') {
      assert.deepEqual(now.decision.manual.map((item: { id: string }) => item.id), ['AC3']);
      const closed = lite('close', 'demo', '--result', 'accepted');
      assert.equal(closed.statistics.checks, 3);
    } else break;
  }
  assert.deepEqual(seen, ['WORK', 'CHECK', 'REVIEW', 'ADVANCE', 'WORK', 'CHECK', 'REVIEW', 'ADVANCE', 'CHECK_FINAL', 'REVIEW_FINAL', 'USER_DECISION', 'NONE']);
  assert.equal(p.git('for-each-ref', 'refs/kepler-lite'), '');
  assert.equal(p.git('status', '--porcelain'), '');
});

test('review rejects stale runs, gaps and contradictions, and gives one verdict per run', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await d.init({ milestones: twoMilestones });
  p.write('Game/code.txt', 'two\n');
  p.write('Game/Tests/base.txt', 'Suite.Good=Passed\nSuite.Other(1)=Passed\n');
  await d.check();
  await assert.rejects(d.review({ run: 7 }), /latest run, which is 1/);
  await assert.rejects(d.review({ candidate_digest: 'other' }), /content changed/);
  await assert.rejects(d.review({ acceptance: [] }), /missing criteria: AC1/);
  await assert.rejects(d.review({ acceptance: [{ id: 'AC1', status: 'FAIL', basis: 'x' }] }), /PASS with failed criteria/);
  await assert.rejects(d.review({ findings: [{ message: 'Bug', blocking: true }] }), /1 blocking/);
  await assert.rejects(d.review({ accepted_warnings: [] }), /unanswered warnings: W1/);
  await assert.rejects(d.review({ status: 'FAIL' }), /FAIL needs/);
  await assert.rejects(d.review({}, true), /still open/);
  await d.review({ status: 'FAIL', findings: [{ file: 'Game/code.txt', message: 'Bug', blocking: true }] });
  assert.equal(d.status().next, 'FIX');
  await assert.rejects(d.review(), /already has a review/);
  p.write('Game/code.txt', 'three\n');
  assert.equal(d.status().next, 'CHECK');
  await d.check();
  await d.review();
  assert.equal(d.status().next, 'ADVANCE');
  p.write('Game/code.txt', 'four\n');
  assert.equal(d.status().next, 'CHECK', 'an edit after the review voids it');
});

test('advance needs the reviewed content in HEAD, nothing unchecked beside it, and the user where asked', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await d.init({ milestones: [{ ...twoMilestones[0], user_gate: true }, twoMilestones[1]] });
  await assert.rejects(d.advance(), /Next step: WORK/);
  p.write('Game/code.txt', 'two\n');
  await d.check();
  await d.review();
  await assert.rejects(d.advance('ok'), /Commit target_paths first: Game\/code.txt/);
  d.commit();
  await assert.rejects(d.advance(), /needs the user's approval/);
  p.write('outside.txt', 'committed later\n');
  p.git('commit', '-qam', 'Unchecked');
  await assert.rejects(d.advance('ok'), /Next step: CHECK/);
  await d.check();
  await d.review();
  assert.equal((await d.advance('User said yes')).milestone, 'two');
  assert.equal(d.status().completed?.length, 1);
  p.git('reset', '-q', '--hard', 'main');
  await assert.rejects(d.check(), /HEAD no longer contains/);
});

test('later milestones rerun earlier checks, and captured tests become the baseline', async t => {
  const p = liteProject(t), d = liteDriver(p);
  const check = { name: 'kept', command: 'node -e "process.exit(require(\'fs\').existsSync(\'Game/removed.txt\') ? 0 : 1)"', timeout_seconds: 30 };
  await d.init({ milestones: [{ ...twoMilestones[0], captures_baseline: true, checks: [check] }, twoMilestones[1]] });
  p.write('Game/Tests/new.txt', 'Suite.Captured=Passed\n');
  await d.finish();
  p.write('Game/Tests/new.txt', '');
  p.git('rm', '-q', 'Game/removed.txt');
  const result = await d.check();
  assert.deepEqual(result.checks.find(item => item.name === 'tests')?.tests?.disappeared, ['Suite.Captured']);
  assert.equal(result.checks.find(item => item.name === 'kept')?.status, 'FAIL');
});

test('one milestone needs no final check until something changes after it', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await d.init();
  p.write('Game/code.txt', 'two\n');
  await d.finish();
  assert.equal(d.status().next, 'USER_DECISION');
  p.write('Game/code.txt', 'sneaky\n');
  assert.equal(d.status().next, 'CHECK_FINAL');
  await assert.rejects(d.close(), /cannot be accepted yet/);
  await assert.rejects(d.check(), /Use --final/);
  await d.check(true);
  await d.review({}, true);
  await assert.rejects(d.close(), /Commit target_paths first/);
  d.commit();
  assert.equal((await d.close()).result, 'accepted');
  assert.equal(d.status().next, 'NONE');
  await assert.rejects(d.close('rejected', 'Late'), /closed/);
});

test('status reports repeated failures and stale notes; a rejected task frees the checkout', async t => {
  const p = liteProject(t), d = liteDriver(p);
  await d.init({ milestones: twoMilestones });
  p.write('Game/code.txt', 'two\n');
  await d.finish();
  const notes = join(p.controller, 'resources/lite/demo/notes.md');
  utimesSync(notes, new Date(0), new Date(0));
  assert.ok(d.status().warnings?.some(item => /notes.md is older/.test(item)));
  p.write('Game/Tests/base.txt', 'Suite.Good=Failed\nSuite.Other(1)=Passed\n');
  for (let i = 0; i < 3; i++) await d.check();
  assert.ok(d.status().warnings?.some(item => /tests failed in 3 runs in a row/.test(item)));
  await assert.rejects(d.close('rejected'), /needs --reason/);
  // Rejecting works even when the contract was damaged.
  writeFileSync(join(p.controller, 'resources/lite/demo/contracts/001/task.json'), '{}');
  await d.close('rejected', 'Wrong approach');
  assert.equal(JSON.parse(readFileSync(join(p.controller, 'resources/lite/demo/close.json'), 'utf8')).statistics.failed_checks, 3);
  p.git('checkout', '-q', '--', 'Game');
  await d.init({ task_id: 'again' });
});
