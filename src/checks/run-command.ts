import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';

export type StopReason = 'TIMEOUT' | 'START_FAILED' | 'INTERRUPTED';

function killTree(pid: number) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* The group already exited. */ }
}

/** Run a shell command, writing its output to a new log file, and stop its whole process tree on timeout or abort. */
export async function runCommand(command: { command: string; timeout_seconds: number }, cwd: string, log: string, signal: AbortSignal) {
  const started = Date.now();
  const output = openSync(log, 'wx');
  try {
    const child = spawn(command.command, { shell: true, cwd, stdio: ['ignore', output, output], detached: process.platform !== 'win32', windowsHide: true });
    return await new Promise<{ exit_code: number | null; duration_ms: number; reason?: StopReason }>(done => {
      let reason: StopReason | undefined;
      let grace: NodeJS.Timeout | undefined;
      const finish = (exit_code: number | null) => {
        clearTimeout(timer);
        clearTimeout(grace);
        signal.removeEventListener('abort', interrupt);
        done({ exit_code, duration_ms: Date.now() - started, ...(reason ? { reason } : {}) });
      };
      const stop = (why: StopReason) => {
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
