import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { guardTaskWorkspace } from './guard.js';
import { currentHead, gitRead } from './discovery.js';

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
  taskId: string; round: number; agentId: string; mode: LockMode; sessionPath: string;
}) {
  const workspace = guardTaskWorkspace(db, input.taskId, input.sessionPath);
  const statusBefore = gitRead(workspace.path, 'status', '--porcelain=v1');
  const token = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    assertLockAvailable(db, workspace.path, input);
    db.prepare(`INSERT INTO workspace_locks(token,path,task_id,round,agent_id,mode,acquired_at,head_before,status_before)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(token, workspace.path, input.taskId, input.round, input.agentId, input.mode, new Date().toISOString(), currentHead(workspace.path), statusBefore);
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

export function releaseWorkspaceLock(db: DatabaseSync, taskId: string, token: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const { changes } = db.prepare('DELETE FROM workspace_locks WHERE task_id=? AND token=?').run(taskId, token);
    db.exec('COMMIT');
    return Number(changes) === 1;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
