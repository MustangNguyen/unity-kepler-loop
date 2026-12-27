import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { git } from './git.js';
import { openPoints } from './review.js';
import { assertCommitted, progressOf, runResults, storedReviews, withOpenTask, type LoadedTask, type Progress } from './progress.js';
import { readJson, readState, taskDirectory, withLock, writeJson, type LiteState } from './store.js';

/** Everything the user should see before accepting: what no command proved and what changed on the way. */
export function decisionFor({ directory, task, state }: LoadedTask, progress: Progress) {
  // Without a whole-task check, the only milestone's own run and review are the evidence.
  const run = progress.current ?? runResults(directory).find(item => item.run === state.completed.at(-1)?.run);
  const review = progress.reviews.find(item => item.run === run?.run)?.review;
  return {
    manual: task.milestones.flatMap(item => item.acceptance).flatMap(item => 'manual' in item.verify ? [{ id: item.id, text: item.text, how: item.verify.manual }] : []),
    accepted_by_reviewer: run ? openPoints(run).map(point => ({ ...point, reason: review?.accepted_warnings.find(item => item.id === point.id)?.reason ?? null })) : [],
    findings: review?.findings ?? [],
    amendments: state.amendments, syncs: state.syncs,
    approvals: state.completed.flatMap(item => item.approval ? [{ milestone: item.id, approval: item.approval }] : []),
  };
}

function statistics(directory: string, state: LiteState, closedAt: string) {
  const runs = runResults(directory), reviews = storedReviews(directory);
  const findings: Record<string, number> = {};
  for (const item of reviews) findings[item.milestone] = (findings[item.milestone] ?? 0) + item.review.findings.length;
  return {
    checks: runs.filter(item => item.only === null).length, partial_checks: runs.filter(item => item.only !== null).length,
    failed_checks: runs.filter(item => item.only === null && item.status === 'FAIL').length,
    reviews: reviews.length, failed_reviews: reviews.filter(item => item.review.status === 'FAIL').length, findings,
    unverified: runs.filter(item => item.only === null).at(-1)?.checks.filter(item => item.status === 'UNVERIFIED').length ?? 0,
    amendments: state.amendments.length, syncs: state.syncs.length,
    minutes: Math.round((Date.parse(closedAt) - Date.parse(state.created_at)) / 60_000),
  };
}

function finish(directory: string, state: LiteState, result: 'accepted' | 'rejected', extra: Record<string, unknown>) {
  const at = new Date().toISOString();
  const record = { task_id: state.task_id, result, at, base_commit: state.base_commit, ...extra, statistics: statistics(directory, state, at) };
  writeJson(resolve(directory, 'close.json'), record);
  writeJson(resolve(directory, 'state.json'), { ...state, closed: { result, at } } satisfies LiteState);
  const warnings: string[] = [];
  if (existsSync(state.checkout)) {
    try {
      const refs = git(state.checkout, ['for-each-ref', '--format=%(refname)', `refs/kepler-lite/${state.task_id}/`]).split('\n').filter(Boolean);
      if (refs.length) git(state.checkout, ['update-ref', '--stdin'], { input: refs.map(ref => `delete ${ref}\n`).join('') });
    } catch (error) { warnings.push(`Snapshot refs were not removed: ${(error as Error).message}`); }
  }
  return { ...record, warnings };
}

export async function closeTask(controllerRoot: string, cwd: string, taskId: string, result: string, reason?: string) {
  if (result === 'accepted') {
    return withOpenTask(controllerRoot, cwd, taskId, async loaded => {
      const progress = progressOf(loaded);
      if (progress.next !== 'USER_DECISION') throw new Error(`The task cannot be accepted yet. Next step: ${progress.next}.`);
      assertCommitted(loaded, progress, progress.current?.snapshot ?? loaded.state.completed.at(-1)!.commit);
      return finish(loaded.directory, loaded.state, 'accepted', { commit: progress.head, ...(reason ? { reason } : {}), ...decisionFor(loaded, progress) });
    });
  }
  if (result !== 'rejected') throw new Error('Use --result accepted or --result rejected.');
  if (!reason?.trim()) throw new Error('Rejecting a task needs --reason.');
  // Giving up must work even when the contract, branch or checkout is no longer usable.
  const directory = taskDirectory(controllerRoot, taskId);
  readState(directory);
  return withLock(resolve(directory, 'task.lock'), `Lite task ${taskId}`, async () => {
    const state = readJson<LiteState>(resolve(directory, 'state.json'));
    if (state.closed) throw new Error(`Lite task is closed: ${taskId}`);
    return finish(directory, state, 'rejected', { reason: reason.trim() });
  });
}
