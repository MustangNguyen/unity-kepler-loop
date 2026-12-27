import { execFileSync, spawn } from 'node:child_process';

function gitEnv(extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[key];
  return { ...env, ...extra };
}

/** Run Git without inheriting a repository or index from the caller. Pathspecs are literal, except in grep. */
export function git(cwd: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}) {
  // check-ignore already reads names literally and refuses the option. Searches need patterns.
  return execFileSync('git', [...(['check-ignore', 'grep'].includes(args[0]) ? [] : ['--literal-pathspecs']), ...args], {
    cwd, env: gitEnv(options.env), encoding: 'utf8', input: options.input, maxBuffer: 256 * 1024 * 1024, windowsHide: true,
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

export const gitList = (cwd: string, args: string[], env?: Record<string, string>) =>
  git(cwd, args, { env }).split('\0').filter(Boolean);

export function gitSucceeds(cwd: string, args: string[]) {
  try { git(cwd, args); return true; } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

/** For checkouts that take minutes, so other work can run at the same time. */
export function gitAsync(cwd: string, args: string[]) {
  return new Promise<void>((done, fail) => {
    const child = spawn('git', args, { cwd, env: gitEnv(), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { tail = (tail + chunk).slice(-4000); });
    child.once('error', fail);
    child.once('close', code => code === 0 ? done() : fail(new Error(`git ${args[0]} failed (${code}): ${tail.trim()}`)));
  });
}

export const isIgnored = (root: string, path: string) => gitSucceeds(root, ['check-ignore', '-q', '--', path]);

/**
 * Whether Git ignores what a folder holds, even before the folder exists. Asking about a child is needed because
 * "name/" also matches a stray blank rule, such as an empty line that kept its carriage return.
 */
export const isFolderIgnored = (root: string, path: string) => isIgnored(root, `${path}/kepler-lite-probe`);

export function ignoredAmong(root: string, paths: string[]) {
  if (!paths.length) return new Set<string>();
  try { return new Set(git(root, ['check-ignore', '-z', '--stdin'], { input: paths.join('\0') + '\0' }).split('\0').filter(Boolean)); }
  catch (error) { if ((error as { status?: number }).status === 1) return new Set<string>(); throw error; }
}
