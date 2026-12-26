import { assertIntegrationBindings, currentCandidate, mappedReviewSummary, releasedReport } from './handoff.js';
import { effectiveTargetPaths } from '../resources/asset-source.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getTask, transitionTask, transitionTaskInTransaction } from '../state/state-machine.js';
import { appendEvent, policyVersion } from '../state/events.js';
import { TERMINAL_STATES } from '../domain/types.js';
import { workspaceFingerprint } from '../workspace/evidence.js';
import { referenceFrames, figmaResourceManifestSchema, taskContractSchema, type AgentReport, type TaskContract } from '../validation/schemas.js';
import { calculateVerdict, collectReports, writeEvidenceManifest, type ReportRun } from './verdict.js';
import { checkStates } from './checks.js';
import { describeGaps, qaGaps } from './qa-coverage.js';
import { reportProtocolEnabled, requireFinalizedReport } from './report-protocol.js';
import { projectIdFor, validateAssetProvenance } from '../assets-resolver.js';
import { visualQaGate } from '../visual-qa.js';

export function assertNoAgentLocks(db: DatabaseSync, taskId: string) {
  if (db.prepare('SELECT 1 FROM workspace_locks WHERE task_id=? LIMIT 1').get(taskId)) {
    throw new Error('LOCK_BUSY: wait for all agents to release their locks.');
  }
}

export function reviewBatch(db: DatabaseSync, taskId: string, round: number, resources: string, check?: () => void) {
  const task = getTask(db, taskId)!;
  if (task.current_round !== round || !['EXECUTING', 'COLLECTING', 'REVIEWING'].includes(task.status)) {
    throw new Error('Start and confirm the current batch before collecting reports.');
  }
  assertNoAgentLocks(db, taskId);
  const reports = collectReports(db, taskId, round, resources, check && (() => {
    assertNoAgentLocks(db, taskId);
    check();
  }));
  if (task.status === 'EXECUTING') transitionTask(db, taskId, 'COLLECTING', 'reports requested', 'controller');
  if (getTask(db, taskId)?.status === 'COLLECTING') transitionTask(db, taskId, 'REVIEWING', 'reports collected', 'controller');
  const visualQa = visualQaGate(resolve(resources, '..', '..', '..'), taskId, resources, round);
  const binding = check ? mappedReviewSummary(db, { taskId, round, resources, contract: contractFor(db, resources, taskId) }) : undefined;
  const verdict = { ...calculateVerdict(reports), visual_qa: visualQa, ...(binding ? { binding } : {}) };
  if (visualQa.status !== 'PASS') {
    if (verdict.status === 'PASS') verdict.status = 'BLOCKED';
    verdict.pass = false;
  }
  if (verdict.status === 'BLOCKED') transitionTask(db, taskId, 'BLOCKED', 'AGENT_BLOCKED', 'controller');
  return { reports, verdict, task: getTask(db, taskId)! };
}

export function contractDigest(contract: TaskContract) {
  return createHash('sha256').update(JSON.stringify(contract)).digest('hex');
}

function approvedDigest(db: DatabaseSync, taskId: string) {
  return db.prepare("SELECT json_extract(payload,'$.sha256') AS sha256 FROM events WHERE task_id=? AND event_type='CONTRACT_APPROVED' ORDER BY id DESC LIMIT 1")
    .get(taskId)?.sha256;
}

export function approveContract(db: DatabaseSync, contract: TaskContract) {
  const digest = contractDigest(contract);
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = approvedDigest(db, contract.task_id);
    if (previous !== undefined && previous !== digest) throw new Error('Approved contract changed; use a new task for changed requirements.');
    if (previous === undefined) appendEvent(db, contract.task_id, 'CONTRACT_APPROVED', { sha256: digest });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function contractFor(db: DatabaseSync, resources: string, taskId: string): TaskContract {
  const contract = taskContractSchema.parse(JSON.parse(readFileSync(resolve(resources, 'intake/task-contract.json'), 'utf8')));
  if (contract.task_id !== taskId || contract.readiness !== 'READY' || approvedDigest(db, taskId) !== contractDigest(contract)) {
    throw new Error('Expected the unchanged, approved contract for this task.');
  }
  if (contract.design_reference?.required) {
    const manifestPath = resolve(resources, 'intake/figma-resource-manifest.json');
    if (!existsSync(manifestPath)) throw new Error('RESOURCE_BLOCKED: Figma resource manifest is missing.');
    const manifest = figmaResourceManifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    if (manifest.status !== 'RESOLVED') throw new Error(`${manifest.status === 'AMBIGUOUS' ? 'AMBIGUOUS' : 'RESOURCE_BLOCKED'}: Figma resources are unresolved.`);
    const file = manifest.figma_files[0];
    if (!file || contract.figma.url !== file.url || contract.figma.file_key !== file.file_key || contract.figma.revision !== file.revision || contract.figma.frames.some(frame => !referenceFrames(manifest).some(item => item.node_id === frame.node_id))) {
      throw new Error('Figma execution contract does not match the resolved resource manifest.');
    }
  }
  return contract;
}

function deterministicFile(path: string, contents: unknown) {
  writeFileSync(path + '.tmp', JSON.stringify(contents, null, 2));
  renameSync(path + '.tmp', path);
}

function safeRepoPath(path: string) {
  const normalized = posix.normalize(path);
  return !isAbsolute(path) && !path.includes('\\') && normalized !== '..' && !normalized.startsWith('../');
}

export interface IntegrationIssue { path: string; code: string; message: string }

/** What an Integrator report must prove. Shared by report validation and the final gate. */
export function integratorReportIssues(contract: TaskContract, report: AgentReport, resources: string,
  options: { commands: boolean; runtime?: boolean }): IntegrationIssue[] {
  const key = (path: string) => relative(resources, resolve(resources, path));
  const paths = new Set(report.evidence.map(item => key(item.path)));
  const issues: IntegrationIssue[] = [];
  for (const criterion of contract.acceptance_criteria.filter(item => item.required)) {
    const results = report.acceptance_results?.filter(item => item.id === criterion.id);
    if (results?.length !== 1 || results[0].status !== 'PASS' || !paths.has(key(results[0].evidence_path))) {
      issues.push({ path: 'acceptance_results', code: 'ACCEPTANCE_REQUIRED', message: `Provide one passing result with evidence for ${criterion.id}.` });
    }
  }
  for (const required of options.commands ? contract.validation_commands : []) {
    if (options.runtime && required.name === 'runtime-binding-capture') continue;
    const checks = report.commands.filter(item => item.command === required.command);
    if (!checks.length || checks.some(item => item.exit_code !== 0 || item.duration_ms > required.timeout_seconds * 1000)) {
      issues.push({ path: 'commands', code: 'COMMAND_REQUIRED', message: `Run the approved command within its timeout: ${required.command}` });
    }
  }
  for (const requirement of contract.required_evidence) {
    const proofs = report.evidence_requirements?.filter(item => item.requirement === requirement);
    if (proofs?.length !== 1 || !paths.has(key(proofs[0].path))) {
      issues.push({ path: 'evidence_requirements', code: 'REQUIRED_EVIDENCE', message: `Map exactly one registered artifact to: ${requirement}` });
    }
  }
  return issues;
}

type VerifyStatus = 'REWORK' | 'CHECKS_REQUIRED' | 'REPAIR_REQUIRED';
const nextAction = { REWORK: 'FIX_REPORT_IN_CURRENT_SESSION', CHECKS_REQUIRED: 'run-checks', REPAIR_REQUIRED: 'repair' } as const;

class VerifyStop extends Error {
  constructor(readonly status: VerifyStatus, readonly reason: string, readonly errors: string[]) { super(errors.join('\n')); }
}

/** Turn a failed expectation into a verdict. Storage and system errors still surface as errors. */
function expect<T>(status: VerifyStatus, reason: string, read: () => T): T {
  try { return read(); }
  catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (!(error instanceof Error) || (code !== undefined && code !== 'ENOENT')) throw error;
    throw new VerifyStop(status, reason, error.message.split('\n'));
  }
}

function inspectIntegration(db: DatabaseSync, c: IntegrationContext, run: ReportRun, candidate: string | null) {
  const { taskId, round, resources, contract } = c;
  const root = resolve(resources, '..', '..', '..');
  const task = getTask(db, taskId)!;
  const checked = policyVersion(db, taskId) >= 2;
  const stop = (status: VerifyStatus, reason: string, errors: string[]): never => { throw new VerifyStop(status, reason, errors); };
  if (checked) {
    const gaps = qaGaps(db, taskId, resources, candidate!);
    if (gaps.length) stop('REPAIR_REQUIRED', 'QA_COVERAGE_MISSING', [`The current candidate has no passing QA from ${describeGaps(gaps)}.`]);
  }
  const mapped = expect('REPAIR_REQUIRED', 'BINDINGS_CHANGED', () => assertIntegrationBindings(db, c, true));
  if (checked) {
    const states = checkStates(db, c, candidate!);
    const failed = states.filter(item => item.status === 'FAIL');
    if (failed.length) stop('REPAIR_REQUIRED', 'CHECK_FAILED', failed.map(item => `${item.name}: see ${item.receipt!.log_path}`));
    const missing = states.filter(item => item.status === 'MISSING');
    if (missing.length) stop('CHECKS_REQUIRED', 'CHECK_RECEIPT_MISSING', missing.map(item => `${item.name}: no intact passing receipt for the current candidate.`));
  }
  const report = expect('REWORK', 'REPORT_INVALID', () => {
    if (reportProtocolEnabled(resources)) requireFinalizedReport(db, { taskId, round, resources, run });
    return releasedReport(db, c, run).report;
  });
  const targets = effectiveTargetPaths(resources, contract);
  if (!checked) {
    // Candidate digests cover this for newer tasks and also accept a commit of the same content.
    const proof = JSON.parse(readFileSync(resolve(resources, 'evidence', `round-${String(round).padStart(3, '0')}`, `${run.agent_id}.workspace.json`), 'utf8'));
    if (proof.fingerprint !== workspaceFingerprint(task.workspace!, targets)) {
      stop('REPAIR_REQUIRED', 'CANDIDATE_CHANGED', ['Checkout changed after integration evidence was captured.']);
    }
  }
  const verdict = calculateVerdict([report]).status;
  if (verdict !== 'PASS') stop(verdict === 'FAIL' ? 'REPAIR_REQUIRED' : 'REWORK', `INTEGRATOR_${verdict}`, [report.summary, ...report.findings.map(item => `${item.id}: ${item.message}`)]);
  const issues = integratorReportIssues(contract, report, resources, { commands: !checked, runtime: mapped?.runtime }).map(item => `${item.path}: ${item.message}`);
  for (const file of report.changed_files) {
    if (!safeRepoPath(file) || !targets.some(target => {
      if (!safeRepoPath(target)) return false;
      const path = posix.normalize(target).replace(/\/$/, '');
      const changed = posix.normalize(file);
      return path === '.' || changed === path || changed.startsWith(path + '/');
    })) issues.push(`changed_files: Integrator reported a file outside scope: ${file}`);
  }
  if (issues.length) stop('REWORK', 'REPORT_INCOMPLETE', issues);
  const visualQa = expect('REPAIR_REQUIRED', 'VISUAL_QA', () => visualQaGate(root, taskId, resources, round - 1));
  if (visualQa.status !== 'PASS') stop('REPAIR_REQUIRED', 'VISUAL_QA', [`Visual QA gate ${visualQa.status}: ${JSON.stringify(visualQa)}`]);
  const checkout = task.workspace?.path ?? contract.repository.path;
  const provenance = expect('REPAIR_REQUIRED', 'ASSET_PROVENANCE', () => validateAssetProvenance(resolve(root, 'state', 'projects', projectIdFor(checkout)), checkout, taskId));
  if (!provenance.valid) stop('REPAIR_REQUIRED', 'ASSET_PROVENANCE', provenance.failures);
  return report;
}

type IntegrationContext = { taskId: string; round: number; resources: string; contract: TaskContract };

/** Null when an older task has paths that the digest cannot represent. */
export function candidateFor(db: DatabaseSync, c: IntegrationContext) {
  try { return currentCandidate(db, c); }
  catch (error) {
    if (policyVersion(db, c.taskId) >= 2) throw error;
    return null;
  }
}

/** Decide first and change state last, so every fixable result leaves the task in INTEGRATING. */
export function verifyIntegration(db: DatabaseSync, taskId: string, resources: string) {
  const task = getTask(db, taskId)!;
  if (TERMINAL_STATES.has(task.status)) return task;
  if (task.status !== 'INTEGRATING' && task.status !== 'VERIFYING') throw new Error('Start integration before verification.');
  const round = task.current_round;
  const run = db.prepare("SELECT id,agent_id,role,report_path,session_id FROM agent_runs WHERE round_id=? AND role='integrator'")
    .get(`${taskId}-round-${round}`) as ReportRun | undefined;
  if (!run?.session_id) throw new Error('Record the Integrator session before verification.');
  assertNoAgentLocks(db, taskId);
  if (!existsSync(run.report_path)) throw new Error(`Waiting for integration report: ${run.report_path}`);
  const context = { taskId, round, resources, contract: contractFor(db, resources, taskId) };
  const candidate = candidateFor(db, context);
  try {
    const report = inspectIntegration(db, context, run, candidate);
    const final = resolve(resources, 'final');
    const manifest = expect('REWORK', 'EVIDENCE_CHANGED', () => {
      collectReports(db, taskId, round, resources);
      mkdirSync(final, { recursive: true });
      return writeEvidenceManifest(db, taskId, round, resolve(final, 'evidence-manifest.json'), resources);
    });
    const integrationReport = resolve(final, 'integration-report.json');
    deterministicFile(integrationReport, report);
    db.exec('BEGIN IMMEDIATE');
    try {
      assertNoAgentLocks(db, taskId);
      if (getTask(db, taskId)!.status === 'INTEGRATING') {
        transitionTaskInTransaction(db, taskId, 'VERIFYING', 'integration report submitted', 'controller');
      }
      transitionTaskInTransaction(db, taskId, 'DONE', 'validated integration and evidence manifest', 'verifier');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return { ...getTask(db, taskId)!, manifest, integration_report: integrationReport };
  } catch (error) {
    if (!(error instanceof VerifyStop)) throw error;
    const { status, reason, errors } = error;
    if (task.status === 'VERIFYING') transitionTask(db, taskId, 'INTEGRATING', 'verification can be corrected', 'verifier');
    appendEvent(db, taskId, 'VERIFY_RESULT', { status, reason, round, candidate_digest: candidate, errors });
    return { status, reason, round, task_status: 'INTEGRATING' as const, candidate_digest: candidate, errors, next_action: nextAction[status] };
  }
}
