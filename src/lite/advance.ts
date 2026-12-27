import { resolve } from 'node:path';
import { hasPassingTest, saveBaseline } from './baseline.js';
import { readNunit } from './nunit.js';
import { assertCommitted, progressOf, readBaseline, withOpenTask, type LoadedTask } from './progress.js';
import type { CheckResult } from './check.js';
import { writeJson, type Baseline, type LiteState } from './store.js';

/** Tests written in the first milestone become the behavior every later milestone must keep. */
function captureBaseline(loaded: LoadedTask, run: CheckResult, commit: string) {
  const commands: Baseline['commands'] = { ...readBaseline(loaded).commands };
  for (const command of loaded.task.regression) {
    const report = run.checks.find(item => item.name === command.name)?.report;
    if (!command.report || !report) continue;
    const tests = readNunit(report);
    commands[command.name] = { status: Object.values(tests).includes('Failed') ? 'KNOWN_FAILURES' : 'PASS', tests };
  }
  if (!hasPassingTest(commands)) throw new Error('A captures_baseline milestone must leave at least one passing regression test.');
  return saveBaseline(loaded.directory, { commit, commands });
}

export async function advanceTask(controllerRoot: string, cwd: string, taskId: string, approval?: string) {
  return withOpenTask(controllerRoot, cwd, taskId, async loaded => {
    const progress = progressOf(loaded);
    const { milestone, current, head } = progress;
    if (!milestone || progress.next !== 'ADVANCE' || !current) throw new Error(`The milestone is not ready to advance. Next step: ${progress.next}.`);
    assertCommitted(loaded, progress, current.snapshot);
    if (milestone.user_gate && !approval?.trim()) throw new Error(`Milestone ${milestone.id} needs the user's approval. Pass their words with --approval.`);
    const { state, directory, task } = loaded;
    const next: LiteState = {
      ...state, milestone_base: head, last_commit: head,
      baseline: milestone.captures_baseline ? { ...state.baseline, captured: captureBaseline(loaded, current, head) } : state.baseline,
      completed: [...state.completed, { id: milestone.id, base: state.milestone_base, commit: head, run: current.run, at: new Date().toISOString(),
        ...(approval?.trim() ? { approval: approval.trim() } : {}) }],
    };
    writeJson(resolve(directory, 'state.json'), next);
    return {
      task_id: taskId, completed: milestone.id, commit: head,
      milestone: task.milestones[next.completed.length]?.id ?? null, next: progressOf({ ...loaded, state: next }).next,
    };
  });
}
