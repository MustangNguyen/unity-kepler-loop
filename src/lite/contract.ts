import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { z } from 'zod';
import { taskIdSchema } from '../validation/schemas.js';
import { digestFile } from '../workspace/evidence.js';
import { nextDirectory } from './store.js';

const text = z.string().trim().min(1);
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,59}$/, 'Use letters, digits, "-" and "_", at most 60 characters');
const repoPath = z.string().refine(path => path.length > 0 && !/[\\:\r\n\0]/.test(path) &&
  path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
'Use a path relative to the repository, with "/" and without "." or ".." parts');

/** The CLI's own check, so no command may use this name. */
export const UNITY_CHECK = 'unity-integrity';

const commandSchema = z.strictObject({
  name, where: z.enum(['checkout', 'runner']).default('checkout'),
  command: text.optional(), external: z.literal(true).optional(), report: z.literal('nunit').optional(),
  timeout_seconds: z.number().int().positive().max(24 * 3600).optional(),
}).superRefine((item, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message: `${item.name}: ${message}` });
  if ((item.command === undefined) === (item.external === undefined)) fail('declare exactly one of command or external.');
  if (item.command !== undefined && item.timeout_seconds === undefined) fail('timeout_seconds is required.');
  if (item.external && (item.report || item.where === 'runner')) fail('an external check cannot use report or runner.');
  if ((item.report !== undefined) !== (item.command?.includes('{report}') ?? false)) fail('report and the {report} placeholder must be used together.');
});

const criterionSchema = z.strictObject({
  id: name, text,
  verify: z.union([
    z.strictObject({ check: name, tests: z.array(text).min(1).optional() }),
    z.strictObject({ visual: name }), z.strictObject({ review: text }), z.strictObject({ manual: text }),
  ]),
});

const milestoneSchema = z.strictObject({
  id: name, goal: text, captures_baseline: z.boolean().default(false), user_gate: z.boolean().default(false),
  checks: z.array(commandSchema).default([]), acceptance: z.array(criterionSchema).min(1),
  visual: z.array(z.unknown()).optional(), assets: z.array(z.unknown()).optional(),
});

export const liteTaskSchema = z.strictObject({
  schema_version: z.literal(1), task_id: taskIdSchema.max(80), type: z.enum(['ui', 'refactor', 'feature']),
  request: text, design: text.optional(),
  target_paths: z.array(repoPath).min(1), test_paths: z.array(repoPath).default([]),
  regression: z.array(commandSchema).default([]),
  removed_tests: z.array(z.strictObject({ test: text, reason: text })).default([]),
  milestones: z.array(milestoneSchema).min(1),
}).superRefine((task, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  const unique = (label: string, values: string[]) => {
    const seen = new Set<string>();
    for (const value of values) {
      if (seen.has(value.toLowerCase())) fail(`Duplicate ${label}: ${value}.`);
      seen.add(value.toLowerCase());
    }
  };
  const commands = [...task.regression, ...task.milestones.flatMap(item => item.checks)];
  // Names become file names, which Windows compares without case.
  unique('check name', [...commands.map(item => item.name), UNITY_CHECK]);
  unique('milestone', task.milestones.map(item => item.id));
  unique('criterion', task.milestones.flatMap(item => item.acceptance.map(entry => entry.id)));
  for (const path of task.test_paths) if (!isInside(path, task.target_paths)) fail(`test_paths must be inside target_paths: ${path}.`);
  if (task.type === 'ui' || task.milestones.some(item => item.visual || item.assets || item.acceptance.some(entry => 'visual' in entry.verify))) {
    fail('Image and asset checks are not available in the lite workflow yet, so ui tasks cannot be verified.');
  }
  if (!commands.some(item => item.command)) fail('Declare at least one command the CLI can run.');
  if (task.type === 'refactor' && !task.regression.some(item => item.report)) fail('A refactor needs a regression command with a test report.');
  if (task.type === 'feature' && task.milestones.length > 1 && !task.design) fail('A feature with several milestones needs a design file.');
  task.milestones.forEach((milestone, index) => {
    if (milestone.captures_baseline && index > 0) fail(`Only the first milestone can use captures_baseline: ${milestone.id}.`);
    if (milestone.captures_baseline && !task.test_paths.length) fail('captures_baseline needs test_paths.');
    const available = [...task.regression, ...task.milestones.slice(0, index + 1).flatMap(item => item.checks)];
    for (const { id, verify } of milestone.acceptance) {
      if (!('check' in verify)) continue;
      const check = available.find(item => item.name === verify.check);
      if (!check) fail(`${id} uses a check that does not run in milestone ${milestone.id}: ${verify.check}.`);
      else if (verify.tests && !check.report) fail(`${id} lists tests, but ${verify.check} has no test report.`);
    }
  });
});

export type LiteTask = z.infer<typeof liteTaskSchema>;
export type LiteCommand = LiteTask['regression'][number];
export type LiteMilestone = LiteTask['milestones'][number];

export function readTask(path: string): LiteTask {
  const parsed = liteTaskSchema.safeParse(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')));
  if (parsed.success) return parsed.data;
  throw new Error(`Invalid ${path}:\n${parsed.error.issues.map(issue => `- ${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}`).join('\n')}`);
}

const inputFields = ['request', 'design'] as const;

/** Copy an approved contract with its input files into a new numbered folder. */
export function installContract(directory: string, source: string, task: LiteTask, previous?: { task: LiteTask; path: string }) {
  const files = inputFields.flatMap(field => {
    const name = task[field];
    if (name === undefined) return [];
    let path = resolve(dirname(source), name);
    // An amended task.json may keep naming a file that was only beside the original.
    if (!existsSync(path) && previous?.task[field] === name) path = resolve(previous.path, `${field}${extname(name)}`);
    if (!existsSync(path)) throw new Error(`File not found: ${path}`);
    return [{ name: `${field}${extname(name)}`, path }];
  });
  const target = nextDirectory(resolve(directory, 'contracts'));
  copyFileSync(source, resolve(target.path, 'task.json'));
  for (const file of files) copyFileSync(file.path, resolve(target.path, file.name));
  return {
    contract: `contracts/${target.name}`, contract_sha256: digestFile(resolve(target.path, 'task.json')),
    inputs: Object.fromEntries(files.map(file => [file.name, digestFile(resolve(target.path, file.name))])),
  };
}

export const isInside = (path: string, roots: string[]) => roots.some(root => path === root || path.startsWith(`${root}/`));

/** Unity keeps the .meta file of a folder or asset beside it, so it belongs to the same scope. */
export const withMeta = (paths: string[]) =>
  [...new Set(paths.flatMap(path => /(^|\/)Assets\/./.test(path) && !path.endsWith('.meta') ? [path, `${path}.meta`] : [path]))];
