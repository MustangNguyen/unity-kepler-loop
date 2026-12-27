import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, uptime } from 'node:os';
import { dirname, resolve } from 'node:path';
import { taskIdSchema } from '../validation/schemas.js';
import type { TestResults } from './nunit.js';

/** A milestone the CLI accepted. Its base is where its own diff starts. */
export interface Completed { id: string; base: string; commit: string; run: number; at: string; approval?: string }
export interface FieldChange { field: string; from?: unknown; to?: unknown }
export interface Amendment { at: string; reason: string; changes: FieldChange[]; reopened: string[]; warnings: string[] }
export interface Sync { at: string; commit: string; from: string; to: string; warnings: string[] }

export interface LiteState {
  schema_version: 1; task_id: string; checkout: string; branch: string; created_at: string;
  /** Folder with the approved task.json and its inputs. Replacing this one value switches the contract. */
  contract: string; contract_sha256: string; inputs: Record<string, string>;
  /** Result files. The captured one replaces the initial one once a captures_baseline milestone is done. */
  baseline: { initial: string; captured?: string };
  base_commit: string;
  /** Where the diff of the milestone in progress starts. */
  milestone_base: string;
  /** Latest real commit of the task branch the CLI relied on. */
  last_commit: string;
  outside: Record<string, string>;
  completed: Completed[]; amendments: Amendment[]; syncs: Sync[];
  /** Results up to this run were measured against an older contract or base. */
  stale_through_run: number;
  closed?: { result: 'accepted' | 'rejected'; at: string };
}
export interface Baseline { commit: string; commands: Record<string, { status: 'PASS' | 'KNOWN_FAILURES'; tests?: TestResults }> }

export const liteRoot = (controllerRoot: string) => resolve(controllerRoot, 'resources/lite');
export const taskDirectory = (controllerRoot: string, taskId: string) => resolve(liteRoot(controllerRoot), taskIdSchema.parse(taskId));
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const readJson = <T>(path: string) => JSON.parse(readFileSync(path, 'utf8')) as T;

export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
  renameSync(temporary, path);
}

export function prepareLiteRoot(controllerRoot: string) {
  const root = liteRoot(controllerRoot);
  mkdirSync(root, { recursive: true });
  const ignore = resolve(root, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  return root;
}

export function readState(directory: string): LiteState {
  const path = resolve(directory, 'state.json');
  if (!existsSync(path)) throw new Error(`Lite task not found or init did not finish: ${directory}`);
  return readJson<LiteState>(path);
}

export function openTaskOn(controllerRoot: string, checkout: string) {
  const root = liteRoot(controllerRoot);
  if (!existsSync(root)) return;
  return readdirSync(root).filter(id => existsSync(resolve(root, id, 'state.json')))
    .map(id => readState(resolve(root, id))).find(state => state.checkout === checkout && !state.closed);
}

/** Create the next numbered folder. Creating it is what claims the number. */
export function nextDirectory(parent: string) {
  mkdirSync(parent, { recursive: true });
  const number = Math.max(0, ...readdirSync(parent).filter(name => /^\d+/.test(name)).map(name => parseInt(name, 10))) + 1;
  const name = String(number).padStart(3, '0');
  mkdirSync(resolve(parent, name));
  return { number, name, path: resolve(parent, name) };
}

interface Holder { token: string; pid: number; hostname: string; started_at: string }

function abandoned(holder: Holder) {
  if (holder.hostname !== hostname()) return false;
  if (Date.parse(holder.started_at) < Date.now() - uptime() * 1000 - 5000) return true;
  try { process.kill(holder.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** Hold a lock file while work runs. A lock left by a dead process on this machine is taken over. */
export async function withLock<T>(path: string, label: string, work: () => Promise<T>): Promise<T> {
  const mine: Holder = { token: randomUUID(), pid: process.pid, hostname: hostname(), started_at: new Date().toISOString() };
  const read = () => { try { return readJson<Holder>(path); } catch { return undefined; } };
  const create = () => {
    try { writeFileSync(path, JSON.stringify(mine), { flag: 'wx' }); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  };
  mkdirSync(dirname(path), { recursive: true });
  if (!create()) {
    const holder = read();
    if (holder && abandoned(holder) && read()?.token === holder.token) rmSync(path, { force: true });
    if (!create()) {
      throw new Error(`${label} is busy${holder ? ` (process ${holder.pid} on ${holder.hostname} since ${holder.started_at})` : ''}. Lock file: ${path}`);
    }
  }
  try { return await work(); } finally { if (read()?.token === mine.token) rmSync(path, { force: true }); }
}
