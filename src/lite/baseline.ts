import { resolve } from 'node:path';
import type { LiteCommand } from './contract.js';
import { execute, interruptible } from './execute.js';
import { runnerLock, type Runner } from './runner.js';
import { nextDirectory, withLock, writeJson, type Baseline } from './store.js';

/** Run regression commands on code the task has not changed, and remember which tests passed. */
export async function measureBaseline(input: {
  directory: string; checkout: string; scope: string[]; commit: string; commands: LiteCommand[]; runner?: Runner; mayBeEmpty: boolean;
}) {
  const target = nextDirectory(resolve(input.directory, 'baseline'));
  const commands: Baseline['commands'] = {};
  const problems: string[] = [];
  const runAll = () => interruptible(async signal => {
    for (const command of input.commands) {
      if (!command.command) continue;
      if (signal.aborted) { problems.push(`${command.name}: INTERRUPTED`); continue; }
      const run = await execute({ ...command, command: command.command }, { ...input, directory: target.path, signal });
      const failed = Object.values(run.tests ?? {}).filter(result => result === 'Failed').length;
      const reason = run.reason === 'NO_TESTS' && input.mayBeEmpty ? undefined : run.reason;
      if (reason) problems.push(`${command.name}: ${reason}${run.detail ? ` (${run.detail})` : ''}. Log: ${run.log}`);
      else if (run.exit_code !== 0 && !failed) problems.push(`${command.name}: exit code ${run.exit_code} on unchanged code. Log: ${run.log}`);
      else commands[command.name] = { status: failed ? 'KNOWN_FAILURES' : 'PASS', ...(run.tests ? { tests: run.tests } : {}) };
    }
  });
  if (input.runner && input.commands.some(item => item.where === 'runner')) await withLock(runnerLock(input.runner), 'The runner', runAll);
  else await runAll();
  if (problems.length) {
    writeJson(resolve(target.path, 'problems.json'), problems);
    throw new Error(`The baseline failed, so nothing was changed:\n${problems.map(item => `- ${item}`).join('\n')}`);
  }
  return { path: target.path, name: `baseline/${target.name}`, commands };
}

/** Save a baseline in its own folder and return the path to keep in state.json. */
export function saveBaseline(directory: string, baseline: Baseline, folder?: string) {
  const name = folder ?? `baseline/${nextDirectory(resolve(directory, 'baseline')).name}`;
  writeJson(resolve(directory, name, 'result.json'), baseline);
  return `${name}/result.json`;
}

export const summarizeBaseline = (commands: Baseline['commands']) => Object.fromEntries(Object.entries(commands).map(([name, item]) => [name, {
  status: item.status, ...(item.tests ? { tests: Object.keys(item.tests).length,
    known_failures: Object.keys(item.tests).filter(test => item.tests![test] === 'Failed') } : {}),
}]));

export const hasPassingTest = (commands: Baseline['commands']) =>
  Object.values(commands).some(item => Object.values(item.tests ?? {}).includes('Passed'));
