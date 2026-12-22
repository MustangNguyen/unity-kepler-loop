import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as z from 'zod';
import {
  AGENT_ROLES, EVIDENCE_TYPES, FINDING_CATEGORIES, FINDING_SEVERITIES, NEXT_ACTIONS, REPORT_STATUSES,
} from '../domain/types.js';

const nonempty = z.string().regex(/\S/, 'Must contain non-whitespace text');
const nonnegative = z.int().nonnegative();
const positive = z.int().positive();

export const taskIdSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid task ID');

export const taskContractSchema = z.strictObject({
  task_id: taskIdSchema,
  title: nonempty,
  objective: nonempty,
  priority: z.enum(['low', 'medium', 'high', 'critical']),
  deadline: nonempty.nullable(),
  repository: z.strictObject({
    path: z.string(),
    base_branch: z.string(),
    target_paths: z.array(nonempty),
  }),
  figma: z.strictObject({
    url: z.url({ protocol: /^https?$/ }).nullable(),
    frames: z.array(z.strictObject({ name: nonempty, node_id: nonempty, viewport: nonempty.nullable() })),
  }),
  scope: z.array(nonempty),
  out_of_scope: z.array(nonempty),
  acceptance_criteria: z.array(z.strictObject({
    id: nonempty, description: nonempty, verification: nonempty, required: z.boolean(),
  })),
  validation_commands: z.array(z.strictObject({
    name: nonempty, command: nonempty, timeout_seconds: positive,
  })),
  required_evidence: z.array(nonempty),
  assumptions: z.array(nonempty),
  blocking_questions: z.array(nonempty),
  readiness: z.enum(['READY', 'BLOCKED']),
});

export const agentReportSchema = z.strictObject({
  task_id: taskIdSchema,
  round: positive,
  agent_id: nonempty,
  role: z.enum(AGENT_ROLES),
  status: z.enum(REPORT_STATUSES),
  summary: nonempty,
  findings: z.array(z.strictObject({
    id: nonempty,
    severity: z.enum(FINDING_SEVERITIES),
    category: z.enum(FINDING_CATEGORIES),
    file: nonempty.nullable(),
    line: positive.nullable(),
    message: nonempty,
    suggested_action: nonempty,
  })),
  commands: z.array(z.strictObject({
    command: nonempty, exit_code: z.int(), duration_ms: nonnegative, log_path: nonempty,
  })),
  evidence: z.array(z.strictObject({
    type: z.enum(EVIDENCE_TYPES), path: nonempty, description: nonempty,
  })),
  acceptance_results: z.array(z.strictObject({
    id: nonempty, status: z.enum(['PASS', 'FAIL', 'BLOCKED']), evidence_path: nonempty,
  })).optional(),
  evidence_requirements: z.array(z.strictObject({
    requirement: nonempty, path: nonempty,
  })).optional(),
  changed_files: z.array(nonempty),
  commit: nonempty.nullable(),
  next_action: z.enum(NEXT_ACTIONS),
  created_at: z.iso.datetime({ offset: true }),
  revision: positive.optional(),
});

export type TaskContract = z.infer<typeof taskContractSchema>;
export type AgentReport = z.infer<typeof agentReportSchema>;

export function evaluateReadiness(input: unknown, options: { taskId: string; ui: boolean }) {
  const parsed = taskContractSchema.safeParse(input);
  if (!parsed.success) {
    return {
      readiness: 'BLOCKED' as const,
      blocking_questions: parsed.error.issues.map(issue => `${issue.path.join('.') || 'contract'}: ${issue.message}`),
    };
  }

  const contract = parsed.data;
  const questions = [...contract.blocking_questions];
  if (contract.task_id !== options.taskId) questions.push('Contract task_id does not match this task.');
  if (!contract.repository.path.trim()) questions.push('Which repository should the agents use?');
  if (!contract.repository.base_branch.trim()) questions.push('What is the repository base branch?');
  if (!contract.repository.target_paths.length) questions.push('Which repository paths are in scope?');
  if (!contract.scope.length) questions.push('What work is in scope?');
  if (options.ui && (!contract.figma.url || !contract.figma.frames.length)) {
    questions.push('Which Figma file and target frames should be used?');
  }
  if (!contract.acceptance_criteria.length) questions.push('What are the acceptance criteria?');
  if (!contract.validation_commands.length) questions.push('Which commands verify the change?');
  if (!contract.required_evidence.length) questions.push('Which evidence must agents provide?');
  if (contract.readiness === 'BLOCKED' && !questions.length) {
    questions.push('The BA marked the contract BLOCKED; clarify the remaining blocker.');
  }
  return {
    readiness: questions.length ? 'BLOCKED' as const : 'READY' as const,
    blocking_questions: questions,
  };
}

export interface ReportContext {
  taskId: string;
  round: number;
  agentId: string;
  resourcesDir: string;
  // Pass the prior accepted report's revision, or 1 if it omitted revision.
  acceptedRevision?: number;
}

function inside(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function evidenceExists(root: string, path: string): boolean {
  try {
    const logicalRoot = resolve(root);
    const file = resolve(logicalRoot, path);
    if (!inside(logicalRoot, file)) return false;
    const physical = realpathSync(file);
    return inside(realpathSync(logicalRoot), physical) && statSync(physical).isFile();
  } catch {
    return false;
  }
}

export function validateAgentReport(input: unknown, context: ReportContext): AgentReport {
  const report = agentReportSchema.parse(input);
  if (report.task_id !== context.taskId || report.round !== context.round || report.agent_id !== context.agentId) {
    throw new Error('Report task, round, or agent does not match the run.');
  }
  if (context.acceptedRevision !== undefined &&
      (report.revision === undefined || report.revision <= context.acceptedRevision)) {
    throw new Error('Duplicate report requires a higher revision.');
  }
  for (const path of [
    ...report.evidence.map(item => item.path), ...report.commands.map(item => item.log_path),
    ...(report.acceptance_results ?? []).map(item => item.evidence_path),
    ...(report.evidence_requirements ?? []).map(item => item.path),
  ]) {
    if (!evidenceExists(context.resourcesDir, path)) {
      throw new Error(`Evidence file is missing or outside Resources: ${path}`);
    }
  }
  return report;
}
