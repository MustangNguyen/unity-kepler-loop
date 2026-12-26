import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import * as z from 'zod';
import {
  AGENT_ROLES, EVIDENCE_TYPES, FINDING_CATEGORIES, FINDING_SEVERITIES, NEXT_ACTIONS, REPORT_STATUSES,
} from '../domain/types.js';

const nonempty = z.string().regex(/\S/, 'Must contain non-whitespace text');
const nonnegative = z.int().nonnegative();
const positive = z.int().positive();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

export const taskIdSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/, 'Invalid task ID');

export const clarificationQuestionSchema = z.strictObject({
  id: nonempty,
  question: nonempty,
  answer: nonempty,
  source: z.literal('user'),
  resolved_at: z.iso.datetime({ offset: true }),
});

export const clarificationLogSchema = z.strictObject({
  task_id: taskIdSchema,
  status: z.enum(['RESOLVED', 'NEEDS_CLARIFICATION', 'BLOCKED']),
  questions: z.array(clarificationQuestionSchema),
});

const designHintsSchema = z.strictObject({
  file_url: z.url({ protocol: /^https?$/ }).nullable(),
  file_name: nonempty.nullable(),
  frame_names: z.array(nonempty),
  node_names: z.array(nonempty),
  descriptions: z.array(nonempty),
  reference_images: z.array(nonempty),
});

const usageIdentityFields = {
  usage_id: nonempty.optional(), occurrence_id: nonempty.optional(),
};

export const expectedUsageSchema = z.strictObject({
  ...usageIdentityFields,
  state: nonempty, field_path: nonempty, prefab: nonempty.optional(), scene: nonempty.optional(),
  game_object_path: nonempty.optional(), component: nonempty.optional(),
});
const implementationAsset = z.strictObject({
  asset_id: nonempty, figma_node_id: nonempty, expected_usage: z.array(expectedUsageSchema),
  required: z.boolean().optional(),
});
export const designReferenceSchema = z.strictObject({
  required: z.boolean(),
  figma_hints: designHintsSchema,
  assets: z.array(implementationAsset).optional(),
});

const visualBbox = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative(), positive, positive]);
const visualSimilarity = z.number().min(0).max(1);
const visualRegionId = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const visualRegion = {
  id: visualRegionId, bbox: visualBbox,
};
const visualAssetRegion = z.strictObject({
  figma_node_id: nonempty, bbox: visualBbox, required_asset_id: nonempty,
  min_similarity: visualSimilarity, required: z.boolean().optional(),
  usage_id: nonempty.optional(), binding_id: nonempty.optional(), state: nonempty.optional(),
}).refine(region => !region.binding_id || !!region.state, 'A binding_id requires state.');

export const visualQaCaseSchema = z.strictObject({
  case_id: nonempty.refine(id => id !== '.' && id !== '..' && !/[\\/\u0000]/.test(id), 'Expected a single path segment.'),
  figma_file_key: nonempty,
  figma_revision: nonempty,
  figma_node_id: nonempty,
  reference_image: nonempty,
  implementation_image: nonempty,
  viewport: z.strictObject({ width: positive, height: positive, scale: z.number().positive() }),
  thresholds: z.strictObject({ max_difference: z.number().min(0).max(1), min_similarity: z.number().min(0).max(1) }),
  required: z.boolean(),
  unity_scene: nonempty.optional(),
  capture_mode: nonempty.optional(),
  asset_regions: z.array(visualAssetRegion).optional(),
  regions: z.strictObject({
    reference_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    whole_image_required: z.boolean(),
    static: z.array(z.strictObject({
      ...visualRegion, min_similarity: visualSimilarity, masks: z.array(visualBbox).optional(),
    })),
    dynamic: z.array(z.discriminatedUnion('strategy', [
      z.strictObject({ ...visualRegion, strategy: z.literal('report_only'), reason: nonempty }),
      z.strictObject({
        ...visualRegion, strategy: z.literal('fixture'), fixture: nonempty, state: nonempty,
        min_similarity: visualSimilarity,
      }),
    ])),
  }).optional(),
});
const visualQaSchema = z.strictObject({ cases: z.array(visualQaCaseSchema) });

export const requirementContractSchema = z.strictObject({
  task_id: taskIdSchema,
  title: nonempty,
  objective: nonempty,
  priority: z.enum(['low', 'medium', 'high', 'critical']),
  deadline: nonempty.nullable(),
  scope: z.array(nonempty),
  out_of_scope: z.array(nonempty),
  acceptance_criteria: z.array(z.strictObject({
    id: nonempty, description: nonempty, verification: nonempty, required: z.boolean(),
  })),
  validation_commands: z.array(z.strictObject({
    name: nonempty, command: nonempty, timeout_seconds: positive,
  })),
  required_evidence: z.array(nonempty),
  work_mode: z.enum(['NEW_UI', 'MODIFY_EXISTING_UI']).optional(),
  baseline_round: positive.optional(),
  change_scope: z.array(nonempty).optional(),
  state_matrix: z.array(z.strictObject({ state: nonempty, target: nonempty.optional(), bindings: z.array(z.record(z.string(), z.unknown())) })).optional(),
  design_reference: designReferenceSchema,
  readiness: z.enum(['READY', 'BLOCKED', 'NEEDS_CLARIFICATION']),
});

const manifestFileSchema = z.strictObject({
  file_key: nonempty,
  url: z.url({ protocol: /^https?$/ }),
  revision: nonempty,
  access_verified: z.boolean().optional(),
});

const manifestFrameSchema = z.strictObject({
  name: nonempty, node_id: nonempty, file_key: nonempty,
  match_method: nonempty, confidence: z.number().min(0).max(1),
});

const manifestNodeSchema = z.strictObject({
  name: nonempty, node_id: nonempty, file_key: nonempty, type: nonempty, parent_frame: nonempty,
});

const manifestResourceSchema = z.strictObject({
  id: nonempty,
  kind: z.enum(['image', 'json', 'svg', 'file']),
  path: nonempty,
  sha256: sha256,
  file_key: nonempty,
  revision: nonempty,
  frame_name: nonempty.optional(),
  node_id: nonempty.optional(),
  usage_policy: z.enum(['IMPLEMENTATION_REQUIRED','IMPLEMENTATION_OPTIONAL','REFERENCE_ONLY','CONTENT_PLACEHOLDER','EXTERNAL_RUNTIME_ASSET','FORBIDDEN_RUNTIME']).optional(),
  required: z.boolean().optional(),
  replacement: z.strictObject({ kind: nonempty, path: nonempty }).nullable().optional(),
});

const manifestBase = z.strictObject({
  task_id: taskIdSchema,
  status: z.enum(['NOT_REQUIRED', 'PENDING', 'RESOLVED', 'AMBIGUOUS', 'BLOCKED']),
  mcp_server: nonempty.nullable().optional(),
  figma_files: z.array(manifestFileSchema),
  frames: z.array(manifestFrameSchema).default([]),
  nodes: z.array(manifestNodeSchema).default([]),
  resources: z.array(manifestResourceSchema).default([]),
  candidates: z.array(z.record(z.string(), z.unknown())).default([]),
  input_hash: nonempty.optional(),
  contract_sha256: sha256.optional(),
});

export const sourceAssetSchema = implementationAsset.extend({
  purpose: z.literal('implementation'),
  file_key: nonempty.optional(),
  source: z.strictObject({
    kind: nonempty, path: nonempty.optional(), resource_id: nonempty.optional(),
    url: z.url({ protocol: /^https$/ }).optional(),
    sha256: sha256.nullable().optional(),
    status: z.enum(['LOCAL','DOWNLOADABLE','MISSING','AMBIGUOUS','ERROR']),
  }),
});
export const figmaResourceManifestSchema = z.discriminatedUnion('schema_version', [
  manifestBase.extend({ schema_version: z.literal(1) }),
  manifestBase.extend({
    schema_version: z.literal(2),
    references: z.array(z.strictObject({
      kind: z.enum(['frame','node','image']), purpose: z.literal('visual_qa'),
      node_id: nonempty, name: nonempty.optional(), file_key: nonempty.optional(),
      path: nonempty.optional(), sha256: sha256.optional(), resource_id: nonempty.optional(),
    })),
    assets: z.array(sourceAssetSchema),
  }),
]);

export function referenceFrames(manifest: FigmaResourceManifest) {
  if (manifest.schema_version === 1) return manifest.frames;
  return manifest.references.filter(ref => ref.kind === 'frame');
}

const assetPlanEntrySchema = z.strictObject({
  asset_id: nonempty,
  usage_policy: z.enum(['IMPLEMENTATION_REQUIRED','IMPLEMENTATION_OPTIONAL','REFERENCE_ONLY','CONTENT_PLACEHOLDER','EXTERNAL_RUNTIME_ASSET','FORBIDDEN_RUNTIME']),
  project_path: nonempty.nullable().optional(),
  runtime_target: nonempty.nullable().optional(),
  behavior_check_id: nonempty.optional(),
  required: z.boolean(),
  replacement: z.strictObject({ kind: nonempty, path: nonempty }).nullable().optional(),
});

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
    file_key: nonempty.nullable().optional(),
    revision: nonempty.nullable().optional(),
    resource_manifest: nonempty.optional(),
    frames: z.array(z.strictObject({ name: nonempty, node_id: nonempty, viewport: nonempty.nullable() })),
  }),
  design_reference: designReferenceSchema.optional(),
  visual_qa: visualQaSchema.optional(),
  visual_qa_cases: z.array(visualQaCaseSchema).optional(),
  work_mode: z.enum(['NEW_UI', 'MODIFY_EXISTING_UI']).optional(),
  baseline_round: positive.optional(),
  change_scope: z.array(nonempty).optional(),
  state_matrix: z.array(z.strictObject({
    state: nonempty,
    target: nonempty.optional(),
    bindings: z.array(z.strictObject({
      asset_id: nonempty,
      ...usageIdentityFields,
      field_path: nonempty,
      expected_asset_id: nonempty.optional(),
      expected_path: nonempty.optional(),
      expected_guid: nonempty.optional(),
      expected_file_id: nonempty.optional(),
      material_path: nonempty.optional(),
      tint: z.array(z.number()).length(4).optional(),
    })),
  })).optional(),
  resource_manifest: nonempty.optional(),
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

const planCheckSchema = z.strictObject({
  id: nonempty,
  acceptance_ids: z.array(nonempty).min(1),
  method: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('command'), name: nonempty }),
    z.strictObject({ kind: z.literal('manual'), instructions: nonempty }),
  ]),
  expected: nonempty,
  evidence_type: z.enum(EVIDENCE_TYPES),
  stage: z.enum(['self_check', 'independent_qa']),
  reason: nonempty.optional(),
});

const bindingTargetPathSchema = nonempty.regex(/^Assets\/(?:[^/\\]+\/)*[^/\\]+\.(?:prefab|unity)$/)
  .refine(path => path.split('/').every(part => part !== '.' && part !== '..'));

export const bindingLocatorSchema = z.strictObject({
  game_object_path: nonempty,
  game_object_file_id: z.string().regex(/^-?\d+$/).optional(),
  component: nonempty,
  component_file_id: z.string().regex(/^-?\d+$/).optional(),
  component_index: z.number().int().nonnegative().optional(),
  field: nonempty.regex(/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*(?:\[\d+\])?)*$/),
});

const bindingPlanStepSchema = z.strictObject({ step: nonempty, self_check_id: nonempty });
export const bindingStateCheckSchema = z.strictObject({
  id: nonempty, state: nonempty, case_id: nonempty, actions: z.array(nonempty).min(1),
  ready_when: nonempty, fixture: nonempty.optional(),
});
export const bindingMapSchema = z.strictObject({
  schema_version: z.literal(1), task_id: taskIdSchema, round: positive,
  usages: z.array(z.strictObject({ usage_id: nonempty, binding_id: nonempty, state_check_id: nonempty.optional() })),
  bindings: z.array(z.strictObject({
    id: nonempty, asset_id: nonempty,
    target: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('existing'), path: bindingTargetPathSchema }),
      z.strictObject({ kind: z.literal('create'), path: bindingTargetPathSchema, creation: bindingPlanStepSchema }),
    ]),
    expected_sprite: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('main_sprite') }),
      z.strictObject({ kind: z.literal('named_sprite'), name: nonempty }),
    ]),
    verification: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('serialized'), locator: bindingLocatorSchema, edit: bindingPlanStepSchema.optional() }),
      z.strictObject({ kind: z.literal('runtime'), source: bindingLocatorSchema, destination: bindingLocatorSchema, edit: bindingPlanStepSchema.optional() }),
    ]),
    state_checks: z.array(bindingStateCheckSchema),
  })),
});
export type BindingMap = z.infer<typeof bindingMapSchema>;
export type BindingLocator = z.infer<typeof bindingLocatorSchema>;

export const implementationPlanSchema = z.strictObject({
  schema_version: z.literal(1),
  task_id: taskIdSchema,
  round: positive,
  planner_agent_id: nonempty,
  contract_sha256: sha256,
  objective: nonempty,
  entry_point: nonempty,
  target_paths: z.array(nonempty).min(1),
  steps: z.array(nonempty).min(1),
  preserve: z.array(nonempty),
  references: z.array(nonempty),
  asset_notes: z.array(nonempty),
  asset_plan: z.array(assetPlanEntrySchema).optional(),
  binding_map_path: nonempty.optional(),
  ugui_path: nonempty.optional(),
  checks: z.array(planCheckSchema).min(1),
});

const selfCheckSchema = z.discriminatedUnion('status', [
  z.strictObject({ id: nonempty, status: z.literal('PASS'), evidence_path: nonempty, reason: nonempty.optional() }),
  z.strictObject({ id: nonempty, status: z.enum(['FAIL', 'BLOCKED']), evidence_path: nonempty.optional(), reason: nonempty }),
]);

const leaseMessageFields = {
  protocol_version: z.literal(1),
  task_id: taskIdSchema,
  round: positive,
  agent_id: taskIdSchema,
  created_at: z.iso.datetime({ offset: true }),
};

export const leaseReadySchema = z.strictObject({
  ...leaseMessageFields,
  type: z.literal('LEASE_READY'),
  session_id: nonempty,
  request_id: z.uuid(),
  checkout: nonempty,
  branch: nonempty,
  needs_unity: z.boolean(),
});

export const leaseGrantedSchema = z.strictObject({
  ...leaseMessageFields,
  type: z.literal('LEASE_GRANTED'),
  request_id: z.uuid(),
  token: z.uuid(),
  mode: z.enum(['read', 'write', 'unity']),
  checkout: nonempty,
  branch: nonempty,
});

export const leaseDoneSchema = z.strictObject({
  ...leaseMessageFields,
  type: z.literal('LEASE_DONE'),
  session_id: nonempty,
  token: z.uuid(),
  report_path: nonempty,
  report_sha256: sha256,
  unity_stopped: z.literal(true),
});

export const reportEvidenceSchema = z.strictObject({
  type: z.enum(EVIDENCE_TYPES), path: nonempty, description: nonempty, sha256: sha256.optional(),
});

export const agentReportSchema = z.strictObject({
  protocol_version: z.literal(1).optional(),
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
  evidence: z.array(reportEvidenceSchema),
  acceptance_results: z.array(z.strictObject({
    id: nonempty, status: z.enum(['PASS', 'FAIL', 'BLOCKED']), evidence_path: nonempty,
  })).optional(),
  evidence_requirements: z.array(z.strictObject({
    requirement: nonempty, path: nonempty,
  })).optional(),
  plan_sha256: sha256.optional(),
  binding_map_sha256: sha256.optional(),
  self_checks: z.array(selfCheckSchema).optional(),
  asset_bindings: z.array(z.strictObject({
    asset_id: nonempty, actual_path: nonempty.nullable().optional(), actual_guid: nonempty.nullable().optional(),
    actual_byte_sha256: sha256.nullable().optional(), actual_normalized_sha256: sha256.nullable().optional(),
    usage_location: nonempty.nullable().optional(), status: z.enum(['USED','MISSING','WRONG_ASSET','UNUSED','FORBIDDEN_USE','BLOCKED']), evidence_path: nonempty,
  })).optional(),
  changed_files: z.array(nonempty),
  commit: nonempty.nullable(),
  next_action: z.enum(NEXT_ACTIONS),
  created_at: z.iso.datetime({ offset: true }),
  revision: positive.optional(),
});

export type TaskContract = z.infer<typeof taskContractSchema>;
export type ImplementationPlan = z.infer<typeof implementationPlanSchema>;
export type AgentReport = z.infer<typeof agentReportSchema>;
export type RequirementContract = z.infer<typeof requirementContractSchema>;
export type FigmaResourceManifest = z.infer<typeof figmaResourceManifestSchema>;

export const assetUsageManifestSchema = z.strictObject({
  schema_version: z.literal(1), task_id: taskIdSchema, contract_sha256: sha256.optional(), figma_manifest_sha256: sha256.optional(),
  work_mode: z.enum(['NEW_UI', 'MODIFY_EXISTING_UI']).optional(), baseline_round: positive.optional(), change_scope: z.array(nonempty).optional(),
  states: z.array(z.strictObject({ state: nonempty, target: nonempty.optional(), bindings: z.array(z.record(z.string(), z.unknown())) })).optional(),
  assets: z.array(z.strictObject({
    asset_id: nonempty, figma_file_key: nonempty.nullable().optional(), figma_revision: nonempty.nullable().optional(), figma_node_id: nonempty.nullable().optional(),
    purpose: nonempty, usage_policy: z.enum(['IMPLEMENTATION_REQUIRED','IMPLEMENTATION_OPTIONAL','REFERENCE_ONLY','CONTENT_PLACEHOLDER','EXTERNAL_RUNTIME_ASSET','FORBIDDEN_RUNTIME']), required: z.boolean(),
    resolution: z.strictObject({ status: z.enum(['REUSE','IMPORT','BLOCKED','AMBIGUOUS','REFERENCE_ONLY','EXTERNAL_REPLACEMENT']), project_asset: z.strictObject({ path: nonempty, guid: nonempty.optional(), byte_sha256: sha256.optional(), normalized_sha256: sha256.optional() }).optional() }),
    expected_usage: z.union([
      z.strictObject({ ...usageIdentityFields, state: nonempty.optional(), scene: nonempty.optional(), prefab: nonempty.optional(), game_object: nonempty.optional(), component: nonempty.optional(), field: nonempty.optional(), field_path: nonempty.optional() }),
      z.array(z.strictObject({ ...usageIdentityFields, state: nonempty.optional(), scene: nonempty.optional(), prefab: nonempty.optional(), game_object: nonempty.optional(), component: nonempty.optional(), field: nonempty.optional(), field_path: nonempty.optional() })),
    ]).optional(),
    replacement: z.strictObject({ kind: nonempty, path: nonempty }).nullable().optional(),
  })),
});

export const executionTaskContractSchema = taskContractSchema;

export function mergeExecutionContract(requirement: RequirementContract, manifest: FigmaResourceManifest, repository: TaskContract['repository']): TaskContract {
  if (requirement.readiness !== 'READY') throw new Error('Requirement contract is not READY.');
  if (requirement.design_reference.required && manifest.status !== 'RESOLVED') {
    throw new Error(`Figma resource manifest is ${manifest.status}; execution contract cannot be READY.`);
  }
  if (!requirement.design_reference.required && manifest.status !== 'NOT_REQUIRED') {
    throw new Error('Non-Figma requirement must use a NOT_REQUIRED resource manifest.');
  }
  const firstFile = manifest.figma_files[0];
  return {
    task_id: requirement.task_id, title: requirement.title, objective: requirement.objective,
    priority: requirement.priority, deadline: requirement.deadline, repository,
    figma: {
      url: firstFile?.url ?? null,
      file_key: firstFile?.file_key ?? null,
      revision: firstFile?.revision ?? null,
      resource_manifest: 'resources/intake/figma-resource-manifest.json',
      frames: referenceFrames(manifest).map(frame => ({ name: frame.name ?? frame.node_id, node_id: frame.node_id, viewport: null })),
    },
    design_reference: requirement.design_reference,
    resource_manifest: 'resources/intake/figma-resource-manifest.json',
    scope: requirement.scope, out_of_scope: requirement.out_of_scope,
    acceptance_criteria: requirement.acceptance_criteria,
    validation_commands: requirement.validation_commands,
    required_evidence: requirement.required_evidence, assumptions: [], blocking_questions: [], readiness: 'READY',
    work_mode: requirement.work_mode, baseline_round: requirement.baseline_round, change_scope: requirement.change_scope, state_matrix: requirement.state_matrix as TaskContract['state_matrix'],
  };
}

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
  const legacyFigmaRequired = options.ui && !contract.design_reference;
  if (legacyFigmaRequired && (!contract.figma.url || !contract.figma.frames.length)) {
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

export function evaluateRequirementReadiness(input: unknown, taskId: string) {
  const parsed = requirementContractSchema.safeParse(input);
  if (!parsed.success) return { readiness: 'NEEDS_CLARIFICATION' as const, blocking_questions: parsed.error.issues.map(issue => `${issue.path.join('.') || 'contract'}: ${issue.message}`) };
  const contract = parsed.data;
  const questions = contract.readiness === 'NEEDS_CLARIFICATION' ? ['The BA marked the requirement contract NEEDS_CLARIFICATION.'] : [];
  if (contract.task_id !== taskId) questions.push('Contract task_id does not match this task.');
  if (!contract.objective.trim()) questions.push('What is the objective?');
  if (!contract.scope.length) questions.push('What work is in scope?');
  if (!contract.acceptance_criteria.length) questions.push('What are the acceptance criteria?');
  if (!contract.validation_commands.length) questions.push('Which commands verify the change?');
  return { readiness: questions.length ? 'NEEDS_CLARIFICATION' as const : 'READY' as const, blocking_questions: questions };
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
    ...(report.self_checks ?? []).flatMap(item => item.evidence_path ? [item.evidence_path] : []),
  ]) {
    if (!evidenceExists(context.resourcesDir, path)) {
      throw new Error(`Evidence file is missing or outside Resources: ${path}`);
    }
  }
  return report;
}
