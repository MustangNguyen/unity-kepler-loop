import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentReport } from '../../src/validation/schemas.js';

export interface Run { agent_id: string; report_path: string; role: AgentReport['role'] }
export interface Batch { round: number; runs: Run[]; launchable: string[] }

export function setup(t: TestContext, command = 'git status --short', controllerInside = false) {
  const temp = mkdtempSync(join(tmpdir(), 'kepler-loop-full-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  const controller = controllerInside ? join(checkout, 'controller') : join(temp, 'controller');
  mkdirSync(checkout);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: checkout });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'Initial'], { cwd: checkout });
  const cli = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../../src/index.ts', import.meta.url)), '--controller-root', controller];
  const options = { cwd: checkout, encoding: 'utf8' as const };
  const exec = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...cli, ...args], options));
  const fail = (...args: string[]) => spawnSync(process.execPath, [...cli, ...args], options);
  const at = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [...cli, ...args], { ...options, cwd });
  const resources = join(controller, 'resources', 'tasks', 'smoke');
  const ticket = join(temp, 'ticket.md');
  writeFileSync(ticket, '# Scope: document the sample');
  exec('controller', 'smoke', '--ticket', ticket);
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
    assert.equal(exec('run-checks', 'smoke').status, 'PASS');
    const batch: Batch = exec('integrate', 'smoke');
    assert.equal(batch.runs.length, 1);
    assert.deepEqual(exec('integrate', 'smoke'), batch);
    confirm(batch);
    assert.equal(fail('verify', 'smoke').status, 1);
    assert.equal(exec('status', 'smoke').status, 'INTEGRATING');
    return batch;
  }


  function signOff(batch: Batch, extra: Partial<AgentReport> = {}) {
    const run = batch.runs[0];
    const lock = exec('agent-lock', 'smoke', '--round', String(batch.round), '--agent', run.agent_id);
    assert.equal(lock.mode, 'write');
    const proof = report(batch, run, extra);
    exec('agent-unlock', 'smoke', '--token', lock.token);
    return proof;
  }

  /** Verification results that leave the task open exit with status 2. */
  function verifyOpen() {
    const result = fail('verify', 'smoke');
    assert.equal(result.status, 2, result.stderr);
    return JSON.parse(result.stdout);
  }

  return { at, exec, fail, verifyOpen, report, ticket, controller, database: join(controller, 'state/loop.db'), command, checkout, resources, execute, startIntegration, signOff };
}
