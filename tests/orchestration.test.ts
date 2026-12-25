import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openDatabase } from '../src/state/database.js';
import { createTask, transitionTask } from '../src/state/state-machine.js';
import { dispatch } from '../src/orchestration/scheduler.js';
import { storeWorkspace } from '../src/workspace/guard.js';
import { discoverWorkspace } from '../src/workspace/discovery.js';
import { MockKeplerAdapter } from '../src/adapters/kepler.js';

function initRepo(root: string) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial'], { cwd: root });
}

test('mock dispatch persists IDs and does not start a batch twice', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kepler-mock-'));
  const db = openDatabase(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true }); });
  initRepo(root);
  createTask(db, { id: 't', title: 'T' });
  storeWorkspace(db, 't', discoverWorkspace(root, 'user'));
  transitionTask(db, 't', 'INTAKE', 'x', 'x');
  transitionTask(db, 't', 'BA_ANALYZING', 'x', 'x');
  transitionTask(db, 't', 'READY', 'x', 'x');
  const first = await dispatch(db, new MockKeplerAdapter(), 't', 1, ['planner', 'implementer', 'tester'], root, root);
  const second = await dispatch(db, new MockKeplerAdapter(), 't', 1, ['planner', 'implementer', 'tester'], root, root);
  assert.equal(first.runs.length, 3);
  assert.deepEqual(first.runs.map(run => run.status), ['RUNNING', 'QUEUED', 'QUEUED']);
  assert.deepEqual(first, second);
});

test('Controller handoff keeps later legacy slots closed until the recorded agent releases its report', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kepler-controller-'));
  t.after(() => rmSync(root, { recursive: true }));
  const controllerRoot = join(root, 'controller-data');
  const cli = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    '--controller-root', controllerRoot];
  const options = { cwd: root, encoding: 'utf8' as const };
  const exec = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...cli, ...args], options));
  const fail = (...args: string[]) => spawnSync(process.execPath, [...cli, ...args], options);
  const concurrent = (...args: string[]) => promisify(execFile)(process.execPath, [...cli, ...args], options);
  initRepo(root);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'ticket.md'), '# Smoke ticket');
  const bootstrap = exec('controller', 't', '--ticket', 'ticket.md');
  assert.equal(bootstrap.status, 'awaiting_kepler_start');
  const prompt = readFileSync(bootstrap.controller_prompt, 'utf8');
  assert.match(prompt, /session_start/);
  assert.match(prompt, /validate-task t/);
  assert.match(prompt, /Never return NEEDS_CLARIFICATION with an empty questions array/);
  assert.match(prompt, /After Resource Resolver finishes, have BA complete/);
  assert.ok(prompt.indexOf('Resource Resolver session after BA READY') < prompt.indexOf('validate-task t'));
  const attachments = JSON.parse(readFileSync(bootstrap.task_resources, 'utf8')).attach;
  for (const path of attachments) assert.ok(readFileSync(path, 'utf8').trim());
  const taskRoot = join(controllerRoot, 'resources', 'tasks', 't');
  const contract = {
    task_id: 't', title: 'Smoke ticket', objective: 'Update UI', priority: 'medium', deadline: null,
    repository: { path: root, base_branch: 'main', target_paths: ['src'] },
    figma: { url: 'https://www.figma.com/design/example', frames: [] as { name: string; node_id: string; viewport: string | null }[] },
    scope: ['UI'], out_of_scope: [], acceptance_criteria: [{ id: 'AC-1', description: 'Works', verification: 'test', required: true }],
    validation_commands: [{ name: 'test', command: 'npm test', timeout_seconds: 30 }],
    required_evidence: ['log'], assumptions: [], blocking_questions: [], readiness: 'READY',
  };
  const contractPath = join(taskRoot, 'intake', 'task-contract.json');
  writeFileSync(contractPath, JSON.stringify(contract));
  assert.equal(exec('validate-task', 't', '--ui').readiness, 'BLOCKED');
  assert.equal(fail('dispatch', 't').status, 1);
  contract.figma.frames.push({ name: 'Screen', node_id: '1:2', viewport: null });
  writeFileSync(contractPath, JSON.stringify(contract));
  assert.equal(exec('validate-task', 't', '--ui').readiness, 'READY');
  const unavailable = fail('dispatch', 't', '--round', '1', '--adapter', 'kepler');
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /inside a Kepler session/);
  assert.equal(exec('status', 't').status, 'READY');
  const batch = exec('dispatch', 't', '--round', '1');
  assert.equal(batch.adapter, 'manual');
  assert.equal(batch.runs.length, 4);
  assert.deepEqual(batch.launchable, ['agent-001']);
  assert.deepEqual(batch.runs.map((run: { status: string }) => run.status), ['PREPARED', 'QUEUED', 'QUEUED', 'QUEUED']);
  assert.equal(exec('status', 't').status, 'DISPATCHING');
  const actions = (path: string) => JSON.parse(readFileSync(path, 'utf8')).actions;
  assert.deepEqual(Object.keys(actions(batch.manifest)), ['agent-001']);
  assert.doesNotMatch(prompt, /worktree_create/);
  assert.equal(exec('storage-check', 't').writable, true);
  assert.match(fail('workspace-check', 't', '--agent', 'agent-002').stderr, /HANDOFF_NOT_READY/);
  assert.match(fail('agent-lock', 't', '--agent', 'agent-001').stderr, /HANDOFF_WAITING/);
  assert.match(fail('agent-lock', 't', '--agent', 'agent-002').stderr, /HANDOFF_NOT_READY/);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const state = join(controllerRoot, 'state');
    chmodSync(state, 0o555);
    try {
      assert.match(fail('workspace-check', 't', '--agent', 'agent-001').stderr, /CONTROLLER_STORAGE_READONLY:.*loop\.db/);
    } finally {
      chmodSync(state, 0o775);
    }
  }
  const database = openDatabase(join(controllerRoot, 'state', 'loop.db'));
  try {
    assert.equal(database.prepare("SELECT name FROM sqlite_master WHERE name='kepler_storage_probe'").get(), undefined);
    assert.equal(database.prepare('SELECT token FROM workspace_locks').get(), undefined);
  } finally {
    database.close();
  }

  const intakeBefore = readFileSync(contractPath);
  const refresh = exec('refresh-controller', 't');
  assert.equal(refresh.workflow, 'legacy');
  assert.equal(exec('refresh-controller', 't').updated, false);
  assert.deepEqual(readFileSync(contractPath), intakeBefore);

  const receiptPath = join(taskRoot, 'session-receipt.json');
  const submit = (receipt: Record<string, string>) => writeFileSync(receiptPath, JSON.stringify(receipt));
  const planSession = { 'agent-001': 'session-one' };
  submit({ ...planSession, 'agent-002': 'session-two' });
  assert.equal(fail('record-sessions', 't').status, 1);
  assert.equal(exec('status', 't').status, 'DISPATCHING');
  submit(planSession);
  const [first, second] = await Promise.all([concurrent('record-sessions', 't'), concurrent('record-sessions', 't')]);
  const confirmed = JSON.parse(first.stdout);
  assert.deepEqual(JSON.parse(second.stdout), confirmed);
  assert.deepEqual(exec('record-sessions', 't'), confirmed);
  assert.equal(exec('status', 't').status, 'EXECUTING');
  assert.equal(fail('collect', 't').status, 1);

  mkdirSync(join(taskRoot, 'evidence'), { recursive: true });
  writeFileSync(join(taskRoot, 'evidence', 'test.log'), 'Smoke test passed');
  const report = (agentId: string, action: { role: string; report_path: string }, status = 'PASS') =>
    writeFileSync(action.report_path, JSON.stringify({
      task_id: 't', round: 1, agent_id: agentId, role: action.role, status,
      summary: 'Smoke report', findings: action.role === 'planner' ? [
        { id: 'P-01', severity: 'high', category: 'code', file: null, line: null, message: 'Implementation risk', suggested_action: 'Cover the risk in validation' },
      ] : [], commands: [],
      evidence: [{ type: 'log', path: 'evidence/test.log', description: 'Smoke' }],
      changed_files: [], commit: null, next_action: status === 'FAIL' ? 'REPAIR' : 'INTEGRATE', created_at: new Date().toISOString(),
    }));
  const grants = await Promise.allSettled([
    concurrent('agent-lock', 't', '--agent', 'agent-001'),
    concurrent('agent-lock', 't', '--agent', 'agent-001'),
  ]);
  const [grant, ...extra] = grants.filter(result => result.status === 'fulfilled');
  assert.ok(grant);
  assert.equal(extra.length, 0);
  const denied = grants.find(result => result.status === 'rejected');
  assert.match(String(denied?.reason), /LOCK_BUSY/);
  const planner = JSON.parse(grant.value.stdout);
  const plan = actions(batch.manifest)['agent-001'];
  report('agent-001', plan);
  assert.equal(exec('handoff-check', 't').status, 'WAITING');
  exec('agent-unlock', 't', '--token', planner.token);

  // A legacy snapshot without a report hash needs a fresh release from the same session.
  const planEvidence = join(taskRoot, 'evidence', 'round-001', 'agent-001.workspace.json');
  const proof = JSON.parse(readFileSync(planEvidence, 'utf8'));
  writeFileSync(planEvidence, JSON.stringify({ ...proof, report_sha256: undefined }));
  assert.match(exec('handoff-check', 't').reason, /release evidence|digest/i);
  assert.equal(fail('workspace-check', 't', '--agent', 'agent-002').status, 1);
  const releasable = exec('agent-lock', 't', '--agent', 'agent-001');
  exec('agent-unlock', 't', '--token', releasable.token);

  // Recover the same native Planner after a legacy release that already saved the report hash.
  const historical = openDatabase(join(controllerRoot, 'state', 'loop.db'));
  try {
    historical.prepare("DELETE FROM events WHERE event_type='HANDOFF_RELEASE'").run();
    historical.prepare("UPDATE agent_runs SET session_id=NULL,status='PREPARED' WHERE agent_id='agent-001'").run();
  } finally { historical.close(); }
  const historicalProof = JSON.parse(readFileSync(planEvidence, 'utf8'));
  delete historicalProof.release_receipt;
  writeFileSync(planEvidence, JSON.stringify(historicalProof));
  submit(planSession);
  exec('record-sessions', 't');

  const writerHandoff = exec('handoff-check', 't');
  assert.deepEqual(writerHandoff.launchable, ['agent-002']);
  rmSync(writerHandoff.manifest);
  assert.equal(exec('recover', 't').tasks[0].runs[0].session_id, 'session-one');
  assert.equal(exec('handoff-check', 't').manifest, writerHandoff.manifest);
  const writerAction = actions(writerHandoff.manifest)['agent-002'];
  assert.deepEqual(writerAction.workspace, bootstrap.workspace);
  submit({ ...planSession, 'agent-002': 'session-one' });
  assert.equal(fail('record-sessions', 't').status, 1);
  submit({ ...planSession, 'agent-002': 'session-two' });
  exec('record-sessions', 't');
  submit({ 'agent-002': 'different-id' });
  assert.equal(fail('record-sessions', 't').status, 1);

  const writer = exec('agent-lock', 't', '--agent', 'agent-002');
  writeFileSync(join(root, 'src', 'fixture.txt'), 'implementation evidence');
  execFileSync('git', ['add', '--', 'src/fixture.txt'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'Fixture change'], { cwd: root });
  report('agent-002', writerAction);
  const unlock = exec('agent-unlock', 't', '--token', writer.token);
  assert.equal(unlock.released, true);
  const captured = JSON.parse(readFileSync(unlock.evidence, 'utf8'));
  assert.notEqual(captured.head_before, captured.head);
  assert.match(readFileSync(captured.diff, 'utf8'), /\+implementation evidence/);

  const testing = exec('handoff-check', 't');
  assert.deepEqual(testing.launchable, ['agent-003']);
  const testerAction = actions(testing.manifest)['agent-003'];
  assert.match(testerAction.prompt, /read-only/);
  submit({ 'agent-003': 'session-three' });
  exec('record-sessions', 't');
  const tester = exec('agent-lock', 't', '--agent', 'agent-003');
  assert.equal(tester.mode, 'unity');
  report('agent-003', testerAction, 'FAIL');
  assert.equal(fail('workspace-check', 't', '--agent', 'agent-004').status, 1);
  exec('agent-unlock', 't', '--token', tester.token);
  const reviewing = exec('handoff-check', 't');
  assert.deepEqual(reviewing.launchable, ['agent-004']);
  submit({ 'agent-004': 'session-four' });
  exec('record-sessions', 't');
  const reviewer = exec('agent-lock', 't', '--agent', 'agent-004');
  report('agent-004', actions(reviewing.manifest)['agent-004']);
  exec('agent-unlock', 't', '--token', reviewer.token);
  assert.equal(exec('handoff-check', 't').stage, 'COLLECT');
  const collected = exec('collect', 't');
  assert.equal(collected.collected, 4);
  assert.equal(collected.verdict.status, 'FAIL');
  assert.equal(exec('status', 't').status, 'REVIEWING');
});
