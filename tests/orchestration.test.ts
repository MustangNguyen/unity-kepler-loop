import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  assert.ok(first.runs.every(run => run.session_id && run.status === 'RUNNING'));
  assert.deepEqual(first, second);
});

test('Controller handoff keeps the batch prepared until real session IDs are reported', t => {
  const root = mkdtempSync(join(tmpdir(), 'kepler-controller-'));
  t.after(() => rmSync(root, { recursive: true }));
  const controllerRoot = join(root, 'controller-data');
  const cli = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    '--controller-root', controllerRoot];
  const options = { cwd: root, encoding: 'utf8' as const };
  const exec = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...cli, ...args], options));
  const fail = (...args: string[]) => spawnSync(process.execPath, [...cli, ...args], options);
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
  assert.ok(batch.runs.every((run: { status: string; session_id: string | null }) => run.status === 'PREPARED' && run.session_id === null));
  assert.equal(exec('status', 't').status, 'DISPATCHING');
  const manifest = JSON.parse(readFileSync(join(taskRoot, 'manual', 't', 'round-1', 'kepler-dispatch.json'), 'utf8'));
  assert.equal(Object.keys(manifest.actions).length, 4);
  assert.equal(manifest.actions['agent-002'].lock, 'write');
  assert.deepEqual(manifest.actions['agent-002'].workspace, bootstrap.workspace);
  assert.doesNotMatch(prompt, /worktree_create/);
  assert.equal(exec('storage-check', 't').writable, true);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const state = join(controllerRoot, 'state');
    chmodSync(state, 0o555);
    try {
      assert.match(fail('workspace-check', 't', '--agent', 'agent-002').stderr, /CONTROLLER_STORAGE_READONLY:.*loop\.db/);
      assert.match(fail('agent-lock', 't', '--agent', 'agent-004').stderr, /CONTROLLER_STORAGE_READONLY:.*loop\.db/);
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
  const writer = exec('agent-lock', 't', '--agent', 'agent-002');
  assert.match(fail('workspace-check', 't', '--agent', 'agent-003').stderr, /LOCK_BUSY/);
  assert.match(fail('agent-lock', 't', '--agent', 'agent-003').stderr, /LOCK_BUSY/);
  writeFileSync(join(root, 'src', 'fixture.txt'), 'implementation evidence');
  execFileSync('git', ['add', '--', 'src/fixture.txt'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'Fixture change'], { cwd: root });
  const unlock = exec('agent-unlock', 't', '--token', writer.token);
  assert.equal(unlock.released, true);
  const captured = JSON.parse(readFileSync(unlock.evidence, 'utf8'));
  assert.notEqual(captured.head_before, captured.head);
  assert.match(readFileSync(captured.diff, 'utf8'), /\+implementation evidence/);
  const tester = exec('agent-lock', 't', '--agent', 'agent-003');
  assert.equal(tester.mode, 'unity');
  exec('agent-unlock', 't', '--token', tester.token);
  assert.match(manifest.actions['agent-003'].prompt, /read-only/);
  assert.equal(fail('collect', 't', '--round', '1').status, 1);
  assert.deepEqual(exec('dispatch', 't', '--round', '1'), batch);
  const receiptPath = join(taskRoot, 'session-receipt.json');
  writeFileSync(receiptPath, JSON.stringify({ 'agent-001': 'session-one' }));
  assert.equal(fail('record-sessions', 't').status, 1);
  writeFileSync(receiptPath, JSON.stringify(Object.fromEntries(Object.keys(manifest.actions).map((id, i) => [id, `session-${i}`]))));
  exec('record-sessions', 't');
  assert.equal(exec('status', 't').status, 'EXECUTING');
  assert.equal(fail('collect', 't').status, 1);
  mkdirSync(join(taskRoot, 'evidence'), { recursive: true });
  writeFileSync(join(taskRoot, 'evidence', 'test.log'), 'Smoke test passed');
  for (const [agentId, action] of Object.entries(manifest.actions) as [string, { role: string; report_path: string }][]) {
    writeFileSync(action.report_path, JSON.stringify({
      task_id: 't', round: 1, agent_id: agentId, role: action.role, status: 'PASS',
      summary: 'Smoke report', findings: [], commands: [],
      evidence: [{ type: 'log', path: 'evidence/test.log', description: 'Smoke' }],
      changed_files: [], commit: null, next_action: 'INTEGRATE', created_at: new Date().toISOString(),
    }));
  }
  assert.equal(exec('collect', 't').collected, 4);
  assert.equal(exec('status', 't').status, 'REVIEWING');
});
