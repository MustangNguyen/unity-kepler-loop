import * as z from 'zod';
import { createHash } from 'node:crypto';
import { taskIdSchema } from '../validation/schemas.js';

const nonempty = z.string().regex(/\S/);
const positive = z.number().int().positive();
const phaseSchema = z.enum(['INTAKE','DESIGN_SURVEY','UNITY_SURVEY','EXPORT_REQUEST','CONTRACT']);

export const designSurveySchema = z.strictObject({
  schema_version: z.literal(1), task_id: taskIdSchema, revision: positive,
  states: z.array(z.strictObject({
    state_id: nonempty, file_key: nonempty, revision: nonempty, frame_id: nonempty,
    frame_name: nonempty, variant: nonempty.nullable(), viewport: z.strictObject({ width: positive, height: positive }),
    reference_image: nonempty, layers: z.array(z.strictObject({
      node_id: nonempty, name: nonempty, type: nonempty, parent_id: nonempty.nullable(),
      bounds: z.strictObject({ x: z.number(), y: z.number(), width: positive, height: positive }),
      clipping: z.boolean(), order: z.number().int().nonnegative(),
      visible: z.boolean(), required: z.boolean(),
    })),
  })).min(1),
  status: z.enum(['RESOLVED','AMBIGUOUS','BLOCKED']),
});

export const exportRequestSchema = z.strictObject({
  schema_version: z.literal(1), task_id: taskIdSchema, revision: positive,
  source_design_revision: nonempty, target_checkout: nonempty,
  assets: z.array(z.strictObject({
    asset_id: nonempty, usage_ids: z.array(nonempty).min(1), state_ids: z.array(nonempty).min(1),
    file_key: nonempty, revision: nonempty, node_id: nonempty, unity_target: nonempty,
    purpose: nonempty, strategy: z.enum(['REUSE','EXPORT','SPLIT','GROUP']), format: nonempty,
    scale: z.number().positive(), expected_size: z.strictObject({ width: positive, height: positive }),
    crop: z.strictObject({ left: z.number().nonnegative(), top: z.number().nonnegative(), right: z.number().nonnegative(), bottom: z.number().nonnegative() }),
    transparent: z.boolean(), image_type: z.enum(['Simple','Sliced','Tiled','Filled']).nullable(),
    border: z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]).nullable(),
    source_path: nonempty.nullable(), source_sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  })).min(1),
  status: z.enum(['DRAFT','READY','BLOCKED']),
});

export const uguiSpecSchema = z.strictObject({
  schema_version: z.literal(1), task_id: taskIdSchema, revision: positive,
  contract_revision: positive, scene_or_prefab: nonempty, canvas: z.strictObject({
    path: nonempty, scaler: nonempty, reference_width: positive, reference_height: positive,
  }),
  nodes: z.array(z.strictObject({
    node_id: nonempty, parent_id: nonempty.nullable(), locator: nonempty, action: z.enum(['CREATE','REUSE','MODIFY','DELETE']),
    authoring: z.enum(['SCENE','PREFAB','RUNTIME']), component: nonempty, sibling_index: z.number().int().nonnegative().nullable(),
    anchor_min: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]), anchor_max: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
    pivot: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]),
    clipping: z.enum(['none','RectMask2D','Mask']), raycast_target: z.boolean(),
    image_type: z.enum(['Simple','Sliced','Tiled','Filled']).nullable(), border: z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]).nullable(),
    binding_ids: z.array(nonempty), acceptance_ids: z.array(nonempty).min(1), check_ids: z.array(nonempty).min(1),
  })).min(1),
  status: z.enum(['DRAFT','READY','BLOCKED']),
});

export type DesignSurvey = z.infer<typeof designSurveySchema>;
export type ExportRequest = z.infer<typeof exportRequestSchema>;
export type UguiSpec = z.infer<typeof uguiSpecSchema>;

export function artifactDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function validateUguiWorkflowArtifacts(input: { taskId: string; designSurvey?: unknown; exportRequest?: unknown; uguiSpec?: unknown; requiredPhases?: string[] }) {
  const errors: string[] = [];
  const phaseIds = input.requiredPhases ?? ['INTAKE','DESIGN_SURVEY','UNITY_SURVEY','EXPORT_REQUEST','CONTRACT'];
  for (const phase of phaseIds) if (!phaseSchema.safeParse(phase).success) errors.push(`Unknown phase ${phase}.`);
  const survey = input.designSurvey === undefined ? undefined : designSurveySchema.safeParse(input.designSurvey);
  const request = input.exportRequest === undefined ? undefined : exportRequestSchema.safeParse(input.exportRequest);
  const spec = input.uguiSpec === undefined ? undefined : uguiSpecSchema.safeParse(input.uguiSpec);
  for (const [name, parsed] of [['designSurvey', survey], ['exportRequest', request], ['uguiSpec', spec]] as const) {
    if (parsed && !parsed.success) errors.push(`${name}: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  if (survey?.success) {
    if (survey.data.task_id !== input.taskId) errors.push('designSurvey.task_id does not match task.');
    const stateIds = new Set(survey.data.states.map(s => s.state_id));
    if (request?.success) for (const asset of request.data.assets) for (const state of asset.state_ids) if (!stateIds.has(state)) errors.push(`exportRequest asset ${asset.asset_id} references unknown state ${state}.`);
  }
  if (request?.success) {
    if (request.data.task_id !== input.taskId) errors.push('exportRequest.task_id does not match task.');
    for (const asset of request.data.assets) if (asset.image_type === 'Sliced' && !asset.border) errors.push(`Asset ${asset.asset_id} uses Sliced without border.`);
  }
  if (spec?.success) {
    if (spec.data.task_id !== input.taskId) errors.push('uguiSpec.task_id does not match task.');
    const ids = new Set(spec.data.nodes.map(n => n.node_id));
    for (const node of spec.data.nodes) if (node.parent_id && !ids.has(node.parent_id)) errors.push(`Node ${node.node_id} references unknown parent ${node.parent_id}.`);
    for (const node of spec.data.nodes) if (node.image_type === 'Sliced' && !node.border) errors.push(`Node ${node.node_id} uses Sliced without border.`);
  }
  return { valid: errors.length === 0, errors, digests: { designSurvey: survey?.success ? artifactDigest(survey.data) : undefined, exportRequest: request?.success ? artifactDigest(request.data) : undefined, uguiSpec: spec?.success ? artifactDigest(spec.data) : undefined } };
}

export function validateUguiContractGate(contract: unknown, artifacts: Parameters<typeof validateUguiWorkflowArtifacts>[0]) {
  const result = validateUguiWorkflowArtifacts(artifacts);
  if (!result.valid) return { valid: false, errors: result.errors };
  const value = contract as { task_id?: string; work_mode?: string; design_reference?: unknown };
  if (value.task_id !== artifacts.taskId) return { valid: false, errors: ['Contract task_id does not match task.'] };
  if (value.work_mode !== 'NEW_UI' && value.work_mode !== 'MODIFY_EXISTING_UI') return { valid: false, errors: ['UGUI workflow requires work_mode.'] };
  return { valid: true, errors: [] };
}
