import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liteArguments } from '../src/lite/cli.js';
import { checkTask } from '../src/lite/check.js';
import { readTask } from '../src/lite/contract.js';
import { initTask } from '../src/lite/init.js';
import { compareTests, parseNunit } from '../src/lite/nunit.js';
import { taskStatus } from '../src/lite/status.js';
import { openDatabase } from '../src/state/database.js';
import { candidateDigest } from '../src/workspace/evidence.js';
import { liteDriver, liteProject } from './helpers/lite.js';

test('a snapshot holds in-scope edits only and leaves the checkout alone', async t => {
  const p = liteProject(t);
  await initTask(p.controller, p.checkout, p.task());
  p.write('Game/code.txt', 'two\n');
  p.git('add', 'Game/code.txt');
  p.write('Game/code.txt', 'three\n');
  p.write('Game/new file.txt', 'new\n');
  rmSync(join(p.checkout, 'Game/removed.txt'));
  p.write('outside.txt', 'dirty\n');
  const before = [p.git('status', '--porcelain'), p.git('ls-files', '-s'), p.git('rev-parse', 'HEAD'), p.git('branch', '--show-current')];
  const result = await checkTask(p.controller, p.checkout, 'demo');
  assert.deepEqual([p.git('status', '--porcelain'), p.git('ls-files', '-s'), p.git('rev-parse', 'HEAD'), p.git('branch', '--show-current')], before);
  assert.equal(p.git('rev-parse', 'refs/kepler-lite/demo/1'), result.snapshot);
  assert.equal(p.git('diff', '--name-status', 'HEAD', result.snapshot), 'M\tGame/code.txt\nA\tGame/new file.txt\nD\tGame/removed.txt');
  assert.equal(p.git('show', `${result.snapshot}:Game/code.txt`), 'three');
  assert.match(readFileSync(result.diff, 'utf8'), /\+three/);
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.warnings.map(item => [item.code, item.files]), [['OUT_OF_SCOPE', ['outside.txt']]]);
});

test('known failures may stay, but failing, skipped and missing tests are caught', async t => {
  const p = liteProject(t);
  const init = await initTask(p.controller, p.checkout, p.task());
  assert.deepEqual(init.baseline.tests.known_failures, ['Suite.Broken']);
  p.write('Game/code.txt', 'two\n');
  assert.equal((await checkTask(p.controller, p.checkout, 'demo')).status, 'PASS');

  p.write('Game/Tests/base.txt', 'Suite.Good=Failed\nSuite.Broken=Failed\nSuite.New=Failed\n');
  const broken = await checkTask(p.controller, p.checkout, 'demo');
  assert.equal(broken.status, 'FAIL');
  assert.deepEqual(broken.checks[0].tests?.new_failures, ['Suite.Good', 'Suite.New']);
  assert.deepEqual(broken.checks[0].tests?.disappeared, ['Suite.Other(1)']);
  assert.match(broken.acceptance[0].reason!, /Suite.Good is Failed/);
  assert.deepEqual(broken.warnings.map(item => [item.code, item.files]), [['TEST_CHANGED', ['M Game/Tests/base.txt']]]);

  p.write('Game/Tests/base.txt', 'Suite.Good=Skipped\nSuite.Other(1)=Passed\n');
  assert.deepEqual((await checkTask(p.controller, p.checkout, 'demo')).checks[0].tests?.no_longer_passing, ['Suite.Good']);
  p.write('Game/Tests/base.txt', '');
  assert.match((await checkTask(p.controller, p.checkout, 'demo')).checks[0].reason!, /NO_TESTS/);
});

test('removed_tests permits an agreed removal', () => {
  const baseline = { 'A.One': 'Passed', 'A.Two(1)': 'Passed', 'AB.Three': 'Passed' } as const;
  assert.deepEqual(compareTests(baseline, {}, ['A']).disappeared, ['AB.Three']);
  assert.deepEqual(compareTests(baseline, {}, ['A.Two']).disappeared, ['A.One', 'AB.Three']);
});

test('NUnit parsing decodes names, ignores output and rejects damaged reports', () => {
  assert.deepEqual(parseNunit(`<test-run><test-case id='1' fullname="A(&quot;x&gt;&#65;&quot;)" result="Passed"/><test-case
    fullname='B' result='Failed'><message><![CDATA[<test-case fullname="C" result="Passed"/>]]></message></test-case></test-run>\n`),
  { 'A("x>A")': 'Passed', B: 'Failed' });
  assert.deepEqual(parseNunit('<test-run><test-case fullname="A" result="Failed"/><test-case fullname="A" result="Passed"/></test-run>'), { A: 'Failed' });
  assert.throws(() => parseNunit('<test-run><test-case fullname="A" result="Passed"/>'), /complete/);
  assert.throws(() => parseNunit('<test-run><test-case fullname="A" result="Maybe"/></test-run>'), /known result/);
});

test('commands fail on exit code, timeout and edits to the checkout; external logs never pass', async t => {
  const p = liteProject(t);
  // The child keeps writing while it lives. Its PID proves nothing, because Windows reuses numbers quickly.
  p.write('slow.mjs', `import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setInterval(() => require("fs").appendFileSync(process.argv[1], "x"), 50)', process.argv[2]], { stdio: 'ignore' });
setInterval(() => {}, 1000);`);
  const beat = join(p.temp, 'child.beat');
  const checks = [
    { name: 'exit', command: 'node -e "process.exit(1)"', timeout_seconds: 30 },
    { name: 'slow', command: `node slow.mjs "${beat}"`, timeout_seconds: 5 },
    { name: 'mutates', command: 'node -e "require(\'fs\').writeFileSync(\'Game/code.txt\', \'x\')"', timeout_seconds: 30 },
    { name: 'manual-log', external: true }, { name: 'no-log', external: true },
  ];
  await initTask(p.controller, p.checkout, p.task({ milestones: [{ id: 'one', goal: 'Work', checks, acceptance: [{ id: 'AC1', text: 'x', verify: { review: 'Read it' } }] }] }));
  mkdirSync(join(p.controller, 'resources/lite/demo/external'));
  writeFileSync(join(p.controller, 'resources/lite/demo/external/manual-log.log'), 'done');
  const result = await checkTask(p.controller, p.checkout, 'demo');
  const states = Object.fromEntries(result.checks.map(item => [item.name, `${item.status} ${item.reason ?? ''}`]));
  assert.match(states.exit, /^FAIL exit code 1/);
  assert.match(states.slow, /^FAIL TIMEOUT/);
  assert.match(states.mutates, /^FAIL CHECKOUT_MUTATED/);
  assert.match(states['manual-log'], /^UNVERIFIED/);
  assert.match(states['no-log'], /^FAIL Missing log/);
  assert.deepEqual(result.problems.map(item => item.code), ['CHECKOUT_CHANGED']);
  const written = readFileSync(beat, 'utf8').length;
  assert.ok(written > 0, 'the child ran');
  await new Promise(done => setTimeout(done, 1000));
  assert.equal(readFileSync(beat, 'utf8').length, written, 'the child was stopped too');
});

test('status leads a new session through the work', async t => {
  const p = liteProject(t);
  await initTask(p.controller, p.checkout, p.task());
  const next = () => taskStatus(p.controller, 'demo').next;
  assert.equal(next(), 'WORK');
  p.write('Game/code.txt', 'two\n');
  assert.equal(next(), 'CHECK');
  await checkTask(p.controller, p.checkout, 'demo', { only: 'tests' });
  assert.equal(next(), 'CHECK', 'a partial run does not count');
  await checkTask(p.controller, p.checkout, 'demo');
  assert.equal(next(), 'REVIEW');
  p.git('add', 'Game');
  p.git('commit', '-q', '-m', 'Same content');
  assert.equal(next(), 'REVIEW', 'committing the same content keeps the result');
  p.write('Game/Tests/base.txt', 'Suite.Good=Failed\n');
  await checkTask(p.controller, p.checkout, 'demo');
  assert.equal(next(), 'FIX');
  assert.ok(liteDriver(p).status().failing.length);
  const contract = join(p.controller, 'resources/lite/demo/contracts/001/task.json');
  writeFileSync(contract, readFileSync(contract, 'utf8') + ' ');
  assert.throws(next, /changed after it was approved/);
});

test('init refuses an unsafe start and keeps nothing it did not finish', async t => {
  const p = liteProject(t);
  const init = (extra = {}) => initTask(p.controller, p.checkout, p.task(extra));
  p.git('checkout', '-q', 'main');
  await assert.rejects(init(), /default branch/);
  p.git('checkout', '-q', 'task');
  p.write('Game/code.txt', 'dirty\n');
  await assert.rejects(init(), /must be committed/);
  p.git('checkout', '-q', '--', 'Game');
  await assert.rejects(init({ target_paths: ['Game', 'Library'] }), /Git ignores Library/);
  await assert.rejects(init({ regression: [p.report('runner')] }), /No runner is registered/);
  await assert.rejects(init({ regression: [p.report(), { name: 'bad', command: 'node -e "process.exit(3)"', timeout_seconds: 30 }] }), /bad: exit code 3 on unchanged code/);
  assert.throws(() => taskStatus(p.controller, 'demo'), /init did not finish/);

  const database = join(p.controller, 'state/loop.db');
  const db = openDatabase(database);
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("INSERT INTO workspace_locks(token,path,task_id,round,agent_id,mode,acquired_at,status_before) VALUES ('t',?,'full',1,'agent','write','now','')").run(p.checkout);
  await assert.rejects(init(), /LOCK_BUSY: full\/agent/);
  db.exec('DELETE FROM workspace_locks');
  db.close();
  await init({ target_paths: ['Game', 'Assets/New'] });
  await assert.rejects(init(), /already exists/);
  await assert.rejects(init({ task_id: 'second' }), /already has an open lite task: demo/);
});

test('an empty baseline is only allowed when the first milestone writes the tests', async t => {
  const p = liteProject(t);
  p.write('Game/Tests/base.txt', '');
  p.git('commit', '-qam', 'No tests');
  await assert.rejects(initTask(p.controller, p.checkout, p.task()), /NO_TESTS/);
  const acceptance = [{ id: 'AC1', text: 'Works', verify: { check: 'tests', tests: ['Suite'] } }];
  await initTask(p.controller, p.checkout, p.task({ milestones: [{ id: 'one', goal: 'Tests', captures_baseline: true, acceptance }] }));
  p.write('Game/Tests/base.txt', 'Suite.New=Passed\n');
  assert.equal((await checkTask(p.controller, p.checkout, 'demo')).status, 'PASS');
  p.write('Game/code.txt', 'two\n');
  const result = await checkTask(p.controller, p.checkout, 'demo');
  assert.deepEqual(result.problems.map(item => [item.code, item.files]), [['BASELINE_CODE_CHANGED', ['Game/code.txt']]]);
  assert.equal(result.status, 'FAIL');
});

test('the contract rejects what the CLI cannot verify', t => {
  const p = liteProject(t);
  const review = [{ id: 'AC1', text: 'x', verify: { review: 'x' } }];
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ type: 'ui' }, /Image and asset checks are not available/],
    [{ type: 'feature', regression: [], milestones: [{ id: 'one', goal: 'x', acceptance: review }] }, /at least one command/],
    [{ target_paths: ['../other'] }, /relative to the repository/],
    [{ test_paths: ['Elsewhere'] }, /inside target_paths/],
    [{ regression: [{ ...p.report(), command: 'node x' }] }, /placeholder/],
    [{ regression: [p.report(), p.report('checkout', 'TESTS')] }, /Duplicate check name/],
    [{ milestones: [{ id: 'one', goal: 'x', acceptance: [{ id: 'AC1', text: 'x', verify: { check: 'missing' } }] }] }, /does not run/],
    [{ extra: true }, /extra/],
  ];
  for (const [extra, message] of cases) assert.throws(() => readTask(p.task(extra)), message);
});

test('the CLI routes lite commands and reports failure in its exit code', async t => {
  assert.deepEqual(liteArguments(['--controller-root', 'x', 'lite', 'status', 'a']), { controllerRoot: 'x', args: ['status', 'a'] });
  assert.equal(liteArguments(['--task', 'lite', 'next']), undefined);
  const p = liteProject(t);
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
    fileURLToPath(new URL('../src/index.ts', import.meta.url)), '--controller-root', p.controller, 'lite', ...args], { cwd: p.checkout, encoding: 'utf8' });
  const init = cli('init', '--file', p.task());
  assert.equal(init.status, 0, init.stderr);
  p.write('Game/Tests/base.txt', 'Suite.Good=Failed\n');
  const check = cli('check', 'demo');
  assert.equal(check.status, 2, check.stderr);
  assert.equal(JSON.parse(check.stdout).status, 'FAIL');
  const early = cli('advance', 'demo');
  assert.equal(early.status, 1);
  assert.match(early.stderr, /Next step: FIX/);
  assert.ok(existsSync(join(p.controller, 'resources/lite/.gitignore')));
  assert.equal(candidateDigest({ path: p.checkout }, ['Game']), JSON.parse(check.stdout).candidate_digest);
});
