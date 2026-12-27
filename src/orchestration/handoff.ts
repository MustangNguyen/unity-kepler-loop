import { diagnoseSourceBindings, effectiveTargetPaths, prepareSources, verifySourceBindings } from '../resources/asset-source.js';
import { acceptedRuntimeCapture } from '../assets/runtime-binding-capture.js';
import { bindingChecklist, BindingGateError, validateBindingMap } from '../resources/binding-map.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent, latestEvent, policyVersion } from '../state/events.js';
import { getTask } from '../state/state-machine.js';
import { implementationPlanSchema, assetUsageManifestSchema, type TaskContract, type ImplementationPlan, type BindingMap } from '../validation/schemas.js';
import { candidateDigest, digestFile, workspaceFingerprint } from '../workspace/evidence.js';
import { contractDigest } from './finalize.js';
import { reportProtocolEnabled, requireFinalizedReport } from './report-protocol.js';
import { calculateVerdict, readRunReport, type ReportRun } from './verdict.js';
import { resourceFile } from '../workspace/resource-file.js';
import { validateVisualQaCaseArtifact, visualQaRequired } from '../visual-qa.js';
import { scanRuntimeUsage, validateUsageGraph, createBindingReport } from '../assets/usage-scanner.js';
import { loadUguiPlan, validateUguiPlan } from '../resources/ugui-plan.js';
import { validateRuntimeUguiEvidence } from '../assets/runtime-ugui-evidence.js';
import { auditUguiPlan, unverifiableFields, type RuntimeUguiCheck } from '../assets/ugui-plan-audit.js';

type Stage = 'PLAN' | 'IMPLEMENT' | 'QA' | 'COLLECT';
type Gate = 'PLAN' | 'IMPLEMENT';
type Status = 'READY' | 'WAITING' | 'REWORK' | 'BLOCKED';
type Run = ReportRun & { status: string };
type ReportEntry = Pick<ReturnType<typeof readRunReport>, 'report' | 'evidence'>;
type Result = { stage: Stage; status: Status; reason?: string; agent_id?: string; issues?: BindingGateError['issues'] };
type Receipt = {
  round: number; stage: Gate; agent_id: string; digest: string; revision: number;
  report_path: string; report_sha256: string; fingerprint: string;
  plan_path: string; plan_sha256: string; status: Status;
  binding_map_path?: string; binding_map_sha256?: string; checklist_sha256?: string;
  binding_checkout_fingerprint?: string;
};
type SlotContext = { taskId: string; round: number; resources: string };
type Context = SlotContext & { contract: TaskContract };

export function enableStagedWorkflow(db: DatabaseSync, taskId: string, firstRound = 1) {
  appendEvent(db, taskId, 'HANDOFF_WORKFLOW_ENABLED', { version: 1, first_round: firstRound });
}

export function isStagedWorkflow(db: DatabaseSync, taskId: string, round?: number) {
  return !!db.prepare(`SELECT 1 FROM events WHERE task_id=? AND event_type='HANDOFF_WORKFLOW_ENABLED'
    AND (? IS NULL OR COALESCE(json_extract(payload,'$.first_round'),1) <= ?) LIMIT 1`).get(taskId, round ?? null, round ?? null);
}

function runs(db: DatabaseSync, { taskId, round }: SlotContext) {
  return db.prepare('SELECT id,agent_id,role,status,report_path,session_id FROM agent_runs WHERE round_id=? ORDER BY agent_id')
    .all(`${taskId}-round-${round}`) as unknown as Run[];
}

function receipt(db: DatabaseSync, { taskId, round }: Context, stage: Gate, inherit = false): Receipt | undefined {
  const op = inherit ? '<=' : '=';
  const item = db.prepare(`SELECT payload FROM events WHERE task_id=? AND event_type='HANDOFF_RECEIPT'
    AND json_extract(payload,'$.round') ${op} ? AND json_extract(payload,'$.stage')=?
    ORDER BY CAST(json_extract(payload,'$.round') AS INTEGER) DESC,id DESC LIMIT 1`).get(taskId, round, stage);
  return item && JSON.parse(String(item.payload));
}

function fileJson(root: string, path: string) {
  return JSON.parse(readFileSync(resourceFile(root, path).physical, 'utf8'));
}

function currentFile(root: string, path: string, digest: string) {
  try { return digestFile(resourceFile(root, path).physical) === digest; }
  catch { return false; }
}

function fingerprint(db: DatabaseSync, c: Context) {
  return workspaceFingerprint(getTask(db, c.taskId)!.workspace!, effectiveTargetPaths(c.resources, c.contract));
}

export function currentCandidate(db: DatabaseSync, c: Context) {
  return candidateDigest(getTask(db, c.taskId)!.workspace!, effectiveTargetPaths(c.resources, c.contract));
}

/** Whether the approved mapping for this round is verified by Play Mode capture. */
export function hasRuntimeBindings(db: DatabaseSync, c: Context) {
  const { plan } = roundView(db, c);
  if (!plan?.binding_map_sha256) return false;
  try { return !!bindingApproval(c, plan)?.map.bindings.some(item => item.verification.kind === 'runtime'); }
  catch { return false; }
}

function sameReport(db: DatabaseSync, c: Context, accepted: Receipt) {
  try {
    const run = runs(db, { ...c, round: accepted.round }).find(item => item.agent_id === accepted.agent_id);
    const reportContext = { ...c, round: accepted.round };
    if (!run) return false;
    const entry = releasedReport(db, reportContext, run);
    return entry.digest === accepted.digest && entry.reportSha === accepted.report_sha256;
  } catch { return false; }
}

function bindingApproval(c: Context, accepted: Receipt) {
  const plan = implementationPlanSchema.parse(fileJson(c.resources, accepted.plan_path));
  return validateBindingMap(c, plan, resourceFile(c.resources, accepted.plan_path).path, accepted);
}

function assertBindingCheckout(db: DatabaseSync, c: Context) {
  const workspace = getTask(db, c.taskId)?.workspace;
  if (!workspace || realpathSync(workspace.path) !== realpathSync(c.contract.repository.path)) {
    throw new BindingGateError('BLOCKED', [{ code: 'CHECKOUT_UNAVAILABLE', reason: 'Contract checkout differs from the Controller workspace.' }]);
  }
}

function validPlan(db: DatabaseSync, c: Context, accepted?: Receipt): accepted is Receipt {
  if (accepted?.status !== 'READY' || !currentFile(c.resources, accepted.plan_path, accepted.plan_sha256) ||
      !sameReport(db, c, accepted)) return false;
  try {
    if (bindingApproval(c, accepted)) assertBindingCheckout(db, c);
    return true;
  } catch { return false; }
}

export function approvedBindingMap(db: DatabaseSync, c: Context, requireWriter = true) {
  const { plan, writer } = roundView(db, c);
  if (!validPlan(db, c, plan) || (requireWriter &&
      (!writer?.session_id || !wasDispatched(db, c, writer, plan)))) {
    throw new Error('Binding operation requires the current approved plan and Implementer session.');
  }
  const accepted = bindingApproval(c, plan);
  if (!accepted) throw new Error('The approved plan has no binding map.');
  return {
    map: accepted.map, sha256: accepted.approval.binding_map_sha256,
    checkout_fingerprint: bindingFingerprint(db, c),
    states: Object.fromEntries(bindingChecklist(c).usages.map(usage => [usage.usage_id, usage.state ?? ''])),
  };
}

function auditContext(db: DatabaseSync, c: Context, receipt: Receipt) {
  const plan = implementationPlanSchema.parse(fileJson(c.resources, receipt.plan_path));
  const bindingApproval = receipt.binding_map_sha256
    ? { ...approvedBindingMap(db, c, false), registration: acceptedRuntimeCapture(db, c) } : undefined;
  return { ...c, plan, bindingApproval };
}

function unsupportedBindingWorkflow(c: Context) {
  try {
    if (!bindingChecklist(c).required) return undefined;
    return 'Required Unity bindings need the staged Planner and Implementer workflow. This round cannot authorize a legacy writer or Integrator.';
  } catch (error) {
    return 'Binding checklist is unavailable: ' + String(error);
  }
}

function bindingFingerprint(db: DatabaseSync, c: Context) {
  return workspaceFingerprint(getTask(db, c.taskId)!.workspace!, ['.']);
}

function validWriter(db: DatabaseSync, c: Context, plan: Receipt, accepted?: Receipt): accepted is Receipt {
  return accepted?.status === 'READY' && accepted.plan_sha256 === plan.plan_sha256 &&
    accepted.binding_map_sha256 === plan.binding_map_sha256 && accepted.checklist_sha256 === plan.checklist_sha256 &&
    sameReport(db, c, accepted) && accepted.fingerprint === fingerprint(db, c) &&
    (!plan.binding_map_sha256 || accepted.binding_checkout_fingerprint === bindingFingerprint(db, c));
}

function roundView(db: DatabaseSync, c: Context) {
  const slots = runs(db, c);
  const planner = slots.find(run => run.role === 'planner');
  const writer = slots.find(run => run.role === 'implementer');
  const plan = receipt(db, c, 'PLAN', !planner);
  const implementation = receipt(db, c, 'IMPLEMENT', !writer);
  const qa = slots.filter(run => run.role === 'tester' || run.role === 'reviewer');
  return { slots, planner, writer, plan, implementation, qa };
}

function dispatchedBindingVersion(db: DatabaseSync, c: SlotContext, agentId: string) {
  const event = db.prepare(`SELECT payload FROM events WHERE task_id=? AND event_type='HANDOFF_WRITER_DISPATCH'
    AND json_extract(payload,'$.round')=? AND json_extract(payload,'$.agent_id')=? ORDER BY id DESC LIMIT 1`)
    .get(c.taskId, c.round, agentId);
  return event && JSON.parse(String(event.payload));
}

function wasDispatched(db: DatabaseSync, c: Context, writer: Run, plan: Receipt) {
  if (!plan.binding_map_sha256) return true;
  const issued = dispatchedBindingVersion(db, c, writer.agent_id);
  return issued?.plan_sha256 === plan.plan_sha256 && issued?.binding_map_sha256 === plan.binding_map_sha256 &&
    issued?.checklist_sha256 === plan.checklist_sha256;
}

export function recordBindingDispatch(db: DatabaseSync, c: SlotContext, agentId: string,
  approval: NonNullable<ReturnType<typeof bindingDispatch>>) {
  const payload = { round: c.round, agent_id: agentId, ...approval };
  if (JSON.stringify(payload) !== JSON.stringify(dispatchedBindingVersion(db, c, agentId))) {
    appendEvent(db, c.taskId, 'HANDOFF_WRITER_DISPATCH', payload);
  }
}

export function requeueBindingWriter(db: DatabaseSync, c: Context, session: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const task = getTask(db, c.taskId);
    const { writer, plan } = roundView(db, c);
    if (task?.status !== 'EXECUTING' || task.current_round !== c.round || !writer?.session_id ||
        writer.session_id !== session || slotHeld(db, c, writer)) {
      throw new Error('Confirm the stopped Implementer session ID after releasing its lease.');
    }
    if (!validPlan(db, c, plan) || !plan.binding_map_sha256 || wasDispatched(db, c, writer, plan)) {
      throw new Error('Requeue requires a newly approved mapping that supersedes the recorded writer assignment.');
    }
    if (roundView(db, c).qa.some(run => run.session_id)) {
      throw new Error('A QA session has already started. Use a new reviewed round.');
    }
    appendEvent(db, c.taskId, 'HANDOFF_WRITER_CLOSED', { round: c.round, agent_id: writer.agent_id, session_id: session });
    db.prepare("UPDATE agent_runs SET session_id=NULL,status='QUEUED',updated_at=? WHERE id=?")
      .run(new Date().toISOString(), writer.id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** With readOnly, launching an Implementer still depends on source checks that only a writing call performs. */
function stageView(db: DatabaseSync, c: Context, readOnly = false) {
  const view = roundView(db, c);
  const { planner, writer, qa, plan, implementation } = view;
  if (view.slots.some(run => run.role === 'integrator')) {
    try { assertIntegrationBindings(db, c); }
    catch (error) { return { ...view, stage: 'PLAN' as const, permitted: [], reason: String(error) }; }
    return { ...view, stage: 'COLLECT' as const, permitted: view.slots };
  }
  const hadAcceptedPlan = plan?.status === 'READY';
  if (!validPlan(db, c, plan)) {
    const reason = hadAcceptedPlan && writer?.session_id && slotHeld(db, c, writer)
      ? 'The accepted plan or mapping changed. Close the issued Implementer lease before returning to PLAN.'
      : undefined;
    if (reason) return { ...view, stage: 'PLAN' as const, permitted: [], reason };
    return { ...view, stage: 'PLAN' as const, permitted: planner ? [planner] : [] };
  }
  if (!validWriter(db, c, plan, implementation)) {
    const pending = { ...view, stage: 'IMPLEMENT' as const, permitted: writer ? [writer] : [] };
    if (writer?.session_id && !wasDispatched(db, c, writer, plan)) {
      return { ...pending, permitted: [], reason: 'Stop the superseded Implementer session in Kepler, release its lease, then run requeue-binding-writer with its session ID.' };
    }
    if (!writer || writer.session_id || readOnly) return pending;
    let reason: string | undefined;
    try {
      reason = prepareSources({ ...c, plan: implementationPlanSchema.parse(fileJson(c.resources, plan.plan_path)) });
    } catch (error) {
      reason = (error as Error).message;
    }
    if (reason) {
      saveResult(db, c, { stage: 'IMPLEMENT', status: 'BLOCKED', reason });
      return { ...pending, permitted: [], reason };
    }
    return pending;
  }
  const basis = handoffBasis(plan, implementation);
  return { ...view, ...qaView(db, c, qa, basis) };
}

function slotHeld(db: DatabaseSync, c: SlotContext, run: ReportRun) {
  return !!db.prepare('SELECT 1 FROM workspace_locks WHERE task_id=? AND round=? AND agent_id=?')
    .get(c.taskId, c.round, run.agent_id);
}

export function recordHandoffRelease(db: DatabaseSync, c: SlotContext, run: ReportRun, reportSha: string | null, candidate: string | null) {
  let digest: string | undefined;
  if (reportSha) {
    try {
      const entry = readRunReport(run, c.taskId, c.round, c.resources);
      if (entry.reportSha === reportSha) digest = entry.digest;
    }
    catch { /* A legacy agent can release and reacquire to correct an invalid report. */ }
  }
  appendEvent(db, c.taskId, 'HANDOFF_RELEASE', { round: c.round, agent_id: run.agent_id,
    session_id: run.session_id, digest: digest ?? null, report_sha256: reportSha, candidate_digest: candidate });
}

export function handoffRelease(db: DatabaseSync, taskId: string, round: number, agentId: string) {
  const row = db.prepare(`SELECT id,payload FROM events WHERE task_id=? AND event_type='HANDOFF_RELEASE'
    AND json_extract(payload,'$.round')=? AND json_extract(payload,'$.agent_id')=? ORDER BY id DESC LIMIT 1`).get(taskId, round, agentId);
  return row && { id: Number(row.id), ...JSON.parse(String(row.payload)) };
}

export function releasedReport(db: DatabaseSync, c: SlotContext, run: ReportRun, basis?: string,
  entry = readRunReport(run, c.taskId, c.round, c.resources)) {
  if (slotHeld(db, c, run)) throw new Error(`Waiting for ${run.agent_id} to release its lease.`);
  const path = resolve(c.resources, 'evidence', `round-${String(c.round).padStart(3, '0')}`, `${run.agent_id}.workspace.json`);
  if (!existsSync(path)) throw new Error(`Missing release evidence for ${run.agent_id}. Resume the same session and release a fresh lease with its report.`);
  const proof = fileJson(c.resources, path);
  const workspace = getTask(db, c.taskId)?.workspace;
  const sha = entry.reportSha;
  if (!workspace || proof.workspace?.path !== workspace.path || proof.workspace?.branch !== workspace.branch ||
      proof.report_sha256 !== sha) {
    throw new Error(`Release evidence for ${run.agent_id} does not match the checkout or report digest. Resume the same session and release a fresh lease with its report.`);
  }
  const release = handoffRelease(db, c.taskId, c.round, run.agent_id);
  if (release || proof.release_receipt) {
    if (release?.session_id !== run.session_id || release?.digest !== entry.digest || release?.report_sha256 !== sha) {
      throw new Error(`Report or evidence changed since ${run.agent_id} released its lease.`);
    }
  } else if (reportProtocolEnabled(c.resources)) {
    requireFinalizedReport(db, { ...c, run });
  }
  if (basis && proof.qa_basis !== basis) throw new Error(`QA evidence for ${run.agent_id} belongs to an older handoff.`);
  return entry;
}

function progress(db: DatabaseSync, c: SlotContext, run: Run, stage: Stage, basis?: string): Result {
  if (!run.session_id) return { stage, status: 'READY', agent_id: run.agent_id };
  if (slotHeld(db, c, run) || !existsSync(run.report_path)) {
    return { stage, status: 'WAITING', agent_id: run.agent_id, reason: `Waiting for ${run.agent_id} report and lease release.` };
  }
  try {
    const entry = readRunReport(run, c.taskId, c.round, c.resources);
    if (stage === 'PLAN' || stage === 'IMPLEMENT') {
      const { status, summary } = entry.report;
      if (status !== 'PASS') return { stage, status: status === 'FAIL' ? 'REWORK' : 'BLOCKED', agent_id: run.agent_id, reason: summary };
    }
    releasedReport(db, c, run, basis, entry);
    return { stage, status: 'READY' };
  } catch (error) {
    return { stage, status: 'REWORK', agent_id: run.agent_id, reason: (error as Error).message };
  }
}

function qaView(db: DatabaseSync, c: SlotContext & { contract?: TaskContract }, qa: Run[], basis?: string) {
  const testers = qa.filter(run => run.role === 'tester');
  const testerProgress = testers.map(run => progress(db, c, run, 'QA', basis)).find(result => result.agent_id);
  const permitted = testerProgress ? testers : qa;
  if (testerProgress && c.contract && visualQaRequired(c.contract, c.resources)) {
    const invalid = validateVisualQaCaseArtifact(c.contract, c.resources, true).reasons;
    if (invalid.length) {
      const pending: Result = { stage: 'QA', status: 'BLOCKED', agent_id: testerProgress.agent_id,
        reason: `Cannot start Tester: ${invalid.join(' ')}` };
      return { stage: 'QA' as const, permitted: [], pending };
    }
  }
  const pending = testerProgress ?? qa.filter(run => run.role === 'reviewer')
    .map(run => progress(db, c, run, 'QA', basis)).find(result => result.agent_id);
  return { stage: qa.length ? 'QA' as const : 'COLLECT' as const, permitted, pending };
}

function slotView(db: DatabaseSync, c: SlotContext & { contract?: TaskContract }, readOnly = false) {
  const slots = runs(db, c);
  if (c.contract) {
    if (isStagedWorkflow(db, c.taskId, c.round)) return stageView(db, { ...c, contract: c.contract }, readOnly);
    const reason = unsupportedBindingWorkflow({ ...c, contract: c.contract });
    if (reason) return { stage: 'PLAN' as const, permitted: [], reason };
  }
  if (slots.some(run => run.role === 'integrator')) return { stage: 'COLLECT' as const, permitted: slots };
  for (const run of slots.filter(run => run.role === 'planner' || run.role === 'implementer')
    .sort((a, b) => a.role === b.role ? 0 : a.role === 'planner' ? -1 : 1)) {
    const pending = progress(db, c, run, run.role === 'planner' ? 'PLAN' : 'IMPLEMENT');
    if (pending.agent_id) return { stage: pending.stage, permitted: [run], pending };
  }
  return qaView(db, c, slots.filter(run => run.role === 'tester' || run.role === 'reviewer'));
}

export function handoffLaunch(db: DatabaseSync, c: SlotContext & { contract?: TaskContract }, readOnly = false): Result & { launchable: string[] } {
  const view = slotView(db, c, readOnly);
  if ('reason' in view && typeof view.reason === 'string') return { stage: view.stage, launchable: [], status: 'BLOCKED', reason: view.reason };
  const launchable = view.permitted.filter(run => !run.session_id && ['PREPARED', 'QUEUED'].includes(run.status)).map(run => run.agent_id);
  let pending = 'pending' in view ? view.pending : undefined;
  if (!pending && !launchable.length && (view.stage === 'PLAN' || view.stage === 'IMPLEMENT')) {
    const current = view.permitted[0];
    pending = current
      ? { stage: view.stage, status: 'WAITING', agent_id: current.agent_id,
        reason: `Run handoff-check after ${current.agent_id} submits its report and releases the lease.` }
      : { stage: view.stage, status: 'BLOCKED', reason: 'The required handoff or inherited proof changed or is missing.' };
  }
  return {
    ...(pending ?? { stage: view.stage, status: 'READY' }),
    launchable,
  };
}

export function assertHandoffSlot(db: DatabaseSync, c: SlotContext & { contract?: TaskContract }, agentId: string, requireSession: boolean, nativeSender?: string) {
  const task = getTask(db, c.taskId);
  if (!task || task.current_round !== c.round || !['DISPATCHING', 'EXECUTING', 'INTEGRATING'].includes(task.status)) {
    throw new Error(`HANDOFF_NOT_READY: ${agentId} is outside the current active round.`);
  }
  const view = slotView(db, c);
  const run = view.permitted.find(item => item.agent_id === agentId);
  if (!run || !['PREPARED', 'RUNNING'].includes(run.status)) {
    const reason = 'reason' in view ? view.reason : 'pending' in view ? view.pending?.reason : undefined;
    throw new Error(`HANDOFF_NOT_READY: ${view.stage} does not authorize ${agentId}. ${reason ?? 'The prior handoff or checkout proof is pending or changed.'}`);
  }
  if (requireSession && !run.session_id) throw new Error(`HANDOFF_WAITING: Controller has not recorded ${agentId} yet.`);
  if (nativeSender !== undefined && nativeSender !== run.session_id) throw new Error(`LEASE_SESSION_MISMATCH: ${agentId}.`);
}

function inScope(path: string, targets: string[]) {
  if (posix.isAbsolute(path) || path.includes('\\') || path.split('/').includes('..')) return false;
  const file = posix.normalize(path).replace(/\/$/, '');
  return targets.some(target => {
    const dir = posix.normalize(target).replace(/\/$/, '');
    return dir === '.' || file === dir || file.startsWith(dir + '/');
  });
}

function requiredChecks(db: DatabaseSync, c: Context, plan: ImplementationPlan, map?: BindingMap) {
  const checks = plan.checks.filter(check => check.stage === 'self_check');
  if (c.round === 1) return checks;
  // Narrow a repair only when every failed finding names a known criterion.
  // Retry of an environmental blocker or an unclassified finding runs the full list.
  const previous = { ...c, round: c.round - 1 };
  const failed = runs(db, previous).filter(run => run.status === 'FAIL');
  if (!failed.length) return checks;
  const ids = new Set<string>();
  const known = new Set(c.contract.acceptance_criteria.map(item => item.id));
  try {
    for (const run of failed) {
      const { report, digest } = readRunReport(run, c.taskId, previous.round, c.resources);
      const accepted = db.prepare(`SELECT json_extract(payload,'$.digest') AS digest FROM events
        WHERE task_id=? AND event_type='REPORT_ACCEPTED' AND json_extract(payload,'$.run_id')=? ORDER BY id DESC LIMIT 1`)
        .get(c.taskId, run.id);
      if (accepted?.digest !== digest) return checks;
      if (!report.findings.length || report.commands.some(command => command.exit_code !== 0)) return checks;
      for (const finding of report.findings) {
        const names = `${finding.message} ${finding.suggested_action}`.split(/[^a-zA-Z0-9_-]+/).filter(word => known.has(word));
        if (!names.length) return checks;
        names.forEach(id => ids.add(id));
      }
    }
  } catch { return checks; }
  if ([...ids].some(id => !checks.some(check => check.acceptance_ids.includes(id)))) return checks;
  const pinnedChecks = new Set(plan.asset_plan?.map(item => item.behavior_check_id));
  for (const binding of map?.bindings ?? []) {
    const step = binding.target.kind === 'create' ? binding.target.creation : binding.verification.edit;
    if (step) pinnedChecks.add(step.self_check_id);
  }
  return checks.filter(check => pinnedChecks.has(check.id) || check.acceptance_ids.some(id => ids.has(id)));
}

export function bindingDispatch(db: DatabaseSync, c: Context, role: string) {
  if (role !== 'implementer') return;
  const { plan } = roundView(db, c);
  if (!validPlan(db, c, plan)) throw new Error('Implementer dispatch requires the current PLAN receipt.');
  return plan.binding_map_path ? {
    plan_path: plan.plan_path, plan_sha256: plan.plan_sha256, binding_map_path: plan.binding_map_path,
    binding_map_sha256: plan.binding_map_sha256, checklist_sha256: plan.checklist_sha256,
  } : undefined;
}

export function handoffInstruction(db: DatabaseSync, c: Context, run: { role: string; report_path: string }) {
  if (run.role === 'planner') return [
    `Read the original ticket at ${resolve(c.resources, 'intake/raw-ticket.md')} for the initial UI context. Use the approved contract for scope and acceptance criteria.`,
    `Read ${resolve(c.resources, 'intake/figma-resource-manifest.json')} for resolved frames, nodes and local resources. Open the approved reference files and link the relevant resource path, frame or node, and revision in each applicable implementation step.`,
    'Inspect the existing checkout read-only. Trace the UI entry point through its scene or prefab and controllers or bindings. Map each requested UI state to the existing component, the files to update, and the actions that reproduce it. Record reusable assets and the behavior and data sources to preserve in the plan. Surface missing inputs that prevent a concrete plan as BLOCKED.',
    `Write the implementation plan at ${planPath(run.report_path)} using ${resolve(c.resources, 'workflow/implementation-plan.schema.json')}.`,
    `Set contract_sha256 to ${contractDigest(c.contract)}. Include the UI entry point, scope, steps, what to preserve, design references, asset notes and checks.`,
    'Cover each required acceptance criterion; explain any criterion left entirely to independent QA.',
    `Run binding-checklist ${c.taskId} to list the required usage IDs. With required usages, write ${planPath(run.report_path).replace(/\.plan\.json$/, '.bindings.json')} using ${resolve(c.resources, 'workflow/binding-map.schema.json')} and set binding_map_path in the plan. Register both files as log evidence.`,
    'If the task needs a UGUI specification, set ugui_path. Declare objects inside a nested prefab with that prefab as their scene_or_prefab. Write border and padding as [left, bottom, right, top].',
    'List the plan in this run report as log evidence. Submit PASS only with a complete plan, then release your lock.',
  ].join(' ');
  const plan = receipt(db, c, 'PLAN', true);
  const links = plan ? `Read accepted plan ${plan.plan_path} (SHA-256 ${plan.plan_sha256}) and Planner report ${plan.report_path}.` : '';
  if (run.role === 'implementer') {
    const checks = plan ? requiredChecks(db, c, implementationPlanSchema.parse(fileJson(c.resources, plan.plan_path)),
      bindingApproval(c, plan)?.map) : [];
    return [
    links,
    plan?.binding_map_path ? `Use binding map ${plan.binding_map_path} (SHA-256 ${plan.binding_map_sha256}). Set binding_map_sha256 on the report. For runtime bindings coordinate the approved runtime-binding-capture command with the Controller before source-audit.` : '',
    `Read ${resolve(c.resources, 'intake/figma-resource-manifest.json')}. For required assets run source-audit ${c.taskId} --round ${c.round} after binding, then register the returned evidence paths as report evidence. Use --task and --asset-id with the task controller root and checkout for all source asset commands. Import NOT_FOUND only to the prepared destination reported by asset-resolve.`,
    plan && implementationPlanSchema.parse(fileJson(c.resources, plan.plan_path)).ugui_path
      ? `After the last edit run ugui-audit ${c.taskId} --round ${c.round}, adding --runtime-evidence PATH for runtime-authored nodes, and register the output it reports.` : '',
    'Open the design references linked from the accepted plan before editing. Implement only the approved scope. Obtain a Unity lock before using the Unity Editor or Unity MCP.',
    `Run these required self_checks on the actual application flow: ${checks.map(check => check.id).join(', ')}. Fix in-scope failures in this session and rerun the affected checks.`,
    'Use the approved references and viewport for visual checks. Save your self-check captures and logs separately from official Visual QA output.',
    'Write the report with plan_sha256, self_checks and registered evidence before unlocking. Report FAIL or BLOCKED on an unmet check; on resubmission increment revision.',
    ].join(' ');
  }
  const writer = receipt(db, c, 'IMPLEMENT', true);
  return `${links} Read the Implementer self-check report ${writer?.report_path ?? ''} and its evidence. Verify independently; do not treat the self-check as the QA verdict.`;
}

const planPath = (reportPath: string) => reportPath.replace(/\.json$/, '.plan.json');

function snapshot(db: DatabaseSync, c: Context, run: Run, checkFingerprint: boolean) {
  const path = resolve(c.resources, 'evidence', `round-${String(c.round).padStart(3, '0')}`, `${run.agent_id}.workspace.json`);
  const proof = fileJson(c.resources, path);
  const workspace = getTask(db, c.taskId)!.workspace!;
  if (proof.workspace?.path !== workspace.path || proof.workspace?.branch !== workspace.branch ||
      proof.report_sha256 !== digestFile(resourceFile(c.resources, run.report_path).physical)) {
    throw new Error(`Report changed or was not submitted before unlock: ${run.report_path}`);
  }
  if (typeof proof.fingerprint !== 'string' || (checkFingerprint && proof.fingerprint !== fingerprint(db, c))) {
    throw new Error(`Checkout changed after ${run.role} recorded its proof.`);
  }
  return proof as { fingerprint: string; report_sha256: string; qa_basis?: string };
}

function validatePlan(db: DatabaseSync, c: Context, run: ReportRun, entry: ReportEntry) {
  const path = planPath(run.report_path);
  const file = resourceFile(c.resources, path);
  const plan = implementationPlanSchema.parse(fileJson(c.resources, path));
  const usagePath = resolve(c.resources, 'intake/asset-usage-manifest.json');
  if (existsSync(usagePath)) {
    const manifest = assetUsageManifestSchema.parse(fileJson(c.resources, usagePath));
    if (manifest.task_id !== c.taskId) throw new Error('Asset Usage Manifest task does not match contract.');
    for (const asset of manifest.assets) {
      if (!asset.required || !['CONTENT_PLACEHOLDER', 'EXTERNAL_RUNTIME_ASSET'].includes(asset.usage_policy)) continue;
      const planned = plan.asset_plan?.find(item => item.asset_id === asset.asset_id);
      if (!asset.replacement?.path || planned?.replacement?.path !== asset.replacement.path ||
          planned.replacement.kind !== asset.replacement.kind ||
          !plan.checks.some(check => check.id === planned.behavior_check_id && check.stage === 'self_check')) {
        throw new Error(`Required runtime content needs its approved replacement source and a behavior self-check: ${asset.asset_id}`);
      }
    }
    if (plan.asset_plan) {
      const ids = new Set(manifest.assets.map(a => a.asset_id));
      for (const item of plan.asset_plan) {
        if (!ids.has(item.asset_id)) throw new Error(`Plan references asset outside manifest: ${item.asset_id}`);
        const approved = manifest.assets.find(asset => asset.asset_id === item.asset_id)!;
        if (approved.usage_policy !== item.usage_policy || approved.required !== item.required) throw new Error(`Asset policy differs from Intake: ${item.asset_id}`);
      }
    }
  }
  if (!entry.evidence.some(item => item.type === 'log' && item.path === file.path)) throw new Error('Planner report must list the plan as log evidence.');
  if (plan.task_id !== c.taskId || plan.round !== c.round || plan.planner_agent_id !== run.agent_id || plan.contract_sha256 !== contractDigest(c.contract)) {
    throw new Error('Plan does not match task, round, Planner or approved contract.');
  }
  if (c.contract.design_reference?.required && !plan.references.length) throw new Error('Plan requires approved design references.');
  if (visualQaRequired(c.contract, c.resources)) {
    const qa = validateVisualQaCaseArtifact(c.contract, c.resources, true);
    if (qa.reasons.length) throw new Error(`Planner must provide valid visual QA cases: ${qa.reasons.join(' ')}`);
  }
  if (plan.target_paths.some(path => !inScope(path, c.contract.repository.target_paths))) throw new Error('Plan target is outside approved scope.');
  const mapping = validateBindingMap(c, plan, file.path);
  if (plan.ugui_path) {
    const uguiPath = plan.ugui_path;
    const ugui = loadUguiPlan(c.resources, uguiPath);
    const checked = validateUguiPlan(ugui, { contract: c.contract, plan, bindingMap: mapping?.map });
    if (policyVersion(db, c.taskId) >= 2) {
      checked.issues.push(...unverifiableFields(ugui).map(reason => ({ code: 'UNVERIFIABLE_FIELD', reason })));
    }
    if (checked.issues.length) throw new Error(`UGUI plan invalid: ${checked.issues.map(issue => `${issue.code}${issue.path ? ` (${issue.path})` : ''}: ${issue.reason}`).join('; ')}`);
    if (!entry.evidence.some(item => resourceFile(c.resources, item.path).path === resourceFile(c.resources, uguiPath).path)) {
      throw new Error('Planner report must register the UGUI specification as log evidence.');
    }
  }
  if (new Set(plan.checks.map(check => check.id)).size !== plan.checks.length) throw new Error('Duplicate check ID in plan.');
  if (!plan.checks.some(check => check.stage === 'self_check')) throw new Error('Plan requires at least one self-check.');
  const criteria = c.contract.acceptance_criteria;
  for (const check of plan.checks) {
    if (check.acceptance_ids.some(id => !criteria.some(criterion => criterion.id === id))) throw new Error(`Unknown acceptance criterion in check ${check.id}.`);
    const method = check.method;
    if (method.kind === 'command' && !c.contract.validation_commands.some(command => command.name === method.name)) {
      throw new Error(`Unknown contract command in check ${check.id}.`);
    }
  }
  for (const criterion of criteria.filter(item => item.required)) {
    const checks = plan.checks.filter(check => check.acceptance_ids.includes(criterion.id));
    if (!checks.length || (!checks.some(check => check.stage === 'self_check') && checks.some(check => !check.reason))) {
      throw new Error(`Required criterion ${criterion.id} needs a check and a reason if it is left to independent QA.`);
    }
  }
  if (mapping) {
    assertBindingCheckout(db, c);
    if (!entry.evidence.some(item => item.type === 'log' && item.path === mapping.approval.binding_map_path)) {
      throw new Error('Planner report must register the binding map as log evidence.');
    }
  }
  return { plan_path: path, plan_sha256: digestFile(file.physical), ...mapping?.approval };
}

function validateChecks(db: DatabaseSync, c: Context, run: ReportRun, entry: ReportEntry, accepted: Receipt, requirePass = true) {
  const plan = implementationPlanSchema.parse(fileJson(c.resources, accepted.plan_path));
  if (entry.report.plan_sha256 !== accepted.plan_sha256) throw new Error('Implementer report does not match the accepted plan digest.');
  if (entry.report.binding_map_sha256 !== accepted.binding_map_sha256) {
    throw new Error('Implementer report does not match the accepted binding map digest.');
  }
  const sourceEvidence = requirePass ? verifySourceBindings(auditContext(db, c, accepted), c.round, entry.evidence) : [];
  const usagePath = resolve(c.resources, 'intake/asset-usage-manifest.json');
  if (requirePass && existsSync(usagePath)) {
    const manifest = assetUsageManifestSchema.parse(fileJson(c.resources, usagePath));
    const provenance = resolve(c.resources, 'intake/asset-source-provenance.json');
    const verified = sourceEvidence.length ? fileJson(c.resources, provenance).assets : [];
    const usageAssets = manifest.assets.map(asset => {
      const row = verified.find((item: { asset_id: string }) => item.asset_id === asset.asset_id);
      const projectAsset = asset.resolution.project_asset ?? row?.imported;
      return { asset_id: asset.asset_id, usage_policy: asset.usage_policy, required: asset.required,
        project_asset: projectAsset, project_path: projectAsset?.path, expected_usage: asset.expected_usage, replacement: asset.replacement };
    });
    if (accepted.binding_map_sha256) {
      const prohibited = usageAssets.filter(asset => ['REFERENCE_ONLY', 'FORBIDDEN_RUNTIME'].includes(asset.usage_policy) &&
        asset.project_asset?.path);
      if (prohibited.length) {
        const scanned = scanRuntimeUsage(c.contract.repository.path, prohibited);
        const forbidden = scanned.runtime.filter(item => item.status === 'FORBIDDEN');
        if (forbidden.length || scanned.diagnostics.length) {
          throw new Error(`Prohibited asset usage check failed: ${[...scanned.diagnostics, ...forbidden.map(item => item.asset_id)].join(', ')}`);
        }
      }
    } else {
      const graph = validateUsageGraph(c.contract.repository.path, usageAssets);
      if (!graph.valid) throw new Error(`Asset usage graph failed: ${graph.failures.join('; ')}`);
    }
    const bindingPath = resolve(c.resources, 'evidence', `round-${String(c.round).padStart(3, '0')}`, 'asset-bindings.json');
    mkdirSync(resolve(bindingPath, '..'), { recursive: true });
    if (!accepted.binding_map_sha256 && !verified.length) {
      const generated = createBindingReport(c.taskId, usagePath, c.contract.repository.path, usageAssets);
      writeFileSync(bindingPath, JSON.stringify(generated, null, 2));
    }
    const registered = entry.report.evidence.some(item => resourceFile(c.resources, item.path).path === resourceFile(c.resources, bindingPath).path);
    if (!registered) throw new Error('Implementer report must register generated asset-bindings.json evidence.');
    for (const asset of manifest.assets.filter(a => !accepted.binding_map_sha256 && a.usage_policy === 'IMPLEMENTATION_REQUIRED')) {
      const binding = entry.report.asset_bindings?.filter(item => item.asset_id === asset.asset_id && item.status === 'USED') ?? [];
      if (binding.length !== 1 || !binding[0].evidence_path) throw new Error(`Missing approved asset binding: ${asset.asset_id}`);
    }
  }
  const map = accepted.binding_map_sha256 ? bindingApproval(c, accepted)?.map : undefined;
  if (requirePass && plan.ugui_path) {
    const auditEvidence = entry.report.evidence.find(item => item.path.endsWith('/ugui-audit.json') || item.path.endsWith('ugui-audit.json'));
    if (!auditEvidence) throw new Error('Implementer report must register ugui-audit.json evidence.');
    const auditPath = resourceFile(c.resources, auditEvidence.path).physical;
    if (!existsSync(auditPath)) throw new Error('Registered UGUI audit evidence is missing.');
    const audit = fileJson(c.resources, auditEvidence.path) as { task_id?: string; status?: string; round?: number; plan_sha256?: string; candidate_digest?: string };
    const strict = policyVersion(db, c.taskId) >= 2;
    if ((strict || audit.task_id) && audit.task_id !== c.taskId) throw new Error('UGUI audit task does not match the current task.');
    if (audit.status !== 'PASS') throw new Error(`UGUI audit must PASS before QA. Actual status: ${String(audit.status)}.`);
    if (strict) {
      const expected = { round: c.round, plan_sha256: accepted.plan_sha256, candidate_digest: currentCandidate(db, c) };
      const stale = (Object.keys(expected) as (keyof typeof expected)[]).filter(key => audit[key] !== expected[key]);
      if (stale.length) throw new Error(`UGUI audit is stale (${stale.join(', ')}). Run ugui-audit ${c.taskId} again for this round and register its output.`);
      // The file only shows that the audit ran. This run decides.
      const fresh = auditApprovedUgui(db, c, entry.report.evidence.find(item => item.path.endsWith('runtime-ugui.json'))?.path);
      if (fresh?.status !== 'PASS') {
        const problems = [...fresh?.diagnostics ?? [], ...fresh?.checks.filter(item => item.status !== 'PASS').map(item => `${item.node_id} ${item.field} ${item.status}`) ?? []];
        throw new Error(`UGUI audit must PASS before QA. Current result: ${fresh?.status}. ${problems.slice(0, 10).join('; ')}`);
      }
    }
    const ugui = loadUguiPlan(c.resources, plan.ugui_path);
    const runtimeNodes = ugui.nodes.filter(node => node.authoring.kind === 'runtime');
    if (!strict && runtimeNodes.length) {
      const runtimeEvidence = entry.report.evidence.find(item => item.path.endsWith('runtime-ugui.json'));
      if (!runtimeEvidence) throw new Error('Runtime-authored UGUI nodes require runtime-ugui.json evidence.');
      const checked = validateRuntimeUguiEvidence({
        resourcesRoot: c.resources, artifactPath: runtimeEvidence.path, taskId: c.taskId, round: c.round,
        planSha256: accepted.plan_sha256, checkoutFingerprint: fingerprint(db, c),
        expectedNodes: runtimeNodes.map(node => ({ id: node.id, game_object_path: node.game_object_path, parent_id: node.parent_id, sibling_index: node.sibling_index, components: node.components })),
      });
      if (!checked.valid) throw new Error(`Runtime UGUI evidence invalid: ${checked.errors.join('; ')}`);
    }
  }
  if (map) {
    const mappedPaths = new Set(map.bindings.map(item => item.target.path));
    if (entry.report.changed_files.some(path => mappedPaths.has(path) && !inScope(path, plan.target_paths))) {
      throw new Error('Implementer modified a mapped target outside the approved plan scope.');
    }
  }
  const targets = effectiveTargetPaths(c.resources, c.contract);
  if (entry.report.changed_files.some(path => !inScope(path, targets))) throw new Error('Implementer reported changes outside approved scope.');
  const checks = entry.report.self_checks ?? [];
  const expected = requiredChecks(db, c, plan, map);
  if (new Set(checks.map(check => check.id)).size !== checks.length || checks.some(check => !expected.some(item => item.id === check.id))) {
    throw new Error('Duplicate or unknown self-check ID.');
  }
  for (const check of expected) {
    const result = checks.find(item => item.id === check.id);
    if (requirePass && result?.status !== 'PASS') throw new Error(`Missing passing self-check ${check.id} in ${run.report_path}.`);
    if (!result?.evidence_path) continue;
    const artifact = resourceFile(c.resources, result.evidence_path);
    if (!entry.report.evidence.some(item => item.type === check.evidence_type && resourceFile(c.resources, item.path).path === artifact.path)) {
      throw new Error(`Self-check ${check.id} needs registered ${check.evidence_type} evidence.`);
    }
    if (result.status === 'PASS' && check.method.kind === 'command') {
      const name = check.method.name;
      const approved = c.contract.validation_commands.find(item => item.name === name)!;
      if (!entry.report.commands.some(item => item.command === approved.command && item.exit_code === 0 &&
          item.duration_ms <= approved.timeout_seconds * 1000 && resourceFile(c.resources, item.log_path).path === artifact.path)) {
        throw new Error(`Self-check ${check.id} must show the passing approved command and its log.`);
      }
    }
  }
}

/** Audit the UGUI plan accepted for this round. Undefined when there is no accepted UGUI plan. */
export function auditApprovedUgui(db: DatabaseSync, c: Context, runtimeEvidence?: string) {
  const { plan: accepted } = roundView(db, c);
  if (!validPlan(db, c, accepted)) return;
  const { ugui_path } = implementationPlanSchema.parse(fileJson(c.resources, accepted.plan_path));
  if (!ugui_path) return;
  const ugui = loadUguiPlan(c.resources, ugui_path);
  let runtime: RuntimeUguiCheck | undefined;
  if (runtimeEvidence) {
    const nodes = new Map(ugui.nodes.map(node => [node.id, node]));
    const declared = ugui.nodes.filter(node => node.authoring.kind === 'runtime');
    const checked = validateRuntimeUguiEvidence({
      resourcesRoot: c.resources, artifactPath: runtimeEvidence, taskId: c.taskId, round: c.round,
      planSha256: accepted.plan_sha256, checkoutFingerprint: fingerprint(db, c),
      expectedNodes: declared.filter(node => node.operation !== 'remove').map(node => ({ id: node.id, game_object_path: node.game_object_path,
        parent_id: node.parent_id, parent_path: nodes.get(node.parent_id ?? '')?.game_object_path ?? null, sibling_index: node.sibling_index, components: node.components })),
    });
    const errors = [...checked.errors, ...declared.filter(node => node.operation === 'remove' &&
      checked.evidence?.states.some(state => state.instances.some(item => item.path === node.game_object_path))).map(node => `Runtime node ${node.id} still exists.`)];
    runtime = { valid: !errors.length, errors, evidence_path: runtimeEvidence };
  }
  return { ...auditUguiPlan(c.contract.repository.path, ugui, runtime), round: c.round, plan_sha256: accepted.plan_sha256, candidate_digest: currentCandidate(db, c) };
}

export function refreshPreparedSources(db: DatabaseSync, c: Context, agentId: string) {
  const { plan, writer, implementation } = roundView(db, c);
  if (writer?.agent_id !== agentId || !writer.session_id || implementation?.round === c.round ||
      !validPlan(db, c, plan) || !wasDispatched(db, c, writer, plan)) throw new Error('Source refresh requires the current Implementer and an accepted plan before implementation handoff.');
  const binding = `evidence/round-${String(c.round).padStart(3, '0')}/asset-bindings.json`;
  if (existsSync(resolve(c.resources, binding)) && (!plan.binding_map_sha256 ||
      fileJson(c.resources, binding).binding_map_sha256 === plan.binding_map_sha256)) {
    throw new Error('Source bindings already exist for this approval; refresh in a new implementation round.');
  }
  return prepareSources({ ...c, plan: implementationPlanSchema.parse(fileJson(c.resources, plan.plan_path)) });
}

export function diagnoseBindings(db: DatabaseSync, c: Context) {
  const { plan, planner } = roundView(db, c);
  const previous = plan;
  if (!validPlan(db, c, plan)) {
    const diagnostic = diagnoseSourceBindings(c, c.round, ['No valid accepted plan for this round']);
    const candidate = planner ? planPath(planner.report_path) : previous?.plan_path;
    if (candidate && existsSync(resolve(c.resources, candidate))) {
      try {
        const plan = implementationPlanSchema.parse(fileJson(c.resources, candidate));
        validateBindingMap(c, plan, resourceFile(c.resources, candidate).path, previous?.status === 'READY' ? previous : undefined);
      } catch (error) {
        if (error instanceof BindingGateError) {
          return { ...diagnostic, mapping_gate: { status: error.status, plan_path: candidate, issues: error.issues } };
        }
        diagnostic.errors.push(String(error));
      }
    }
    return diagnostic;
  }
  try { return diagnoseSourceBindings(auditContext(db, c, plan), c.round); }
  catch (error) {
    return diagnoseSourceBindings(c, c.round, ['Cannot read the accepted plan: ' + String(error)]);
  }
}

export function auditBindings(db: DatabaseSync, c: Context) {
  const { plan, writer } = roundView(db, c);
  if (!writer?.session_id || !validPlan(db, c, plan) || !wasDispatched(db, c, writer, plan) ||
      (plan.binding_map_sha256 && !slotHeld(db, c, writer))) {
    throw new Error('Source audit requires the active Implementer lease for this approved plan.');
  }
  return verifySourceBindings(auditContext(db, c, plan), c.round);
}

export function validateStagedReport(db: DatabaseSync, c: Context, run: ReportRun, entry: ReportEntry) {
  if (run.role === 'planner' && entry.report.status === 'PASS') validatePlan(db, c, run, entry);
  if (run.role !== 'implementer') return;
  const { plan, writer } = roundView(db, c);
  if (!validPlan(db, c, plan) && entry.report.status === 'BLOCKED') return;
  if (!validPlan(db, c, plan) || entry.report.plan_sha256 !== plan.plan_sha256) {
    throw new Error('Implementer report does not match the accepted plan digest.');
  }
  if (entry.report.status === 'PASS' && (!writer || !wasDispatched(db, c, writer, plan))) {
    throw new Error('Implementer session belongs to a superseded binding assignment.');
  }
  if (!entry.report.self_checks) throw new Error('Implementer report requires self_checks.');
  validateChecks(db, c, run, entry, plan, entry.report.status === 'PASS');
}

export function failedImplementationForRepair(db: DatabaseSync, c: Context) {
  const { slots, plan, writer, implementation, qa } = roundView(db, c);
  const last = handoffStatus(db, c.taskId, c.round);
  if (!writer?.session_id || !validPlan(db, c, plan) ||
      qa.some(run => run.session_id) || slots.some(run => run.role === 'integrator') ||
      last?.stage !== 'IMPLEMENT' || last.agent_id !== writer.agent_id ||
      !['BLOCKED', 'REWORK'].includes(last.status) || !implementation || implementation.round !== c.round ||
      implementation.agent_id !== writer.agent_id || implementation.report_path !== writer.report_path ||
      implementation.status !== last.status || implementation.plan_sha256 !== plan.plan_sha256 ||
      implementation.plan_path !== plan.plan_path) {
    throw new Error('Repair requires a recorded failed implementation handoff before QA starts.');
  }
  const entry = readRunReport(writer, c.taskId, c.round, c.resources);
  const proof = snapshot(db, c, writer, true);
  if (entry.report.status !== 'FAIL' || calculateVerdict([entry.report]).status !== 'FAIL' ||
      entry.report.plan_sha256 !== plan.plan_sha256 || entry.digest !== implementation.digest ||
      entry.revision !== implementation.revision || proof.fingerprint !== implementation.fingerprint ||
      proof.report_sha256 !== implementation.report_sha256) {
    throw new Error('Failed implementation report or evidence changed after handoff.');
  }
  const targets = effectiveTargetPaths(c.resources, c.contract);
  if (entry.report.changed_files.some(path => !inScope(path, targets))) {
    throw new Error('Implementer reported changes outside approved scope.');
  }
  return writer;
}

export function checkHandoff(db: DatabaseSync, c: Context): Result {
  db.exec('BEGIN IMMEDIATE');
  try {
    const task = getTask(db, c.taskId);
    if (!task || task.current_round !== c.round || !['DISPATCHING', 'EXECUTING'].includes(task.status)) {
      throw new Error('Handoff requires the current active execution round.');
    }
    const finish = (result: Result) => {
      saveResult(db, c, result);
      db.exec('COMMIT');
      return result;
    };
    if (!isStagedWorkflow(db, c.taskId, c.round)) {
      const view = slotView(db, c);
      if ('reason' in view && view.reason) return finish({ stage: view.stage, status: 'BLOCKED', reason: view.reason });
      return finish('pending' in view && view.pending ? view.pending : { stage: 'COLLECT', status: 'READY' });
    }
    let view = stageView(db, c);
    while (view.stage === 'PLAN' || view.stage === 'IMPLEMENT') {
      const stage = view.stage;
      const run = view.permitted[0];
      const stop = (status: Status, reason: string): Result => ({ stage, status, reason, agent_id: run?.agent_id });
      let result: Result | undefined;
      if (run && ['QUEUED', 'PREPARED'].includes(run.status) && !run.session_id) {
        return finish({ stage, status: 'READY', agent_id: run.agent_id });
      }
      if ('reason' in view) result = stop('BLOCKED', view.reason);
      else if (!run) result = stop('BLOCKED', stage === 'PLAN' && view.plan?.status === 'READY'
        ? 'The accepted plan or its report/evidence changed. Restore the accepted artifacts before continuing.'
        : `No ${stage} slot in this round and the inherited plan or checkout proof is unavailable or changed.`);
      else if (!run.session_id || !existsSync(run.report_path) ||
          slotHeld(db, c, run)) {
        result = stop('WAITING', 'Waiting for confirmed session, report and lock release.');
      } else {
        let attempt: Receipt | undefined;
        try {
          const entry = readRunReport(run, c.taskId, c.round, c.resources);
          const verdict = calculateVerdict([entry.report]).status;
          // A session blocked before locking cannot produce an unlock snapshot.
          if (verdict === 'BLOCKED') {
            const path = resolve(c.resources, 'evidence', `round-${String(c.round).padStart(3, '0')}`, `${run.agent_id}.workspace.json`);
            if (!existsSync(path)) {
              return finish(stop('BLOCKED', entry.report.summary));
            }
          }
          releasedReport(db, c, run, undefined, entry);
          const proof = snapshot(db, c, run, true);
          const before = receipt(db, c, stage);
          if (before && (before.digest !== entry.digest || before.fingerprint !== proof.fingerprint) && entry.revision <= before.revision) {
            throw new Error('Changed handoff requires a higher report revision.');
          }
          const selfChecks = entry.report.self_checks ?? [];
          const status = verdict === 'BLOCKED' || selfChecks.some(item => item.status === 'BLOCKED') ? 'BLOCKED'
            : verdict === 'FAIL' || selfChecks.some(item => item.status === 'FAIL') ? 'REWORK' : 'READY';
          attempt = {
            round: c.round, stage, agent_id: run.agent_id, digest: entry.digest, revision: entry.revision,
            report_path: run.report_path, report_sha256: proof.report_sha256, fingerprint: proof.fingerprint,
            plan_path: view.plan?.plan_path ?? planPath(run.report_path), plan_sha256: view.plan?.plan_sha256 ?? '',
            status, ...(stage === 'IMPLEMENT' && view.plan ? { binding_map_path: view.plan.binding_map_path,
              binding_map_sha256: view.plan.binding_map_sha256, checklist_sha256: view.plan.checklist_sha256 } : {}),
          };
          if (status !== 'READY') {
            const failures = selfChecks.filter(item => item.status !== 'PASS').map(item => `${item.id}: ${item.reason ?? item.status}`);
            result = stop(status, [entry.report.summary, ...failures].join(' '));
          } else if (stage === 'PLAN') Object.assign(attempt, validatePlan(db, c, run, entry));
          else {
            const candidate = view.plan?.binding_map_sha256 ? bindingFingerprint(db, c) : undefined;
            validateChecks(db, c, run, entry, view.plan!);
            if (candidate) {
              if (!validPlan(db, c, view.plan) || bindingFingerprint(db, c) !== candidate) throw new Error('Checkout changed during binding verification.');
              attempt.binding_checkout_fingerprint = candidate;
            }
          }
        } catch (error) {
          const status = error instanceof BindingGateError ? error.status : 'REWORK';
          result = stop(status, error instanceof Error ? error.message : String(error));
          if (error instanceof BindingGateError) result.issues = error.issues;
          if (attempt) attempt.status = status;
        }
        if (attempt && JSON.stringify(attempt) !== JSON.stringify(receipt(db, c, stage))) {
          appendEvent(db, c.taskId, 'HANDOFF_RECEIPT', attempt);
        }
      }
      if (result) return finish(result);
      view = stageView(db, c);
    }
    return finish('pending' in view && view.pending ? view.pending : { stage: 'COLLECT', status: 'READY' });
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function saveResult(db: DatabaseSync, c: Context, result: Result) {
  // Repeat an unchanged result after a new release, so readers can tell it covers that submission.
  const newer = (latestEvent(db, c.taskId, 'HANDOFF_RELEASE', c.round)?.id ?? 0) > (latestEvent(db, c.taskId, 'HANDOFF_STATUS', c.round)?.id ?? 0);
  if (newer || JSON.stringify(result) !== JSON.stringify(handoffStatus(db, c.taskId, c.round))) {
    appendEvent(db, c.taskId, 'HANDOFF_STATUS', { round: c.round, ...result });
  }
}

export function handoffStatus(db: DatabaseSync, taskId: string, round: number): Result | undefined {
  const row = db.prepare(`SELECT payload FROM events WHERE task_id=? AND event_type='HANDOFF_STATUS'
    AND json_extract(payload,'$.round')=? ORDER BY id DESC LIMIT 1`).get(taskId, round);
  if (!row) return undefined;
  const { round: _round, ...result } = JSON.parse(String(row.payload));
  return result;
}

export function qaBasis(db: DatabaseSync, c: Context) {
  const { plan, implementation } = roundView(db, c);
  if (!validPlan(db, c, plan) || !validWriter(db, c, plan, implementation)) {
    throw new Error('HANDOFF_NOT_READY: checkout or accepted handoff changed during QA.');
  }
  return handoffBasis(plan, implementation);
}

function handoffBasis(plan: Receipt, implementation: Receipt) {
  return createHash('sha256').update(JSON.stringify([plan, implementation])).digest('hex');
}

export function mappedReviewSummary(db: DatabaseSync, c: Context) {
  const { plan, implementation } = roundView(db, c);
  if (!validPlan(db, c, plan) || !plan.binding_map_sha256 || !validWriter(db, c, plan, implementation)) return;
  const path = `evidence/round-${String(implementation.round).padStart(3, '0')}/asset-bindings.json`;
  const artifact = fileJson(c.resources, path);
  if (artifact.schema_version === 2 && artifact.binding_map_sha256 === plan.binding_map_sha256 &&
      artifact.checkout_fingerprint === implementation.binding_checkout_fingerprint) return artifact.summary;
}

export function assertIntegrationBindings(db: DatabaseSync, c: Context, verify = false) {
  if (!bindingChecklist(c).required) return;
  const reviewed = { ...c, round: c.round - 1 };
  const { plan, implementation } = roundView(db, reviewed);
  if (!validPlan(db, reviewed, plan) || !plan.binding_map_sha256 ||
      !validWriter(db, reviewed, plan, implementation)) {
    throw new Error('Integration requires the approved mapping and the same candidate reviewed by QA.');
  }
  assertHandoffCollect(db, reviewed);
  const context = auditContext(db, reviewed, plan);
  if (verify) {
    const run = runs(db, { ...reviewed, round: implementation.round })
      .find(item => item.agent_id === implementation.agent_id);
    if (!run) throw new Error('Reviewed binding evidence is unavailable.');
    const entry = releasedReport(db, { ...reviewed, round: implementation.round }, run);
    verifySourceBindings(context, implementation.round, entry.evidence);
  }
  return { runtime: context.bindingApproval?.map.bindings.some(item => item.verification.kind === 'runtime') };
}

export function assertHandoffCollect(db: DatabaseSync, c: Context, readOnly = false) {
  const view = stageView(db, c, readOnly);
  if (view.stage !== 'QA' && view.stage !== 'COLLECT') throw new Error(`HANDOFF_NOT_READY: ${view.stage} proof is missing or checkout/report changed.`);
  if (!view.qa.length) return;
  const basis = qaBasis(db, c);
  for (const run of view.qa) {
    releasedReport(db, c, run, basis);
    snapshot(db, c, run, true);
  }
}
