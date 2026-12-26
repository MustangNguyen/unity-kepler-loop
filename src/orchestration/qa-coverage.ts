import type { DatabaseSync } from 'node:sqlite';
import type { AgentRole } from '../domain/types.js';
import { handoffRelease } from './handoff.js';
import { calculateVerdict, readRunReport, type ReportRun } from './verdict.js';

export interface QaGap { role: 'tester' | 'reviewer'; reason: 'MISSING' | 'FAIL' | 'BLOCKED' | 'REPORT_CHANGED' | 'CANDIDATE_CHANGED' }

/** List the QA roles whose latest accepted report does not pass this exact candidate. */
export function qaGaps(db: DatabaseSync, taskId: string, resources: string, candidate: string): QaGap[] {
  return (['tester', 'reviewer'] as const).flatMap((role): QaGap[] => {
    const row = db.prepare(`SELECT a.id,a.agent_id,a.role,a.report_path,a.session_id,r.number AS round,json_extract(e.payload,'$.digest') AS digest
      FROM events e JOIN agent_runs a ON a.id=json_extract(e.payload,'$.run_id') JOIN rounds r ON r.id=a.round_id
      WHERE e.task_id=? AND e.event_type='REPORT_ACCEPTED' AND a.role=? ORDER BY e.id DESC LIMIT 1`).get(taskId, role) as
      (ReportRun & { round: number; digest: string }) | undefined;
    if (!row) return [{ role, reason: 'MISSING' }];
    let entry: ReturnType<typeof readRunReport>;
    try { entry = readRunReport(row, taskId, row.round, resources); }
    catch { return [{ role, reason: 'REPORT_CHANGED' }]; }
    if (entry.digest !== row.digest) return [{ role, reason: 'REPORT_CHANGED' }];
    const { status } = calculateVerdict([entry.report]);
    if (status !== 'PASS') return [{ role, reason: status }];
    if (handoffRelease(db, taskId, row.round, row.agent_id)?.candidate_digest !== candidate) return [{ role, reason: 'CANDIDATE_CHANGED' }];
    return [];
  });
}

export const describeGaps = (gaps: QaGap[]) => gaps.map(gap => `${gap.role} (${gap.reason})`).join(', ');

export function assertQaCoverage(db: DatabaseSync, c: { taskId: string; round: number; resources: string }, candidate: string) {
  const gaps = qaGaps(db, c.taskId, c.resources, candidate);
  if (gaps.length) {
    throw new Error(`QA_COVERAGE_MISSING: the current candidate has no passing QA from ${describeGaps(gaps)}. Restore the reviewed content, or run repair ${c.taskId} --round ${c.round}.`);
  }
}

/** A code change invalidates both QA roles, so an Implementer never runs without them. */
export function completeRoster(roles: Iterable<AgentRole>): AgentRole[] {
  const roster = new Set(roles);
  if (roster.has('planner')) roster.add('implementer');
  if (roster.has('implementer')) roster.add('tester').add('reviewer');
  return (['planner', 'implementer', 'tester', 'reviewer'] as const).filter(role => roster.has(role));
}
