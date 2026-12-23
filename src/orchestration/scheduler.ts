import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getTask, transitionTask } from '../state/state-machine.js';
import type { AgentRole } from '../domain/types.js';
import { guardTaskWorkspace } from '../workspace/guard.js';
import type { KeplerAdapter } from '../adapters/kepler.js';

interface Run {
  id: string;
  agent_id: string;
  role: AgentRole;
  report_path: string;
  status: string;
  session_id: string | null;
}

function runsFor(db: DatabaseSync, roundId: string): Run[] {
  return db.prepare('SELECT id,agent_id,role,report_path,status,session_id FROM agent_runs WHERE round_id=? ORDER BY agent_id')
    .all(roundId) as unknown as Run[];
}

function assertFreshSession(db: DatabaseSync, taskId: string, roundId: string, sessionId: string) {
  const otherRound = db.prepare(`
    SELECT r.number FROM agent_runs a JOIN rounds r ON r.id=a.round_id
    WHERE a.task_id=? AND a.round_id<>? AND a.session_id=? LIMIT 1
  `).get(taskId, roundId, sessionId);
  if (otherRound) throw new Error(`Kepler session ${sessionId} belongs to round ${otherRound.number}. Start a fresh session for this round.`);
}

function write(db: DatabaseSync, action: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    action();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function dispatch(db: DatabaseSync, adapter: KeplerAdapter, taskId: string, round: number, roles: AgentRole[], resourcesDir = 'resources', sessionPath = process.cwd(), controllerCommand?: string, instruction?: string) {
  const task = getTask(db, taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (!Number.isSafeInteger(round) || round < 1) throw new Error('Round must be a positive integer.');
  const workspace = guardTaskWorkspace(db, taskId, sessionPath);
  const roundId = `${taskId}-round-${round}`;
  const integration = roles.length === 1 && roles[0] === 'integrator';
  if (!runsFor(db, roundId).length) {
    if (integration ? task.status !== 'INTEGRATING' : !['READY', 'REPAIRING'].includes(task.status)) {
      throw new Error(`Task is not dispatchable: ${task.status}`);
    }
    if (round !== task.current_round + 1) throw new Error('Can only prepare the next round.');
    const minAgents = task.status === 'REPAIRING' || integration ? 1 : 3;
    if (roles.length < minAgents || roles.length > 6) throw new Error(`Dispatch requires ${minAgents}–6 agents.`);
    const reports = resolve(resourcesDir, 'reports', `round-${String(round).padStart(3, '0')}`);
    mkdirSync(reports, { recursive: true });
    const now = new Date().toISOString();
    write(db, () => {
      db.prepare('INSERT INTO rounds(id,task_id,number,status,created_at) VALUES (?,?,?,?,?)').run(roundId, taskId, round, 'DISPATCHING', now);
      db.prepare('UPDATE tasks SET current_round=?,updated_at=? WHERE id=?').run(round, now, taskId);
      const insert = db.prepare('INSERT INTO agent_runs(id,task_id,round_id,agent_id,role,status,report_path,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)');
      roles.forEach((role, i) => {
        const agent = `agent-${String(i + 1).padStart(3, '0')}`;
        insert.run(`${roundId}-${agent}`, taskId, roundId, agent, role, 'QUEUED', resolve(reports, `${agent}.json`), now, now);
      });
    });
  }
  if (getTask(db, taskId)?.current_round === round && ['READY', 'REPAIRING'].includes(getTask(db, taskId)!.status)) {
    transitionTask(db, taskId, 'DISPATCHING', 'batch persisted', 'scheduler');
  }
  for (const run of runsFor(db, roundId)) {
    if (run.status !== 'QUEUED') continue;
    const session = await adapter.startAction({
      taskId, round, agentId: run.agent_id, role: run.role, prompt: instruction ?? 'Execute assigned role.',
      resourcesDir, reportPath: run.report_path, workspace, controllerCommand,
    });
    write(db, () => {
      if (session.status !== 'prepared') assertFreshSession(db, taskId, roundId, session.id);
      db.prepare('UPDATE agent_runs SET status=?,session_id=?,updated_at=? WHERE id=? AND status=\'QUEUED\'')
        .run(session.status.toUpperCase(), session.status === 'prepared' ? null : session.id, new Date().toISOString(), run.id);
    });
  }
  const runs = runsFor(db, roundId);
  if (runs.every(run => run.status === 'RUNNING') && getTask(db, taskId)?.status === 'DISPATCHING') {
    transitionTask(db, taskId, 'EXECUTING', 'batch started', 'scheduler');
  }
  return { round, runs };
}

export function recordKeplerSessions(db: DatabaseSync, taskId: string, round: number, sessions: Record<string, string>) {
  const task = getTask(db, taskId);
  const runs = runsFor(db, `${taskId}-round-${round}`);
  if (!task || task.current_round !== round || !runs.length) throw new Error('No current batch to confirm.');
  if (Object.keys(sessions).length !== runs.length || new Set(Object.values(sessions)).size !== runs.length ||
      runs.some(run => !sessions[run.agent_id]?.trim() ||
        (run.status !== 'PREPARED' && run.session_id !== sessions[run.agent_id]))) {
    throw new Error('Provide one distinct real Kepler session ID per prepared agent.');
  }
  if (task.status === 'DISPATCHING' || task.status === 'INTEGRATING') {
    write(db, () => {
      for (const sessionId of Object.values(sessions)) assertFreshSession(db, taskId, `${taskId}-round-${round}`, sessionId);
      for (const run of runs) {
        db.prepare("UPDATE agent_runs SET status='RUNNING',session_id=?,updated_at=? WHERE id=? AND status='PREPARED'")
          .run(sessions[run.agent_id], new Date().toISOString(), run.id);
      }
    });
    if (task.status === 'DISPATCHING') transitionTask(db, taskId, 'EXECUTING', 'Controller confirmed Kepler sessions', 'controller');
  }
  return runsFor(db, `${taskId}-round-${round}`);
}
