import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CHECK_AGENT, checkStates, reclaimCheckLock, runChecks } from '../src/orchestration/checks.js';
import { currentCandidate } from '../src/orchestration/handoff.js';
import { openDatabase } from '../src/state/database.js';
import { appendEvent, listEvents } from '../src/state/events.js';
import { createTask } from '../src/state/state-machine.js';
import { taskContractSchema } from '../src/validation/schemas.js';
import { discoverWorkspace } from '../src/workspace/discovery.js';
import { storeWorkspace } from '../src/workspace/guard.js';
import { acquireWorkspaceLock } from '../src/workspace/locks.js';

function setup(t: TestContext, scripts: Record<string, string>, timeout = 30) {
  const temp = mkdtempSync(join(tmpdir(), 'kepler-checks-'));
  const db = openDatabase(join(temp, 'loop.db'));
  t.after(() => { db.close(); rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const checkout = join(temp, 'checkout');
  const resources = join(temp, 'resources');
  mkdirSync(checkout);
  mkdirSync(resources);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: checkout });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(checkout, 'README.md'), 'candidate\n');
  git('add', '.');
  git('commit', '-qm', 'Initial');
  for (const [name, source] of Object.entries(scripts)) writeFileSync(join(checkout, `${name}.cjs`), source);
  createTask(db, { id: 'task', title: 'Task', policyVersion: 2 });
  storeWorkspace(db, 'task', discoverWorkspace(checkout, 'user'));
  db.prepare("UPDATE tasks SET status='REVIEWING',current_round=1").run();
  const contract = taskContractSchema.parse({
    task_id: 'task', title: 'Task', objective: 'Task', priority: 'medium', deadline: null, readiness: 'READY',
    repository: { path: checkout, base_branch: 'main', target_paths: ['README.md'] }, figma: { url: null, frames: [] },
    scope: ['README'], out_of_scope: [], assumptions: [], blocking_questions: [], required_evidence: [],
    acceptance_criteria: [{ id: 'AC-1', required: true, description: 'Works', verification: 'Run it' }],
    validation_commands: Object.keys(scripts).map(name => ({ name, command: `node ${name}.cjs`, timeout_seconds: timeout })),
  });
  const context = { taskId: 'task', round: 1, resources, contract };
  return { db, checkout, resources, context, readme: join(checkout, 'README.md'),
    run: (options = {}) => runChecks(db, context, checkout, options),
    states: () => checkStates(db, context, currentCandidate(db, context)).map(item => item.status),
    locks: () => db.prepare('SELECT count(*) AS count FROM workspace_locks').get()?.count };
}

test('receipts are reused until the candidate or the log changes', async t => {
  const f = setup(t, { pass: 'console.log("ok")', gate: 'process.exit(require("fs").readFileSync("README.md","utf8").includes("bad") ? 3 : 0)' });
  const first = await f.run();
  assert.equal(first.status, 'PASS');
  assert.equal(f.locks(), 0);
  assert.match(readFileSync(join(f.resources, first.checks[0].log_path!), 'utf8'), /^ok/);
  assert.ok((await f.run()).checks.every(item => item.reused));

  writeFileSync(f.readme, 'bad\n');
  assert.deepEqual(f.states(), ['MISSING', 'MISSING']);
  const failed = await f.run();
  assert.equal(failed.status, 'FAIL');
  assert.equal(failed.checks[1].exit_code, 3);
  assert.deepEqual(f.states(), ['PASS', 'FAIL']);

  writeFileSync(f.readme, 'candidate\n');
  assert.deepEqual(f.states(), ['PASS', 'PASS']);
  appendFileSync(join(f.resources, first.checks[0].log_path!), 'edited');
  assert.deepEqual(f.states(), ['MISSING', 'PASS']);
  const only = await f.run({ name: 'gate' });
  assert.deepEqual(only.checks.map(item => item.name), ['gate']);
  await assert.rejects(f.run({ name: 'unknown' }), /Unknown validation command/);
});

test('a command that edits the candidate fails and stops the run', async t => {
  const f = setup(t, { mutate: 'require("fs").appendFileSync("README.md","x")', after: '' });
  const result = await f.run();
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(result.checks.map(item => [item.name, item.reason]), [['mutate', 'CHECKOUT_MUTATED']]);
  assert.deepEqual(f.states(), ['FAIL', 'MISSING']);
});

test('a timeout stops the whole process tree and releases the lock', async t => {
  const f = setup(t, { slow: `require("child_process").spawn(process.execPath,["-e",'setInterval(()=>require("fs").appendFileSync("beat","."),50)'],{stdio:"inherit"});setInterval(()=>{},1000)` }, 3);
  const result = await f.run();
  assert.equal(result.checks[0].reason, 'TIMEOUT');
  assert.equal(f.locks(), 0);
  const beat = join(f.checkout, 'beat');
  assert.ok(existsSync(beat), 'the child process ran');
  await sleep(300);
  const size = readFileSync(beat).length;
  await sleep(600);
  assert.equal(readFileSync(beat).length, size);
});

test('only a lock from a dead process on this machine is reclaimed', async t => {
  const f = setup(t, { pass: '' });
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const hold = (pid: number, host: string) => {
    f.db.prepare('DELETE FROM workspace_locks').run();
    acquireWorkspaceLock(f.db, { taskId: 'task', round: 1, agentId: CHECK_AGENT, mode: 'write', sessionPath: f.checkout });
    appendEvent(f.db, 'task', 'CHECK_RUN_STARTED', { round: 1, pid, hostname: host, started_at: new Date().toISOString() });
  };
  hold(process.pid, hostname());
  await assert.rejects(f.run(), /LOCK_BUSY/);
  hold(dead, 'another-machine');
  await assert.rejects(f.run(), /LOCK_BUSY/);
  hold(dead, hostname());
  reclaimCheckLock(f.db, 'task');
  assert.equal(f.locks(), 0);
  hold(dead, hostname());
  assert.equal((await f.run()).status, 'PASS');
  assert.ok(listEvents(f.db, 'task').some(event => event.type === 'CHECK_RUN_RECLAIMED'));
});

test('an agent lock or an earlier task phase prevents a run', async t => {
  const f = setup(t, { pass: '' });
  acquireWorkspaceLock(f.db, { taskId: 'task', round: 1, agentId: 'agent-001', mode: 'read', sessionPath: f.checkout });
  await assert.rejects(f.run(), /LOCK_BUSY: wait for agent-001/);
  f.db.exec("DELETE FROM workspace_locks; UPDATE tasks SET status='EXECUTING'");
  await assert.rejects(f.run(), /collected review round/);
});
