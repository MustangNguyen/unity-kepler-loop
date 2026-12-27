import { copyFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { CheckResult } from './check.js';
import type { LiteTask } from './contract.js';
import { progressOf, withOpenTask } from './progress.js';
import { nextDirectory, readJson, writeJson } from './store.js';

const text = z.string().trim().min(1);
const verdict = z.enum(['PASS', 'FAIL']);
const reviewSchema = z.strictObject({
  run: z.number().int().positive(), candidate_digest: text, status: verdict,
  acceptance: z.array(z.strictObject({ id: text, status: verdict, basis: text })),
  accepted_warnings: z.array(z.strictObject({ id: text, reason: text })).default([]),
  findings: z.array(z.strictObject({ file: text.optional(), message: text, blocking: z.boolean() })).default([]),
});
export type Review = z.infer<typeof reviewSchema>;
export interface StoredReview { run: number; final: boolean; milestone: string; received_at: string; review: Review }

/** Warnings and unmeasured checks. A passing review must answer each one by this ID. */
export const openPoints = (run: CheckResult) => [
  ...run.warnings.map(item => ({ id: item.id, text: item.message })),
  ...run.checks.filter(item => item.status === 'UNVERIFIED').map(item => ({ id: item.name, text: item.reason ?? 'Not measured by the CLI.' })),
];

export const reviewedCriteria = (task: LiteTask, stage: string | null) => task.milestones
  .filter(item => stage === null || item.id === stage).flatMap(item => item.acceptance).filter(item => !('manual' in item.verify)).map(item => item.id);

function reviewProblems(review: Review, run: CheckResult, criteria: string[]) {
  const problems: string[] = [];
  const list = (label: string, given: string[], known: string[]) => {
    const repeated = given.filter((id, index) => given.indexOf(id) !== index);
    if (repeated.length) problems.push(`${label} listed twice: ${repeated.join(', ')}`);
    const unknown = given.filter(id => !known.includes(id));
    if (unknown.length) problems.push(`unknown ${label}: ${unknown.join(', ')}`);
  };
  const points = openPoints(run).map(item => item.id);
  const answered = review.acceptance.map(item => item.id), accepted = review.accepted_warnings.map(item => item.id);
  list('criteria', answered, criteria);
  list('warnings', accepted, points);
  const missing = criteria.filter(id => !answered.includes(id));
  if (missing.length) problems.push(`missing criteria: ${missing.join(', ')}`);
  const failed = review.acceptance.filter(item => item.status === 'FAIL').map(item => item.id);
  const blocking = review.findings.filter(item => item.blocking).length;
  if (review.status === 'PASS') {
    if (run.status === 'FAIL') problems.push(`run ${run.run} is FAIL`);
    if (failed.length) problems.push(`PASS with failed criteria: ${failed.join(', ')}`);
    if (blocking) problems.push(`PASS with ${blocking} blocking findings`);
    const open = points.filter(id => !accepted.includes(id));
    if (open.length) problems.push(`unanswered warnings: ${open.join(', ')}`);
  } else if (!failed.length && !blocking) problems.push('FAIL needs a failed criterion or a blocking finding');
  return problems;
}

export async function reviewTask(controllerRoot: string, cwd: string, taskId: string, file: string, final: boolean) {
  const source = resolve(cwd, file);
  return withOpenTask(controllerRoot, cwd, taskId, async loaded => {
    const parsed = reviewSchema.safeParse(readJson(source));
    if (!parsed.success) throw new Error(`Invalid ${source}:\n${parsed.error.issues.map(issue => `- ${issue.path.join('.')}: ${issue.message}`).join('\n')}`);
    const review = parsed.data;
    const { latest, current, milestone, stage, review: previous } = progressOf(loaded);
    if (final !== !milestone) throw new Error(milestone ? `Milestone ${stage} is still open. Leave out --final.` : 'Every milestone is done. Use --final.');
    if (!latest || review.run !== latest.run) throw new Error(`Review the latest run${latest ? `, which is ${latest.run}` : ''}, not run ${review.run}.`);
    if (!current || review.candidate_digest !== current.candidate_digest) throw new Error('The content changed after this run. Run check again.');
    // One verdict per run, so a failed review cannot be replaced without leaving a trace.
    if (previous) throw new Error(`Run ${current.run} already has a review. Run check again to have it reviewed again.`);
    const problems = reviewProblems(review, current, reviewedCriteria(loaded.task, stage));
    if (problems.length) throw new Error(`Review rejected:\n${problems.map(item => `- ${item}`).join('\n')}`);
    const target = nextDirectory(resolve(loaded.directory, 'reviews'));
    copyFileSync(source, resolve(target.path, 'original.json'));
    writeJson(resolve(target.path, 'review.json'), { run: review.run, final, milestone: stage ?? 'final', received_at: new Date().toISOString(), review } satisfies StoredReview);
    return { task_id: taskId, run: review.run, status: review.status, next: progressOf(loaded).next, review: resolve(target.path, 'review.json') };
  });
}
