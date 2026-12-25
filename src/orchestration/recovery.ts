import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { KeplerAdapter, KeplerSession } from '../adapters/kepler.js';
import type { TaskState } from '../domain/types.js';
import { appendEvent } from '../state/events.js';

const staleAfterMs = 30 * 60 * 1000;
const maxRetries = 2;

interface RecoveryTaskRow {
  id: string;
  status: TaskState;
  current_round: number;
}

interface RecoveryRunRow {
  id: string;
  agent_id: string;
  role: string;
  status: string;
  session_id: string | null;
  lock_owner: 'agent' | 'controller';
  report_path: string | null;
  retry_count: number;
  updated_at: string;
}

export interface RecoveryRun extends RecoveryRunRow {
  report_present: boolean;
  stale: boolean;
  next_action: 'collect_reports' | 'reconcile_session' | 'reconcile_dispatch';
}

export interface RecoveryTask extends RecoveryTaskRow {
  active_locks: { round: number; agent_id: string; mode: string }[];
  collectable: boolean;
  runs: RecoveryRun[];
}

function filePresent(path: string | null) {
  return path !== null && statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function readPlan(db: DatabaseSync, taskId?: string): RecoveryTask[] {
  const tasks = db.prepare(`
    SELECT id, status, current_round FROM tasks
    WHERE status NOT IN ('DONE','FAILED','CANCELLED') AND (? IS NULL OR id = ?) ORDER BY id
  `).all(taskId ?? null, taskId ?? null) as unknown as RecoveryTaskRow[];
  const now = Date.now();
  return tasks.map(task => {
    const active_locks = db.prepare('SELECT round, agent_id, mode FROM workspace_locks WHERE task_id=? ORDER BY round, agent_id')
      .all(task.id) as unknown as RecoveryTask['active_locks'];
    const rows = db.prepare(`
      SELECT a.id, a.agent_id, a.role, a.status, a.session_id, a.lock_owner, a.report_path, a.retry_count, a.updated_at
      FROM agent_runs a JOIN rounds r ON r.id=a.round_id
      WHERE a.task_id=? AND r.number=? ORDER BY a.agent_id
    `).all(task.id, task.current_round) as unknown as RecoveryRunRow[];
    const runs = rows.map((run): RecoveryRun => {
      const report_present = filePresent(run.report_path);
      return {
        ...run,
        report_present,
        stale: !report_present && (run.status === 'STALE'
          || (run.status === 'RUNNING' && now - Date.parse(run.updated_at) >= staleAfterMs)),
        next_action: !run.session_id ? 'reconcile_dispatch'
          : report_present && !active_locks.some(lock => lock.round === task.current_round && lock.agent_id === run.agent_id)
            ? 'collect_reports' : 'reconcile_session',
      };
    });
    const collectable = ['DISPATCHING', 'EXECUTING', 'COLLECTING', 'REVIEWING', 'INTEGRATING', 'VERIFYING'].includes(task.status)
      && active_locks.length === 0 && runs.length > 0 && runs.every(run => run.session_id !== null && run.report_present);
    return { ...task, active_locks, collectable, runs };
  });
}

/** Reopening controller state never implies a live session stopped. Preserve IDs and leases. */
export function recover(db: DatabaseSync, taskId?: string): RecoveryTask[] {
  db.exec('BEGIN IMMEDIATE');
  try {
    const plan = readPlan(db, taskId);
    for (const { id, ...task } of plan) {
      const previous = db.prepare(`
        SELECT payload FROM events WHERE task_id=? AND event_type='RECOVERED' ORDER BY id DESC LIMIT 1
      `).get(id);
      if (previous?.payload !== JSON.stringify(task)) appendEvent(db, id, 'RECOVERED', { ...task });
    }
    db.exec('COMMIT');
    return plan;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function updateObservedRun(db: DatabaseSync, run: RecoveryRun, countRetry: boolean) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db.prepare(`
      UPDATE agent_runs SET retry_count=retry_count+?,updated_at=?
      WHERE id=? AND session_id=? AND status IN ('RUNNING','STALE') AND retry_count=? AND updated_at=?
        AND EXISTS (
          SELECT 1 FROM tasks t JOIN rounds r ON r.task_id=t.id AND r.number=t.current_round
          WHERE t.id=agent_runs.task_id AND r.id=agent_runs.round_id
            AND t.status IN ('DISPATCHING','EXECUTING','COLLECTING','INTEGRATING')
        )
    `).run(countRetry ? 1 : 0, new Date().toISOString(), run.id, run.session_id, run.retry_count, run.updated_at);
    db.exec('COMMIT');
    return result.changes === 1;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Only use a confirmed adapter that can observe and control the recorded native session ID. */
export async function recoverWithAdapter(
  db: DatabaseSync,
  taskId: string,
  adapter: Pick<KeplerAdapter, 'getSession' | 'resumeSession' | 'restartSession'>,
  options: { resumeStopped?: boolean; restartFailed?: boolean } = {},
) {
  const observations: { run_id: string; status: KeplerSession['status'] | 'unknown'; action?: 'resume' | 'restart'; error?: string }[] = [];
  for (const task of readPlan(db, taskId)) {
    if (!['DISPATCHING', 'EXECUTING', 'COLLECTING', 'INTEGRATING'].includes(task.status)) continue;
    for (const run of task.runs) {
      const id = run.session_id;
      if (!id || run.report_present || !['RUNNING', 'STALE'].includes(run.status)) continue;
      let status: KeplerSession['status'] | 'unknown' = 'unknown';
      try {
        const session = await adapter.getSession(id);
        if (session.id !== id) throw new Error('Adapter returned a different session ID.');
        status = session.status;
        const action = status === 'stopped' && options.resumeStopped !== false ? 'resume'
          : status === 'failed' && options.restartFailed && run.retry_count < maxRetries ? 'restart' : undefined;
        if (action && !filePresent(run.report_path) && updateObservedRun(db, run, action === 'restart')) {
          if (action === 'resume') await adapter.resumeSession(id);
          else await adapter.restartSession(id);
          observations.push({ run_id: run.id, status, action });
        } else {
          observations.push({ run_id: run.id, status });
        }
      } catch (error) {
        observations.push({ run_id: run.id, status, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return { tasks: recover(db, taskId), observations };
}
