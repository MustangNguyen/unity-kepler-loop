import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { digestFile } from '../workspace/evidence.js';

const text = z.string().min(1);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const instanceSchema = z.strictObject({
  node_id: text, path: text, parent_path: text.nullable(), component: text,
  active: z.boolean(), sibling_index: z.number().int().nonnegative(),
});
const stateSchema = z.strictObject({
  state_id: text, case_id: text, instances: z.array(instanceSchema),
  image: z.strictObject({ path: text, sha256 }).optional(),
});
export const runtimeUguiEvidenceSchema = z.strictObject({
  schema_version: z.literal(1), task_id: text, round: z.number().int().positive(),
  run_id: z.string().uuid(), plan_sha256: sha256, checkout_fingerprint: sha256,
  states: z.array(stateSchema).min(1),
});
export type RuntimeUguiEvidence = z.infer<typeof runtimeUguiEvidenceSchema>;
export type RuntimeUguiExpectedNode = {
  id: string; game_object_path: string; parent_id?: string | null; sibling_index?: number;
  components?: string[];
  /** Set when the parent is not among the expected runtime nodes. */
  parent_path?: string | null;
};

export function runtimeUguiEvidenceDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function validateRuntimeUguiEvidence(input: {
  resourcesRoot: string; artifactPath: string; taskId: string; round: number;
  planSha256: string; checkoutFingerprint: string; expectedNodes: RuntimeUguiExpectedNode[];
  requiredStates?: Array<{ state_id: string; case_id: string }>;
}) {
  const errors: string[] = [];
  const physical = resolve(input.resourcesRoot, input.artifactPath);
  if (!existsSync(physical)) return { valid: false, errors: ['Runtime UGUI evidence is missing.'], evidence: undefined as RuntimeUguiEvidence | undefined };
  let evidence: RuntimeUguiEvidence;
  try { evidence = runtimeUguiEvidenceSchema.parse(JSON.parse(readFileSync(physical, 'utf8'))); }
  catch (error) { return { valid: false, errors: [`Invalid runtime UGUI evidence: ${(error as Error).message}`], evidence: undefined as RuntimeUguiEvidence | undefined }; }
  if (evidence.task_id !== input.taskId) errors.push('Runtime evidence task_id does not match task.');
  if (evidence.round !== input.round) errors.push('Runtime evidence round does not match round.');
  if (evidence.plan_sha256 !== input.planSha256) errors.push('Runtime evidence plan digest is stale.');
  if (evidence.checkout_fingerprint !== input.checkoutFingerprint) errors.push('Runtime evidence checkout fingerprint is stale.');
  const expectedStates = input.requiredStates ?? [];
  for (const state of expectedStates) {
    const matches = evidence.states.filter(item => item.state_id === state.state_id && item.case_id === state.case_id);
    if (matches.length !== 1) errors.push(`Runtime evidence must contain exactly one state ${state.state_id}/${state.case_id}.`);
  }
  for (const state of evidence.states) {
    const byId = new Map(state.instances.map(item => [item.node_id, item]));
    for (const node of input.expectedNodes) {
      const actual = byId.get(node.id);
      if (!actual) { errors.push(`Runtime state ${state.state_id} is missing node ${node.id}.`); continue; }
      if (actual.path !== node.game_object_path) errors.push(`Runtime node ${node.id} path mismatch.`);
      if (node.sibling_index !== undefined && actual.sibling_index !== node.sibling_index) errors.push(`Runtime node ${node.id} sibling index mismatch.`);
      const parent = input.expectedNodes.find(item => item.id === node.parent_id);
      if ((node.parent_path !== undefined ? node.parent_path : parent?.game_object_path ?? null) !== actual.parent_path) errors.push(`Runtime node ${node.id} parent mismatch.`);
      if (node.components?.length && !node.components.includes(actual.component)) errors.push(`Runtime node ${node.id} component mismatch.`);
    }
    for (const image of state.image ? [state.image] : []) {
      const imagePath = resolve(input.resourcesRoot, image.path);
      if (!existsSync(imagePath) || digestFile(imagePath) !== image.sha256) errors.push(`Runtime screenshot hash mismatch: ${image.path}`);
    }
  }
  return { valid: errors.length === 0, errors, evidence, artifact_sha256: digestFile(physical) };
}
