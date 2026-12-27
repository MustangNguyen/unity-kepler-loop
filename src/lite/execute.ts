import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { runCommand, type StopReason } from '../checks/run-command.js';
import { candidateDigest } from '../workspace/evidence.js';
import type { LiteCommand } from './contract.js';
import { readNunit, type TestResults } from './nunit.js';
import { resetRunner, runnerChanges, type Runner } from './runner.js';

export interface Execution {
  exit_code: number | null; duration_ms: number; log: string;
  reason?: StopReason | 'CHECKOUT_MUTATED' | 'REPORT_UNREADABLE' | 'NO_TESTS';
  detail?: string; report?: string; tests?: TestResults;
  /** Tracked files the command changed inside the runner. Unity does this by itself. */
  runner_changes?: string[];
}

export interface Place { checkout: string; scope: string[]; commit: string; runner?: Runner; directory: string; signal: AbortSignal }

export async function execute(command: LiteCommand & { command: string }, place: Place): Promise<Execution> {
  const inRunner = command.where === 'runner';
  const project = inRunner ? place.runner!.path : place.checkout;
  if (inRunner) resetRunner(place.runner!, place.commit);
  mkdirSync(place.directory, { recursive: true });
  const log = resolve(place.directory, `${command.name}.log`);
  const report = command.report ? resolve(place.directory, `${command.name}.xml`) : undefined;
  const line = command.command.replaceAll('{project}', () => project).replaceAll('{report}', () => report ?? '');
  const before = inRunner ? undefined : candidateDigest({ path: place.checkout }, place.scope);
  console.error(`[lite] ${command.name} (${command.where}): ${line}`);
  const run = await runCommand({ command: line, timeout_seconds: command.timeout_seconds! }, project, log, place.signal);
  appendFileSync(log, `\n[lite] ${line}\n[lite] ${run.reason ?? `exit code ${run.exit_code}`} after ${run.duration_ms} ms\n`);
  const result: Execution = { ...run, log, ...(report ? { report } : {}) };
  if (inRunner) result.runner_changes = runnerChanges(place.runner!);
  if (report && existsSync(report)) {
    try { result.tests = readNunit(report); } catch (error) { result.detail = (error as Error).message; }
  } else if (report) result.detail = 'The command did not write its test report.';
  if (result.reason) return result;
  if (before !== undefined && candidateDigest({ path: place.checkout }, place.scope) !== before) result.reason = 'CHECKOUT_MUTATED';
  else if (report && !result.tests) result.reason = 'REPORT_UNREADABLE';
  else if (result.tests && !Object.keys(result.tests).length) result.reason = 'NO_TESTS';
  return result;
}

/** Stop the running command when the user interrupts the CLI. */
export async function interruptible<T>(work: (signal: AbortSignal) => Promise<T>) {
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try { return await work(abort.signal); } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
