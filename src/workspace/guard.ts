import { realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { getTask, resumeBlockedTask, transitionTask } from '../state/state-machine.js';
import { checkoutRoot, discoverWorkspace, type Workspace } from './discovery.js';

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

export class WorkspaceChanged extends Error {}

/** The assigned checkout still exists on its branch, wherever this session runs. */
export function assertAssignedCheckout(expected: Workspace): Workspace {
  let found = 'the checkout is missing, detached or unreadable';
  try {
    const actual = discoverWorkspace(expected.path, expected.managed_by).workspace;
    if (actual.path === expected.path && actual.branch === expected.branch) return expected;
    found = `found ${actual.path} on ${actual.branch}`;
  } catch (cause) {
    throw new WorkspaceChanged(`WORKSPACE_CHANGED: expected ${expected.path} on ${expected.branch}; ${found}.`, { cause });
  }
  throw new WorkspaceChanged(`WORKSPACE_CHANGED: expected ${expected.path} on ${expected.branch}; ${found}.`);
}

/** Check the assigned checkout first, so a session in the wrong directory cannot be mistaken for a changed checkout. */
export function assertWorkspace(expected: Workspace, sessionPath: string): Workspace {
  assertAssignedCheckout(expected);
  let actual: string | undefined;
  try { actual = checkoutRoot(sessionPath); } catch { /* The session is outside any checkout. */ }
  if (actual === expected.path) return expected;
  throw new Error(`WRONG_CHECKOUT: this session is at ${sessionPath}. Run the command again from ${expected.path}. The task state is unchanged.`);
}

export function guardTaskWorkspace(db: DatabaseSync, taskId: string, sessionPath: string): Workspace {
  const task = getTask(db, taskId);
  if (!task?.workspace) throw new Error('Task has no workspace. Run intake again from the Task checkout to bind it.');
  if (task.status === 'BLOCKED' && task.reason === 'WORKSPACE_CHANGED') {
    throw new Error(`WORKSPACE_CHANGED: this task is blocked. Restore ${task.workspace.path} on ${task.workspace.branch}, then run workspace-resume ${taskId}.`);
  }
  try {
    return assertWorkspace(task.workspace, sessionPath);
  } catch (error) {
    if (error instanceof WorkspaceChanged && !['DONE', 'FAILED', 'CANCELLED'].includes(task.status)) {
      transitionTask(db, taskId, 'BLOCKED', 'WORKSPACE_CHANGED', 'workspace-guard');
    }
    throw error;
  }
}

export function resumeWorkspace(db: DatabaseSync, taskId: string, sessionPath: string) {
  return resumeBlockedTask(db, taskId, task => {
    if (!task.workspace) throw new Error('Task has no workspace.');
    assertWorkspace(task.workspace, sessionPath);
  });
}
