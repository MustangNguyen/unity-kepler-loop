import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from './events.js';
import { TERMINAL_STATES, type TaskState } from '../domain/types.js';
import type { Workspace } from '../workspace/discovery.js';

export interface TaskRecord {
  id: string; title: string; status: TaskState; current_round: number;
  created_at: string; updated_at: string;
  workspace?: Workspace;
  reason?: string;
}

const transitions: Record<TaskState, readonly TaskState[]> = {
  CREATED: ['INTAKE'], INTAKE: ['BA_ANALYZING', 'BA_CLARIFICATION'],
  BA_CLARIFICATION: ['NEEDS_CLARIFICATION', 'REQUIREMENTS_READY'],
  NEEDS_CLARIFICATION: ['BA_CLARIFICATION'], REQUIREMENTS_READY: ['RESOURCE_RESOLUTION', 'READY'],
  RESOURCE_RESOLUTION: ['RESOURCE_READY', 'RESOURCE_BLOCKED', 'AMBIGUOUS'],
  RESOURCE_READY: ['READY'], RESOURCE_BLOCKED: ['RESOURCE_RESOLUTION', 'BA_ANALYZING'], AMBIGUOUS: ['RESOURCE_RESOLUTION', 'BA_ANALYZING'],
  BA_ANALYZING: ['BLOCKED', 'READY', 'REQUIREMENTS_READY', 'RESOURCE_BLOCKED', 'AMBIGUOUS'],
  BLOCKED: ['BA_ANALYZING', 'REPAIRING'], READY: ['DISPATCHING'], DISPATCHING: ['EXECUTING'],
  EXECUTING: ['COLLECTING', 'REPAIRING'], COLLECTING: ['REVIEWING'], REVIEWING: ['REPAIRING', 'INTEGRATING', 'BLOCKED', 'FAILED'],
  REPAIRING: ['DISPATCHING'], INTEGRATING: ['VERIFYING', 'REPAIRING'], VERIFYING: ['DONE', 'FAILED', 'INTEGRATING'],
  DONE: [], FAILED: [], CANCELLED: [], DISPATCHED: ['EXECUTING'],
};

function rowToTask(row: unknown): TaskRecord {
  return row as TaskRecord;
}

export function createTask(db: DatabaseSync, input: { id: string; title: string; policyVersion?: number }): TaskRecord {
  if (!input.id || !input.title) throw new Error('Task id and title are required');
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    const result = db.prepare(`INSERT OR IGNORE INTO tasks
      (id,title,status,current_round,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
      .run(input.id, input.title, 'CREATED', 0, now, now);
    const task = getTask(db, input.id)!;
    if (task.title !== input.title) throw new Error(`Task already exists with different title: ${input.id}`);
    if (Number(result.changes) > 0) {
      appendEvent(db, input.id, 'TASK_CREATED', { title: task.title, status: task.status });
      if (input.policyVersion) appendEvent(db, input.id, 'TASK_POLICY', { version: input.policyVersion });
    }
    db.exec('COMMIT');
    return task;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function getTask(db: DatabaseSync, id: string): TaskRecord | undefined {
  const row = db.prepare('SELECT id,title,status,current_round,created_at,updated_at FROM tasks WHERE id = ?').get(id);
  if (!row) return undefined;
  const task = rowToTask(row);
  const workspace = db.prepare('SELECT path,branch,mode,managed_by FROM task_workspaces WHERE task_id=?').get(id);
  if (workspace) task.workspace = workspace as unknown as Workspace;
  if (['BLOCKED', 'FAILED', 'CANCELLED', 'NEEDS_CLARIFICATION', 'RESOURCE_BLOCKED', 'AMBIGUOUS'].includes(task.status)) {
    const event = db.prepare("SELECT json_extract(payload, '$.reason') AS reason FROM events WHERE task_id=? AND event_type='STATE_TRANSITION' ORDER BY id DESC LIMIT 1").get(id);
    if (typeof event?.reason === 'string') task.reason = event.reason;
  }
  return task;
}

export function transitionTask(db: DatabaseSync, id: string, to: TaskState, reason: string, actor: string, check?: (task: TaskRecord) => void): TaskRecord {
  db.exec('BEGIN IMMEDIATE');
  try {
    const updated = transitionTaskInTransaction(db, id, to, reason, actor, check);
    db.exec('COMMIT');
    return updated;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function transitionTaskInTransaction(db: DatabaseSync, id: string, to: TaskState, reason: string, actor: string, check?: (task: TaskRecord) => void): TaskRecord {
  const task = getTask(db, id);
  if (!task) throw new Error(`Task not found: ${id}`);
  const workspaceBlock = to === 'BLOCKED' && ['WORKSPACE_CHANGED', 'ROLE_VIOLATION'].includes(reason) && !TERMINAL_STATES.has(task.status);
  const cancel = to === 'CANCELLED' && !TERMINAL_STATES.has(task.status);
  if (!workspaceBlock && !cancel && !isValidTransition(task.status, to)) throw new Error(`Invalid transition: ${task.status} -> ${to}`);
  if (task.status === 'EXECUTING' && to === 'REPAIRING' && !check) throw new Error('Implementation repair requires a verified handoff.');
  if (task.status === 'INTEGRATING' && to === 'REPAIRING' && !check) throw new Error('Repair after integration requires a REPAIR_REQUIRED verification result.');
  check?.(task);
  return writeTransition(db, task, to, reason, actor);
}

/** Undo a WORKSPACE_CHANGED block, restoring the interrupted state together with its original reason. */
export function resumeBlockedTask(db: DatabaseSync, id: string, check: (task: TaskRecord) => void): TaskRecord {
  db.exec('BEGIN IMMEDIATE');
  try {
    const task = getTask(db, id);
    if (task?.status !== 'BLOCKED' || task.reason !== 'WORKSPACE_CHANGED') {
      throw new Error('workspace-resume requires task status BLOCKED with reason WORKSPACE_CHANGED.');
    }
    check(task);
    const [blocked, previous] = db.prepare(`SELECT payload FROM events WHERE task_id=? AND event_type='STATE_TRANSITION'
      ORDER BY id DESC LIMIT 2`).all(id).map(row => JSON.parse(String(row.payload)) as { from: TaskState; reason: string });
    const updated = writeTransition(db, task, blocked.from, previous?.reason ?? 'workspace restored', 'workspace-resume');
    db.exec('COMMIT');
    return updated;
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function writeTransition(db: DatabaseSync, task: TaskRecord, to: TaskState, reason: string, actor: string): TaskRecord {
  const { id } = task;
  const now = new Date().toISOString();
  db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(to, now, id);
  appendEvent(db, id, 'STATE_TRANSITION', { from: task.status, to, reason, actor, timestamp: now });
  return getTask(db, id)!;
}

export function isValidTransition(from: TaskState, to: TaskState): boolean {
  return transitions[from]?.includes(to) ?? false;
}

