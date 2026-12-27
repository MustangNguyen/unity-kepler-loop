import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { discoverWorkspace } from '../workspace/discovery.js';
import { candidateDigest, digestFile } from '../workspace/evidence.js';
import type { CheckResult } from './check.js';
import { isInside, readTask, withMeta, type LiteTask } from './contract.js';
import { git, gitSucceeds } from './git.js';
import type { StoredReview } from './review.js';
import { changesBetween, scopeDiffers, uncommitted } from './snapshot.js';
import { readJson, readState, taskDirectory, withLock, type Baseline, type LiteState } from './store.js';

export interface LoadedTask { directory: string; state: LiteState; task: LiteTask; scope: string[] }

/** Read the task and refuse it when its approved files were edited by hand. */
export function loadTask(controllerRoot: string, taskId: string): LoadedTask {
  const directory = taskDirectory(controllerRoot, taskId);
  const state = readState(directory);
  const contract = resolve(directory, state.contract);
  for (const [name, digest] of Object.entries({ 'task.json': state.contract_sha256, ...state.inputs })) {
    const path = resolve(contract, name);
    if (!existsSync(path) || digestFile(path) !== digest) throw new Error(`${path} changed after it was approved. Restore the approved version.`);
  }
  const task = readTask(resolve(contract, 'task.json'));
  return { directory, state, task, scope: withMeta(task.target_paths) };
}

export const readBaseline = ({ directory, state }: LoadedTask) =>
  readJson<Baseline>(resolve(directory, state.baseline.captured ?? state.baseline.initial));

/** Hold the task while a command changes it, from the right checkout and branch. */
export async function withOpenTask<T>(controllerRoot: string, cwd: string, taskId: string, work: (loaded: LoadedTask) => Promise<T>) {
  const directory = taskDirectory(controllerRoot, taskId);
  readState(directory);
  return withLock(resolve(directory, 'task.lock'), `Lite task ${taskId}`, async () => {
    const loaded = loadTask(controllerRoot, taskId);
    const { state } = loaded;
    if (state.closed) throw new Error(`Lite task is closed: ${taskId}`);
    const { workspace } = discoverWorkspace(cwd, 'user');
    if (workspace.path !== state.checkout) throw new Error(`Run this from the task's checkout: ${state.checkout}`);
    if (workspace.branch !== state.branch) throw new Error(`The task belongs to branch ${state.branch}, not ${workspace.branch}.`);
    if (!gitSucceeds(workspace.path, ['merge-base', '--is-ancestor', state.last_commit, 'HEAD'])) {
      throw new Error(`HEAD no longer contains ${state.last_commit}, the last commit this task relied on.`);
    }
    return work(loaded);
  });
}

function readNumbered<T>(root: string, file: (name: string) => string): T[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(name => /^\d+$/.test(name)).sort((a, b) => Number(a) - Number(b))
    .map(name => resolve(root, name, file(name))).filter(path => existsSync(path)).map(path => readJson<T>(path));
}
export const runResults = (directory: string) => readNumbered<CheckResult>(resolve(directory, 'runs'), () => 'result.json');
export const storedReviews = (directory: string) => readNumbered<StoredReview>(resolve(directory, 'reviews'), () => 'review.json');

export type Next = 'NONE' | 'WORK' | 'CHECK' | 'FIX' | 'REVIEW' | 'ADVANCE' | 'CHECK_FINAL' | 'REVIEW_FINAL' | 'USER_DECISION';

/** Work out where the task stands from files on disk and the current checkout. */
export function progressOf({ directory, state, task, scope }: LoadedTask) {
  const root = state.checkout;
  const milestone = task.milestones[state.completed.length] as LiteTask['milestones'][number] | undefined;
  const stage = milestone?.id ?? null;
  const runs = runResults(directory).filter(item => item.only === null && item.final === !milestone && (!milestone || item.milestone === stage));
  const latest = runs.at(-1);
  const reviews = storedReviews(directory);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const isCurrent = (run: CheckResult) => run.run > state.stale_through_run && run.contract_sha256 === state.contract_sha256 &&
    run.candidate_digest === candidateDigest({ path: root }, scope) &&
    // A commit outside the scope still changes what the checks ran on.
    changesBetween(root, run.snapshot, head).every(item => isInside(item.path, scope));
  const current = latest && isCurrent(latest) ? latest : undefined;
  const review = current && reviews.find(item => item.run === current.run);
  const dirty = uncommitted(root, scope);
  // A task with one milestone was already checked as a whole, unless something changed after that.
  const only = task.milestones.length === 1 ? state.completed[0] : undefined;
  const settled = only !== undefined && !dirty.length && only.run > state.stale_through_run && !changesBetween(root, only.commit, head).length;
  let next: Next;
  if (state.closed) next = 'NONE';
  else if (settled && !current) next = 'USER_DECISION';
  else if (!current) next = !milestone ? 'CHECK_FINAL' : scopeDiffers(root, scope, state.milestone_base) || latest ? 'CHECK' : 'WORK';
  else if (current.status === 'FAIL' || review?.review.status === 'FAIL') next = 'FIX';
  else if (!review) next = milestone ? 'REVIEW' : 'REVIEW_FINAL';
  else next = milestone ? 'ADVANCE' : 'USER_DECISION';
  return { milestone, stage, runs, latest, current, review, reviews, head, dirty, settled, next };
}
export type Progress = ReturnType<typeof progressOf>;

/** The checked snapshot and HEAD must hold the same files before anything is accepted. */
export function assertCommitted(loaded: LoadedTask, progress: Progress, snapshot: string) {
  if (progress.dirty.length) throw new Error(`Commit target_paths first: ${progress.dirty.slice(0, 10).join(', ')}`);
  const differs = changesBetween(loaded.state.checkout, snapshot, progress.head);
  if (differs.length) throw new Error(`HEAD differs from the reviewed content: ${differs.slice(0, 10).map(item => item.path).join(', ')}`);
}
