import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { TERMINAL_STATES } from '../domain/types.js';
import { latestEvent, policyVersion } from '../state/events.js';
import { getTask, type TaskRecord } from '../state/state-machine.js';
import { checkStates, staleCheckLock } from './checks.js';
import { candidateFor, contractFor } from './finalize.js';
import { assertHandoffCollect, currentCandidate, handoffLaunch, handoffRelease, isStagedWorkflow } from './handoff.js';
import { describeGaps, qaGaps } from './qa-coverage.js';
import { calculateVerdict, readRunReport, type ReportRun } from './verdict.js';

/** RESUME_SESSION: the recorded session must correct its work, then release a fresh lease. */
export type NextActionName = 'NONE' | 'ASK_USER' | 'RUN_INTAKE' | 'WAIT' | 'RUN' | 'START_SESSION' | 'RESUME_SESSION';
export interface NextSlot { agent_id: string; role: string; session_id?: string; title?: string; prompt_path?: string }
export interface NextAction {
  task_id: string; status: string; round: number; action: NextActionName; reason: string;
  slots?: NextSlot[]; command?: string[]; receipt_path?: string;
}
type Run = ReportRun & { status: string };
type Step = Pick<NextAction, 'action' | 'reason' | 'slots' | 'command' | 'receipt_path'>;

const intakeStates = ['CREATED', 'INTAKE', 'BA_ANALYZING', 'BA_CLARIFICATION', 'REQUIREMENTS_READY', 'RESOURCE_RESOLUTION', 'RESOURCE_READY'];
const slot = (run: Run): NextSlot => ({ agent_id: run.agent_id, role: run.role, ...(run.session_id ? { session_id: run.session_id } : {}) });

/** Decide the Controller's next step from saved state. Never writes to the database or the task folder. */
export function nextAction(db: DatabaseSync, taskId: string, resources: string): NextAction {
  const task = getTask(db, taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  let step: Step;
  try { step = decide(db, task, resources); }
  catch (error) { step = { action: 'ASK_USER', reason: error instanceof Error ? error.message : String(error) }; }
  return { task_id: taskId, status: task.status, round: task.current_round, ...step };
}

function decide(db: DatabaseSync, task: TaskRecord, resources: string): Step {
  const { id, status, reason, current_round: round } = task;
  const run = (why: string, name: string, ...args: string[]): Step => ({ action: 'RUN', reason: why, command: [name, id, ...args] });
  const atRound = (number: number) => ['--round', String(number)];

  if (TERMINAL_STATES.has(status)) return { action: 'NONE', reason: reason ?? `The task is ${status}.` };
  if (status === 'BLOCKED' && reason === 'WORKSPACE_CHANGED') {
    return { action: 'ASK_USER', reason: 'The checkout or branch changed. Restore it before resuming.', command: ['workspace-resume', id] };
  }
  if (['BLOCKED', 'NEEDS_CLARIFICATION', 'RESOURCE_BLOCKED', 'AMBIGUOUS'].includes(status)) {
    const command = reason === 'AGENT_BLOCKED' ? ['retry-blocked', id] : reason === 'ROLE_VIOLATION' ? undefined : ['validate-task', id];
    return { action: 'ASK_USER', reason: `The task is blocked: ${reason ?? status}.`, ...(command ? { command } : {}) };
  }
  if (intakeStates.includes(status)) {
    return { action: 'RUN_INTAKE', reason: 'The contract has not been approved yet.', command: ['validate-task', id] };
  }
  if (staleCheckLock(db, id)) return run('The previous run-checks process stopped before finishing.', 'run-checks');
  const locks = db.prepare('SELECT agent_id,mode FROM workspace_locks WHERE task_id=? ORDER BY agent_id').all(id);
  if (locks.length) {
    return { action: 'WAIT', reason: `Waiting for a lease release: ${locks.map(lock => `${lock.agent_id} (${lock.mode})`).join(', ')}.` };
  }
  if (status === 'READY') return run('The contract is approved.', 'dispatch', ...atRound(round + 1));
  if (status === 'REPAIRING') {
    if (latestEvent(db, id, 'REPAIR_PLANNED', round + 1)) return run('A repair round is planned but not prepared.', 'handoff-check', ...atRound(round + 1));
    // Tasks from older versions did not record the planned roster.
    return run('A repair round was started but not prepared.', 'repair', ...atRound(round));
  }

  const runs = db.prepare('SELECT id,agent_id,role,status,report_path,session_id FROM agent_runs WHERE round_id=? ORDER BY agent_id')
    .all(`${id}-round-${round}`) as unknown as Run[];
  const context = { taskId: id, round, resources, contract: contractFor(db, resources, id) };
  const resume = (target: Run, why: string): Step => ({ action: 'RESUME_SESSION', reason: why, slots: [slot(target)] });
  const wait = (target: Run): Step => ({ action: 'WAIT', reason: `Waiting for the report and lease release of ${target.agent_id}.`, slots: [slot(target)] });
  /** Offer prepared slots, or undefined when a manifest or prompt still has to be written. */
  const start = (targets: Run[], why: string): Step | undefined => {
    const prepared = targets.map(target => preparedSlot(resources, id, round, target));
    if (!prepared.length || !prepared.every(item => !!item)) return;
    return { action: 'START_SESSION', reason: why, slots: prepared, command: ['record-sessions', id, ...atRound(round)],
      receipt_path: resolve(resources, `session-receipt-round-${round}.json`) };
  };

  if (status === 'DISPATCHING' || status === 'EXECUTING') {
    const check = (why: string) => run(why, 'handoff-check', ...atRound(round));
    if (!runs.length) return check('The round has not been prepared.');
    const launch = handoffLaunch(db, context, true);
    const saved = latestEvent(db, id, 'HANDOFF_STATUS', round);
    const ask = (why: string): Step => ({ action: 'ASK_USER', reason: why, command: ['handoff-check', id, ...atRound(round)] });
    if (launch.launchable.length) {
      const ready = start(runs.filter(item => launch.launchable.includes(item.agent_id)), `The ${launch.stage} stage is open.`);
      if (ready) return ready;
      const release = latestEvent(db, id, 'HANDOFF_RELEASE', round)?.id ?? 0;
      return saved && saved.id > release && saved.payload.status === 'BLOCKED' && saved.payload.stage === launch.stage
        ? ask(saved.payload.reason) : check('The next slot has not been prepared.');
    }
    if (launch.status === 'READY') return run('Every report of this round is released.', 'collect', ...atRound(round));
    const current = runs.find(item => item.agent_id === launch.agent_id);
    if (!current?.session_id) return ask(launch.reason ?? `The ${launch.stage} stage is blocked.`);
    if (!existsSync(current.report_path)) return wait(current);
    if (launch.status === 'REWORK') return resume(current, launch.reason!);
    if (launch.status === 'BLOCKED') return ask(launch.reason!);
    // A staged gate is only evaluated by handoff-check. Its saved result counts until the agent releases again.
    const release = handoffRelease(db, id, round, current.agent_id)?.id ?? 0;
    if (saved && saved.id > release && saved.payload.stage === launch.stage && saved.payload.agent_id === current.agent_id) {
      if (saved.payload.status === 'REWORK') return resume(current, saved.payload.reason);
      if (saved.payload.status === 'BLOCKED') return ask(saved.payload.reason);
    }
    return check(`${current.agent_id} submitted its report.`);
  }

  if (status === 'COLLECTING') return run('Collection was interrupted.', 'collect', ...atRound(round));

  if (status === 'REVIEWING') {
    const verdict = calculateVerdict(runs.map(item => readRunReport(item, id, round, resources).report));
    const repair = (why: string) => run(why, 'repair', ...atRound(round));
    if (verdict.status === 'BLOCKED') return run('A report is blocked.', 'collect', ...atRound(round));
    if (verdict.status === 'FAIL') return repair(`Reports failed: ${verdict.affected_agents.join(', ')}.`);
    const checked = policyVersion(db, id) >= 2;
    const candidate = checked ? currentCandidate(db, context) : '';
    const states = checked ? checkStates(db, context, candidate) : [];
    const failed = states.filter(item => item.status === 'FAIL').map(item => item.name);
    if (failed.length) return repair(`Validation commands failed: ${failed.join(', ')}.`);
    const gaps = checked ? qaGaps(db, id, resources, candidate) : [];
    if (gaps.length) {
      const why = `The current candidate has no passing QA from ${describeGaps(gaps)}.`;
      return gaps.some(gap => gap.reason === 'CANDIDATE_CHANGED') ? repair(why)
        : { action: 'ASK_USER', reason: `${why} Restore the accepted reports and evidence.` };
    }
    if (isStagedWorkflow(db, id, round)) {
      try { assertHandoffCollect(db, context, true); }
      catch (error) { return { action: 'ASK_USER', reason: `${(error as Error).message} Restore the reviewed checkout and evidence.` }; }
    }
    const missing = states.filter(item => item.status === 'MISSING').map(item => item.name);
    if (missing.length) return run(`Validation commands need to run on this candidate: ${missing.join(', ')}.`, 'run-checks');
    return run('The reviewed candidate can be integrated.', 'integrate');
  }

  if (status === 'INTEGRATING' || status === 'VERIFYING') {
    const integrator = runs.find(item => item.role === 'integrator');
    if (!integrator) return run('The Integrator slot has not been prepared.', 'integrate');
    if (!integrator.session_id) return start([integrator], 'The Integrator slot is prepared.') ?? run('The Integrator prompt is missing.', 'integrate');
    if (!existsSync(integrator.report_path)) return wait(integrator);
    const result = latestEvent(db, id, 'VERIFY_RESULT', round);
    const release = handoffRelease(db, id, round, integrator.agent_id)?.id ?? 0;
    const receipt = latestEvent(db, id, 'CHECK_RECEIPT')?.id ?? 0;
    // New submissions, receipts or code make the last verification result outdated.
    if (result && result.id > Math.max(release, receipt) && result.payload.candidate_digest === candidateFor(db, context)) {
      const why = `Verification stopped with ${result.payload.reason}: ${result.payload.errors.join(' ')}`;
      if (result.payload.status === 'REWORK') return resume(integrator, why);
      if (result.payload.status === 'CHECKS_REQUIRED') return run(why, 'run-checks');
      if (result.payload.status === 'REPAIR_REQUIRED') return run(why, 'repair', ...atRound(round));
    }
    return run('The integration report is ready for verification.', 'verify');
  }
  return { action: 'ASK_USER', reason: `No automatic step is defined for status ${status}.` };
}

/** Find the action written for a prepared slot in any stage manifest of the round. */
function preparedSlot(resources: string, taskId: string, round: number, run: Run): NextSlot | undefined {
  if (run.status !== 'PREPARED') return;
  const folder = resolve(resources, 'manual', taskId, `round-${round}`);
  if (!existsSync(folder)) return;
  for (const name of readdirSync(folder).filter(item => /^kepler-dispatch.*\.json$/.test(item))) {
    let action: { title?: string; prompt_path?: string } | undefined;
    try { action = JSON.parse(readFileSync(resolve(folder, name), 'utf8')).actions?.[run.agent_id]; }
    catch { /* handoff-check rewrites an unreadable manifest. */ }
    if (action?.prompt_path && existsSync(action.prompt_path)) return { ...slot(run), title: action.title, prompt_path: action.prompt_path };
  }
}
