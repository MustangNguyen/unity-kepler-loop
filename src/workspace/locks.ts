import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../state/events.js';
import { guardTaskWorkspace } from './guard.js';
import { currentHead, gitRead } from './discovery.js';
import { readOnlyFingerprint } from './evidence.js';

export type LockMode = 'read' | 'write' | 'unity';

export function lockModeFor(role: string, needsUnity = false): LockMode {
  // Read-only roles must never be upgraded by a caller-controlled --unity flag.
  // A Unity lock serializes the editor, but it does not prevent scene or asset
  // writes, so granting it to a planner/reviewer/BA defeats their role boundary.
  if (['ba', 'planner', 'reviewer'].includes(role)) return 'read';
  if (needsUnity || role === 'tester') return 'unity';
  if (['implementer', 'repairer', 'integrator'].includes(role)) return 'write';
  throw new Error(`Unknown agent role: ${role}`);
}

type LockRequest = { taskId: string; round: number; agentId: string; mode: LockMode };

export function assertLockAvailable(db: DatabaseSync, path: string, input: LockRequest) {
  const conflict = db.prepare(`SELECT task_id,agent_id,mode FROM workspace_locks
    WHERE (task_id = ? AND round = ? AND agent_id = ?)
    OR (path = ? AND (mode != 'read' OR ? != 'read'))
    OR (mode = 'unity' AND ? = 'unity') LIMIT 1`)
    .get(input.taskId, input.round, input.agentId, path, input.mode, input.mode);
  if (conflict) throw new Error(`LOCK_BUSY: ${conflict.mode} held by ${conflict.task_id}/${conflict.agent_id}.`);
}

export function acquireWorkspaceLock(db: DatabaseSync, input: {
  taskId: string; round: number; agentId: string; mode: LockMode; sessionPath: string; requestId?: string; controllerRoot?: string;
}, check?: () => void) {
  const workspace = guardTaskWorkspace(db, input.taskId, input.sessionPath);
  const token = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    check?.();
    if (input.requestId) {
      const previous = db.prepare(`SELECT json_extract(payload,'$.request_id') AS request_id FROM events
        WHERE task_id=? AND event_type='CONTROLLER_LEASE_GRANTED' AND json_extract(payload,'$.round')=?
        AND json_extract(payload,'$.agent_id')=? ORDER BY id DESC LIMIT 1`).get(input.taskId, input.round, input.agentId);
      const held = db.prepare('SELECT token, mode, path FROM workspace_locks WHERE task_id=? AND round=? AND agent_id=?')
        .get(input.taskId, input.round, input.agentId);
      if (previous?.request_id === input.requestId && held?.mode === input.mode && held.path === workspace.path) {
        db.exec('COMMIT');
        return { token: String(held.token), mode: input.mode, workspace };
      }
      const seen = db.prepare(`SELECT 1 FROM events WHERE task_id=? AND event_type='CONTROLLER_LEASE_GRANTED'
        AND json_extract(payload,'$.round')=? AND json_extract(payload,'$.agent_id')=?
        AND json_extract(payload,'$.request_id')=? LIMIT 1`).get(input.taskId, input.round, input.agentId, input.requestId);
      if (seen) throw new Error('LEASE_REQUEST_ALREADY_USED: wait for a fresh LEASE_READY request.');
    }
    assertLockAvailable(db, workspace.path, input);
    const statusBefore = gitRead(workspace.path, 'status', '--porcelain=v1');
    const contentBefore = input.mode === 'read' ? readOnlyFingerprint(workspace, input.controllerRoot) : null;
    db.prepare(`INSERT INTO workspace_locks(token,path,task_id,round,agent_id,mode,acquired_at,head_before,status_before,content_before)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(token, workspace.path, input.taskId, input.round, input.agentId, input.mode, new Date().toISOString(), currentHead(workspace.path), statusBefore, contentBefore);
    if (input.requestId) {
      appendEvent(db, input.taskId, 'CONTROLLER_LEASE_GRANTED', { round: input.round, agent_id: input.agentId, request_id: input.requestId });
    }
    db.exec('COMMIT');
    return { token, mode: input.mode, workspace };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getWorkspaceLock(db: DatabaseSync, taskId: string, token: string) {
  return db.prepare('SELECT round,agent_id,mode,head_before,status_before,path FROM workspace_locks WHERE task_id=? AND token=?').get(taskId, token) as
    { round: number; agent_id: string; mode: LockMode; head_before: string | null; status_before: string; path: string } | undefined;
}

/** Null for write locks and for read locks granted before content was recorded. */
export function lockContentBefore(db: DatabaseSync, token: string) {
  return (db.prepare('SELECT content_before FROM workspace_locks WHERE token=?').get(token)?.content_before ?? null) as string | null;
}

export function releaseWorkspaceLock(db: DatabaseSync, taskId: string, token: string, beforeRelease?: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (beforeRelease && getWorkspaceLock(db, taskId, token)) beforeRelease();
    const { changes } = db.prepare('DELETE FROM workspace_locks WHERE task_id=? AND token=?').run(taskId, token);
    db.exec('COMMIT');
    return Number(changes) === 1;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
