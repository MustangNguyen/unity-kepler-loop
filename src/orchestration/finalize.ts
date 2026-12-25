import { assertIntegrationBindings, mappedReviewSummary } from './handoff.js';
import { effectiveTargetPaths } from '../resources/asset-source.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getTask, transitionTask } from '../state/state-machine.js';
import { appendEvent } from '../state/events.js';
import { digestFile, workspaceFingerprint } from '../workspace/evidence.js';
import { referenceFrames, figmaResourceManifestSchema, taskContractSchema, type TaskContract } from '../validation/schemas.js';
import { calculateVerdict, collectReports, writeEvidenceManifest } from './verdict.js';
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

export function verifyIntegration(db: DatabaseSync, taskId: string, resources: string) {
  const task = getTask(db, taskId)!;
  if (task.status === 'DONE' || task.status === 'FAILED') return task;
  if (task.status !== 'INTEGRATING' && task.status !== 'VERIFYING') throw new Error('Start integration before verification.');
  const run = db.prepare("SELECT agent_id, report_path, session_id FROM agent_runs WHERE round_id=? AND role='integrator'")
    .get(`${taskId}-round-${task.current_round}`);
  if (typeof run?.report_path !== 'string' || typeof run.agent_id !== 'string' || !run.session_id) {
    throw new Error('Record the Integrator session before verification.');
  }
  assertNoAgentLocks(db, taskId);
  if (!existsSync(run.report_path)) throw new Error(`Waiting for integration report: ${run.report_path}`);
  const contract = contractFor(db, resources, taskId);
  const mapped = assertIntegrationBindings(db, { taskId, round: task.current_round, resources, contract }, true);
  if (task.status === 'INTEGRATING') transitionTask(db, taskId, 'VERIFYING', 'integration report submitted', 'controller');
  try {
    const reports = collectReports(db, taskId, task.current_round, resources);
    const report = reports[0];
    if (reports.length !== 1 || report.role !== 'integrator' || !calculateVerdict(reports).pass) {
      throw new Error('Integrator did not pass final validation.');
    }
    const visualQa = visualQaGate(resolve(resources, '..', '..', '..'), taskId, resources, task.current_round - 1);
    if (visualQa.status !== 'PASS') throw new Error(`Visual QA gate ${visualQa.status}: ${JSON.stringify(visualQa)}`);
    const provenance = validateAssetProvenance(resolve(resources, '..', '..', '..', 'state', 'projects', projectIdFor(task.workspace?.path ?? contract.repository.path)), task.workspace?.path ?? contract.repository.path, taskId);
    if (!provenance.valid) throw new Error(`Asset provenance validation failed: ${provenance.failures.join('; ')}`);
    const targets = effectiveTargetPaths(resources, contract);
    const snapshotPath = resolve(resources, 'evidence', `round-${String(task.current_round).padStart(3, '0')}`, `${run.agent_id}.workspace.json`);
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    if (!task.workspace || snapshot.workspace?.path !== task.workspace.path || snapshot.workspace?.branch !== task.workspace.branch ||
        snapshot.fingerprint !== workspaceFingerprint(task.workspace, targets)) {
      throw new Error('Checkout changed after integration evidence was captured.');
    }
    if (snapshot.report_sha256 !== digestFile(run.report_path)) throw new Error('Integration report changed after the Integrator released its lock.');
    for (const file of report.changed_files) {
      if (!safeRepoPath(file) || !targets.some(target => {
        if (!safeRepoPath(target)) return false;
        const path = posix.normalize(target).replace(/\/$/, '');
        const changed = posix.normalize(file);
        return path === '.' || changed === path || changed.startsWith(path + '/');
      })) throw new Error(`Integrator reported a file outside scope: ${file}`);
    }
    const paths = new Set(report.evidence.map(item => relative(resources, resolve(resources, item.path))));
    const registered = (path: string) => paths.has(relative(resources, resolve(resources, path)));
    for (const criterion of contract.acceptance_criteria.filter(item => item.required)) {
      const checks = report.acceptance_results?.filter(item => item.id === criterion.id);
      if (checks?.length !== 1 || checks[0].status !== 'PASS' || !registered(checks[0].evidence_path)) {
        throw new Error(`Missing passing evidence for acceptance criterion ${criterion.id}.`);
      }
    }
    for (const required of contract.validation_commands) {
      if (mapped?.runtime && required.name === 'runtime-binding-capture') continue;
      const checks = report.commands.filter(item => item.command === required.command);
      if (!checks.length || checks.some(item => item.exit_code !== 0 || item.duration_ms > required.timeout_seconds * 1000)) {
        throw new Error(`Validation was missing or failed: ${required.name}.`);
      }
    }
    for (const requirement of contract.required_evidence) {
      const proofs = report.evidence_requirements?.filter(item => item.requirement === requirement);
      if (proofs?.length !== 1 || !registered(proofs[0].path)) throw new Error(`Missing required evidence: ${requirement}.`);
    }
    const final = resolve(resources, 'final');
    mkdirSync(final, { recursive: true });
    const manifest = writeEvidenceManifest(db, taskId, task.current_round, resolve(final, 'evidence-manifest.json'), resources);
    const integrationReport = resolve(final, 'integration-report.json');
    deterministicFile(integrationReport, report);
    const done = transitionTask(db, taskId, 'DONE', 'validated integration and evidence manifest', 'verifier');
    return { ...done, manifest, integration_report: integrationReport };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return transitionTask(db, taskId, 'FAILED', reason, 'verifier');
  }
}
