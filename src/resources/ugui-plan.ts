import * as z from 'zod';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resourceFile } from '../workspace/resource-file.js';
import { implementationPlanSchema, type BindingMap, type ImplementationPlan, type TaskContract } from '../validation/schemas.js';

const text = z.string().regex(/\S/, 'Must contain non-whitespace text');
const id = text.regex(/^[A-Za-z0-9_-]+$/, 'Expected a stable identifier');
const vec2 = z.tuple([z.number(), z.number()]);
/** Unity order: left, bottom, right, top. */
const rect = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const axis = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fixed'), position: z.number(), size: z.number() }),
  // Distances from the anchors: RectTransform.offsetMin and offsetMax on this axis.
  z.strictObject({ kind: z.literal('stretch'), min: z.number(), max: z.number() }),
  z.strictObject({ kind: z.literal('driven'), owner_node_id: id, component: text }),
]);

export const uguiImageSchema = z.strictObject({
  component: text, component_index: z.int().nonnegative().optional(), field: text,
  type: z.enum(['Simple', 'Sliced', 'Tiled', 'Filled']),
  binding_ids: z.array(id).default([]), preserve_aspect: z.boolean().optional(), raycast_target: z.boolean().optional(),
  border: rect.describe('Sprite import border in pixels: [left, bottom, right, top]').optional(), pixels_per_unit_multiplier: z.number().positive().optional(),
  fill: z.strictObject({ method: z.enum(['Horizontal', 'Vertical', 'Radial90', 'Radial180', 'Radial360']), origin: z.int().nonnegative(), amount: z.number().min(0).max(1), clockwise: z.boolean() }).optional(),
});

export const uguiNodeSchema = z.strictObject({
  id, locator: text, scene_or_prefab: text, parent_id: id.nullable(), game_object_path: text,
  game_object_file_id: text.optional(), sibling_index: z.int().nonnegative().optional(),
  operation: z.enum(['reuse', 'create', 'reparent', 'replace', 'remove']),
  authoring: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('scene_or_prefab') }),
    z.strictObject({ kind: z.literal('runtime'), script: text, trigger: text, cleanup: text.optional(), template_node_id: id.optional(), exception_reason: text }),
  ]),
  components: z.array(text),
  rect_transform: z.strictObject({ anchor_min: vec2, anchor_max: vec2, pivot: vec2, x: axis, y: axis, tolerance: z.number().nonnegative().optional() }).optional(),
  clip: z.strictObject({ kind: z.enum(['none', 'RectMask2D', 'Mask']), padding: rect.describe('RectMask2D padding: [left, bottom, right, top]').optional(), softness: vec2.optional(), show_mask_graphic: z.boolean().optional(), graphic_node_id: id.optional() }).optional(),
  images: z.array(uguiImageSchema).optional(),
  references: z.array(z.strictObject({ component: text, component_index: z.int().nonnegative().optional(), field: text, target_node_id: id.nullable(), target_component: text.nullable() })).optional(),
  checks: z.array(z.strictObject({ state_id: id, check_id: id, acceptance_ids: z.array(text) })).default([]),
});

export const uguiStateSchema = z.strictObject({
  id, entry_point: text, actions: z.array(text).min(1), fixture: text.optional(), expected: text,
  nodes: z.array(id).min(1), acceptance_ids: z.array(text), viewport: z.strictObject({ width: z.int().positive(), height: z.int().positive(), scale: z.number().positive() }).optional(),
});

export const uguiPlanSchema = z.strictObject({
  schema_version: z.literal(1), task_id: text, round: z.int().positive(), planner_agent_id: text,
  contract_sha256: z.string().regex(/^[a-f0-9]{64}$/), source_plan: text.optional(),
  scene_or_prefabs: z.array(text).min(1), canvas: z.strictObject({ path: text, scaler: text.optional(), reference_resolution: z.tuple([z.int().positive(), z.int().positive()]).optional(), safe_area: z.boolean().optional() }),
  nodes: z.array(uguiNodeSchema).min(1), states: z.array(uguiStateSchema).min(1),
  exceptions: z.array(z.strictObject({ id, reason: text, approved_by: text, check_ids: z.array(id) })).default([]),
});
export type UguiPlan = z.infer<typeof uguiPlanSchema>;

export type UguiPlanIssue = { code: string; path?: string; reason: string };
export function validateUguiPlan(input: unknown, context: { contract: TaskContract; plan: ImplementationPlan; bindingMap?: BindingMap }): { plan: UguiPlan; issues: UguiPlanIssue[] } {
  const parsed = uguiPlanSchema.safeParse(input);
  if (!parsed.success) return { plan: undefined as never, issues: parsed.error.issues.map(issue => ({ code: 'INVALID_UGUI_PLAN', path: issue.path.join('.'), reason: issue.message })) };
  const value = parsed.data; const issues: UguiPlanIssue[] = [];
  if (value.task_id !== context.contract.task_id || value.task_id !== context.plan.task_id) issues.push({ code: 'TASK_MISMATCH', reason: 'UGUI plan task_id must match contract and implementation plan.' });
  if (value.round !== context.plan.round) issues.push({ code: 'ROUND_MISMATCH', reason: 'UGUI plan round must match implementation plan.' });
  if (value.contract_sha256 !== context.plan.contract_sha256) issues.push({ code: 'CONTRACT_MISMATCH', reason: 'UGUI plan contract_sha256 must match implementation plan.' });
  const nodes = new Map(value.nodes.map(node => [node.id, node]));
  for (const node of value.nodes) {
    if (node.parent_id && !nodes.has(node.parent_id)) issues.push({ code: 'MISSING_PARENT', path: node.id, reason: `Parent ${node.parent_id} is not declared.` });
    if (node.authoring.kind === 'runtime' && node.operation === 'create' && !node.authoring.exception_reason) issues.push({ code: 'RUNTIME_EXCEPTION_REQUIRED', path: node.id, reason: 'Runtime-created node needs an exception reason.' });
    for (const image of node.images ?? []) if (image.type === 'Sliced' && !image.border) issues.push({ code: 'MISSING_SLICED_BORDER', path: `${node.id}.${image.field}`, reason: 'Sliced Image needs imported sprite border.' });
    for (const reference of node.references ?? []) if (reference.target_node_id && !nodes.has(reference.target_node_id)) issues.push({ code: 'MISSING_REFERENCE_TARGET', path: node.id, reason: `Reference target ${reference.target_node_id} is not declared.` });
  }
  for (const state of value.states) for (const nodeId of state.nodes) if (!nodes.has(nodeId)) issues.push({ code: 'MISSING_STATE_NODE', path: state.id, reason: `State references undeclared node ${nodeId}.` });
  const bindingIds = new Set((context.bindingMap?.bindings ?? []).map(binding => binding.id));
  for (const node of value.nodes) for (const image of node.images ?? []) for (const bindingId of image.binding_ids) if (context.bindingMap && !bindingIds.has(bindingId)) issues.push({ code: 'MISSING_BINDING', path: node.id, reason: `Binding ${bindingId} is not declared.` });
  const paths = new Set<string>(); for (const node of value.nodes) { if (paths.has(node.locator)) issues.push({ code: 'DUPLICATE_LOCATOR', path: node.id, reason: `Locator ${node.locator} is duplicated.` }); paths.add(node.locator); }
  return { plan: value, issues };
}

export function loadUguiPlan(resources: string, path: string): UguiPlan {
  const physical = resourceFile(resources, path).physical;
  if (!existsSync(resolve(resources, path))) throw new Error(`UGUI plan not found: ${path}`);
  return uguiPlanSchema.parse(JSON.parse(readFileSync(physical, 'utf8')));
}
