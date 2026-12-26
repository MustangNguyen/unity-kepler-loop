import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../src/state/database.js';
import { listEvents } from '../../src/state/events.js';
import type { AgentReport } from '../../src/validation/schemas.js';

export const taskId = 'ui-handoff';
export const planner = 'agent-001';
export const implementer = 'agent-002';
export const tester = 'agent-003';
export const reviewer = 'agent-004';
export const figmaUrl = 'https://www.figma.com/design/example';
export const prefab = 'src/Screen.prefab';
export const planFile = `reports/round-001/${planner}.plan.json`;

export function setup(t: TestContext, extraCheck = false, staged = true, protocol = false, targetPaths = ['src']) {
  const temp = mkdtempSync(join(tmpdir(), 'kepler-handoff-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  const controller = join(temp, 'controller');
  const database = join(controller, 'state/loop.db');
  const resources = join(controller, 'resources', 'tasks', taskId);
  const cli = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../../src/index.ts', import.meta.url)),
    '--controller-root', controller];
  const options = { cwd: checkout, encoding: 'utf8' as const };
  const exec = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...cli, ...args], options));
  const reject = (...args: string[]) => {
    const result = spawnSync(process.execPath, [...cli, ...args], options);
    assert.equal(result.status, 1, result.stdout || result.stderr);
    return result.stderr;
  };
  const open = (...args: string[]) => {
    const result = spawnSync(process.execPath, [...cli, ...args], options);
    assert.equal(result.status, 2, result.stdout || result.stderr);
    return JSON.parse(result.stdout);
  };
  const file = (path: string, value: unknown) => {
    const absolute = join(resources, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, JSON.stringify(value));
    return absolute;
  };
  const sessions = new Map<string, string>();
  const receipt = (entries: Record<string, string>, round = 1) => {
    file(`session-receipt-round-${round}.json`, entries);
    const result = exec('record-sessions', taskId, '--round', String(round));
    for (const [agent, session] of Object.entries(entries)) sessions.set(`${round}/${agent}`, session);
    return result;
  };
  const leases = new Map<string, { agent: string; round: string; session: string }>();
  const message = (agent: string, round: string, session: string) => ({
    protocol_version: 1, task_id: taskId, round: Number(round), agent_id: agent,
    session_id: session, created_at: new Date().toISOString(),
  });
  const lock = (agent: string, ...flags: string[]) => {
    const round = flags.includes('--round') ? flags[flags.indexOf('--round') + 1] : '1';
    const session = sessions.get(`${round}/${agent}`)!;
    const request = randomUUID();
    const ready = { ...message(agent, round, session), type: 'LEASE_READY', request_id: request,
      checkout, branch: 'main', needs_unity: flags.includes('--unity') };
    const grant = exec('controller-lock', taskId, '--agent', agent, '--session', session, '--checkout', checkout,
      '--branch', 'main', '--request', request, ...flags, ...(protocol ? ['--message', JSON.stringify(ready)] : []));
    leases.set(grant.token, { agent, round, session });
    return grant;
  };
  const releaseArgs = (token: string, finalized?: { report_path: string; report_sha256: string }) => {
    const { agent, round, session } = leases.get(token)!;
    const done = { ...message(agent, round, session), type: 'LEASE_DONE', token, unity_stopped: true,
      report_path: finalized?.report_path, report_sha256: finalized?.report_sha256 };
    return ['controller-unlock', taskId, '--token', token, '--agent', agent, '--round', round, '--session', session,
      ...(protocol ? ['--message', JSON.stringify(done)] : [])];
  };
  const unlock = (token: string, finalized?: { report_path: string; report_sha256: string }) => {
    const result = exec(...releaseArgs(token, finalized));
    assert.equal(result.released, true);
    assert.equal(result.violation, undefined);
  };
  const report = (agent: string, role: AgentReport['role'], overrides: Partial<AgentReport> = {}, round = 1) =>
    file(`reports/round-${String(round).padStart(3, '0')}/${agent}.json`, {
      task_id: taskId, round, agent_id: agent, role,
      status: 'PASS', summary: 'Handoff smoke fixture', findings: [], evidence: [], commands: [],
      changed_files: [], next_action: 'DONE', commit: null, created_at: new Date().toISOString(),
      ...(protocol ? { protocol_version: 1, revision: 1 } as const : {}), ...overrides,
    } satisfies AgentReport);
  const handoff = (round = 1) => exec('handoff-check', taskId, '--round', String(round));
  const actions = (manifest: string): Record<string, { role: string; prompt: string }> =>
    JSON.parse(readFileSync(manifest, 'utf8')).actions;

  mkdirSync(join(checkout, 'src'), { recursive: true });
  writeFileSync(join(checkout, prefab), 'Existing UI\n');
  execFileSync('git', ['init', '-q', '-b', 'main'], options);
  execFileSync('git', ['add', '--', prefab], options);
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial UI'], options);
  const ticket = join(temp, 'ticket.md');
  writeFileSync(ticket, '# Update UI through the existing entry point\n');
  const bootstrap = exec('controller', taskId, '--ticket', ticket, ...(staged ? ['--ui'] : []), ...(protocol ? ['--report-protocol'] : []));
  if (staged) assert.match(readFileSync(bootstrap.controller_prompt, 'utf8'), /handoff-check/);

  file('intake/figma-resource-manifest.json', {
    schema_version: 1, task_id: taskId, status: 'RESOLVED', mcp_server: 'figma', candidates: [],
    figma_files: [{ file_key: 'example', url: figmaUrl, revision: 'design-rev-1', access_verified: true }],
    frames: [{ name: 'Screen', node_id: '1:2', file_key: 'example', match_method: 'exact', confidence: 1 }],
    nodes: [], resources: [],
  });
  file('intake/task-contract.json', {
    task_id: taskId, title: 'Update screen', objective: 'Use the existing UI entry point',
    priority: 'medium', deadline: null, readiness: 'READY',
    repository: { path: checkout, base_branch: 'main', target_paths: targetPaths },
    figma: { url: figmaUrl, file_key: 'example', revision: 'design-rev-1', frames: [{ name: 'Screen', node_id: '1:2', viewport: null }] },
    design_reference: {
      required: true, figma_hints: { file_url: figmaUrl, file_name: null, frame_names: ['Screen'], node_names: [], descriptions: [], reference_images: [] },
    },
    scope: ['Update the existing UI'], out_of_scope: [], assumptions: [], blocking_questions: [],
    acceptance_criteria: [
      { id: 'AC-1', required: true, description: 'Screen opens and closes', verification: 'Run a smoke check' },
      ...(extraCheck ? [{ id: 'AC-2', required: true, description: 'Tab still switches', verification: 'Switch tabs' }] : []),
    ],
    validation_commands: [{ name: 'diff-check', command: 'git diff --check', timeout_seconds: 30 }],
    required_evidence: ['UI smoke log'],
    visual_qa: { cases: [{
      case_id: 'screen', figma_file_key: 'example', figma_revision: 'design-rev-1', figma_node_id: '1:2',
      reference_image: 'evidence/screen-reference.png', implementation_image: 'evidence/screen-capture.png',
      viewport: { width: 1080, height: 2160, scale: 1 }, thresholds: { max_difference: 0.02, min_similarity: 0.98 },
      required: true,
    }] },
  });
  file('intake/visual-qa-cases.json', [{
    case_id: 'screen', figma_file_key: 'example', figma_revision: 'design-rev-1', figma_node_id: '1:2',
    reference_image: 'evidence/screen-reference.png', implementation_image: 'evidence/screen-capture.png',
    viewport: { width: 1080, height: 2160, scale: 1 }, thresholds: { max_difference: 0.02, min_similarity: 0.98 }, required: true,
  }]);
  assert.equal(exec('validate-task', taskId, '--ui').readiness, 'READY');
  const db = openDatabase(database);
  let contractDigest: unknown;
  try {
    contractDigest = listEvents(db, taskId).find(event => event.type === 'CONTRACT_APPROVED')?.payload.sha256;
  } finally {
    db.close();
  }
  assert.match(String(contractDigest), /^[0-9a-f]{64}$/);
  function submitPlan(targetPaths = [prefab], revision = 1, round = 1, ugui?: Record<string, unknown>) {
    const roundPlan = round === 1 ? planFile : `reports/round-${String(round).padStart(3, '0')}/${planner}.plan.json`;
    const uguiPath = `reports/round-${String(round).padStart(3, '0')}/ugui.json`;
    if (ugui) file(uguiPath, { schema_version: 1, task_id: taskId, round, planner_agent_id: planner, contract_sha256: contractDigest, ...ugui });
    const path = file(roundPlan, {
      ...(ugui ? { ugui_path: uguiPath } : {}),
      schema_version: 1, task_id: taskId, round, planner_agent_id: planner,
      contract_sha256: contractDigest, objective: 'Keep the existing UI entry point',
      entry_point: 'Existing UI button', steps: ['Update layout'], preserve: ['Close behavior'],
      references: ['Approved Figma frame 1:2'], asset_notes: ['Reuse project assets'], target_paths: targetPaths,
      checks: [
        { id: 'open-close', acceptance_ids: ['AC-1'], method: { kind: 'manual', instructions: 'Open and close the screen' },
          expected: 'The screen closes from its existing button', evidence_type: 'log', stage: 'self_check' },
        ...(extraCheck ? [{ id: 'switch-tab', acceptance_ids: ['AC-2'], method: { kind: 'manual', instructions: 'Switch tabs' },
          expected: 'The selected tab changes', evidence_type: 'log', stage: 'self_check' }] : []),
      ],
    });
    report(planner, 'planner', { revision, evidence: [{ type: 'log', path: roundPlan, description: 'Implementation plan' },
      ...(ugui ? [{ type: 'log' as const, path: uguiPath, description: 'UGUI plan' }] : [])] }, round);
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  function submitSelfCheck(agent: string, planDigest: string, revision = 1, round = 1,
    checkIds = extraCheck ? ['open-close', 'switch-tab'] : ['open-close']) {
    const path = `evidence/round-${String(round).padStart(3, '0')}/implementer-smoke.log`;
    file(path, `Passed: ${checkIds.join(', ')}`);
    report(agent, 'implementer', {
      plan_sha256: planDigest, self_checks: checkIds.map(id => ({ id, status: 'PASS', evidence_path: path })),
      evidence: [{ type: 'log', path, description: 'Smoke checks' }],
      changed_files: [prefab], revision,
    }, round);
  }
  function submitVisualQa(round = 1) {
    // Simulate the tester's independently generated visual QA artifacts.
    const visual = `evidence/round-${String(round).padStart(3, '0')}/visual-qa/screen`;
    file(`${visual}/diff.png`, 'fixture diff');
    file(`${visual}/heatmap.png`, 'fixture heatmap');
    file(`${visual}/report.json`, {
      schema_version: 1, task_id: taskId, case_id: 'screen', status: 'PASS',
      outputs: { diff_image: `${visual}/diff.png`, heatmap: `${visual}/heatmap.png` },
    });
  }
  const rework = (...args: string[]) => {
    const result = spawnSync(process.execPath, [...cli, ...args], options);
    assert.equal(result.status, 1, result.stdout || result.stderr);
    const response = JSON.parse(result.stdout);
    assert.equal(response.status, 'REWORK');
    assert.equal(response.next_action, 'FIX_REPORT_IN_CURRENT_SESSION');
    return response.errors[0];
  };
  return { checkout, controller, open, database, resources, file, exec, reject, rework, releaseArgs, receipt, lock, unlock, report, handoff, actions, submitPlan, submitSelfCheck, submitVisualQa };
}
