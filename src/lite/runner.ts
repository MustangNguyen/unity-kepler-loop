import { spawn } from 'node:child_process';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, realpathSync, rmSync, statSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { checkoutRoot } from '../workspace/discovery.js';
import { git, gitAsync, gitList, isFolderIgnored, isIgnored } from './git.js';
import { liteRoot, prepareLiteRoot, readJson, writeJson } from './store.js';

export interface Runner { path: string; git_dir: string; common_dir: string; copied: string[]; created_at: string }

const registry = (controllerRoot: string) => resolve(liteRoot(controllerRoot), 'runners.json');
const readRunners = (controllerRoot: string): Runner[] => existsSync(registry(controllerRoot)) ? readJson<Runner[]>(registry(controllerRoot)) : [];
const absoluteGitDir = (root: string) => realpathSync(git(root, ['rev-parse', '--absolute-git-dir']).trimEnd());
export const commonGitDir = (root: string) => realpathSync(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd());

function contains(parent: string, child: string) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Folders that hold a Unity project, relative to the repository root. */
export const unityProjects = (root: string) => gitList(root, ['ls-files', '-z'])
  .filter(path => /(^|\/)ProjectSettings\/ProjectVersion\.txt$/.test(path)).map(path => dirname(dirname(path)));

/** Unity keeps this file open and unshareable on Windows. Elsewhere its presence is the only sign. */
export function unityIsOpen(project: string) {
  const lock = resolve(project, 'Temp/UnityLockfile');
  try { closeSync(openSync(lock, 'r+')); return process.platform !== 'win32'; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

const rebuilt = ['Bee', 'BuildCache', 'PlayerDataCache'];

async function copyLibrary(source: string, target: string) {
  const from = resolve(source, 'Library'), to = resolve(target, 'Library');
  const database = resolve(from, 'ArtifactDB');
  const stamp = () => existsSync(database) ? statSync(database).mtimeMs : 0;
  const before = stamp();
  let opened = unityIsOpen(source);
  const watch = setInterval(() => { opened ||= unityIsOpen(source); }, 1000);
  try {
    if (process.platform === 'win32') {
      await new Promise<void>((done, fail) => {
        const threads = String(Math.min(16, availableParallelism()));
        const child = spawn('robocopy', [from, to, '/E', '/XJ', '/XD', ...rebuilt.map(name => resolve(from, name)),
          '/R:1', '/W:1', `/MT:${threads}`, '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { stdio: 'ignore', windowsHide: true });
        child.once('error', fail);
        // Robocopy uses exit codes below 8 for success.
        child.once('close', code => code !== null && code < 8 ? done() : fail(new Error(`Copying Library failed (robocopy ${code}).`)));
      });
    } else await cp(from, to, { recursive: true, filter: path => !(dirname(path) === from && rebuilt.includes(basename(path))) });
  } finally { clearInterval(watch); }
  if (!opened && !unityIsOpen(source) && stamp() === before) return true;
  // The copy is ours, and a Library copied while Unity writes to it cannot be trusted.
  rmSync(to, { recursive: true, force: true });
  return false;
}

export async function initRunner(controllerRoot: string, cwd: string, options: { path: string; copy: string[]; libraryFrom?: string }) {
  const checkout = checkoutRoot(cwd);
  const common = commonGitDir(checkout);
  const path = resolve(cwd, options.path);
  if (existsSync(path)) throw new Error(`The runner path already exists: ${path}`);
  if (contains(checkout, path)) throw new Error('The runner must be outside the checkout.');
  const current = readRunners(controllerRoot).find(item => item.common_dir === common);
  if (current && existsSync(current.path)) throw new Error(`This repository already has a runner: ${current.path}`);
  const projects = unityProjects(checkout);
  for (const project of projects) {
    const library = project === '.' ? 'Library' : `${project}/Library`;
    if (!isFolderIgnored(checkout, library)) throw new Error(`Git does not ignore ${library}. Cleaning the runner would delete it.`);
  }
  const copied = options.copy.map(item => {
    const file = resolve(checkout, item);
    const name = relative(checkout, file).split(sep).join('/');
    if (file === checkout || !contains(checkout, file) || !existsSync(file)) throw new Error(`--copy must name an existing path inside the checkout: ${item}`);
    if (!isIgnored(checkout, name)) throw new Error(`--copy is only for files Git ignores: ${item}`);
    return name;
  });
  let source: string | undefined;
  if (options.libraryFrom) {
    source = checkoutRoot(resolve(cwd, options.libraryFrom));
    if (commonGitDir(source) !== common) throw new Error('--library-from must be a worktree of the same repository.');
    if (!projects.length) throw new Error('--library-from needs a Unity project in this repository.');
    for (const project of projects) {
      if (!existsSync(resolve(source, project, 'Library'))) throw new Error(`No Library to copy in ${resolve(source, project)}.`);
      if (unityIsOpen(resolve(source, project))) throw new Error(`Unity has ${resolve(source, project)} open. Close it before copying its Library.`);
    }
  }
  prepareLiteRoot(controllerRoot);
  mkdirSync(dirname(path), { recursive: true });
  const warnings: string[] = [];
  git(checkout, ['worktree', 'add', '--no-checkout', '--detach', path, 'HEAD']);
  try {
    const results = await Promise.allSettled([
      gitAsync(path, ['reset', '--hard', '--quiet', 'HEAD']),
      ...(source ? projects.map(async project => {
        if (!await copyLibrary(resolve(source, project), resolve(path, project))) {
          warnings.push(`Unity opened ${resolve(source, project)} during the copy, so its Library was discarded. The first run will import everything.`);
        }
      }) : []),
    ]);
    // Wait for both before cleaning up, so nothing is still writing into the folder.
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    for (const item of copied) cpSync(resolve(checkout, item), resolve(path, item), { recursive: true });
    if (gitList(path, ['ls-files', '-s', '-z']).some(row => row.startsWith('160000 '))) warnings.push('This repository has submodules. The runner does not check them out.');
    const runner: Runner = { path: realpathSync(path), git_dir: absoluteGitDir(path), common_dir: common, copied, created_at: new Date().toISOString() };
    writeJson(registry(controllerRoot), [...readRunners(controllerRoot).filter(item => item.common_dir !== common), runner]);
    return { ...runner, library_from: source ?? null, warnings };
  } catch (error) {
    git(checkout, ['worktree', 'remove', '--force', path]);
    throw error;
  }
}

/** Find the registered runner and prove it is still the disposable worktree this CLI created. */
export function runnerFor(controllerRoot: string, checkout: string): Runner {
  const common = commonGitDir(checkout);
  const runner = readRunners(controllerRoot).find(item => item.common_dir === common);
  if (!runner) throw new Error('No runner is registered for this repository. Create one with lite runner-init --path PATH.');
  if (!existsSync(runner.path)) throw new Error(`The registered runner is missing: ${runner.path}`);
  const gitDir = absoluteGitDir(runner.path);
  if (checkoutRoot(runner.path) !== runner.path || runner.path === checkout || gitDir !== runner.git_dir ||
      gitDir === common || commonGitDir(runner.path) !== common) {
    throw new Error(`The registered runner is not the worktree this CLI created: ${runner.path}`);
  }
  if (git(runner.path, ['branch', '--show-current']).trim()) throw new Error(`The runner has a branch checked out, so it may hold someone's work: ${runner.path}`);
  return runner;
}

export const runnerLock = (runner: Runner) => resolve(runner.git_dir, 'kepler-lite.lock');

/** Reset the runner to one commit. Ignored files such as Library stay. */
export function resetRunner(runner: Runner, commit: string) {
  for (const project of unityProjects(runner.path)) {
    if (unityIsOpen(resolve(runner.path, project))) throw new Error(`Unity has the runner open: ${resolve(runner.path, project)}`);
  }
  git(runner.path, ['checkout', '--quiet', '--force', '--detach', commit]);
  git(runner.path, ['clean', '-fdq']);
}

export const runnerChanges = (runner: Runner) =>
  gitList(runner.path, ['status', '--porcelain=v1', '--no-renames', '-z']).map(row => row.slice(3));
