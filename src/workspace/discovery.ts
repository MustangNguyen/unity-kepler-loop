import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';

export interface Workspace {
  path: string;
  branch: string;
  mode: 'worktree' | 'root-branch';
  managed_by: 'kepler' | 'user';
}

export function gitRead(cwd: string, ...args: string[]): string {
  return gitInput(cwd, undefined, ...args);
}

export function gitInput(cwd: string, input: string | undefined, ...args: string[]): string {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX']) {
    delete (env as NodeJS.ProcessEnv)[key];
  }
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

export function currentHead(path: string): string | null {
  try {
    return gitRead(path, 'rev-parse', '--verify', '--quiet', 'HEAD').trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
}

export function checkoutRoot(path: string) {
  return realpathSync(gitRead(path, 'rev-parse', '--show-toplevel').trimEnd());
}

export function discoverWorkspace(cwd: string, owner: Workspace['managed_by']) {
  const path = checkoutRoot(cwd);
  const branch = gitRead(path, 'branch', '--show-current').trimEnd();
  if (!branch) throw new Error('Current checkout has a detached HEAD; attach a named branch outside Unity kepler loop first.');
  const gitDir = realpathSync(gitRead(path, 'rev-parse', '--absolute-git-dir').trimEnd());
  const commonDir = realpathSync(gitRead(path, 'rev-parse', '--path-format=absolute', '--git-common-dir').trimEnd());
  const workspace: Workspace = { path, branch, mode: gitDir === commonDir ? 'root-branch' : 'worktree', managed_by: owner };
  return { workspace, status_short: gitRead(path, 'status', '--short') };
}
