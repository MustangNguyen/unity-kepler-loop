import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hasPassingTest, measureBaseline, saveBaseline } from './baseline.js';
import { installContract, isInside, readTask, withMeta, type LiteCommand, type LiteTask } from './contract.js';
import { assertScopeVisible } from './init.js';
import { progressOf, runResults, withOpenTask } from './progress.js';
import { runnerFor } from './runner.js';
import { readJson, writeJson, type Baseline, type FieldChange, type LiteState } from './store.js';

type Json = Record<string, unknown>;
const keyOf = (value: unknown) => {
  const item = value as Json | null;
  const key = item && typeof item === 'object' ? item.id ?? item.name ?? item.test : undefined;
  return typeof key === 'string' ? key : undefined;
};

/** List what changed, following items by their ID so an inserted milestone does not look like a rewrite. */
export function fieldChanges(from: unknown, to: unknown, field = ''): FieldChange[] {
  if (isDeepStrictEqual(from, to)) return [];
  if (Array.isArray(from) && Array.isArray(to) && [...from, ...to].every(item => keyOf(item) !== undefined)) {
    const before = new Map(from.map(item => [keyOf(item)!, item])), after = new Map(to.map(item => [keyOf(item)!, item]));
    const changes = [...new Set([...before.keys(), ...after.keys()])].flatMap(key => fieldChanges(before.get(key), after.get(key), `${field}[${key}]`));
    const kept = (list: unknown[], other: Map<string, unknown>) => list.map(item => keyOf(item)!).filter(key => other.has(key));
    const order = { from: kept(from, after), to: kept(to, before) };
    return isDeepStrictEqual(order.from, order.to) ? changes : [...changes, { field: `${field} (order)`, ...order }];
  }
  const plain = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
  if (plain(from) && plain(to)) {
    return [...new Set([...Object.keys(from), ...Object.keys(to)])].flatMap(key => fieldChanges(from[key], to[key], field ? `${field}.${key}` : key));
  }
  return [{ field, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }];
}

const measured = ({ command, where, report }: LiteCommand) => ({ command, where, report });

/** Keep results of unchanged commands. New or changed ones have no baseline until they are measured. */
function keepUnchanged(baseline: Baseline, before: LiteTask, after: LiteTask): Baseline['commands'] {
  return Object.fromEntries(Object.entries(baseline.commands).filter(([name]) => {
    const previous = before.regression.find(item => item.name === name), next = after.regression.find(item => item.name === name);
    return previous && next && isDeepStrictEqual(measured(previous), measured(next));
  }));
}

export async function amendTask(controllerRoot: string, cwd: string, taskId: string, file: string, reason: string) {
  if (!reason.trim()) throw new Error('Amending a task needs --reason.');
  const source = resolve(cwd, file);
  return withOpenTask(controllerRoot, cwd, taskId, async loaded => {
    const { directory, state, task: before } = loaded;
    const after = readTask(source);
    if (after.task_id !== before.task_id) throw new Error(`task_id must stay ${before.task_id}.`);
    const scope = withMeta(after.target_paths);
    assertScopeVisible(state.checkout, scope);
    const runner = [...after.regression, ...after.milestones.flatMap(item => item.checks)].some(item => item.where === 'runner')
      ? runnerFor(controllerRoot, state.checkout) : undefined;

    const contract = installContract(directory, source, after, { task: before, path: resolve(directory, state.contract) });
    const changes = [...fieldChanges(before, after),
      ...Object.keys({ ...state.inputs, ...contract.inputs }).filter(name => state.inputs[name] && contract.inputs[name] && state.inputs[name] !== contract.inputs[name])
        .map(name => ({ field: `${name} (content)`, from: state.inputs[name], to: contract.inputs[name] }))];
    if (!changes.length) throw new Error('The new task.json changes nothing.');

    // A completed milestone that changed opens again, together with everything built on it.
    const firstChanged = state.completed.findIndex((_, index) => !isDeepStrictEqual(before.milestones[index], after.milestones[index]));
    const completed = firstChanged === -1 ? state.completed : state.completed.slice(0, firstChanged);
    const reopened = state.completed.slice(completed.length);
    const warnings: string[] = [];

    const captured = completed.length ? state.baseline.captured : undefined;
    const active = readJson<Baseline>(resolve(directory, captured ?? state.baseline.initial));
    const kept = keepUnchanged(active, before, after);
    const missing = after.regression.filter(item => item.command && !(item.name in kept));
    // The checkout already holds the task's edits, so only the runner can still show the original behavior.
    const measurable = missing.filter(item => item.where === 'runner');
    for (const item of missing) {
      if (item.where === 'checkout' && item.report) warnings.push(`${item.name} has no baseline, so every failing test in it counts as new.`);
    }
    const mayBeEmpty = !completed.length && after.milestones[0].captures_baseline;
    const fresh = measurable.length
      ? (await measureBaseline({ directory, checkout: state.checkout, scope, commit: active.commit, commands: measurable, runner, mayBeEmpty })).commands : {};
    const commands = { ...kept, ...fresh };
    if (after.type === 'refactor' && !mayBeEmpty && !hasPassingTest(commands)) throw new Error('A refactor needs a baseline with at least one passing test.');
    const name = saveBaseline(directory, { commit: active.commit, commands });
    const initial = captured
      ? saveBaseline(directory, { ...readJson<Baseline>(resolve(directory, state.baseline.initial)),
        commands: keepUnchanged(readJson<Baseline>(resolve(directory, state.baseline.initial)), before, after) })
      : name;

    const adopted = Object.keys(state.outside).filter(path => isInside(path, scope));
    if (adopted.length) warnings.push(`These files were already modified before the task and are now in scope: ${adopted.join(', ')}`);
    const next: LiteState = {
      ...state, ...contract, completed,
      baseline: captured ? { initial, captured: name } : { initial },
      milestone_base: reopened[0]?.base ?? state.milestone_base,
      stale_through_run: Math.max(0, ...runResults(directory).map(item => item.run)),
      amendments: [...state.amendments, { at: new Date().toISOString(), reason: reason.trim(), changes, reopened: reopened.map(item => item.id), warnings }],
    };
    writeJson(resolve(directory, 'state.json'), next);
    return { task_id: taskId, contract: resolve(directory, next.contract), changes, reopened: reopened.map(item => item.id), warnings,
      next: progressOf({ directory, state: next, task: after, scope }).next };
  });
}
