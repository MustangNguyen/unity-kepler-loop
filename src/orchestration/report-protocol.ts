import { effectiveTargetPaths } from '../resources/asset-source.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { agentReportSchema, implementationPlanSchema, reportEvidenceSchema, type AgentReport } from '../validation/schemas.js';
import { calculateVerdict, resourceFile, type ReportRun } from './verdict.js';
import { contractDigest, contractFor } from './finalize.js';
import { assertIntegrationBindings, isStagedWorkflow, qaBasis, validateStagedReport } from './handoff.js';
import { digestFile, recordWorkspaceEvidence, workspaceFingerprint } from '../workspace/evidence.js';
import type { Workspace } from '../workspace/discovery.js';
import type { LockMode } from '../workspace/locks.js';
import { visualQaGate, type VisualQaResult } from '../visual-qa.js';

type Slot = { taskId: string; round: number; resources: string; run: ReportRun };
type Issue = { path: string; code: string; message: string };
type Receipt = { revision: number; digest: string; report_sha256: string; token: string; fingerprint: string };
const draftSummary = 'Replace this draft summary with the result of your work.';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const roundName = (round: number) => `round-${String(round).padStart(3, '0')}`;

export function reportProtocolEnabled(resources: string) {
  return existsSync(resolve(resources, 'workflow/report-protocol-v1'));
}

export class ReportRework extends Error {
  constructor(readonly agentId: string, readonly errors: Issue[]) {
    super(errors.map(item => `${item.path}: ${item.message}`).join('\n'));
  }
  result() {
    return { status: 'REWORK', agent_id: this.agentId, errors: this.errors, next_action: 'FIX_REPORT_IN_CURRENT_SESSION' };
  }
}

function fail(slot: Slot, path: string, code: string, message: string): never {
  throw new ReportRework(slot.run.agent_id, [{ path, code, message }]);
}

function within(root: string, path: string) {
  const child = relative(root, path);
  return child !== '' && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

function storage(slot: Slot) {
  const { resources, round, run } = slot;
  const directory = resolve(resources, 'reports', roundName(round));
  const report = resolve(directory, run.agent_id + '.json');
  if (report !== run.report_path || !within(resources, report) || dirname(report) !== directory) {
    fail(slot, 'report_path', 'REPORT_PATH', 'Use the report path assigned to this run.');
  }
  const staging = resolve(directory, run.agent_id + '.evidence.json');
  const receipt = resolve(directory, run.agent_id + '.finalized.json');
  try {
    const root = realpathSync(resources);
    if (realpathSync(directory) !== resolve(root, 'reports', roundName(round))) throw new Error();
    for (const file of [report, staging, receipt]) {
      if (existsSync(file) && realpathSync(file) !== resolve(root, relative(resources, file))) throw new Error();
    }
  } catch {
    fail(slot, 'report_path', 'REPORT_PATH', 'Use regular files in the assigned report directory.');
  }
  return { report, staging, receipt };
}

function writeJson(path: string, value: unknown, exclusive = false) {
  const contents = JSON.stringify(value, null, 2) + '\n';
  if (exclusive) {
    writeFileSync(path, contents, { flag: 'wx' });
    return;
  }
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, contents, { flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

const stagingSchema = z.array(reportEvidenceSchema.required({ sha256: true }));
type Evidence = z.infer<typeof stagingSchema>[number];
const evidenceKey = (item: { path: string; type: string }) => JSON.stringify([item.path, item.type]);
const stagedEvidence = (path: string) => existsSync(path) ? stagingSchema.parse(readJson(path)) : [];

function evidenceFile(slot: Slot, path: string, field: string) {
  const logical = resolve(slot.resources, path);
  if (!within(slot.resources, logical)) fail(slot, field, 'EVIDENCE_OUTSIDE_RESOURCES', 'Use a file under task Resources.');
  try {
    const file = resourceFile(slot.resources, path);
    if (/\.(?:evidence|finalized)\.json$/.test(file.path) ||
        /^reports\/round-\d+\/agent-\d+\.json$/.test(file.path) ||
        /\.workspace\.json$/.test(file.path)) {
      fail(slot, field, 'EVIDENCE_RESERVED', 'Use a work artifact instead of a report protocol or workspace snapshot file.');
    }
    return file;
  } catch (error) {
    if (error instanceof ReportRework) throw error;
    if (existsSync(logical) && !within(realpathSync(slot.resources), realpathSync(logical))) {
      fail(slot, field, 'EVIDENCE_OUTSIDE_RESOURCES', 'Use a file under task Resources.');
    }
    fail(slot, field, 'EVIDENCE_MISSING', 'File does not exist under task Resources.');
  }
}

export function addReportEvidence(slot: Slot, input: unknown) {
  const files = storage(slot);
  const parsed = reportEvidenceSchema.parse(input);
  const file = evidenceFile(slot, parsed.path, 'path');
  const entry = { ...parsed, path: file.path, sha256: digestFile(file.physical) };
  const entries = stagedEvidence(files.staging).filter(item => evidenceKey(item) !== evidenceKey(entry));
  writeJson(files.staging, [...entries, entry]);
  return entry;
}

export function initReport(slot: Slot, role: string | undefined) {
  const files = storage(slot);
  if (role !== slot.run.role) fail(slot, 'role', 'ROLE_MISMATCH', `Expected ${slot.run.role} for this run.`);
  if (!existsSync(files.report)) {
    const report: AgentReport = {
      protocol_version: 1, revision: 1, task_id: slot.taskId, round: slot.round, agent_id: slot.run.agent_id,
      role: slot.run.role, status: 'BLOCKED', summary: draftSummary, findings: [], commands: [],
      evidence: stagedEvidence(files.staging), changed_files: [], commit: null, next_action: 'BLOCKED',
      created_at: new Date().toISOString(),
    };
    writeJson(files.report, report, true);
  }
  return { report_path: files.report };
}

export function checkReport(db: DatabaseSync, slot: Slot) {
  const { resources, taskId, round, run } = slot;
  const files = storage(slot);
  let raw: string;
  try { raw = readFileSync(files.report, 'utf8'); }
  catch { fail(slot, 'report_path', 'REPORT_MISSING', 'Run report-init and fill in the report.'); }
  let input: unknown;
  try { input = JSON.parse(raw); }
  catch { fail(slot, 'report_path', 'REPORT_JSON', 'Fix the report JSON syntax.'); }
  const parsed = agentReportSchema.safeParse(input);
  if (!parsed.success) {
    throw new ReportRework(run.agent_id, parsed.error.issues.map(issue => ({
      path: issue.path.reduce<string>((path, part) => typeof part === 'number' ? `${path}[${part}]` :
        [path, String(part)].filter(Boolean).join('.'), '') || 'report',
      code: 'REPORT_SCHEMA', message: issue.message,
    })));
  }
  const report = parsed.data;
  for (const [field, value] of Object.entries({ task_id: taskId, round, agent_id: run.agent_id, role: run.role })) {
    if (report[field as keyof AgentReport] !== value) fail(slot, field, 'REPORT_IDENTITY', `Expected ${value} for this run.`);
  }
  if (report.protocol_version !== 1) fail(slot, 'protocol_version', 'REPORT_VERSION', 'Set protocol_version to 1.');
  const revision = report.revision ?? fail(slot, 'revision', 'REPORT_REVISION', 'Start with revision 1.');
  if (report.summary === draftSummary) fail(slot, 'summary', 'REPORT_DRAFT', 'Replace the draft summary with your result.');
  if (new Set(report.findings.map(item => item.id)).size !== report.findings.length) {
    fail(slot, 'findings', 'DUPLICATE_FINDING_ID', 'Use a unique ID for each finding.');
  }
  if (['planner', 'tester', 'reviewer'].includes(run.role) && report.changed_files.length) {
    fail(slot, 'changed_files', 'READ_ONLY_ROLE', 'Read-only roles cannot report checkout edits.');
  }
  if (report.status === 'PASS' && !calculateVerdict([report]).pass) {
    fail(slot, 'status', 'PASS_CONFLICT', 'Resolve failing commands, findings or next_action before submitting PASS.');
  }

  let entries: Evidence[];
  try { entries = stagedEvidence(files.staging); }
  catch { fail(slot, 'evidence', 'EVIDENCE_MANIFEST', 'Repair the evidence staging file and register evidence again.'); }
  const staged = new Map(entries.map(item => [evidenceKey(item), item]));
  for (const [index, item] of report.evidence.entries()) {
    const field = `evidence[${index}].path`;
    const file = evidenceFile(slot, item.path, field);
    if (!staged.has(evidenceKey({ ...item, path: file.path }))) {
      fail(slot, field, 'EVIDENCE_UNREGISTERED', 'Register this file and evidence type using evidence-add.');
    }
  }
  for (const [index, item] of entries.entries()) {
    const field = `evidence[${index}].path`;
    const file = evidenceFile(slot, item.path, field);
    if (digestFile(file.physical) !== item.sha256) fail(slot, field, 'EVIDENCE_CHANGED', `Register the current contents again with evidence-add: ${item.path}`);
  }
  report.evidence = entries;
  const registered = (path: string, field: string, type?: string) => {
    const file = evidenceFile(slot, path, field);
    if (!entries.some(item => item.path === file.path && (!type || type === item.type))) {
      fail(slot, field, 'EVIDENCE_UNREGISTERED', 'Register the referenced file using evidence-add.');
    }
  };
  report.commands.forEach((item, i) => registered(item.log_path, `commands[${i}].log_path`));
  report.acceptance_results?.forEach((item, i) => registered(item.evidence_path, `acceptance_results[${i}].evidence_path`));
  report.evidence_requirements?.forEach((item, i) => registered(item.path, `evidence_requirements[${i}].path`));
  report.self_checks?.forEach((item, i) => {
    if (item.evidence_path) registered(item.evidence_path, `self_checks[${i}].evidence_path`);
  });

  const contract = contractFor(db, resources, taskId);
  if (isStagedWorkflow(db, taskId, round) && ['planner', 'implementer'].includes(run.role)) {
    try {
      validateStagedReport(db, { taskId, round, resources, contract }, run, { report, evidence: entries });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const field = run.role === 'planner' ? 'evidence' : message.includes('plan digest') ? 'plan_sha256' : 'self_checks';
      fail(slot, field, 'STAGED_ROLE_POLICY', message);
    }
  } else if (run.role === 'planner' && report.status === 'PASS') {
    const plan = files.report.replace(/\.json$/, '.plan.json');
    registered(plan, 'evidence', 'log');
    let input: unknown;
    try { input = readJson(plan); }
    catch { fail(slot, 'evidence', 'PLAN_INVALID', 'Fix the implementation plan JSON syntax.'); }
    const parsedPlan = implementationPlanSchema.safeParse(input);
    if (!parsedPlan.success || parsedPlan.data.task_id !== taskId || parsedPlan.data.round !== round ||
        parsedPlan.data.planner_agent_id !== run.agent_id || parsedPlan.data.contract_sha256 !== contractDigest(contract)) {
      fail(slot, 'evidence', 'PLAN_INVALID', 'Submit a valid plan matching the task, round, Planner and approved contract.');
    }
  }
  if (report.status === 'PASS' && ['tester', 'reviewer'].includes(run.role)) {
    let qa: ReturnType<typeof visualQaGate>;
    try { qa = visualQaGate(resolve(resources, '../../..'), taskId, resources, round); }
    catch (error) { fail(slot, 'evidence', 'VISUAL_QA_INVALID', String(error)); }
    if (qa.status !== 'PASS') fail(slot, 'evidence', 'VISUAL_QA_REQUIRED', 'Complete valid passing reports for every required visual case.');
    for (const item of qa.cases) {
      if (!item.report) continue;
      registered(item.report, 'evidence', 'log');
      const result = readJson(evidenceFile(slot, item.report, 'evidence').physical) as VisualQaResult;
      if (![1, 2].includes(result.schema_version) || result.task_id !== taskId || result.case_id !== item.case_id) {
        fail(slot, 'evidence', 'VISUAL_QA_INVALID', `Use the visual QA report for ${taskId} / ${item.case_id}.`);
      }
      for (const path of [result.outputs.diff_image!, result.outputs.heatmap!, ...Object.keys(result.output_sha256 ?? {})]) {
        evidenceFile(slot, path, 'evidence');
      }
    }
  }
  if (run.role === 'integrator' && report.status === 'PASS') {
    const mapped = assertIntegrationBindings(db, { taskId, round, resources, contract });
    for (const criterion of contract.acceptance_criteria.filter(item => item.required)) {
      const results = report.acceptance_results?.filter(item => item.id === criterion.id);
      if (results?.length !== 1 || results[0].status !== 'PASS') {
        fail(slot, 'acceptance_results', 'ACCEPTANCE_REQUIRED', `Provide one passing result with evidence for ${criterion.id}.`);
      }
    }
    for (const required of contract.validation_commands) {
      if (mapped?.runtime && required.name === 'runtime-binding-capture') continue;
      const checks = report.commands.filter(item => item.command === required.command);
      if (!checks.length || checks.some(item => item.exit_code !== 0 || item.duration_ms > required.timeout_seconds * 1000)) {
        fail(slot, 'commands', 'COMMAND_REQUIRED', `Run the approved command within its timeout: ${required.command}`);
      }
    }
    for (const requirement of contract.required_evidence) {
      if (report.evidence_requirements?.filter(item => item.requirement === requirement).length !== 1) {
        fail(slot, 'evidence_requirements', 'REQUIRED_EVIDENCE', `Map exactly one registered artifact to: ${requirement}`);
      }
    }
  }
  const digest = sha256(JSON.stringify(report));
  const previous = existsSync(files.receipt) ? readJson(files.receipt) as Receipt : undefined;
  if ((!previous && revision !== 1) ||
      (previous && (revision < previous.revision || (digest !== previous.digest && revision <= previous.revision)))) {
    fail(slot, 'revision', 'REPORT_REVISION', 'Start at revision 1 and increase revision after changing a finalized report or its evidence.');
  }
  return { files, report, revision, digest, rawSha: sha256(raw), contract, previous };
}

export function finalizeReport(db: DatabaseSync, slot: Slot, workspace: Workspace) {
  const checked = checkReport(db, slot);
  const { files, report, revision, digest, contract } = checked;
  const lock = db.prepare('SELECT token,mode,head_before FROM workspace_locks WHERE task_id=? AND round=? AND agent_id=?')
    .get(slot.taskId, slot.round, slot.run.agent_id) as { token: string; mode: LockMode; head_before: string | null } | undefined;
  if (!lock) fail(slot, 'report_path', 'LEASE_REQUIRED', 'Finalize while holding the run workspace lock.');
  if (checked.previous && checked.previous.token !== lock.token && revision <= checked.previous.revision) {
    fail(slot, 'revision', 'REPORT_REVISION', 'Increase revision for the new lease.');
  }
  const basis = ['tester', 'reviewer'].includes(slot.run.role) && isStagedWorkflow(db, slot.taskId, slot.round)
    ? qaBasis(db, { ...slot, contract }) : undefined;
  const targets = effectiveTargetPaths(slot.resources, contract);
  writeJson(files.report, report);
  const report_sha256 = digestFile(files.report);
  const evidence = recordWorkspaceEvidence(workspace, lock.mode, resolve(slot.resources, 'evidence', roundName(slot.round)),
    slot.run.agent_id, targets, lock.head_before, files.report, basis);
  const fingerprint = workspaceFingerprint(workspace, targets);
  writeJson(files.receipt, { revision, digest, report_sha256, fingerprint, token: lock.token } satisfies Receipt);
  return { status: 'READY', report_path: relative(slot.resources, files.report), report_sha256, revision, evidence };
}

export function requireFinalizedReport(db: DatabaseSync, slot: Slot, lease?: { token: string; workspace: Workspace }) {
  const { previous, digest, rawSha, contract, files } = checkReport(db, slot);
  if (!previous || previous.digest !== digest || previous.report_sha256 !== rawSha ||
      (lease && (previous.token !== lease.token || previous.fingerprint !== workspaceFingerprint(lease.workspace, effectiveTargetPaths(slot.resources, contract))))) {
    fail(slot, 'report_path', 'REPORT_NOT_FINALIZED', 'Run report-finalize on the current report, evidence and workspace before release.');
  }
  return { report_path: relative(slot.resources, files.report), report_sha256: rawSha };
}
