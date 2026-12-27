import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openDatabase } from '../state/database.js';
import { discoverWorkspace } from '../workspace/discovery.js';
import { candidateDigest } from '../workspace/evidence.js';
import { hasPassingTest, measureBaseline, saveBaseline, summarizeBaseline } from './baseline.js';
import { installContract, readTask, withMeta } from './contract.js';
import { git, isFolderIgnored, isIgnored } from './git.js';
import { runnerFor } from './runner.js';
import { recordOutside, uncommitted } from './snapshot.js';
import { openTaskOn, prepareLiteRoot, taskDirectory, withLock, writeJson, type LiteState } from './store.js';

function defaultBranches(root: string) {
  try { return [git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim().replace(/^origin\//, '')]; }
  catch { return ['main', 'master']; }
}

export function assertScopeVisible(checkout: string, scope: string[]) {
  const ignored = scope.find(path => isIgnored(checkout, path) || isFolderIgnored(checkout, path));
  if (ignored) throw new Error(`Git ignores ${ignored}, so changes there cannot be checked.`);
}

function assertNoFullLoopLock(controllerRoot: string, checkout: string) {
  const path = resolve(controllerRoot, 'state/loop.db');
  if (!existsSync(path)) return;
  const db = openDatabase(path, true);
  try {
    const lock = db.prepare('SELECT task_id,agent_id FROM workspace_locks WHERE path=? LIMIT 1').get(checkout);
    if (lock) throw new Error(`LOCK_BUSY: ${lock.task_id}/${lock.agent_id} holds this checkout in the full workflow.`);
  } finally { db.close(); }
}

export async function initTask(controllerRoot: string, cwd: string, file: string) {
  const source = resolve(cwd, file);
  const task = readTask(source);
  const { workspace } = discoverWorkspace(cwd, 'user');
  const checkout = workspace.path;
  const scope = withMeta(task.target_paths);
  if (defaultBranches(checkout).includes(workspace.branch)) throw new Error(`Create a branch for this task first. ${workspace.branch} is the default branch.`);
  const directory = taskDirectory(controllerRoot, task.task_id);
  if (existsSync(resolve(directory, 'state.json'))) throw new Error(`Lite task already exists: ${task.task_id}`);
  const open = openTaskOn(controllerRoot, checkout);
  if (open) throw new Error(`This checkout already has an open lite task: ${open.task_id}`);
  assertNoFullLoopLock(controllerRoot, checkout);
  assertScopeVisible(checkout, scope);
  const dirty = uncommitted(checkout, scope);
  if (dirty.length) throw new Error(`target_paths must be committed before init: ${dirty.slice(0, 10).join(', ')}`);
  const runner = [...task.regression, ...task.milestones.flatMap(item => item.checks)].some(item => item.where === 'runner')
    ? runnerFor(controllerRoot, checkout) : undefined;

  prepareLiteRoot(controllerRoot);
  return withLock(resolve(directory, 'task.lock'), `Lite task ${task.task_id}`, async () => {
    if (existsSync(resolve(directory, 'state.json'))) throw new Error(`Lite task already exists: ${task.task_id}`);
    const contract = installContract(directory, source, task);
    const base = git(checkout, ['rev-parse', 'HEAD']).trim();
    const digest = candidateDigest(workspace, scope);
    const outside = recordOutside(checkout, scope);
    const mayBeEmpty = task.milestones[0].captures_baseline;
    const baseline = await measureBaseline({ directory, checkout, scope, commit: base, commands: task.regression, runner, mayBeEmpty });
    if (task.type === 'refactor' && !mayBeEmpty && !hasPassingTest(baseline.commands)) {
      throw new Error('A refactor needs at least one passing test. Start with a captures_baseline milestone.');
    }
    if (git(checkout, ['rev-parse', 'HEAD']).trim() !== base || candidateDigest(workspace, scope) !== digest) {
      throw new Error('The checkout changed while the baseline was running. Run init again.');
    }
    const notes = resolve(directory, 'notes.md');
    if (!existsSync(notes)) writeFileSync(notes, '# Đã quyết\n\n# Đang làm\n\n# Đã thử và hỏng\n');
    const state: LiteState = {
      schema_version: 1, task_id: task.task_id, checkout, branch: workspace.branch, created_at: new Date().toISOString(),
      ...contract, baseline: { initial: saveBaseline(directory, { commit: base, commands: baseline.commands }, baseline.name) },
      base_commit: base, milestone_base: base, last_commit: base, outside,
      completed: [], amendments: [], syncs: [], stale_through_run: 0,
    };
    // Written last: a task folder without state.json is an unfinished init and can be started again.
    writeJson(resolve(directory, 'state.json'), state);
    return {
      task_id: task.task_id, directory, branch: state.branch, base_commit: base, milestone: task.milestones[0].id,
      baseline: summarizeBaseline(baseline.commands), dirty_outside_scope: Object.keys(outside),
    };
  });
}
