import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { hostname, uptime } from 'node:os';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent, latestEvent } from '../state/events.js';
import { getTask } from '../state/state-machine.js';
import type { TaskContract } from '../validation/schemas.js';
import { digestFile } from '../workspace/evidence.js';
import { acquireWorkspaceLock, releaseWorkspaceLock } from '../workspace/locks.js';
import { currentCandidate, hasRuntimeBindings } from './handoff.js';

type Context = { taskId: string; round: number; resources: string; contract: TaskContract };
type Command = TaskContract['validation_commands'][number];
export interface CheckReceipt {
  round: number; name: string; command_sha256: string; candidate_digest: string; status: 'PASS' | 'FAIL';
  exit_code: number | null; duration_ms: number; log_path: string; log_sha256: string;
  reason?: 'TIMEOUT' | 'START_FAILED' | 'INTERRUPTED' | 'CHECKOUT_MUTATED'; candidate_digest_after?: string;
}
export interface CheckState { name: string; command: string; status: 'PASS' | 'FAIL' | 'MISSING'; receipt?: CheckReceipt }

export const CHECK_AGENT = 'controller-checks';
const commandDigest = (command: string) => createHash('sha256').update(command).digest('hex');

function requiredCommands(db: DatabaseSync, c: Context) {
  // Play Mode capture already produced its own registered evidence for this candidate.
  const captured = c.contract.validation_commands.some(item => item.name === 'runtime-binding-capture') && hasRuntimeBindings(db, c);
  return c.contract.validation_commands.filter(item => !captured || item.name !== 'runtime-binding-capture');
}

function logIntact(resources: string, receipt: CheckReceipt) {
  try { return digestFile(resolve(resources, receipt.log_path)) === receipt.log_sha256; }
  catch { return false; }
}

/** The latest receipt for the exact command and candidate decides, whichever round recorded it. */
export function checkStates(db: DatabaseSync, c: Context, candidate: string): CheckState[] {
  const receipts = db.prepare("SELECT payload FROM events WHERE task_id=? AND event_type='CHECK_RECEIPT' ORDER BY id DESC")
    .all(c.taskId).map(row => JSON.parse(String(row.payload)) as CheckReceipt);
  return requiredCommands(db, c).map(({ name, command }) => {
    const sha = commandDigest(command);
    const receipt = receipts.find(item => item.command_sha256 === sha &&
      (item.candidate_digest === candidate || item.candidate_digest_after === candidate));
    const status = !receipt || (receipt.status === 'PASS' && !logIntact(c.resources, receipt)) ? 'MISSING' : receipt.status;
    return { name, command, status, receipt };
  });
}

/** Give the repairing agent the failure itself, since every report can still say PASS. */
export function describeFailedChecks(resources: string, states: CheckState[]) {
  return states.filter(item => item.status === 'FAIL').map(({ name, command, receipt }) => {
    let tail = '';
    try { tail = readFileSync(resolve(resources, receipt!.log_path), 'utf8').slice(-4000); } catch { /* The path is still reported. */ }
    return `Validation command ${name} (${command}) failed: ${receipt!.reason ?? `exit code ${receipt!.exit_code}`}. Log ${receipt!.log_path} ends with:\n${tail}`;
  }).join('\n');
}

/** Release a lock left by a run-checks process that can no longer be running. */
export function reclaimCheckLock(db: DatabaseSync, taskId: string) {
  const lock = staleCheckLock(db, taskId);
  if (!lock) return;
  releaseWorkspaceLock(db, taskId, lock.token, () =>
    appendEvent(db, taskId, 'CHECK_RUN_RECLAIMED', { round: lock.round }));
}

export function staleCheckLock(db: DatabaseSync, taskId: string) {
  const lock = db.prepare('SELECT token,round FROM workspace_locks WHERE task_id=? AND agent_id=?').get(taskId, CHECK_AGENT) as
    { token: string; round: number } | undefined;
  const run = lock && latestEvent(db, taskId, 'CHECK_RUN_STARTED', lock.round)?.payload;
  if (!lock || run?.hostname !== hostname()) return;
  const rebooted = Date.parse(run.started_at) < Date.now() - uptime() * 1000 - 5000;
  if (rebooted) return lock;
  try { process.kill(run.pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return lock; }
}

function killTree(pid: number) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* The group already exited. */ }
}

async function runCommand(command: Command, cwd: string, log: string, signal: AbortSignal) {
  const started = Date.now();
  const output = openSync(log, 'wx');
  try {
    const child = spawn(command.command, { shell: true, cwd, stdio: ['ignore', output, output], detached: process.platform !== 'win32', windowsHide: true });
    return await new Promise<{ exit_code: number | null; duration_ms: number; reason?: CheckReceipt['reason'] }>(done => {
      let reason: CheckReceipt['reason'];
      let grace: NodeJS.Timeout | undefined;
      const finish = (exit_code: number | null) => {
        clearTimeout(timer);
        clearTimeout(grace);
        signal.removeEventListener('abort', interrupt);
        done({ exit_code, duration_ms: Date.now() - started, ...(reason ? { reason } : {}) });
      };
      const stop = (why: CheckReceipt['reason']) => {
        if (reason || child.exitCode !== null || child.pid === undefined) return;
        reason = why;
        killTree(child.pid);
        grace = setTimeout(() => finish(null), 10_000);
      };
      const interrupt = () => stop('INTERRUPTED');
      const timer = setTimeout(() => stop('TIMEOUT'), command.timeout_seconds * 1000);
      signal.addEventListener('abort', interrupt);
      child.once('error', () => { reason ??= 'START_FAILED'; finish(null); });
      child.once('exit', code => finish(reason ? null : code));
      if (signal.aborted) interrupt();
    });
  } finally { closeSync(output); }
}

/** Run the approved validation commands and record what the CLI observed. */
export async function runChecks(db: DatabaseSync, c: Context, sessionPath: string, options: { name?: string; unity?: boolean } = {}) {
  const commands = requiredCommands(db, c).filter(item => options.name === undefined || item.name === options.name);
  if (options.name !== undefined && !commands.length) throw new Error(`Unknown validation command: ${options.name}.`);
  reclaimCheckLock(db, c.taskId);
  const lock = acquireWorkspaceLock(db, {
    taskId: c.taskId, round: c.round, agentId: CHECK_AGENT, mode: options.unity ? 'unity' : 'write', sessionPath,
  }, () => {
    const task = getTask(db, c.taskId);
    if (task?.current_round !== c.round || !['REVIEWING', 'INTEGRATING'].includes(task.status)) {
      throw new Error('run-checks requires a collected review round or an active integration.');
    }
    const held = db.prepare('SELECT agent_id FROM workspace_locks WHERE task_id=? LIMIT 1').get(c.taskId);
    if (held) throw new Error(`LOCK_BUSY: wait for ${held.agent_id} to release its lock.`);
    appendEvent(db, c.taskId, 'CHECK_RUN_STARTED', { round: c.round, pid: process.pid, hostname: hostname(), started_at: new Date().toISOString() });
  });
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const candidate = currentCandidate(db, c);
    const states = new Map(checkStates(db, c, candidate).map(item => [item.name, item]));
    const directory = `evidence/round-${String(c.round).padStart(3, '0')}/checks`;
    mkdirSync(resolve(c.resources, directory), { recursive: true });
    const checks: (Partial<CheckReceipt> & { name: string; status: string; reused?: boolean })[] = [];
    for (const command of commands) {
      const known = states.get(command.name);
      if (known?.status === 'PASS') {
        checks.push({ name: command.name, status: 'PASS', reused: true, log_path: known.receipt!.log_path });
        continue;
      }
      console.error(`[run-checks] ${command.name}: ${command.command}`);
      const log_path = `${directory}/${command.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60)}-${randomUUID()}.log`;
      const log = resolve(c.resources, log_path);
      const result = await runCommand(command, lock.workspace.path, log, abort.signal);
      appendFileSync(log, `\n[run-checks] ${command.command}\n[run-checks] ${result.reason ?? `exit code ${result.exit_code}`} after ${result.duration_ms} ms\n`);
      const after = currentCandidate(db, c);
      const mutated = after !== candidate;
      const receipt: CheckReceipt = {
        round: c.round, name: command.name, command_sha256: commandDigest(command.command), candidate_digest: candidate,
        status: result.exit_code === 0 && !mutated ? 'PASS' : 'FAIL', ...result, log_path, log_sha256: digestFile(log),
        ...(mutated ? { reason: 'CHECKOUT_MUTATED' as const, candidate_digest_after: after } : {}),
      };
      appendEvent(db, c.taskId, 'CHECK_RECEIPT', { ...receipt });
      checks.push(receipt);
      if (mutated || abort.signal.aborted) break;
    }
    const status = checks.length === commands.length && checks.every(item => item.status === 'PASS') ? 'PASS' as const : 'FAIL' as const;
    return { status, round: c.round, candidate_digest: candidate, checks };
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    releaseWorkspaceLock(db, c.taskId, lock.token);
  }
}
