import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/state/database.js';
import { listEvents } from '../src/state/events.js';
import type { AgentReport } from '../src/validation/schemas.js';

const taskId = 'ui-handoff';
const planner = 'agent-001';
const implementer = 'agent-002';
const tester = 'agent-003';
const reviewer = 'agent-004';
const figmaUrl = 'https://www.figma.com/design/example';
const prefab = 'src/Screen.prefab';
const planFile = `reports/round-001/${planner}.plan.json`;

function setup(t: TestContext, extraCheck = false, staged = true, protocol = false, targetPaths = ['src']) {
  const temp = mkdtempSync(join(tmpdir(), 'kepler-handoff-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const checkout = join(temp, 'checkout');
  const controller = join(temp, 'controller');
  const database = join(controller, 'state/loop.db');
  const resources = join(controller, 'resources', 'tasks', taskId);
  const cli = ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/index.ts', import.meta.url)),
    '--controller-root', controller];
  const options = { cwd: checkout, encoding: 'utf8' as const };
  const exec = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...cli, ...args], options));
  const reject = (...args: string[]) => {
    const result = spawnSync(process.execPath, [...cli, ...args], options);
    assert.equal(result.status, 1, result.stdout || result.stderr);
    return result.stderr;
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
  function submitPlan(targetPaths = [prefab], revision = 1, round = 1) {
    const roundPlan = round === 1 ? planFile : `reports/round-${String(round).padStart(3, '0')}/${planner}.plan.json`;
    const path = file(roundPlan, {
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
    report(planner, 'planner', { revision, evidence: [{ type: 'log', path: roundPlan, description: 'Implementation plan' }] }, round);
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
  return { checkout, database, resources, file, exec, reject, rework, releaseArgs, receipt, lock, unlock, report, handoff, actions, submitPlan, submitSelfCheck, submitVisualQa };
}

test('required asset mapping gates PLAN, pins the dispatch, and survives source fetch', t => {
  const f = setup(t, false, true, false, ['src', 'Assets/UI']);
  const manifest = JSON.parse(readFileSync(join(f.resources, 'intake/figma-resource-manifest.json'), 'utf8'));
  const source = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const path = 'intake/icon.png';
  mkdirSync(join(f.checkout, 'Assets'));
  const usage = [
    { usage_id: 'open-icon', state: 'OPEN', field_path: 'm_Sprite' },
    { usage_id: 'closed-icon', state: 'CLOSED', field_path: 'm_Sprite' },
  ];
  const writeManifest = (sourceStatus: 'LOCAL' | 'MISSING') => f.file('intake/figma-resource-manifest.json', {
    ...manifest, schema_version: 2, references: [{ kind: 'frame', purpose: 'visual_qa', node_id: '1:2' }],
    assets: [{ asset_id: 'icon', figma_node_id: '2:3', purpose: 'implementation',
      source: { kind: 'png', status: sourceStatus, path, sha256: createHash('sha256').update(source).digest('hex') },
      expected_usage: usage }],
  });
  writeManifest('MISSING');
  f.exec('dispatch', taskId);
  f.receipt({ [planner]: 'session-plan' });
  const lock = f.lock(planner);
  f.submitPlan(['Assets/UI']);
  f.unlock(lock.token);
  const missing = f.handoff();
  assert.equal(missing.stage, 'PLAN');
  assert.equal(missing.status, 'REWORK');
  assert.deepEqual(missing.issues.map((issue: { code: string }) => issue.code), ['MISSING_TARGET', 'MISSING_TARGET']);
  assert.deepEqual(missing.launchable, []);

  const mappingPath = planFile.replace('.plan.json', '.bindings.json');
  const mapping = {
    schema_version: 1, task_id: taskId, round: 1,
    usages: usage.map(item => ({ usage_id: item.usage_id, binding_id: 'shared' })),
    bindings: [{
      id: 'shared', asset_id: 'icon',
      target: { kind: 'create', path: 'Assets/UI/Screen.prefab', creation: { step: 'Update layout', self_check_id: 'open-close' } },
      expected_sprite: { kind: 'main_sprite' },
      verification: { kind: 'serialized', locator: { game_object_path: 'Screen/Icon', component: 'Image', field: 'm_Sprite' } },
      state_checks: [],
    }],
  };
  const submitMapping = (value: unknown, revision: number) => {
    const lease = f.lock(planner);
    f.submitPlan(['Assets/UI'], revision);
    const plan = JSON.parse(readFileSync(join(f.resources, planFile), 'utf8'));
    f.file(planFile, { ...plan, binding_map_path: mappingPath });
    f.file(mappingPath, value);
    f.report(planner, 'planner', { revision, evidence: [planFile, mappingPath].map(path => ({
      path, type: 'log' as const, description: 'Planner deliverable',
    })) });
    f.unlock(lease.token);
    return f.handoff();
  };
  const wrong = structuredClone(mapping);
  wrong.bindings[0].asset_id = 'different-icon';
  assert.equal(submitMapping(wrong, 2).issues[0].code, 'MISSING_USAGE_MAPPING');
  const outside = structuredClone(mapping);
  outside.bindings[0].target.path = 'Assets/Outside.prefab';
  assert.equal(submitMapping(outside, 3).issues[0].code, 'INVALID_TARGET');
  assert.equal(submitMapping({ ...mapping, usages: [], bindings: [] }, 4).issues.length, 2);

  const blocked = submitMapping(mapping, 5);
  assert.equal(blocked.stage, 'IMPLEMENT');
  assert.equal(blocked.status, 'BLOCKED');
  assert.match(blocked.reason, /icon: implementation asset source is missing/);
  f.reject('agent-lock', taskId, '--agent', implementer);
  writeFileSync(join(f.resources, path), source);
  writeManifest('LOCAL');
  const ready = f.handoff();
  assert.deepEqual(ready.launchable, [implementer]);
  const manifestBytes = readFileSync(ready.manifest, 'utf8');
  assert.equal(JSON.parse(manifestBytes).actions[implementer].handoff.binding_map_path, mappingPath);
  assert.equal(f.handoff().manifest, ready.manifest);
  assert.equal(readFileSync(ready.manifest, 'utf8'), manifestBytes);

  f.file(mappingPath, wrong);
  assert.equal(f.handoff().stage, 'PLAN');
  assert.deepEqual(f.handoff().launchable, []);
  writeManifest('LOCAL');
  f.file(mappingPath, mapping);
  assert.deepEqual(f.handoff().launchable, [implementer]);
  f.receipt({ [implementer]: 'old-binding-session' });
  f.file(mappingPath, wrong);
  const replacement = structuredClone(mapping);
  replacement.bindings[0].id = 'shared-revised';
  replacement.usages.forEach(item => { item.binding_id = 'shared-revised'; });
  const superseded = submitMapping(replacement, 6);
  assert.equal(superseded.status, 'BLOCKED');
  assert.match(superseded.reason, /requeue-binding-writer/);
  f.exec('requeue-binding-writer', taskId, '--session', 'old-binding-session');
  const revised = f.handoff();
  assert.deepEqual(revised.launchable, [implementer]);
  f.reject('record-sessions', taskId);
  f.receipt({ [implementer]: 'fresh-binding-session' });
  const implementation = f.lock(implementer);
  assert.match(f.reject('source-audit', taskId), /MISSING_TARGET/);
  mkdirSync(join(f.checkout, 'Assets/Figma'));
  mkdirSync(join(f.checkout, 'Assets/UI'));
  const guid = 'a'.repeat(32);
  writeFileSync(join(f.checkout, 'Assets/Figma/icon.png'), source);
  writeFileSync(join(f.checkout, 'Assets/Figma/icon.png.meta'), `guid: ${guid}\nTextureImporter:\n  textureType: 8\n  spriteMode: 1\n`);
  writeFileSync(join(f.checkout, 'Assets/UI/Screen.prefab'), [
    '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Name: Screen',
    '--- !u!224 &10', 'RectTransform:', '  m_GameObject: {fileID: 1}', '  m_Father: {fileID: 0}',
    '--- !u!1 &2', 'GameObject:', '  m_Name: Icon', '  m_Component:', '  - component: {fileID: 20}',
    '--- !u!224 &11', 'RectTransform:', '  m_GameObject: {fileID: 2}', '  m_Father: {fileID: 10}',
    '--- !u!114 &20', 'MonoBehaviour:', '  m_GameObject: {fileID: 2}',
    '  m_Script: {fileID: 11500000, guid: fe87c0e1cc204ed48ad3b37840f39efc, type: 3}',
    `  m_Sprite: {fileID: 21300000, guid: ${guid}, type: 3}`,
  ].join('\n'));
  const audited = f.exec('source-audit', taskId);
  const assignment = JSON.parse(readFileSync(revised.manifest, 'utf8')).actions[implementer].handoff;
  const smoke = 'evidence/round-001/implementer.log';
  f.file(smoke, 'verified');
  f.report(implementer, 'implementer', {
    plan_sha256: assignment.plan_sha256, binding_map_sha256: assignment.binding_map_sha256,
    self_checks: [{ id: 'open-close', status: 'PASS', evidence_path: smoke }],
    evidence: [smoke, ...audited.evidence].map(path => ({ path, type: 'log' as const, description: 'Verified' })),
  });
  f.unlock(implementation.token);
  assert.deepEqual(f.handoff().launchable, [tester]);
  const artifact = JSON.parse(readFileSync(join(f.resources, 'evidence/round-001/asset-bindings.json'), 'utf8'));
  assert.deepEqual(artifact.summary.usages, { total: 2, verified: 2, blocked: 0, unresolved: 0 });
  assert.equal(artifact.summary.physical_bindings, 1);

  f.receipt({ [tester]: 'mapped-tester' });
  const testLease = f.lock(tester);
  f.submitVisualQa();
  f.report(tester, 'tester');
  f.unlock(testLease.token);
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  f.receipt({ [reviewer]: 'mapped-reviewer' });
  const reviewLease = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  f.unlock(reviewLease.token);
  const reviewed = f.exec('collect', taskId).verdict;
  assert.deepEqual(reviewed.binding.sources, { total: 1, verified: 1 });
  assert.equal(reviewed.binding.usages.total, 2);
  assert.equal(reviewed.visual_qa.counts.total, 1);
  const integration = f.exec('integrate', taskId);
  assert.deepEqual(integration.launchable, [planner]);
  f.receipt({ [planner]: 'mapped-integrator' }, 2);
  const finalLease = f.lock(planner, '--round', '2');
  f.report(planner, 'integrator', {
    acceptance_results: [{ id: 'AC-1', status: 'PASS', evidence_path: smoke }],
    commands: [{ command: 'git diff --check', exit_code: 0, duration_ms: 10, log_path: smoke }],
    evidence_requirements: [{ requirement: 'UI smoke log', path: smoke }],
    evidence: [{ type: 'log', path: smoke, description: 'Verified' }],
  }, 2);
  f.unlock(finalLease.token);
  const target = join(f.checkout, 'Assets/UI/Screen.prefab');
  const original = readFileSync(target);
  writeFileSync(target, Buffer.concat([original, Buffer.from('\n# stale checkout')]));
  assert.match(f.reject('verify', taskId), /same candidate reviewed by QA/);
  writeFileSync(target, original);
  assert.equal(f.exec('verify', taskId).status, 'DONE');


});

test('required Visual QA blocks when no cases are configured', t => {
  const f = setup(t);
  const path = 'intake/task-contract.json';
  const contract = JSON.parse(readFileSync(join(f.resources, path), 'utf8'));
  f.file(path, { ...contract, visual_qa: { cases: [] } });
  f.file('intake/visual-qa-cases.json', []);
  const status = f.exec('visual-qa', 'status', '--task', taskId, '--round', '1');
  assert.equal(status.status, 'BLOCKED');
  assert.match(status.blocking_reason, /No required visual QA cases/);
  f.file(path, { ...contract, design_reference: undefined, visual_qa: { cases: [] } });
  f.file('intake/requirement-contract.json', { design_reference: { required: true } });
  const legacy = f.exec('visual-qa', 'status', '--task', taskId, '--round', '1');
  assert.equal(legacy.required, true);
  assert.equal(legacy.status, 'BLOCKED');
});

test('controller leases require a recorded session and reject replay after release', t => {
  const f = setup(t);
  const batch = f.exec('dispatch', taskId);
  const action = f.actions(batch.manifest)[planner];
  assert.match(action.prompt, /LEASE_READY/);
  assert.doesNotMatch(action.prompt, /storage-check|agent-lock|agent-unlock/);
  const request = randomUUID();
  const grantArgs = ['controller-lock', taskId, '--agent', planner, '--checkout', f.checkout, '--branch', 'main', '--request', request];
  assert.match(f.reject(...grantArgs, '--session', 'planner-session'), /LEASE_SESSION_MISMATCH/);
  f.receipt({ [planner]: 'planner-session' });
  assert.match(f.reject('agent-lock', taskId, '--agent', planner), /CONTROLLER_LOCK_REQUIRED/);
  assert.match(f.reject(...grantArgs, '--session', 'wrong-session'), /LEASE_SESSION_MISMATCH/);
  assert.match(f.reject(...grantArgs, '--session', 'planner-session', '--branch', 'wrong-branch'), /LEASE_WORKSPACE_MISMATCH/);
  const grant = f.exec(...grantArgs, '--session', 'planner-session');
  assert.equal(grant.event, 'LEASE_GRANTED');
  assert.equal(grant.request_id, request);
  assert.equal(f.exec(...grantArgs, '--session', 'planner-session').token, grant.token);
  const releaseArgs = ['controller-unlock', taskId, '--agent', planner, '--token', grant.token];
  assert.match(f.reject(...releaseArgs, '--session', 'wrong-session'), /LEASE_SESSION_MISMATCH/);
  assert.match(f.reject(...releaseArgs, '--session', 'planner-session'), /LEASE_REPORT_MISSING/);
  assert.match(f.reject('agent-unlock', taskId, '--token', grant.token), /CONTROLLER_LOCK_REQUIRED/);
  f.submitPlan();
  assert.equal(f.exec(...releaseArgs, '--session', 'planner-session').released, true);
  assert.equal(f.exec(...releaseArgs, '--session', 'planner-session').released, false);
  assert.match(f.reject(...grantArgs, '--session', 'planner-session'), /LEASE_REQUEST_ALREADY_USED/);
  assert.deepEqual(f.handoff().launchable, [implementer]);
});

test('retrying a legacy blocked implementer gates QA in the new round', t => {
  const f = setup(t, false, false);
  const legacy = f.exec('dispatch', taskId);
  assert.deepEqual(Object.keys(f.actions(legacy.manifest)), [planner]);
  // A prior CLI could confirm the entire roster before enforcing handoff order.
  const oldState = openDatabase(f.database);
  try {
    oldState.prepare("UPDATE agent_runs SET status='RUNNING',session_id='old-' || agent_id").run();
    oldState.prepare("UPDATE tasks SET status='EXECUTING' WHERE id=?").run(taskId);
  } finally { oldState.close(); }
  f.report(planner, 'planner');
  f.report(implementer, 'implementer', { status: 'BLOCKED', next_action: 'BLOCKED' });
  f.report(tester, 'tester', { status: 'BLOCKED', next_action: 'BLOCKED' });
  f.report(reviewer, 'reviewer', { status: 'BLOCKED', next_action: 'BLOCKED' });
  assert.equal(f.exec('collect', taskId).task.status, 'BLOCKED');
  const priorReport = join(f.resources, 'reports', 'round-001', `${implementer}.json`);
  const priorContent = readFileSync(priorReport, 'utf8');

  const retry = f.exec('retry-blocked', taskId);
  assert.equal(retry.round, 2);
  assert.deepEqual(retry.launchable, [planner]);
  assert.match(retry.storage_check, /storage-check/);
  f.receipt({ [planner]: 'retry-plan' }, 2);
  const plannerLock = f.lock(planner, '--round', '2');
  const planDigest = f.submitPlan([prefab], 1, 2);
  f.unlock(plannerLock.token);
  assert.deepEqual(f.handoff(2).launchable, [implementer]);
  f.receipt({ [implementer]: 'retry-write' }, 2);
  f.report(implementer, 'implementer', {
    status: 'BLOCKED', next_action: 'BLOCKED', summary: 'CONTROLLER_STORAGE_READONLY',
  }, 2);
  const blocked = f.handoff(2);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.reason, 'CONTROLLER_STORAGE_READONLY');
  f.reject('agent-lock', taskId, '--agent', tester, '--round', '2');

  const writerLock = f.lock(implementer, '--round', '2', '--unity');
  writeFileSync(join(f.checkout, prefab), 'Implemented UI\n');
  f.submitSelfCheck(implementer, planDigest, 2, 2);
  assert.equal(f.handoff(2).status, 'WAITING');
  f.unlock(writerLock.token);
  assert.deepEqual(f.handoff(2).launchable, [tester]);
  assert.equal(readFileSync(priorReport, 'utf8'), priorContent);
});

test('a staged UI round withholds QA until the Implementer fixes a failed self-check and hands off fresh evidence', t => {
  const f = setup(t);
  const planned = f.exec('dispatch', taskId);
  assert.deepEqual(Object.keys(f.actions(planned.manifest)), [planner]);
  const plannerPrompt = f.actions(planned.manifest)[planner].prompt;
  assert.match(plannerPrompt, /intake\/raw-ticket\.md/);
  assert.match(plannerPrompt, /intake\/figma-resource-manifest\.json/);
  assert.match(plannerPrompt, /Map each requested UI state to the existing component/);
  f.reject('workspace-check', taskId, '--agent', implementer);
  f.reject('agent-lock', taskId, '--agent', tester);
  f.reject('agent-lock', taskId, '--agent', planner);
  f.file('session-receipt-round-1.json', { [planner]: 'session-plan', [implementer]: 'session-early' });
  f.reject('record-sessions', taskId);
  f.receipt({ [planner]: 'session-plan' });
  assert.equal(f.handoff().status, 'WAITING');
  let planLock = f.lock(planner);
  f.submitPlan(['ProjectSettings/OutsideScope.asset']);
  assert.equal(f.handoff().status, 'WAITING');
  f.unlock(planLock.token);
  const invalidPlan = f.handoff();
  assert.equal(invalidPlan.status, 'REWORK');
  assert.match(invalidPlan.reason, /outside approved scope/i);
  f.reject('workspace-check', taskId, '--agent', implementer);
  planLock = f.lock(planner);
  const planDigest = f.submitPlan([prefab], 2);
  f.unlock(planLock.token);

  const implementation = f.handoff();
  assert.equal(implementation.status, 'READY');
  const implementationActions = f.actions(implementation.manifest);
  assert.match(implementationActions[implementer].prompt, /agent-001\.plan\.json/);
  assert.equal(implementationActions[tester], undefined);
  assert.equal(implementationActions[reviewer], undefined);
  assert.equal(f.handoff().manifest, implementation.manifest);
  const acceptedPlanPath = join(f.resources, planFile);
  const acceptedPlan = readFileSync(acceptedPlanPath);
  writeFileSync(acceptedPlanPath, Buffer.concat([acceptedPlan, Buffer.from('\n')]));
  f.reject('workspace-check', taskId, '--agent', implementer);
  writeFileSync(acceptedPlanPath, acceptedPlan);
  f.file('session-receipt-round-1.json', { [implementer]: 'session-plan' });
  f.reject('record-sessions', taskId);
  f.receipt({ [implementer]: 'session-write' });

  let writeLock = f.lock(implementer, '--unity');
  assert.equal(writeLock.mode, 'unity');
  writeFileSync(join(f.checkout, prefab), 'UI initially fails to close\n');
  f.report(implementer, 'implementer', {
    plan_sha256: planDigest, status: 'FAIL', next_action: 'REPAIR',
    self_checks: [{ id: 'open-close', status: 'FAIL', reason: 'Close action failed' }],
    changed_files: [prefab], revision: 1,
  });
  f.unlock(writeLock.token);
  assert.equal(f.handoff().status, 'REWORK');
  f.reject('workspace-check', taskId, '--agent', tester);
  f.reject('collect', taskId);

  writeLock = f.lock(implementer, '--unity');
  writeFileSync(join(f.checkout, prefab), 'Updated UI closes\n');
  f.submitSelfCheck(implementer, planDigest, 2);
  f.unlock(writeLock.token);
  const qa = f.handoff();
  assert.equal(qa.status, 'READY');
  assert.equal(f.actions(qa.manifest)[tester].role, 'tester');
  assert.equal(f.actions(qa.manifest)[reviewer], undefined);
  assert.match(f.actions(qa.manifest)[tester].prompt, /agent-002\.json/);
  assert.ok(f.actions(qa.manifest)[tester].prompt.includes(`visual-qa compare --task ${taskId} --round 1 --case CASE_ID --implementation SCREENSHOT`));
  const recovered = f.exec('recover', taskId).tasks[0];
  assert.equal(recovered.current_round, 1);
  assert.equal(recovered.runs.find((run: { agent_id: string }) => run.agent_id === implementer).session_id, 'session-write');

  f.receipt({ [tester]: 'session-test' });
  f.reject('workspace-check', taskId, '--agent', reviewer);
  f.file('session-receipt-round-1.json', { [reviewer]: 'session-review' });
  f.reject('record-sessions', taskId);
  const testerLock = f.lock(tester);
  f.report(tester, 'tester');
  f.submitVisualQa();
  assert.equal(f.handoff().status, 'WAITING');
  f.reject('workspace-check', taskId, '--agent', reviewer);
  assert.equal(f.exec('visual-qa', 'status', '--task', taskId, '--round', '1').status, 'PASS');
  assert.equal(f.exec('visual-qa', 'status', '--task', taskId, '--round', '2').status, 'BLOCKED');
  f.unlock(testerLock.token);
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  assert.match(f.actions(f.handoff().manifest)[reviewer].prompt, /read each report\.json under evidence\/round-001\/visual-qa/);
  assert.doesNotMatch(f.actions(f.handoff().manifest)[reviewer].prompt, /visual-qa (?:preflight|compare|batch|status)/);
  f.receipt({ [reviewer]: 'session-review' });
  const reviewerLock = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  f.unlock(reviewerLock.token);

  // Same Git status, different bytes: a stale report must block QA and collection.
  writeFileSync(join(f.checkout, prefab), 'Unexpected late edit\n');
  assert.match(f.reject('workspace-check', taskId, '--agent', tester), /checkout|fingerprint|changed/i);
  assert.match(f.reject('collect', taskId), /checkout|fingerprint|changed/i);

  writeLock = f.lock(implementer, '--unity');
  writeFileSync(join(f.checkout, prefab), 'Updated UI closes after late edit\n');
  f.submitSelfCheck(implementer, planDigest, 3);
  f.unlock(writeLock.token);
  assert.match(f.handoff().reason, /older handoff/);
  assert.deepEqual(f.handoff().launchable, []);
  assert.match(f.reject('collect', taskId), /older handoff/);

  // The same QA slots must recheck the new candidate before collection.
  const retest = f.lock(tester);
  f.report(tester, 'tester', { revision: 2 });
  f.submitVisualQa();
  f.unlock(retest.token);
  const rereview = f.lock(reviewer);
  f.report(reviewer, 'reviewer', { revision: 2 });
  f.unlock(rereview.token);

  const collected = f.exec('collect', taskId);
  assert.equal(collected.collected, 4);
  assert.equal(collected.verdict.status, 'PASS');
  const integration = f.exec('integrate', taskId);
  assert.equal(integration.round, 2);
  assert.deepEqual(Object.values(f.actions(integration.manifest)).map(action => action.role), ['integrator']);
  f.receipt({ [planner]: 'session-integrate' }, 2);
  const integrationLock = f.lock(planner, '--round', '2');
  f.report(planner, 'integrator', {}, 2);
  f.unlock(integrationLock.token);
});

test('staged repair advances a released failed implementation and keeps QA gated', t => {
  const f = setup(t);
  f.exec('dispatch', taskId);
  f.receipt({ [planner]: 'repair-plan' });
  const planLock = f.lock(planner);
  const planDigest = f.submitPlan();
  f.unlock(planLock.token);
  assert.equal(f.handoff().status, 'READY');
  f.receipt({ [implementer]: 'repair-implementation' });
  const lock = f.lock(implementer);
  const writeReport = () => f.report(implementer, 'implementer', {
    status: 'FAIL', next_action: 'REPAIR', plan_sha256: planDigest,
    self_checks: [{ id: 'open-close', status: 'BLOCKED', reason: 'Needs another implementation round' }],
    changed_files: [prefab],
  });
  writeReport();
  assert.match(f.reject('repair', taskId), /LOCK_BUSY/);
  f.unlock(lock.token);
  assert.match(f.reject('repair', taskId), /recorded failed implementation handoff/);
  assert.equal(f.handoff().status, 'BLOCKED');
  const report = join(f.resources, 'reports/round-001/agent-002.json');
  const contents = readFileSync(report);
  writeFileSync(report, Buffer.concat([contents, Buffer.from('\n')]));
  assert.match(f.reject('repair', taskId), /Report changed/);
  writeFileSync(report, contents);
  writeFileSync(join(f.checkout, prefab), 'Changed after release\n');
  assert.match(f.reject('repair', taskId), /Checkout changed/);
  writeFileSync(join(f.checkout, prefab), 'Existing UI\n');

  const next = f.exec('repair', taskId, '--round', '1', '--adapter', 'manual');
  assert.equal(next.round, 2);
  assert.equal(next.stage, 'IMPLEMENT');
  assert.deepEqual(next.runs.map((run: { role: string }) => run.role), ['implementer', 'tester', 'reviewer']);
  assert.deepEqual(next.launchable, ['agent-001']);
  assert.match(f.actions(next.manifest)['agent-001'].prompt, new RegExp(planDigest));
  assert.deepEqual(f.exec('repair', taskId, '--round', '1').runs, next.runs);
  f.file('session-receipt-round-2.json', { 'agent-002': 'too-early-tester' });
  assert.match(f.reject('record-sessions', taskId, '--round', '2'), /HANDOFF_NOT_READY/);
  f.receipt({ 'agent-001': 'round-two-writer' }, 2);
  assert.match(f.reject('repair', taskId, '--round', '3'), /Use the current round/);
});

test('repair inherits the accepted plan, rechecks before opening the affected tester, and preserves slots on restart', t => {
  const f = setup(t, true);
  f.exec('dispatch', taskId);
  f.receipt({ [planner]: 'round-one-plan' });
  const planLock = f.lock(planner);
  const planDigest = f.submitPlan();
  f.unlock(planLock.token);
  assert.equal(f.handoff().status, 'READY');
  f.receipt({ [implementer]: 'round-one-implementer' });
  let writer = f.lock(implementer, '--unity');
  writeFileSync(join(f.checkout, prefab), 'UI opens and closes once\n');
  f.submitSelfCheck(implementer, planDigest, 1, 1, ['open-close']);
  f.unlock(writer.token);
  const incomplete = f.handoff();
  assert.equal(incomplete.status, 'REWORK');
  assert.match(incomplete.reason, /switch-tab/);
  writer = f.lock(implementer, '--unity');
  f.submitSelfCheck(implementer, planDigest, 2);
  f.unlock(writer.token);
  assert.equal(f.handoff().status, 'READY');

  f.receipt({ [tester]: 'round-one-tester' });
  const testLock = f.lock(tester);
  f.report(tester, 'tester', {
    status: 'FAIL', next_action: 'REPAIR',
    findings: [{ id: 'F-1', severity: 'high', category: 'test', file: prefab, line: 1,
      message: 'Reopening fails', suggested_action: 'Verify AC-1 after reopening the screen' }],
  });
  f.submitVisualQa();
  f.unlock(testLock.token);
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  f.receipt({ [reviewer]: 'round-one-reviewer' });
  const reviewLock = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  f.unlock(reviewLock.token);
  assert.equal(f.exec('collect', taskId).verdict.status, 'FAIL');

  const repair = f.exec('repair', taskId, '--round', '1');
  assert.equal(repair.round, 2);
  assert.deepEqual(repair.runs.map((run: { role: string }) => run.role).sort(), ['implementer', 'tester']);
  const actions = f.actions(repair.manifest);
  const repairWriter = Object.keys(actions).find(id => actions[id].role === 'implementer');
  assert.ok(repairWriter);
  const repairTester = repair.runs.find((run: { role: string }) => run.role === 'tester').agent_id;
  assert.equal(actions[repairTester], undefined);
  assert.match(actions[repairWriter].prompt, /agent-001\.plan\.json/);
  f.reject('agent-lock', taskId, '--round', '2', '--agent', repairTester);
  f.file('session-receipt-round-2.json', { [repairWriter]: 'round-one-implementer' });
  f.reject('record-sessions', taskId, '--round', '2');
  f.receipt({ [repairWriter]: 'round-two-implementer' }, 2);

  const recovered = f.exec('recover', taskId).tasks[0];
  assert.equal(recovered.current_round, 2);
  assert.ok(recovered.handoff);
  assert.equal(recovered.runs.find((r: { agent_id: string }) => r.agent_id === repairWriter).session_id, 'round-two-implementer');
  const retried = f.exec('repair', taskId, '--round', '1');
  assert.deepEqual(retried.runs.map((r: { agent_id: string }) => r.agent_id), repair.runs.map((r: { agent_id: string }) => r.agent_id));
  assert.equal(f.handoff(2).status, 'WAITING');

  const repairLock = f.lock(repairWriter, '--round', '2', '--unity');
  writeFileSync(join(f.checkout, prefab), 'UI opens and closes repeatedly\n');
  f.submitSelfCheck(repairWriter, planDigest, 1, 2, ['open-close']);
  f.unlock(repairLock.token);
  const qa = f.handoff(2);
  assert.equal(qa.status, 'READY');
  assert.equal(f.actions(qa.manifest)[repairTester].role, 'tester');
  assert.match(f.actions(qa.manifest)[repairTester].prompt, /reports\/round-001/);
  f.receipt({ [repairTester]: 'round-two-tester' }, 2);
  const reTest = f.lock(repairTester, '--round', '2');
  f.report(repairTester, 'tester', {}, 2);
  f.submitVisualQa(2);
  f.unlock(reTest.token);
  const verdict = f.exec('collect', taskId, '--round', '2');
  assert.equal(verdict.collected, 2);
  assert.equal(verdict.verdict.status, 'PASS');
});

test('report protocol validates and finalizes a staged manual workflow before each lease release', t => {
  const f = setup(t, false, true, true);
  const command = (name: string, agent: string, ...args: string[]) => [name, taskId, '--agent', agent, ...args];
  const register = (agent: string, path: string, ...args: string[]) =>
    f.exec(...command('evidence-add', agent, '--type', 'log', '--path', path, '--description', 'Validation evidence', ...args));
  const finalize = (agent: string, ...args: string[]) => f.exec(...command('report-finalize', agent, ...args));
  const dispatch = f.exec('dispatch', taskId);
  assert.match(f.actions(dispatch.manifest)[planner].prompt, /report-init/);
  f.receipt({ [planner]: 'plan-protocol' });
  const planLock = f.lock(planner);
  assert.equal(planLock.type, 'LEASE_GRANTED');
  f.exec(...command('report-init', planner, '--role', 'planner'));
  assert.equal(f.rework(...command('report-check', planner)).code, 'REPORT_DRAFT');
  assert.equal(f.rework(...command('evidence-add', planner, '--type', 'log', '--path', f.checkout, '--description', 'Outside')).code,
    'EVIDENCE_OUTSIDE_RESOURCES');

  f.submitPlan();
  assert.equal(f.rework(...f.releaseArgs(planLock.token)).code, 'EVIDENCE_UNREGISTERED');
  assert.equal(f.handoff().status, 'WAITING');
  register(planner, planFile);
  finalize(planner);
  f.submitPlan([prefab, 'src'], 1);
  assert.equal(f.rework(...command('report-check', planner)).code, 'EVIDENCE_CHANGED');
  register(planner, planFile);
  assert.equal(f.rework(...command('report-check', planner)).code, 'REPORT_REVISION');
  const planDigest = f.submitPlan([prefab, 'src'], 2);
  const plan = finalize(planner);
  assert.equal(f.rework(...f.releaseArgs(planLock.token, { ...plan, report_sha256: '0'.repeat(64) })).code, 'LEASE_DONE_MISMATCH');
  f.unlock(planLock.token, plan);
  assert.equal(f.handoff().stage, 'IMPLEMENT');

  f.receipt({ [implementer]: 'write-protocol' });
  const writeLock = f.lock(implementer);
  writeFileSync(join(f.checkout, prefab), 'Updated UI\n');
  f.report(implementer, 'implementer', { plan_sha256: planDigest });
  assert.equal(f.rework(...command('report-check', implementer)).path, 'self_checks');
  f.submitSelfCheck(implementer, planDigest);
  register(implementer, 'evidence/round-001/implementer-smoke.log');
  f.unlock(writeLock.token, finalize(implementer));
  assert.equal(f.handoff().stage, 'QA');

  f.receipt({ [tester]: 'test-protocol' });
  const visual = 'evidence/round-001/visual-qa/screen/report.json';
  const testLock = f.lock(tester);
  f.report(tester, 'tester');
  assert.equal(f.rework(...command('report-check', tester)).code, 'VISUAL_QA_REQUIRED');
  f.submitVisualQa();
  register(tester, visual);
  f.unlock(testLock.token, finalize(tester));
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  f.receipt({ [reviewer]: 'review-protocol' });
  const reviewLock = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  register(reviewer, visual);
  f.unlock(reviewLock.token, finalize(reviewer));
  const originalVisual = readFileSync(join(f.resources, visual));
  writeFileSync(join(f.resources, visual), Buffer.concat([originalVisual, Buffer.from('\n')]));
  assert.equal(f.rework('collect', taskId).code, 'EVIDENCE_CHANGED');
  writeFileSync(join(f.resources, visual), originalVisual);
  assert.equal(f.exec('collect', taskId).verdict.status, 'PASS');

  assert.equal(f.exec('integrate', taskId).round, 2);
  f.receipt({ [planner]: 'integrate-protocol' }, 2);
  const integrationLock = f.lock(planner, '--round', '2');
  f.report(planner, 'integrator', {}, 2);
  assert.equal(f.rework(...command('report-check', planner, '--round', '2')).code, 'ACCEPTANCE_REQUIRED');
  const log = 'evidence/round-002/integration.log';
  f.file(log, 'Passed smoke and diff checks.');
  register(planner, log, '--round', '2');
  f.report(planner, 'integrator', {
    acceptance_results: [{ id: 'AC-1', status: 'PASS', evidence_path: log }],
    commands: [{ command: 'git diff --check', exit_code: 0, duration_ms: 10, log_path: log }],
  }, 2);
  assert.equal(f.rework(...command('report-check', planner, '--round', '2')).code, 'REQUIRED_EVIDENCE');
  f.report(planner, 'integrator', {
    acceptance_results: [{ id: 'AC-1', status: 'PASS', evidence_path: log }],
    commands: [{ command: 'git diff --check', exit_code: 0, duration_ms: 10, log_path: log }],
    evidence_requirements: [{ requirement: 'UI smoke log', path: log }],
  }, 2);
  f.unlock(integrationLock.token, finalize(planner, '--round', '2'));
  assert.equal(f.exec('verify', taskId).status, 'DONE');
});
