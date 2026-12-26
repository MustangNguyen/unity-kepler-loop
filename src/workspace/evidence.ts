import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { currentHead, gitInput, gitRead, type Workspace } from './discovery.js';
import type { LockMode } from './locks.js';

export function digestFile(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

const literal = '--literal-pathspecs';
const nulList = (output: string) => output.split('\0').filter(Boolean);

/** Hash worktree files the way Git would store them, so committing unchanged content keeps every blob ID. */
function worktreeBlobs(root: string, paths: string[]) {
  const blobs = new Map<string, string>();
  for (let start = 0; start < paths.length; start += 1000) {
    const batch = paths.slice(start, start + 1000);
    const input = batch.map(path => path.startsWith('"') ? `"${path.replace(/["\\]/g, '\\$&')}"` : path).join('\n') + '\n';
    const hashes = gitInput(root, input, 'hash-object', '--stdin-paths').trimEnd().split('\n');
    if (hashes.length !== batch.length) throw new Error('Git did not hash every candidate file.');
    batch.forEach((path, i) => blobs.set(path, hashes[i]));
  }
  return blobs;
}

/** Identify the in-scope content independently of HEAD, the index and Git status. */
export function candidateDigest(workspace: Pick<Workspace, 'path'>, targetPaths: string[]): string {
  const root = workspace.path;
  const tracked = new Map<string, { mode: string; blob: string; unmerged: boolean }>();
  for (const row of nulList(gitRead(root, literal, 'ls-files', '-s', '-z', '--', ...targetPaths))) {
    const tab = row.indexOf('\t');
    const [mode, blob, stage] = row.slice(0, tab).split(' ');
    tracked.set(row.slice(tab + 1), { mode, blob, unmerged: stage !== '0' });
  }
  const changed = new Set(nulList(gitRead(root, literal, 'ls-files', '-m', '-z', '--', ...targetPaths)));
  for (const [path, entry] of tracked) if (entry.unmerged || entry.mode === '160000') changed.add(path);
  const untracked = nulList(gitRead(root, literal, 'ls-files', '-o', '--exclude-standard', '-z', '--', ...targetPaths));
  const paths = [...new Set([...tracked.keys(), ...untracked])];
  const unsafe = paths.find(path => /[\r\n]/.test(path));
  if (unsafe !== undefined) throw new Error(`Candidate path contains a line break; rename it first: ${JSON.stringify(unsafe)}`);
  let fileMode = true;
  try { fileMode = gitRead(root, 'config', '--type=bool', 'core.fileMode').trim() !== 'false'; }
  catch { /* Git reports executable bits when the setting is absent. */ }

  const rows: [path: string, mode: string, blob: string][] = [];
  const files: { path: string; mode: string }[] = [];
  for (const path of paths) {
    const entry = tracked.get(path);
    if (entry && !changed.has(path)) {
      rows.push([path, entry.mode, entry.blob]);
      continue;
    }
    const physical = resolve(root, path);
    const stat = lstatSync(physical, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) {
      // A nested checkout: descend into its content, or keep the pinned commit when it is not checked out.
      const name = path.replace(/\/$/, '');
      if (existsSync(resolve(physical, '.git'))) rows.push([name, '160000', candidateDigest({ path: physical }, ['.'])]);
      else if (entry) rows.push([name, entry.mode, entry.blob]);
    } else if (stat.isSymbolicLink()) {
      rows.push([path, '120000', gitInput(root, readlinkSync(physical), 'hash-object', '--stdin').trim()]);
    } else {
      const mode = fileMode ? (stat.mode & 0o111 ? '100755' : '100644') : entry && !entry.unmerged ? entry.mode : '100644';
      files.push({ path, mode });
    }
  }
  const blobs = worktreeBlobs(root, files.map(file => file.path));
  for (const { path, mode } of files) rows.push([path, mode, blobs.get(path)!]);
  rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/** Controller state inside a checkout changes on every command, so it is not part of an agent's edits. */
function controllerPrefixes(workspace: Workspace, controllerRoot?: string) {
  if (!controllerRoot || !existsSync(controllerRoot)) return [];
  const path = relative(workspace.path, realpathSync(controllerRoot));
  if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return [];
  const root = path ? path.split(sep).join('/') + '/' : '';
  return [`${root}state/`, `${root}resources/tasks/`];
}

/** Capture the whole checkout, including the bytes of files that were already dirty. */
export function readOnlyFingerprint(workspace: Workspace, controllerRoot?: string) {
  return workspaceFingerprint(workspace, ['.'], controllerPrefixes(workspace, controllerRoot));
}

export function workspaceFingerprint(workspace: Workspace, targetPaths: string[], excluded: string[] = []) {
  const head = currentHead(workspace.path);
  const hash = createHash('sha256');
  hash.update(JSON.stringify([head, gitRead(workspace.path, 'status', '--short')]));
  const args = ['--literal-pathspecs'];
  const files = new Set([
    ...gitRead(workspace.path, ...args, 'ls-files', '-mdo', '--exclude-standard', '-z', '--', ...targetPaths).split('\0'),
    ...gitRead(workspace.path, ...args, 'diff', '--cached', '--name-only', '-z', '--', ...targetPaths).split('\0'),
  ].filter(file => file && !excluded.some(prefix => file.startsWith(prefix))));
  for (const file of [...files].sort()) {
    const path = resolve(workspace.path, file);
    let stat;
    try { stat = lstatSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const content = stat?.isSymbolicLink() ? readlinkSync(path) : stat?.isFile() ? digestFile(path) : null;
    hash.update(JSON.stringify([file, stat?.mode, content]));
  }
  return hash.digest('hex');
}

export function recordWorkspaceEvidence(
  workspace: Workspace, mode: LockMode, directory: string, agentId: string, targetPaths: string[], headBefore: string | null,
  report?: string, qaBasis?: string, releaseReceipt = false,
) {
  const head = currentHead(workspace.path);
  const status = gitRead(workspace.path, 'status', '--short');
  const file = resolve(directory, `${agentId}.workspace.json`);
  mkdirSync(directory, { recursive: true });
  const diff = mode !== 'read' && targetPaths.length ? resolve(directory, `${agentId}.diff`) : null;
  if (diff) {
    const args = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv'];
    const content = headBefore
      ? gitRead(workspace.path, ...args, headBefore, '--', ...targetPaths)
      : gitRead(workspace.path, ...args, '--cached', head ?? '--', ...(head ? ['--'] : []), ...targetPaths)
        + gitRead(workspace.path, ...args, '--', ...targetPaths);
    writeFileSync(diff, content);
  }
  const reportSha = report && existsSync(report) ? digestFile(report) : null;
  if (qaBasis && existsSync(file)) {
    const previous = JSON.parse(readFileSync(file, 'utf8'));
    if (previous.qa_basis !== qaBasis && previous.report_sha256 === reportSha) {
      throw new Error('QA report is from an older handoff. Rerun the checks and submit a new revision before unlocking.');
    }
  }
  const finalProof = report ? {
    report_sha256: reportSha,
    fingerprint: workspaceFingerprint(workspace, targetPaths),
    qa_basis: qaBasis,
  } : {};
  writeFileSync(file, JSON.stringify({ workspace, head_before: headBefore, head, status_short: status, diff, ...finalProof,
    ...(releaseReceipt ? { release_receipt: true } : {}), captured_at: new Date().toISOString() }, null, 2));
  return file;
}
