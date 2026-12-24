import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../state/events.js';
import { getTask, transitionTask } from '../state/state-machine.js';
import type { AgentRole } from '../domain/types.js';
import { guardTaskWorkspace } from '../workspace/guard.js';
import { handoffInstruction, handoffLaunch } from './handoff.js';
import type { TaskContract } from '../validation/schemas.js';
import { ManualKeplerAdapter, type KeplerAdapter } from '../adapters/kepler.js';

interface Run {
  id: string;
  agent_id: string;
  role: AgentRole;
  report_path: string;
  status: string;
  session_id: string | null;
  lock_owner: 'agent' | 'controller';
}

function runsFor(db: DatabaseSync, roundId: string): Run[] {
  return db.prepare('SELECT id,agent_id,role,report_path,status,session_id,lock_owner FROM agent_runs WHERE round_id=? ORDER BY agent_id')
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

export async function dispatch(db: DatabaseSync, adapter: KeplerAdapter, taskId: string, round: number, roles: AgentRole[], resourcesDir = 'resources', sessionPath = process.cwd(), controllerCommand?: string, instruction?: string, stagedContract?: TaskContract, controllerLocks = false) {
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
      if (stagedContract && instruction) appendEvent(db, taskId, 'HANDOFF_ROUND_INSTRUCTION', { round, instruction });
      db.prepare('UPDATE tasks SET current_round=?,updated_at=? WHERE id=?').run(round, now, taskId);
      const insert = db.prepare('INSERT INTO agent_runs(id,task_id,round_id,agent_id,role,status,report_path,created_at,updated_at,lock_owner) VALUES (?,?,?,?,?,?,?,?,?,?)');
      roles.forEach((role, i) => {
        const agent = `agent-${String(i + 1).padStart(3, '0')}`;
        insert.run(`${roundId}-${agent}`, taskId, roundId, agent, role, 'QUEUED', resolve(reports, `${agent}.json`), now, now,
          controllerLocks ? 'controller' : 'agent');
      });
    });
  }
  if (getTask(db, taskId)?.current_round === round && ['READY', 'REPAIRING'].includes(getTask(db, taskId)!.status)) {
    transitionTask(db, taskId, 'DISPATCHING', 'batch persisted', 'scheduler');
  }
  const context = stagedContract ? { taskId, round, resources: resourcesDir, contract: stagedContract } : undefined;
  const handoff = context ? handoffLaunch(db, context) : undefined;
  const saved = context && db.prepare(`SELECT json_extract(payload,'$.instruction') AS instruction FROM events
    WHERE task_id=? AND event_type='HANDOFF_ROUND_INSTRUCTION' AND json_extract(payload,'$.round')=? ORDER BY id DESC LIMIT 1`).get(taskId, round);
  const stage = handoff?.stage.toLowerCase();
  const recreate = stage && !existsSync(resolve(resourcesDir, 'manual', taskId, `round-${round}`, `kepler-dispatch-${stage}.json`));
  for (const run of runsFor(db, roundId)) {
    if (handoff && !handoff.launchable.includes(run.agent_id)) continue;
    const refreshManualPrompt = adapter instanceof ManualKeplerAdapter &&
      (run.status === 'PREPARED' || (recreate && run.status === 'RUNNING'));
    if (run.status !== 'QUEUED' && !refreshManualPrompt) continue;
    const session = await adapter.startAction({
      taskId, round, agentId: run.agent_id, role: run.role, prompt: context
        ? [instruction ?? saved?.instruction, handoffInstruction(db, context, run)].filter(Boolean).join(' ')
        : instruction ?? 'Execute assigned role.',
      resourcesDir, reportPath: run.report_path, workspace, controllerCommand, manifestStage: stage, lockOwner: run.lock_owner,
    });
    write(db, () => {
      if (session.status !== 'prepared') assertFreshSession(db, taskId, roundId, session.id);
      db.prepare('UPDATE agent_runs SET status=?,session_id=?,updated_at=? WHERE id=? AND status=\'QUEUED\'')
        .run(session.status.toUpperCase(), session.status === 'prepared' ? null : session.id, new Date().toISOString(), run.id);
    });
  }
  const runs = runsFor(db, roundId);
  if ((context ? runs.some(run => run.status === 'RUNNING') : runs.every(run => run.status === 'RUNNING')) && getTask(db, taskId)?.status === 'DISPATCHING') {
    transitionTask(db, taskId, 'EXECUTING', 'batch started', 'scheduler');
  }
  return { round, runs, ...handoff };
}

export function recordKeplerSessions(db: DatabaseSync, taskId: string, round: number, sessions: Record<string, string>, staged?: { resources: string; contract: TaskContract }) {
  if (staged) {
    write(db, () => {
      const task = getTask(db, taskId);
      if (!task || task.current_round !== round || !['DISPATCHING', 'EXECUTING'].includes(task.status)) {
        throw new Error('No current staged batch to confirm.');
      }
      const batch = runsFor(db, `${taskId}-round-${round}`);
      const { launchable } = handoffLaunch(db, { ...staged, taskId, round });
      const entries = Object.entries(sessions);
      if (!entries.length || new Set(Object.values(sessions)).size !== entries.length) throw new Error('Provide distinct session IDs.');
      for (const [agent, session] of entries) {
        const run = batch.find(item => item.agent_id === agent);
        if (!run || !session.trim() || (!run.session_id && (run.status !== 'PREPARED' || !launchable.includes(agent))) ||
            (run.session_id && run.session_id !== session)) throw new Error(`HANDOFF_NOT_READY: Cannot record session for ${agent}.`);
        assertFreshSession(db, taskId, `${taskId}-round-${round}`, session);
        if (batch.some(item => item.agent_id !== agent && item.session_id === session)) {
          throw new Error('Session ID is already assigned to another slot.');
        }
        db.prepare("UPDATE agent_runs SET status='RUNNING',session_id=?,updated_at=? WHERE id=? AND status='PREPARED'")
          .run(session, new Date().toISOString(), run.id);
      }
    });
    if (getTask(db, taskId)?.status === 'DISPATCHING') {
      transitionTask(db, taskId, 'EXECUTING', 'Controller confirmed first staged session', 'controller');
    }
    return runsFor(db, `${taskId}-round-${round}`);
  }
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
