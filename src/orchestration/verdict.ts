import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { validateAgentReport, type AgentReport } from '../validation/schemas.js';
import { appendEvent } from '../state/events.js';

export interface ReportRun {
  id: string;
  agent_id: string;
  role: AgentReport['role'];
  report_path: string;
  session_id: string | null;
}

type Evidence = AgentReport['evidence'][number] & { sha256: string };
type Receipt = { run_id: string; revision: number; digest: string };

function pathsInside(root: string, file: string) {
  const subpath = relative(root, file);
  return subpath !== '' && subpath !== '..' && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath);
}

export function resourceFile(resourcesDir: string, path: string) {
  try {
    const root = resolve(resourcesDir);
    const logical = resolve(root, path);
    if (!pathsInside(root, logical)) throw new Error('Invalid resource path');
    const physical = realpathSync(logical);
    if (!pathsInside(realpathSync(root), physical) || !statSync(physical).isFile()) throw new Error('Invalid resource file');
    return { physical, path: relative(root, logical).split(sep).join('/') };
  } catch {
    throw new Error(`Evidence file is missing or outside Resources: ${path}`);
  }
}

function sha256(contents: string | Buffer) {
  return createHash('sha256').update(contents).digest('hex');
}

function evidenceFor(report: AgentReport, resourcesDir: string): Evidence[] {
  const entries = [
    ...report.evidence,
    ...report.commands.map(command => ({
      type: 'log' as const, path: command.log_path, description: `Command log: ${command.command}`,
    })),
  ];
  return entries.map(item => {
    const file = resourceFile(resourcesDir, item.path);
    return { ...item, path: file.path, sha256: sha256(readFileSync(file.physical)) };
  });
}

function reportStatus(report: AgentReport): AgentReport['status'] {
  if (report.status === 'BLOCKED' || report.next_action === 'BLOCKED') return 'BLOCKED';
  if (report.status === 'FAIL' || report.next_action === 'REPAIR' || report.commands.some(command => command.exit_code !== 0) ||
      report.findings.some(finding => finding.severity === 'high' || finding.severity === 'critical')) return 'FAIL';
  return 'PASS';
}

export function calculateVerdict(reports: AgentReport[], requiredAgents = reports.length) {
  const affected = reports.filter(report => reportStatus(report) !== 'PASS');
  const complete = requiredAgents > 0 && reports.length === requiredAgents &&
    new Set(reports.map(report => report.agent_id)).size === reports.length;
  const status: AgentReport['status'] = !complete || affected.some(report => reportStatus(report) === 'BLOCKED')
    ? 'BLOCKED' : affected.length ? 'FAIL' : 'PASS';
  return {
    status,
    pass: status === 'PASS',
    high_findings: reports.flatMap(report => report.findings).filter(finding => ['critical', 'high'].includes(finding.severity)).length,
    report_count: reports.length,
    affected_agents: affected.map(report => report.agent_id),
  };
}

export function readRunReport(run: ReportRun, taskId: string, round: number, resourcesDir: string) {
  if (!run.session_id) throw new Error(`Agent session is not confirmed: ${run.agent_id}`);
  let input: unknown;
  let raw: Buffer;
  try {
    raw = readFileSync(resourceFile(resourcesDir, run.report_path).physical);
    input = JSON.parse(raw.toString('utf8'));
  }
  catch { throw new Error(`Missing or invalid report: ${run.report_path}`); }
  const report = validateAgentReport(input, { taskId, round, agentId: run.agent_id, resourcesDir });
  if (report.role !== run.role) throw new Error(`Report role does not match the run: ${run.agent_id}`);
  if (['ba', 'planner', 'tester', 'reviewer'].includes(run.role) && report.changed_files.length) {
    throw new Error(`Read-only role reported changed files: ${run.agent_id}`);
  }
  if (new Set(report.findings.map(finding => finding.id)).size !== report.findings.length) {
    throw new Error(`Duplicate finding ID in report: ${run.agent_id}`);
  }
  const evidence = evidenceFor(report, resourcesDir);
  const revision = report.revision ?? 1;
  const digest = sha256(JSON.stringify({ report, evidence }));
  return { report, evidence, revision, digest, reportSha: sha256(raw) };
}

export function collectReports(db: DatabaseSync, taskId: string, round: number, resourcesDir = 'resources', check?: () => void): AgentReport[] {
  const roundId = `${taskId}-round-${round}`;
  db.exec('BEGIN IMMEDIATE');
  try {
    check?.();
    const runs = db.prepare(`SELECT id,agent_id,role,report_path,session_id FROM agent_runs
      WHERE task_id=? AND round_id=? ORDER BY agent_id`).all(taskId, roundId) as unknown as ReportRun[];
    if (!runs.length) throw new Error('No agent runs found');

    // Keep accepted revisions in the event stream; no schema migration for pre-existing databases.
    const accepted = new Map<string, Receipt>();
    for (const row of db.prepare(`SELECT payload FROM events
      WHERE task_id=? AND event_type='REPORT_ACCEPTED' AND json_extract(payload, '$.round')=? ORDER BY id`).all(taskId, round)) {
      const receipt = JSON.parse(String(row.payload)) as Receipt;
      accepted.set(receipt.run_id, receipt);
    }

    const entries = runs.map(run => {
      const { report, evidence, revision, digest } = readRunReport(run, taskId, round, resourcesDir);
      const previous = accepted.get(run.id);
      if (previous && digest !== previous.digest && revision <= previous.revision) {
        throw new Error(`Changed report or evidence requires a higher revision: ${run.agent_id}`);
      }
      return { run, report, evidence, revision, digest, changed: previous?.digest !== digest };
    });

    const reports = entries.map(entry => entry.report);
    if (entries.some(entry => entry.changed)) {
      const now = new Date().toISOString();
      const updateRun = db.prepare('UPDATE agent_runs SET status=?,updated_at=? WHERE id=?');
      const deleteFindings = db.prepare('DELETE FROM findings WHERE task_id=? AND round_id=? AND run_id=?');
      const insertFinding = db.prepare(
        'INSERT INTO findings(id,task_id,round_id,run_id,severity,category,file,line,message,status) VALUES (?,?,?,?,?,?,?,?,?,?)');
      const insertEvidence = db.prepare(
        'INSERT INTO evidence(task_id,round_id,type,path,sha256,description,timestamp) VALUES (?,?,?,?,?,?,?)');
      for (const { run, report, revision, digest, changed } of entries) {
        if (!changed) continue;
        updateRun.run(reportStatus(report), now, run.id);
        deleteFindings.run(taskId, roundId, run.id);
        for (const finding of report.findings) {
          insertFinding.run(JSON.stringify([run.id, finding.id]), taskId, roundId, run.id, finding.severity,
            finding.category, finding.file, finding.line, finding.message, 'OPEN');
        }
        appendEvent(db, taskId, 'REPORT_ACCEPTED', { round, run_id: run.id, revision, digest });
      }
      db.prepare("DELETE FROM evidence WHERE task_id=? AND round_id=? AND description NOT LIKE 'Visual QA %'").run(taskId, roundId);
      const unique = new Map<string, Evidence>();
      for (const entry of entries) for (const item of entry.evidence) unique.set(JSON.stringify(item), item);
      for (const item of unique.values()) {
        insertEvidence.run(taskId, roundId, item.type, item.path, item.sha256, item.description, now);
      }
      const verdict = calculateVerdict(reports, runs.length);
      db.prepare('UPDATE rounds SET status=?,finished_at=? WHERE id=? AND task_id=?').run(verdict.status, now, roundId, taskId);
      appendEvent(db, taskId, 'REPORTS_COLLECTED', { round, count: reports.length, verdict: verdict.status });
    }
    db.exec('COMMIT');
    return reports;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function writeEvidenceManifest(
  db: DatabaseSync, taskId: string, round: number,
  manifestPath = resolve('resources', 'final', 'evidence-manifest.json'),
  resourcesDir = resolve(dirname(manifestPath), '..'),
) {
  const rows = db.prepare(`SELECT type,path,description,sha256,timestamp FROM evidence
    WHERE task_id=? AND round_id=? ORDER BY path,type,description`)
    .all(taskId, `${taskId}-round-${round}`) as unknown as (Evidence & { timestamp: string })[];
  if (!rows.length) throw new Error('No accepted evidence for this round.');
  const evidence = rows.map(({ timestamp: _, ...item }) => {
    const file = resourceFile(resourcesDir, item.path);
    if (sha256(readFileSync(file.physical)) !== item.sha256) throw new Error(`Evidence has changed: ${item.path}`);
    return item;
  });
  const result = JSON.stringify({ task_id: taskId, round, evidence, created_at: rows[0].timestamp }, null, 2) + '\n';
  const destination = resolve(manifestPath);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  mkdirSync(dirname(destination), { recursive: true });
  try {
    writeFileSync(temporary, result, { flag: 'wx' });
    renameSync(temporary, destination);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* The temporary file might not have been created. */ }
    throw error;
  }
  return manifestPath;
}

