import { resolve } from 'node:path';
import { measureBaseline, saveBaseline } from './baseline.js';
import { git, gitSucceeds } from './git.js';
import type { TestResults } from './nunit.js';
import { progressOf, runResults, withOpenTask } from './progress.js';
import { runnerFor } from './runner.js';
import { snapshotIdentity } from './snapshot.js';
import { readJson, writeJson, type Baseline, type LiteState } from './store.js';

/** Bring an old diff base up to the merged branch. Undefined means the two conflict. */
function mergeBase(root: string, base: string, incoming: string) {
  if (gitSucceeds(root, ['merge-base', '--is-ancestor', base, incoming])) return incoming;
  if (gitSucceeds(root, ['merge-base', '--is-ancestor', incoming, base])) return base;
  let tree: string;
  try { tree = git(root, ['merge-tree', '--write-tree', '--no-messages', base, incoming]).trim(); }
  catch (error) {
    if ((error as { status?: number }).status === 1) return undefined;
    throw error;
  }
  return git(root, ['commit-tree', tree, '-p', base, '-p', incoming, '-m', 'Kepler lite base'], { env: snapshotIdentity }).trim();
}

/** Keep the tests this task added, and take everything else from the updated branch. */
function carryCaptured(captured: TestResults | undefined, before: TestResults | undefined, now: TestResults | undefined): TestResults | undefined {
  if (!captured || !now) return now ?? captured;
  return { ...Object.fromEntries(Object.entries(captured).filter(([test]) => !(before && test in before))), ...now };
}

export async function syncTask(controllerRoot: string, cwd: string, taskId: string, base: string) {
  return withOpenTask(controllerRoot, cwd, taskId, async loaded => {
    const { directory, state, task, scope } = loaded;
    const root = state.checkout;
    if (base.startsWith('-')) throw new Error(`Not a commit: ${base}`);
    let incoming: string;
    try { incoming = git(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).trim(); } catch { throw new Error(`Not a commit: ${base}`); }
    if (!gitSucceeds(root, ['merge-base', '--is-ancestor', incoming, 'HEAD'])) throw new Error('Merge that commit into the task branch first.');
    if (gitSucceeds(root, ['merge-base', '--is-ancestor', incoming, state.base_commit])) throw new Error('The task already starts from that commit or a later one.');
    // Using the task's own commit as the base would hide its changes from every later diff.
    const others = git(root, ['for-each-ref', `--contains=${incoming}`, '--format=%(refname)', 'refs/heads', 'refs/remotes']).split('\n').filter(Boolean)
      .filter(ref => ref !== `refs/heads/${state.branch}` && !(ref.startsWith('refs/remotes/') && ref.endsWith(`/${state.branch}`)));
    if (!others.length) throw new Error('No other branch contains that commit, so it is part of this task.');

    const number = state.syncs.length + 1;
    const warnings: string[] = [];
    const known = new Map<string, string>();
    const moved = (commit: string, label: string): string => {
      const done = known.get(commit);
      if (done) return done;
      const merged = mergeBase(root, commit, incoming);
      if (!merged) warnings.push(`The updated branch conflicts with ${label}, so its diff now starts from the updated branch and shows more than it should.`);
      const result = merged ?? incoming;
      // Merged bases exist only here, so a ref keeps Git from pruning them.
      git(root, ['update-ref', `refs/kepler-lite/${taskId}/base-${number}-${known.size + 1}`, result]);
      known.set(commit, result);
      return result;
    };
    const baseCommit = moved(state.base_commit, 'the starting commit');
    const completed = state.completed.map(item => ({ ...item, base: moved(item.base, `the start of ${item.id}`) }));
    const milestoneBase = moved(state.milestone_base, 'the last milestone');

    const commands = task.regression.filter(item => item.command);
    const measurable = commands.filter(item => item.where === 'runner');
    const kept = commands.filter(item => item.where === 'checkout' && item.report).map(item => item.name);
    if (kept.length) warnings.push(`These commands run in the checkout, so their baseline is still from before the merge: ${kept.join(', ')}`);
    const runner = measurable.length ? runnerFor(controllerRoot, root) : undefined;
    const fresh = measurable.length ? await measureBaseline({ directory, checkout: root, scope, commit: baseCommit, commands: measurable, runner,
      mayBeEmpty: task.milestones[0].captures_baseline }) : undefined;
    const initial = readJson<Baseline>(resolve(directory, state.baseline.initial));
    const updated = { ...initial.commands, ...fresh?.commands };
    const captured = state.baseline.captured ? readJson<Baseline>(resolve(directory, state.baseline.captured)) : undefined;
    const baseline: LiteState['baseline'] = { initial: saveBaseline(directory, { commit: baseCommit, commands: updated }) };
    if (captured) {
      const carried = Object.fromEntries(Object.entries({ ...captured.commands, ...updated }).map(([name, item]) => {
        if (!fresh?.commands[name]) return [name, captured.commands[name] ?? item];
        const tests = carryCaptured(captured.commands[name]?.tests, initial.commands[name]?.tests, item.tests);
        return [name, { status: Object.values(tests ?? {}).includes('Failed') ? 'KNOWN_FAILURES' as const : 'PASS' as const, ...(tests ? { tests } : {}) }];
      }));
      baseline.captured = saveBaseline(directory, { commit: completed[0].commit, commands: carried });
    }

    const head = git(root, ['rev-parse', 'HEAD']).trim();
    const next: LiteState = {
      ...state, baseline, base_commit: baseCommit, milestone_base: milestoneBase, completed, last_commit: head,
      stale_through_run: Math.max(0, ...runResults(directory).map(item => item.run)),
      syncs: [...state.syncs, { at: new Date().toISOString(), commit: incoming, from: state.base_commit, to: baseCommit, warnings }],
    };
    writeJson(resolve(directory, 'state.json'), next);
    return { task_id: taskId, base_commit: baseCommit, merged: incoming, warnings, next: progressOf({ ...loaded, state: next }).next };
  });
}
