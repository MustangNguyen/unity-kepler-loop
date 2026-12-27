import { existsSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { candidateDigest } from '../workspace/evidence.js';
import { isInside, UNITY_CHECK, withMeta, type LiteCommand, type LiteTask } from './contract.js';
import { execute, interruptible, type Execution } from './execute.js';
import { compareTests, matchesTest } from './nunit.js';
import { readBaseline, withOpenTask } from './progress.js';
import { runnerFor, runnerLock } from './runner.js';
import { changedOutside, changesBetween, createSnapshot, diffBetween } from './snapshot.js';
import { checkUnityIntegrity, type UnityFinding } from './unity-integrity.js';
import { nextDirectory, withLock, writeJson, type Baseline, type LiteState } from './store.js';

export type Status = 'PASS' | 'FAIL' | 'UNVERIFIED';
type Item = Partial<Omit<Execution, 'tests' | 'reason' | 'runner_changes'>> & {
  name: string; status: Status; reason?: string; tests?: Omit<ReturnType<typeof compareTests>, 'total' | 'passed'> & { total: number; passed: number };
};
type Criterion = { id: string; status: Status | 'REVIEW' | 'PENDING_USER'; reason?: string };
type Warning = { id: string; code: string; message: string; files?: string[] };
export interface CheckResult {
  schema_version: 1; task_id: string; run: number; milestone: string; final: boolean; only: string | null; status: Status;
  base_commit: string; snapshot: string; candidate_digest: string; contract_sha256: string; inputs: Record<string, string>;
  problems: { code: string; message: string; files?: string[] }[];
  checks: Item[]; acceptance: Criterion[]; warnings: Warning[];
  diff: string; started_at: string; duration_ms: number;
}

const worst = (values: Status[]): Status => values.includes('FAIL') ? 'FAIL' : values.includes('UNVERIFIED') ? 'UNVERIFIED' : 'PASS';

function externalItem(command: LiteCommand, directory: string): Item {
  const log = resolve(directory, 'external', `${command.name}.log`);
  return existsSync(log)
    ? { name: command.name, status: 'UNVERIFIED', log, reason: `Reported by the agent. Log written ${statSync(log).mtime.toISOString()}.` }
    : { name: command.name, status: 'FAIL', reason: `Missing log: ${log}` };
}

function judge(command: LiteCommand, run: Execution, baseline: Baseline, removed: string[]): Item {
  const { tests: results, reason: stopped, runner_changes: _, ...rest } = run;
  const tests = results && compareTests(baseline.commands[command.name]?.tests, results, removed);
  const reasons: string[] = stopped ? [stopped + (run.detail ? `: ${run.detail}` : '')] : [];
  if (tests) {
    if (tests.new_failures.length) reasons.push(`${tests.new_failures.length} failing tests`);
    if (tests.no_longer_passing.length) reasons.push(`${tests.no_longer_passing.length} tests passed before and are now skipped or inconclusive`);
    if (tests.disappeared.length) reasons.push(`${tests.disappeared.length} passing tests disappeared`);
  }
  // Known failures explain a failing exit code. Nothing else does.
  if (!reasons.length && run.exit_code !== 0 && !tests?.known_failures.length) reasons.push(`exit code ${run.exit_code}`);
  return { name: command.name, ...rest, status: reasons.length ? 'FAIL' : 'PASS', ...(reasons.length ? { reason: reasons.join('; ') } : {}), ...(tests ? { tests } : {}) };
}

function judgeCriterion(criterion: LiteTask['milestones'][number]['acceptance'][number], items: Item[], runs: Map<string, Execution>): Criterion {
  const { id, verify } = criterion;
  if ('manual' in verify) return { id, status: 'PENDING_USER' };
  if (!('check' in verify)) return { id, status: 'REVIEW' };
  const item = items.find(entry => entry.name === verify.check)!;
  if (!verify.tests) return { id, status: item.status, ...(item.status === 'PASS' ? {} : { reason: `${item.name} is ${item.status}` }) };
  const run = runs.get(verify.check);
  if (!run?.tests || run.reason) return { id, status: 'FAIL', reason: `${item.name} has no usable test report` };
  const results = Object.entries(run.tests);
  const bad = verify.tests.flatMap(pattern => {
    const matched = results.filter(([test]) => matchesTest(test, pattern));
    return matched.length ? matched.filter(([, result]) => result !== 'Passed').map(([test, result]) => `${test} is ${result}`) : [`${pattern} matches no test`];
  });
  return bad.length ? { id, status: 'FAIL', reason: bad.slice(0, 10).join('; ') } : { id, status: 'PASS' };
}

function findWarnings(task: LiteTask, state: LiteState, scope: string[], snapshot: { commit: string; head: string }, runs: Map<string, Execution>, unity: UnityFinding[]) {
  const warnings: Omit<Warning, 'id'>[] = [...unity];
  const outside = changedOutside(state.checkout, scope, state.outside, state.base_commit, snapshot.head);
  if (outside.length) warnings.push({ code: 'OUT_OF_SCOPE', message: 'Files outside target_paths changed since init.', files: outside });
  const changes = changesBetween(state.checkout, state.base_commit, snapshot.commit);
  const tests = changes.filter(item => item.status !== 'A' && isInside(item.path, task.test_paths) && !item.path.endsWith('.meta')).map(item => `${item.status} ${item.path}`);
  if (tests.length) warnings.push({ code: 'TEST_CHANGED', message: 'Existing tests were edited or deleted. Check that none became weaker.', files: tests });
  const touched = [...runs].filter(([, run]) => run.runner_changes?.length);
  if (touched.length) {
    warnings.push({ code: 'RUNNER_FILES_CHANGED', message: `Tracked files changed in the runner during ${touched.map(([name]) => name).join(', ')}. They were not copied back.`,
      files: [...new Set(touched.flatMap(([, run]) => run.runner_changes!))].sort() });
  }
  return warnings.map((item, index): Warning => ({ id: `W${index + 1}`, ...item }));
}

export async function checkTask(controllerRoot: string, cwd: string, taskId: string, options: { only?: string; final?: boolean } = {}): Promise<CheckResult & { result: string }> {
  const { only, final = false } = options;
  return withOpenTask(controllerRoot, cwd, taskId, async loaded => {
    const { directory, state, task, scope } = loaded;
    const root = state.checkout;
    const index = state.completed.length;
    const milestone = task.milestones[index] as LiteTask['milestones'][number] | undefined;
    if (final && milestone) throw new Error(`Milestone ${milestone.id} is still open. Leave out --final.`);
    if (!final && !milestone) throw new Error('Every milestone is done. Use --final.');
    const all = [...task.regression, ...task.milestones.slice(0, index + 1).flatMap(item => item.checks)];
    const commands = only === undefined ? all : all.filter(item => item.name === only);
    if (only !== undefined && !commands.length) throw new Error(`Unknown check: ${only}. Available: ${all.map(item => item.name).join(', ')}`);
    const runner = commands.some(item => item.where === 'runner') ? runnerFor(controllerRoot, root) : undefined;
    const baseline = readBaseline(loaded);

    const started = Date.now();
    const { number: run, path } = nextDirectory(resolve(directory, 'runs'));
    const candidate = candidateDigest({ path: root }, scope);
    const snapshot = createSnapshot(root, scope, `refs/kepler-lite/${taskId}/${run}`);
    const from = milestone ? state.milestone_base : state.base_commit;
    const diff = resolve(path, milestone ? 'milestone.diff' : 'task.diff');
    writeFileSync(diff, diffBetween(root, from, snapshot.commit));

    const checks: Item[] = [];
    const runs = new Map<string, Execution>();
    const runAll = () => interruptible(async signal => {
      for (const command of commands) {
        if (!command.command) { checks.push(externalItem(command, directory)); continue; }
        if (signal.aborted) { checks.push({ name: command.name, status: 'FAIL', reason: 'INTERRUPTED' }); continue; }
        const result = await execute({ ...command, command: command.command },
          { checkout: root, scope, commit: snapshot.commit, runner, directory: path, signal });
        runs.set(command.name, result);
        checks.push(judge(command, result, baseline, task.removed_tests.map(item => item.test)));
      }
    });
    if (runner) await withLock(runnerLock(runner), 'The runner', runAll); else await runAll();

    const problems: CheckResult['problems'] = [];
    const changes = changesBetween(root, from, snapshot.commit);
    if (milestone?.captures_baseline) {
      const files = changes.map(item => item.path).filter(file => !isInside(file, withMeta(task.test_paths)));
      if (files.length) problems.push({ code: 'BASELINE_CODE_CHANGED', message: 'A captures_baseline milestone may only change test_paths.', files });
    }
    if (candidateDigest({ path: root }, scope) !== candidate) problems.push({ code: 'CHECKOUT_CHANGED', message: 'target_paths changed while checks were running.' });
    const unity = only === undefined ? checkUnityIntegrity(root, state.base_commit, snapshot.commit) : undefined;
    if (unity) {
      problems.push(...unity.failures);
      const reason = unity.status === 'FAIL' ? unity.failures.map(item => item.code).join(', ') : unity.unverified.join(' ');
      checks.push({ name: UNITY_CHECK, status: unity.status, ...(reason ? { reason } : {}) });
    }
    const criteria = milestone ? milestone.acceptance : task.milestones.flatMap(item => item.acceptance);
    const acceptance = only === undefined ? criteria.map(item => judgeCriterion(item, checks, runs)) : [];
    const measured = [...checks, ...acceptance].map(item => item.status).filter((status): status is Status => status !== 'REVIEW' && status !== 'PENDING_USER');
    const result: CheckResult = {
      schema_version: 1, task_id: taskId, run, milestone: milestone?.id ?? 'final', final, only: only ?? null,
      status: problems.length ? 'FAIL' : worst(measured),
      base_commit: state.base_commit, snapshot: snapshot.commit, candidate_digest: candidate,
      contract_sha256: state.contract_sha256, inputs: state.inputs,
      problems, checks, acceptance, warnings: findWarnings(task, state, scope, snapshot, runs, unity?.warnings ?? []),
      diff, started_at: new Date(started).toISOString(), duration_ms: Date.now() - started,
    };
    const file = resolve(path, 'result.json');
    writeJson(file, result);
    return { ...result, result: file };
  });
}
