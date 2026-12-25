import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentReport } from '../src/validation/schemas.js';

interface Run { agent_id: string; report_path: string; role: AgentReport['role'] }
interface Batch { round: number; runs: Run[]; launchable: string[] }

function setup(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'kepler-loop-full-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  const controller = join(temp, 'controller');
  mkdirSync(checkout);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: checkout });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial'], { cwd: checkout });
  const cli = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/index.ts', import.meta.url)), '--controller-root', controller];
  const options = { cwd: checkout, encoding: 'utf8' as const };
  const exec = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...cli, ...args], options));
  const fail = (...args: string[]) => spawnSync(process.execPath, [...cli, ...args], options);
  const resources = join(controller, 'resources', 'tasks', 'smoke');
  const ticket = join(temp, 'ticket.md');
  writeFileSync(ticket, '# Scope: document the sample');
  exec('controller', 'smoke', '--ticket', ticket);
  const command = 'git status --short';
  writeFileSync(join(resources, 'intake', 'task-contract.json'), JSON.stringify({
    task_id: 'smoke', title: 'Sample', objective: 'Document sample', priority: 'medium', deadline: null,
    repository: { path: checkout, base_branch: 'main', target_paths: ['README.md'] },
    figma: { url: null, frames: [] }, scope: ['README'], out_of_scope: [],
    acceptance_criteria: [{ id: 'AC-1', required: true, description: 'Validate workspace', verification: command }],
    validation_commands: [{ name: 'workspace', command, timeout_seconds: 30 }],
    required_evidence: ['validation log'], assumptions: [], blocking_questions: [], readiness: 'READY',
  }));
  assert.equal(exec('validate-task', 'smoke').readiness, 'READY');

  function confirm(batch: Batch, launchable = batch.launchable) {
    writeFileSync(join(resources, `session-receipt-round-${batch.round}.json`), JSON.stringify(
      Object.fromEntries(launchable.map(agent => [agent, `test-session-${batch.round}-${agent}`]))));
    exec('record-sessions', 'smoke', '--round', String(batch.round));
  }

  function execute(batch: Batch, result = (_run: Run): Partial<AgentReport> => ({})) {
    let pending = batch.launchable;
    for (let completed = 0; completed < batch.runs.length; completed++) {
      assert.equal(pending.length, 1);
      const run = batch.runs.find(item => item.agent_id === pending[0])!;
      confirm(batch, pending);
      const lock = exec('agent-lock', 'smoke', '--round', String(batch.round), '--agent', run.agent_id);
      report(batch, run, result(run));
      exec('agent-unlock', 'smoke', '--token', lock.token);
      pending = exec('handoff-check', 'smoke', '--round', String(batch.round)).launchable;
    }
    assert.deepEqual(pending, []);
  }

  function report(batch: Batch, run: Run, extra: Partial<AgentReport> = {}) {
    const path = `evidence/proof-${batch.round}-${run.agent_id}.log`;
    mkdirSync(join(resources, 'evidence'), { recursive: true });
    const output = execFileSync('git', ['status', '--short'], { cwd: checkout, encoding: 'utf8' });
    writeFileSync(join(resources, path), output || 'Git status completed; checkout clean.\n');
    writeFileSync(run.report_path, JSON.stringify({
      task_id: 'smoke', round: batch.round, agent_id: run.agent_id, role: run.role, status: 'PASS',
      summary: 'Test fixture completes work', findings: [], commands: [],
      evidence: [{ type: 'log', path, description: 'Workspace log' }],
      changed_files: [], commit: null, next_action: 'INTEGRATE', created_at: new Date().toISOString(),
      ...(run.role === 'integrator' ? {
        commands: [{ command, log_path: path, duration_ms: 10, exit_code: 0 }],
        acceptance_results: [{ id: 'AC-1', status: 'PASS', evidence_path: path }],
        evidence_requirements: [{ requirement: 'validation log', path }],
      } : {}),
      ...extra,
    } satisfies AgentReport));
    return join(resources, path);
  }

  function startIntegration() {
    const batch: Batch = exec('integrate', 'smoke');
    assert.equal(batch.runs.length, 1);
    assert.deepEqual(exec('integrate', 'smoke'), batch);
    confirm(batch);
    assert.equal(fail('verify', 'smoke').status, 1);
    assert.equal(exec('status', 'smoke').status, 'INTEGRATING');
    return batch;
  }


  function signOff(batch: Batch) {
    const run = batch.runs[0];
    const lock = exec('agent-lock', 'smoke', '--round', String(batch.round), '--agent', run.agent_id);
    assert.equal(lock.mode, 'write');
    const proof = report(batch, run);
    exec('agent-unlock', 'smoke', '--token', lock.token);
    return proof;
  }

  return { exec, fail, checkout, resources, execute, startIntegration, signOff };
}

test('passing batch reaches DONE only after integration report, final validation and manifest', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch);
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'PASS');
  const integrator = f.startIntegration();
  f.signOff(integrator);
  const final = f.exec('verify', 'smoke');
  assert.equal(final.status, 'DONE');
  assert.equal(JSON.parse(readFileSync(final.integration_report, 'utf8')).role, 'integrator');
  assert.match(JSON.parse(readFileSync(final.manifest, 'utf8')).evidence[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(f.exec('verify', 'smoke').status, 'DONE');
});

test('failed review repairs affected roles, resumes across CLI processes, and can reach DONE', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch, run => run.role === 'reviewer' ? {
    findings: [{ id: 'F-1', severity: 'high', category: 'code', file: 'README.md', line: 1, message: 'Issue', suggested_action: 'Fix' }],
  } : {});
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'FAIL');
  assert.equal(f.fail('integrate', 'smoke').status, 1);
  const repair: Batch = f.exec('repair', 'smoke');
  assert.deepEqual(new Set(repair.runs.map(run => run.role)), new Set(['reviewer', 'implementer']));
  const receipt = join(f.resources, `session-receipt-round-${repair.round}.json`);
  const oldSession = `test-session-${batch.round}-${batch.runs[0].agent_id}`;
  writeFileSync(receipt, JSON.stringify({
    [repair.launchable[0]]: oldSession,
  }));
  const rejected = f.fail('record-sessions', 'smoke', '--round', '2');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /belongs to round 1/);
  assert.deepEqual(f.exec('repair', 'smoke'), repair);
  assert.equal(f.exec('recover', 'smoke').tasks[0].runs.length, 2);
  f.execute(repair);
  assert.equal(f.exec('collect', 'smoke', '--round', '2').verdict.status, 'PASS');
  const integrator = f.startIntegration();
  assert.equal(integrator.round, 3);
  f.signOff(integrator);
  assert.equal(f.exec('verify', 'smoke').status, 'DONE');
});

test('missing integration evidence fails closed', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch);
  f.exec('collect', 'smoke');
  const integrator = f.startIntegration();
  const proof = f.signOff(integrator);
  rmSync(proof);
  const final = f.exec('verify', 'smoke');
  assert.equal(final.status, 'FAILED');
  assert.match(final.reason, /evidence file is missing/i);
  assert.equal(existsSync(join(f.resources, 'final', 'evidence-manifest.json')), false);
});

test('same Git status with changed bytes after integration cannot reach DONE', t => {
  const f = setup(t);
  const batch: Batch = f.exec('dispatch', 'smoke');
  f.execute(batch);
  f.exec('collect', 'smoke');
  const finalBatch = f.startIntegration();
  const candidate = join(f.checkout, 'README.md');
  writeFileSync(candidate, 'validated candidate');
  f.signOff(finalBatch);
  writeFileSync(candidate, 'changed after validation');
  const final = f.exec('verify', 'smoke');
  assert.equal(final.status, 'FAILED');
  assert.match(final.reason, /Checkout changed/);
});

test('failed reviews can continue past three rounds until they pass', t => {
  const f = setup(t);
  let batch: Batch = f.exec('dispatch', 'smoke');
  for (const expected of [1, 2, 3, 4]) {
    assert.equal(batch.round, expected);
    f.execute(batch, run => run.role === 'reviewer' ? { status: 'FAIL', next_action: 'REPAIR' } : {});
    assert.equal(f.exec('collect', 'smoke', '--round', String(batch.round)).verdict.status, 'FAIL');
    if (expected < 4) {
      batch = f.exec('repair', 'smoke', '--round', String(batch.round));
      assert.deepEqual(new Set(batch.runs.map(run => run.role)), new Set(['implementer', 'reviewer']));
    }
  }
  assert.equal(f.exec('status', 'smoke').status, 'REVIEWING');
  const next = f.exec('repair', 'smoke', '--round', '4');
  assert.equal(next.round, 5);
});
