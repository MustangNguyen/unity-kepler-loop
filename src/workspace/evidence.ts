import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { currentHead, gitRead, type Workspace } from './discovery.js';
import type { LockMode } from './locks.js';

export function digestFile(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function workspaceFingerprint(workspace: Workspace, targetPaths: string[]) {
  const head = currentHead(workspace.path);
  const hash = createHash('sha256');
  hash.update(JSON.stringify([head, gitRead(workspace.path, 'status', '--short')]));
  const args = ['--literal-pathspecs'];
  const files = new Set([
    ...gitRead(workspace.path, ...args, 'ls-files', '-mdo', '--exclude-standard', '-z', '--', ...targetPaths).split('\0'),
    ...gitRead(workspace.path, ...args, 'diff', '--cached', '--name-only', '-z', '--', ...targetPaths).split('\0'),
  ].filter(Boolean));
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
