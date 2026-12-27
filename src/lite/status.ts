import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CheckResult } from './check.js';
import { decisionFor } from './close.js';
import { git } from './git.js';
import { loadTask, progressOf } from './progress.js';
import { openPoints, reviewedCriteria } from './review.js';
import { readJson, readState, taskDirectory } from './store.js';

const failedItems = (run: CheckResult) => [
  ...run.problems.map(item => ({ id: item.code, reason: item.message })),
  ...run.checks.filter(item => item.status === 'FAIL').map(item => ({ id: item.name, reason: item.reason })),
  ...run.acceptance.filter(item => item.status === 'FAIL').map(item => ({ id: item.id, reason: item.reason })),
];

/** How many of the latest runs in a row failed on the same item. */
function repeatedFailures(runs: CheckResult[]) {
  let count = 0;
  let shared: string[] | undefined;
  for (const run of [...runs].reverse()) {
    const ids = failedItems(run).map(item => item.id);
    const common: string[] = shared ? shared.filter(id => ids.includes(id)) : ids;
    if (!common.length) break;
    shared = common;
    count++;
  }
  return { count, items: shared ?? [] };
}

/** Tell a new session where the task stands, using only files on disk. */
export function taskStatus(controllerRoot: string, taskId: string) {
  const directory = taskDirectory(controllerRoot, taskId);
  const saved = readState(directory);
  if (saved.closed) return { task_id: taskId, next: 'NONE' as const, closed: saved.closed, record: readJson(resolve(directory, 'close.json')) };
  const loaded = loadTask(controllerRoot, taskId);
  const { state, task } = loaded;
  const progress = progressOf(loaded);
  const { milestone, latest, current, review, next } = progress;
  const notes = resolve(directory, 'notes.md');
  const warnings: string[] = [];
  const committed = state.completed.length ? Number(git(state.checkout, ['show', '-s', '--format=%ct', state.completed.at(-1)!.commit]).trim()) * 1000 : 0;
  if (!existsSync(notes) || statSync(notes).mtimeMs < committed) warnings.push('notes.md is older than the last milestone commit. Trust this status over the notes.');
  const branch = git(state.checkout, ['branch', '--show-current']).trim();
  if (branch !== state.branch) warnings.push(`The checkout is on ${branch || 'a detached HEAD'}, but the task belongs to ${state.branch}.`);
  if (['ADVANCE', 'USER_DECISION'].includes(next) && progress.dirty.length) warnings.push('Commit target_paths before the next step, without changing them.');
  const repeated = repeatedFailures(progress.runs);
  if (repeated.count >= 3) warnings.push(`${repeated.items.join(', ')} failed in ${repeated.count} runs in a row. Stop and report to the user.`);
  const reviewing = next === 'REVIEW' || next === 'REVIEW_FINAL';
  return {
    task_id: taskId, type: task.type, next, checkout: state.checkout, branch: state.branch,
    milestone: milestone ? { id: milestone.id, goal: milestone.goal, index: state.completed.length + 1, of: task.milestones.length, user_gate: milestone.user_gate } : null,
    completed: state.completed.map(item => ({ id: item.id, commit: item.commit })),
    last_commit: state.last_commit, base_commit: state.base_commit,
    latest_run: latest ? { run: latest.run, status: latest.status, current: latest === current,
      result: resolve(directory, 'runs', String(latest.run).padStart(3, '0'), 'result.json'), diff: latest.diff } : null,
    failing: latest?.status === 'FAIL' ? failedItems(latest) : [],
    ...(review ? { review: review.review } : {}),
    ...(reviewing && current ? { review_needs: { run: current.run, candidate_digest: current.candidate_digest,
      criteria: reviewedCriteria(task, progress.stage), warnings: openPoints(current) } } : {}),
    ...(next === 'USER_DECISION' ? { decision: decisionFor(loaded, progress) } : {}),
    amendments: state.amendments.length, syncs: state.syncs.length, warnings,
    read: ['task.json', ...Object.keys(state.inputs)].map(name => resolve(directory, state.contract, name)).concat(notes),
  };
}
