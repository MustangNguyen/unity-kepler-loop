import { realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { getTask, transitionTask } from '../state/state-machine.js';
import { discoverWorkspace, type Workspace } from './discovery.js';

export function storeWorkspace(db: DatabaseSync, taskId: string, snapshot: ReturnType<typeof discoverWorkspace>) {
  const { workspace, status_short } = snapshot;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO task_workspaces(task_id,path,branch,mode,managed_by,status_short)
      VALUES (?,?,?,?,?,?) ON CONFLICT(task_id) DO NOTHING`)
      .run(taskId, workspace.path, workspace.branch, workspace.mode, workspace.managed_by, status_short);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function assertWorkspace(expected: Workspace, sessionPath: string): Workspace {
  try {
    const actual = discoverWorkspace(sessionPath, expected.managed_by).workspace;
    if (realpathSync(sessionPath) === expected.path && actual.path === expected.path && actual.branch === expected.branch) return expected;
  } catch (cause) {
    throw new Error(`WORKSPACE_CHANGED: expected ${expected.path} on ${expected.branch}.`, { cause });
  }
  throw new Error(`WORKSPACE_CHANGED: expected ${expected.path} on ${expected.branch}; session is at ${sessionPath}.`);
}

export function guardTaskWorkspace(db: DatabaseSync, taskId: string, sessionPath: string): Workspace {
  const task = getTask(db, taskId);
  if (!task?.workspace) throw new Error('Task has no workspace. Run intake again from the Task checkout to bind it.');
  if (task.status === 'BLOCKED' && task.reason === 'WORKSPACE_CHANGED') {
    throw new Error('WORKSPACE_CHANGED: this task is blocked. Review the checkout before restarting with a new task ID.');
  }
  try {
    return assertWorkspace(task.workspace, sessionPath);
  } catch (error) {
    if (!['DONE', 'FAILED', 'CANCELLED'].includes(task.status)) {
      transitionTask(db, taskId, 'BLOCKED', 'WORKSPACE_CHANGED', 'workspace-guard');
    }
    throw error;
  }
}
