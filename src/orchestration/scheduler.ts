import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../state/events.js';
import { getTask, transitionTaskInTransaction } from '../state/state-machine.js';
import type { AgentRole } from '../domain/types.js';
import { guardTaskWorkspace } from '../workspace/guard.js';
import { bindingDispatch, recordBindingDispatch, assertHandoffSlot, handoffInstruction, handoffLaunch, isStagedWorkflow } from './handoff.js';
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

function assertFreshSession(db: DatabaseSync, taskId: string, roundId: string, agentId: string, sessionId: string) {
  const otherRound = db.prepare(`
    SELECT r.number FROM agent_runs a JOIN rounds r ON r.id=a.round_id
    WHERE a.task_id=? AND a.round_id<>? AND a.session_id=? LIMIT 1
  `).get(taskId, roundId, sessionId);
  const closed = db.prepare(`SELECT 1 FROM events WHERE task_id=? AND event_type='HANDOFF_WRITER_CLOSED'
    AND json_extract(payload,'$.session_id')=? LIMIT 1`).get(taskId, sessionId);
  if (closed) throw new Error(`Session for ${agentId} belongs to a closed binding assignment.`);
  if (otherRound) throw new Error(`Kepler session for ${agentId} belongs to round ${otherRound.number}. Start a fresh session for this round.`);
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

export async function dispatch(db: DatabaseSync, adapter: KeplerAdapter, taskId: string, round: number, roles: AgentRole[], resourcesDir = 'resources', sessionPath = process.cwd(), controllerCommand?: string, instruction?: string, contract?: TaskContract, controllerLocks = false) {
  if (!Number.isSafeInteger(round) || round < 1) throw new Error('Round must be a positive integer.');
  const workspace = guardTaskWorkspace(db, taskId, sessionPath);
  const roundId = `${taskId}-round-${round}`;
  const integration = roles.length === 1 && roles[0] === 'integrator';
  const context = { taskId, round, resources: resourcesDir, contract };
  const staged = contract && isStagedWorkflow(db, taskId, round) && !integration;
  let manifest: string | undefined;
  const prepare = () => {
    const task = getTask(db, taskId)!;
    if (runsFor(db, roundId).length) {
      if (task.current_round === round && ['READY', 'REPAIRING'].includes(task.status)) {
        transitionTaskInTransaction(db, taskId, 'DISPATCHING', 'recovered persisted batch', 'scheduler');
      } else if (task.current_round !== round || !['DISPATCHING', 'EXECUTING', 'INTEGRATING'].includes(task.status)) {
        throw new Error('Use the current active round to prepare slots.');
      }
      return;
    }
    if (integration ? task.status !== 'INTEGRATING' : !['READY', 'REPAIRING'].includes(task.status)) {
      throw new Error(`Task is not dispatchable: ${task.status}`);
    }
    if (round !== task.current_round + 1) throw new Error('Can only prepare the next round.');
    const minAgents = task.status === 'REPAIRING' || integration ? 1 : 3;
    if (roles.length < minAgents || roles.length > 6) throw new Error(`Dispatch requires ${minAgents}–6 agents.`);
    const reports = resolve(resourcesDir, 'reports', `round-${String(round).padStart(3, '0')}`);
    mkdirSync(reports, { recursive: true });
    const now = new Date().toISOString();
    db.prepare('INSERT INTO rounds(id,task_id,number,status,created_at) VALUES (?,?,?,?,?)').run(roundId, taskId, round, 'DISPATCHING', now);
    if (instruction) appendEvent(db, taskId, 'HANDOFF_ROUND_INSTRUCTION', { round, instruction });
    db.prepare('UPDATE tasks SET current_round=?,updated_at=? WHERE id=?').run(round, now, taskId);
    const insert = db.prepare('INSERT INTO agent_runs(id,task_id,round_id,agent_id,role,status,report_path,created_at,updated_at,lock_owner) VALUES (?,?,?,?,?,?,?,?,?,?)');
    roles.forEach((role, i) => {
      const agent = `agent-${String(i + 1).padStart(3, '0')}`;
      insert.run(`${roundId}-${agent}`, taskId, roundId, agent, role, 'QUEUED', resolve(reports, `${agent}.json`), now, now,
        controllerLocks ? 'controller' : 'agent');
    });
    if (!integration) transitionTaskInTransaction(db, taskId, 'DISPATCHING', 'batch persisted', 'scheduler');
  };
  const actions = () => {
    const handoff = handoffLaunch(db, context);
    const saved = db.prepare(`SELECT json_extract(payload,'$.instruction') AS instruction FROM events
      WHERE task_id=? AND event_type='HANDOFF_ROUND_INSTRUCTION' AND json_extract(payload,'$.round')=? ORDER BY id DESC LIMIT 1`).get(taskId, round);
    return runsFor(db, roundId).filter(run => handoff.launchable.includes(run.agent_id)).map(run => ({
      taskId, round, agentId: run.agent_id, role: run.role,
      generation: Number(db.prepare(`SELECT count(*) AS count FROM events WHERE task_id=? AND event_type='HANDOFF_WRITER_CLOSED'
        AND json_extract(payload,'$.round')=? AND json_extract(payload,'$.agent_id')=?`).get(taskId, round, run.agent_id)?.count ?? 0),
      prompt: staged
        ? [instruction ?? saved?.instruction, handoffInstruction(db, { ...context, contract }, run)].filter(Boolean).join(' ')
        : String(instruction ?? saved?.instruction ?? 'Execute assigned role.'),
      resourcesDir, reportPath: run.report_path, workspace, controllerCommand,
      handoff: staged ? bindingDispatch(db, { ...context, contract }, run.role) : undefined,
      manifestStage: staged ? handoff.stage.toLowerCase() : undefined, lockOwner: run.lock_owner, status: run.status,
    }));
  };
  if (adapter instanceof ManualKeplerAdapter) {
    write(db, () => {
      prepare();
      const pending = actions();
      adapter.prepareActions(pending);
      for (const action of pending) {
        if (action.handoff) recordBindingDispatch(db, context, action.agentId, action.handoff);
        db.prepare("UPDATE agent_runs SET status='PREPARED',updated_at=? WHERE round_id=? AND agent_id=? AND status='QUEUED'")
          .run(new Date().toISOString(), roundId, action.agentId);
      }
      if (pending.length) {
        const stage = pending[0].manifestStage;
        manifest = resolve(resourcesDir, 'manual', taskId, `round-${round}`, stage ? `kepler-dispatch-${stage}.json` : 'kepler-dispatch.json');
      }
    });
  } else {
    write(db, prepare);
    for (const action of actions().filter(action => action.status === 'QUEUED')) {
      const session = await adapter.startAction(action);
      write(db, () => {
        assertFreshSession(db, taskId, roundId, action.agentId, session.id);
        if (action.handoff) recordBindingDispatch(db, context, action.agentId, action.handoff);
        db.prepare("UPDATE agent_runs SET status='RUNNING',session_id=?,updated_at=? WHERE round_id=? AND agent_id=? AND status='QUEUED'")
          .run(session.id, new Date().toISOString(), roundId, action.agentId);
        if (getTask(db, taskId)?.status === 'DISPATCHING') {
          transitionTaskInTransaction(db, taskId, 'EXECUTING', 'scheduler started first session', 'scheduler');
        }
      });
    }
  }
  return { round, runs: runsFor(db, roundId), ...handoffLaunch(db, context), manifest };
}

export function recordKeplerSessions(db: DatabaseSync, taskId: string, round: number, sessions: Record<string, string>,
  resources: string, loadContract: () => TaskContract) {
  const roundId = `${taskId}-round-${round}`;
  const entries = Object.entries(sessions);
  if (!entries.length) throw new Error('Provide a native session ID for at least one slot.');
  let confirmed: Run[] = [];
  write(db, () => {
    const task = getTask(db, taskId);
    if (!task || task.current_round !== round || !['DISPATCHING', 'EXECUTING', 'INTEGRATING'].includes(task.status)) {
      throw new Error(`Cannot record slots ${entries.map(([agent]) => agent).join(', ')} outside the current active round.`);
    }
    const batch = runsFor(db, roundId);
    const assigned = new Map(batch.filter(run => run.session_id).map(run => [run.session_id!, run.agent_id]));
    const additions: { run: Run; session: string }[] = [];
    let contract: TaskContract | undefined;
    for (const [agent, session] of entries) {
      const run = batch.find(item => item.agent_id === agent);
      if (!run || typeof session !== 'string' || !session.trim()) throw new Error(`Unknown slot or empty session ID: ${agent}.`);
      if (run.session_id && run.session_id !== session) throw new Error(`A different session is already recorded for ${agent}.`);
      const owner = assigned.get(session);
      if (owner && owner !== agent) throw new Error(`Session ID for ${agent} is already assigned to ${owner}.`);
      assigned.set(session, agent);
      if (run.session_id === session) continue;
      contract ??= loadContract();
      assertHandoffSlot(db, { taskId, round, resources, contract }, agent, false);
      if (run.status !== 'PREPARED') throw new Error(`Slot ${agent} has not been prepared.`);
      assertFreshSession(db, taskId, roundId, agent, session);
      additions.push({ run, session });
    }
    const now = new Date().toISOString();
    for (const { run, session } of additions) {
      db.prepare("UPDATE agent_runs SET status='RUNNING',session_id=?,updated_at=? WHERE id=?")
        .run(session, now, run.id);
    }
    if (task.status === 'DISPATCHING') {
      transitionTaskInTransaction(db, taskId, 'EXECUTING', 'Controller confirmed first session', 'controller');
    }
    confirmed = runsFor(db, roundId);
  });
  return confirmed;
}
