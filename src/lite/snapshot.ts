import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { digestFile } from '../workspace/evidence.js';
import { isInside } from './contract.js';
import { git, gitList, gitSucceeds } from './git.js';

export const snapshotIdentity = {
  GIT_AUTHOR_NAME: 'kepler-lite', GIT_AUTHOR_EMAIL: 'kepler-lite@localhost',
  GIT_COMMITTER_NAME: 'kepler-lite', GIT_COMMITTER_EMAIL: 'kepler-lite@localhost',
};

/** Commit HEAD plus the current in-scope content without touching the user's index, branch or files. */
export function createSnapshot(root: string, scope: string[], ref: string) {
  const temporary = mkdtempSync(join(tmpdir(), 'kepler-lite-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(temporary, 'index') };
    const head = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    const index = resolve(root, git(root, ['rev-parse', '--git-path', 'index']).trimEnd());
    // Starting from the real index keeps its file times, so Git only reads files that changed.
    if (existsSync(index)) copyFileSync(index, env.GIT_INDEX_FILE);
    git(root, ['read-tree', '--reset', head], { env });
    const paths = [...new Set(gitList(root, ['ls-files', '-m', '-d', '-o', '--exclude-standard', '-z', '--', ...scope], env))];
    const nested = paths.find(path => path.endsWith('/'));
    if (nested) throw new Error(`A nested Git repository cannot be checked: ${nested}`);
    if (paths.length) git(root, ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { env, input: paths.join('\0') + '\0' });
    const tree = git(root, ['write-tree'], { env }).trim();
    const commit = git(root, ['commit-tree', tree, '-p', head, '-m', `Kepler lite snapshot ${ref}`], { env: snapshotIdentity }).trim();
    git(root, ['update-ref', ref, commit]);
    return { commit, head };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

export interface Change { status: string; path: string }

export function changesBetween(root: string, from: string, to: string): Change[] {
  const fields = gitList(root, ['diff', '--name-status', '--no-renames', '-z', from, to]);
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ status: fields[i], path: fields[i + 1] });
  return changes;
}

export const diffBetween = (root: string, from: string, to: string) =>
  git(root, ['diff', '--no-ext-diff', '--no-textconv', from, to]);

/** Whether the scope differs from a commit, including untracked files. */
export function scopeDiffers(root: string, scope: string[], commit: string) {
  return !gitSucceeds(root, ['diff', '--quiet', commit, '--', ...scope]) ||
    gitList(root, ['ls-files', '-o', '--exclude-standard', '-z', '--', ...scope]).length > 0;
}

export const uncommitted = (root: string, scope: string[]) =>
  gitList(root, ['status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '-z', '--', ...scope]).map(row => row.slice(3));

function contentOf(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return 'missing';
  if (stat.isSymbolicLink()) return `link:${createHash('sha256').update(readlinkSync(path)).digest('hex')}`;
  return stat.isFile() ? digestFile(path) : 'directory';
}

export function dirtyPaths(root: string) {
  return gitList(root, ['status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '-z']).map(row => row.slice(3));
}

/** Remember files that were already dirty outside the scope, so they are not blamed on the task. */
export function recordOutside(root: string, scope: string[]): Record<string, string> {
  return Object.fromEntries(dirtyPaths(root).filter(path => !isInside(path, scope)).map(path => [path, contentOf(resolve(root, path))]));
}

/** Out-of-scope files that changed since the task started, whether or not they were committed. */
export function changedOutside(root: string, scope: string[], recorded: Record<string, string>, base: string, head: string) {
  const committed = changesBetween(root, base, head).map(item => item.path).filter(path => !isInside(path, scope));
  const candidates = new Set([...committed, ...Object.keys(recorded), ...dirtyPaths(root).filter(path => !isInside(path, scope))]);
  return [...candidates].filter(path => recorded[path] !== contentOf(resolve(root, path))).sort();
}
