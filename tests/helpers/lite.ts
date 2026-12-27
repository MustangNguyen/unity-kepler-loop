import type { TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { advanceTask } from '../../src/lite/advance.js';
import { amendTask } from '../../src/lite/amend.js';
import { checkTask } from '../../src/lite/check.js';
import { closeTask } from '../../src/lite/close.js';
import { initTask } from '../../src/lite/init.js';
import { reviewTask } from '../../src/lite/review.js';
import { taskStatus } from '../../src/lite/status.js';
import { syncTask } from '../../src/lite/sync.js';

/** Turns lines such as "Suite.Test=Passed" into an NUnit report, the way Unity would report real tests. */
const fakeUnity = `
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
const [project, report] = process.argv.slice(2);
const folder = project + '/Game/Tests';
const lines = existsSync(folder) ? readdirSync(folder).filter(f => f.endsWith('.txt')).flatMap(f => readFileSync(folder + '/' + f, 'utf8').split(/\\r?\\n/)).filter(Boolean) : [];
const cases = lines.map(line => { const [name, result] = line.split('='); return '<test-case fullname="' + name + '" result="' + result + '"><output><![CDATA[<test-case fullname="fake" result="Failed">]]></output></test-case>'; });
if (existsSync(project + '/touch-tracked')) writeFileSync(project + '/outside.txt', 'edited by the tool');
writeFileSync(report, '<?xml version="1.0"?><test-run result="x">' + cases.join('') + '</test-run>');
process.exit(lines.some(line => line.endsWith('=Failed')) ? 2 : 0);
`;

export function liteProject(t: TestContext) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'kepler-lite-test-')));
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const checkout = join(temp, 'checkout'), controller = join(temp, 'controller');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), content);
  };
  mkdirSync(checkout);
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  write('.gitignore', 'Library/\nlocal.cfg\n\r\n');
  write('outside.txt', 'original\n');
  write('Game/code.txt', 'one\n');
  write('Game/removed.txt', 'bye\n');
  write('Game/Tests/base.txt', 'Suite.Good=Passed\nSuite.Other(1)=Passed\nSuite.Broken=Failed\n');
  write('fake-unity.mjs', fakeUnity);
  git('add', '-A');
  git('commit', '-q', '-m', 'Initial');
  git('checkout', '-q', '-b', 'task');

  const report = (where: 'checkout' | 'runner' = 'checkout', name = 'tests') =>
    ({ name, where, command: 'node "{project}/fake-unity.mjs" "{project}" "{report}"', report: 'nunit', timeout_seconds: 60 });
  const task = (extra: Record<string, unknown> = {}) => {
    writeFileSync(join(temp, 'ticket.md'), '# Ticket');
    const file = join(temp, 'task.json');
    writeFileSync(file, JSON.stringify({
      schema_version: 1, task_id: 'demo', type: 'refactor', request: 'ticket.md', target_paths: ['Game'], test_paths: ['Game/Tests'],
      regression: [report()],
      milestones: [{ id: 'one', goal: 'Work', acceptance: [{ id: 'AC1', text: 'Works', verify: { check: 'tests', tests: ['Suite.Good'] } }] }],
      ...extra,
    }));
    return file;
  };
  return { temp, checkout, controller, git, write, report, task };
}

type Project = ReturnType<typeof liteProject>;

/** Drives a task the way its agents would, through the same functions the CLI calls. */
export function liteDriver(p: Project) {
  const file = join(p.temp, 'review.json');
  type Open = Exclude<ReturnType<typeof taskStatus>, { closed: unknown }>;
  const status = () => taskStatus(p.controller, 'demo') as Open;
  let needs: Open['review_needs'];
  const check = (final = false) => checkTask(p.controller, p.checkout, 'demo', { final });
  const review = (extra: Record<string, unknown> = {}, final = false) => {
    // Keep the last known digest, so a repeated review is refused for being repeated.
    needs = status().review_needs ?? needs;
    writeFileSync(file, JSON.stringify({
      run: needs?.run ?? 1, candidate_digest: needs?.candidate_digest ?? 'x', status: 'PASS',
      acceptance: (needs?.criteria ?? []).map(id => ({ id, status: 'PASS', basis: 'read' })),
      accepted_warnings: (needs?.warnings ?? []).map(item => ({ id: item.id, reason: 'fine' })), ...extra,
    }));
    return reviewTask(p.controller, p.checkout, 'demo', file, final);
  };
  const commit = (message = 'Work') => { p.git('add', 'Game'); p.git('commit', '-q', '-m', message); };
  const advance = (approval?: string) => advanceTask(p.controller, p.checkout, 'demo', approval);
  const amend = (extra: Record<string, unknown>, reason = 'Because') => amendTask(p.controller, p.checkout, 'demo', p.task(extra), reason);
  const close = (result = 'accepted', reason?: string) => closeTask(p.controller, p.checkout, 'demo', result, reason);
  const sync = (base: string) => syncTask(p.controller, p.checkout, 'demo', base);
  const init = (extra: Record<string, unknown> = {}) => initTask(p.controller, p.checkout, p.task(extra));
  /** Check, review, commit and advance the milestone in progress. */
  const finish = async () => { await check(); await review(); commit(); return advance(); };
  return { init, status, check, review, commit, advance, amend, close, sync, finish };
}

export const twoMilestones = [
  { id: 'one', goal: 'First', acceptance: [{ id: 'AC1', text: 'Works', verify: { check: 'tests', tests: ['Suite.Good'] } }] },
  { id: 'two', goal: 'Second', acceptance: [
    { id: 'AC2', text: 'Reads well', verify: { review: 'Read the diff' } }, { id: 'AC3', text: 'Feels right', verify: { manual: 'Play it' } }] },
];
