import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { createMappedLocatorReader } from '../assets/mapped-binding.js';
import { resourceFile } from '../workspace/resource-file.js';
import { requiredVisualQaCases } from '../visual-qa.js';
import {
  assetUsageManifestSchema, bindingMapSchema, figmaResourceManifestSchema,
  type BindingMap, type ImplementationPlan, type TaskContract,
} from '../validation/schemas.js';

type Context = { resources: string; contract: TaskContract };
type Usage = {
  asset_id: string; usage_id?: string; occurrence_id?: string;
  state?: string; field_path?: string; target?: string; object?: string; component?: string;
};
type Issue = {
  code: string; reason: string; usage_id?: string; asset_id?: string; state?: string; target?: string;
};
const manifestName = 'intake/figma-resource-manifest.json';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const order = <T>(rows: T[]) => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

function optionalJson(resources: string, path: string): unknown {
  if (!existsSync(resolve(resources, path))) return;
  return JSON.parse(readFileSync(resourceFile(resources, path).physical, 'utf8'));
}

type UsageInput = {
  usage_id?: string; occurrence_id?: string; state?: string; field_path?: string; field?: string;
  prefab?: string; scene?: string; game_object_path?: string; game_object?: string; component?: string;
};

function usageRow(asset_id: string, input: UsageInput, target?: string): Usage {
  return {
    asset_id, usage_id: input.usage_id, occurrence_id: input.occurrence_id, state: input.state,
    field_path: input.field_path ?? input.field, target: input.prefab ?? input.scene ?? target,
    object: input.game_object_path ?? input.game_object, component: input.component,
  };
}

export function bindingChecklist({ resources, contract }: Context) {
  const raw = optionalJson(resources, manifestName);
  const manifest = raw === undefined ? undefined : figmaResourceManifestSchema.parse(raw);
  const rawUsage = optionalJson(resources, 'intake/asset-usage-manifest.json');
  const usageManifest = rawUsage === undefined ? undefined : assetUsageManifestSchema.parse(rawUsage);
  if ([manifest, usageManifest].some(item => item && item.task_id !== contract.task_id)) throw new Error('Binding checklist task mismatch.');
  const assets = manifest?.schema_version === 2 ? manifest.assets : [];
  const declared = contract.design_reference?.assets ?? [];
  const approvedUsage = usageManifest?.assets ?? [];
  const policies = new Map(approvedUsage.map(item => [item.asset_id, item.usage_policy]));
  for (const resource of manifest?.resources ?? []) if (resource.usage_policy && !policies.has(resource.id)) {
    policies.set(resource.id, resource.usage_policy);
  }
  const required = new Set<string>();
  const require = (id: string, requested = true) => {
    const policy = policies.get(id);
    if ((requested || policy === 'IMPLEMENTATION_REQUIRED') &&
        (!policy || policy.startsWith('IMPLEMENTATION_'))) required.add(id);
  };
  for (const asset of [...assets, ...declared, ...approvedUsage]) require(asset.asset_id, asset.required !== false);
  for (const resource of manifest?.resources ?? []) require(resource.id, resource.required === true || resource.usage_policy === 'IMPLEMENTATION_REQUIRED');
  const stateRows: Usage[] = [];
  for (const state of [...(contract.state_matrix ?? []), ...(usageManifest?.states ?? [])]) {
    for (const item of state.bindings) {
      if (typeof item.asset_id !== 'string') throw new Error('Invalid binding checklist state asset.');
      require(item.asset_id);
      stateRows.push(usageRow(item.asset_id, { ...item, state: state.state }, state.target));
    }
  }
  const visualRows: Usage[] = [];
  for (const item of requiredVisualQaCases(contract, resources)) {
    if (item.required === false) continue;
    for (const region of item.asset_regions ?? []) {
      if (region.required === false) continue;
      require(region.required_asset_id);
      visualRows.push({ asset_id: region.required_asset_id, usage_id: region.usage_id,
        state: region.state ?? (region.usage_id ? undefined : item.case_id) });
    }
  }
  const issues: Issue[] = [];
  const rows = assets.filter(asset => required.has(asset.asset_id))
    .flatMap(asset => asset.expected_usage.map(usage => usageRow(asset.asset_id, usage)));
  const manifestRows = new Set(rows);
  const join = (usage: Usage, needsOccurrence: boolean) => {
    if (!required.has(usage.asset_id)) return;
    const keys = ['state', 'field_path', 'target', 'object', 'component', 'occurrence_id'] as const;
    const sameAsset = rows.filter(row => row.asset_id === usage.asset_id);
    const explicit = usage.usage_id ? sameAsset.filter(row => row.usage_id === usage.usage_id) : [];
    const candidates = sameAsset.filter(row => !usage.usage_id || !row.usage_id);
    const compatible = (row: Usage, fields: ReadonlyArray<typeof keys[number]>) =>
      fields.every(key => !usage[key] || !row[key] || usage[key] === row[key]);
    const exact = candidates.filter(row => compatible(row, keys));
    // Older Intake used a descriptive Unity path in the contract and a resolved path in the source manifest.
    const legacy = candidates.filter(row => manifestRows.has(row) && !row.usage_id && compatible(row, ['state', 'field_path', 'occurrence_id']));
    const matches = explicit.length ? explicit.filter(row => compatible(row, ['state', 'field_path', 'occurrence_id']))
      : exact.length ? exact : legacy;
    if (explicit.length && matches.length !== explicit.length) {
      issues.push({ ...usage, code: 'MISSING_USAGE_MAPPING', reason: 'Shared usage_id has conflicting checklist metadata.' });
      return;
    }
    if (matches.length === 1) {
      for (const key of [...keys, 'usage_id'] as const) matches[0][key] ??= usage[key];
    } else if (!matches.length && !needsOccurrence && usage.state && usage.field_path) {
      rows.push(usage);
    } else {
      issues.push({ ...usage, code: 'MISSING_USAGE_MAPPING', reason: matches.length
        ? 'Checklist declarations are ambiguous. Link them with an approved usage_id.'
        : 'Checklist declaration needs an approved usage with state and field.' });
    }
  };
  const overlays = [
    ...declared.flatMap(asset => asset.expected_usage.map(usage => usageRow(asset.asset_id, usage))),
    ...stateRows,
    ...approvedUsage.flatMap(asset => {
      const usage = asset.expected_usage;
      return (Array.isArray(usage) ? usage : usage ? [usage] : []).map(item => usageRow(asset.asset_id, item));
    }),
  ];
  for (const row of overlays) join(row, false);
  for (const row of visualRows) join(row, true);

  const identity = (id: string) => {
    const asset = assets.find(item => item.asset_id === id);
    const policy = approvedUsage.find(item => item.asset_id === id);
    const fileKey = asset?.file_key ?? policy?.figma_file_key ?? contract.figma.file_key ?? manifest?.figma_files[0]?.file_key;
    return {
      asset_id: id, policy: policies.get(id) ?? 'IMPLEMENTATION_REQUIRED',
      node_id: asset?.figma_node_id ?? policy?.figma_node_id ?? declared.find(item => item.asset_id === id)?.figma_node_id,
      file_key: fileKey, revision: manifest?.figma_files.find(file => file.file_key === fileKey)?.revision ?? policy?.figma_revision ?? contract.figma.revision,
      source_kind: asset?.source.kind, resource_id: asset?.source.resource_id, source_url: asset?.source.url,
      source_path: asset?.source.resource_id || asset?.source.url ? undefined : asset?.source.path,
    };
  };

  const seen = new Set<string>();
  const usages = order(rows.map(usage => {
    const usage_id = usage.usage_id ?? 'usage-' + hash(JSON.stringify([identity(usage.asset_id), usage])).slice(0, 24);
    if (seen.has(usage_id)) issues.push({ ...usage, usage_id, code: 'MISSING_USAGE_MAPPING', reason: 'Duplicate usage identity. Assign distinct occurrence IDs in Intake.' });
    seen.add(usage_id);
    return { ...usage, usage_id };
  }));
  for (const id of required) if (!usages.some(row => row.asset_id === id)) {
    issues.push({ asset_id: id, code: 'MISSING_USAGE_MAPPING', reason: 'Required asset has no approved checklist occurrence.' });
  }
  const checklist_sha256 = hash(JSON.stringify({
    task_id: contract.task_id, sources: order([...required].map(identity)), usages,
    visual: order(visualRows), policies: order([...policies]),
  }));
  return { checklist_sha256, usages, issues, required: required.size, requiredAssets: [...required].sort(), manifestReady: manifest?.status === 'RESOLVED' };
}

export class BindingGateError extends Error {
  constructor(readonly status: 'BLOCKED' | 'REWORK', readonly issues: Issue[]) {
    super(JSON.stringify(issues));
  }
}

const within = (path: string, scope: string[]) => scope.some(entry => {
  const root = posix.normalize(entry).replace(/\/$/, '');
  return root === '.' || path === root || path.startsWith(root + '/');
});

type Approval = { binding_map_path: string; binding_map_sha256: string; checklist_sha256: string };
export function validateBindingMap(c: Context, plan: ImplementationPlan, planPath: string, accepted?: Partial<Approval>) {
  let checklist: ReturnType<typeof bindingChecklist>;
  try { checklist = bindingChecklist(c); }
  catch (error) { throw new BindingGateError('BLOCKED', [{ code: 'CHECKLIST_UNAVAILABLE', reason: String(error) }]); }
  const { usages, required, checklist_sha256 } = checklist;
  const issues = checklist.issues.slice();
  if (required && !checklist.manifestReady) {
    throw new BindingGateError('BLOCKED', [...issues, { code: 'CHECKLIST_UNAVAILABLE', reason: 'Approved Figma manifest is missing or unresolved.' }]);
  }
  if (!required && !plan.binding_map_path && !accepted?.binding_map_sha256) return;
  if (!required && plan.binding_map_path) {
    throw new BindingGateError('REWORK', [{ code: 'INVALID_MAPPING', reason: 'This checklist has no required implementation assets.' }]);
  }
  if (!plan.binding_map_path) {
    throw new BindingGateError('REWORK', [...issues, ...usages.map(usage => ({
      ...usage, code: 'MISSING_TARGET', reason: 'Provide the approved Unity locator and verification in the binding map.',
    }))]);
  }
  let map: BindingMap;
  let approval: Approval;
  try {
    const binding_map_path = resourceFile(c.resources, plan.binding_map_path).path;
    if (binding_map_path !== planPath.replace(/\.plan\.json$/, '.bindings.json')) {
      throw new Error('binding_map_path must name the sibling .bindings.json file.');
    }
    const bytes = readFileSync(resourceFile(c.resources, binding_map_path).physical);
    approval = { binding_map_path, binding_map_sha256: hash(bytes), checklist_sha256 };
    if (accepted && Object.entries(approval).some(([key, value]) => accepted[key as keyof Approval] !== value)) {
      throw new Error('Mapping or checklist has changed. Submit a revised Planner report.');
    }
    map = bindingMapSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (map.task_id !== c.contract.task_id || map.round !== plan.round) throw new Error('Mapping task or round does not match the plan.');
  } catch (error) {
    throw new BindingGateError('REWORK', [{ code: 'INVALID_MAPPING', reason: String(error) }]);
  }
  const project = c.contract.repository.path;
  let checkout: string;
  try {
    checkout = realpathSync(project);
    if (!statSync(resolve(checkout, 'Assets')).isDirectory()) throw new Error('Assets directory is missing.');
  } catch (error) {
    throw new BindingGateError('BLOCKED', [{ code: 'CHECKOUT_UNAVAILABLE', reason: String(error) }]);
  }
  const inspect = createMappedLocatorReader(checkout);
  const expected = new Map(usages.map(item => [item.usage_id, item]));
  const declared = new Map(map.usages.map(item => [item.usage_id, item]));
  const bindings = new Map(map.bindings.map(item => [item.id, item]));
  const targets = new Map<string, Issue>();
  const bindingCounts = new Map<string, number>();
  for (const item of map.bindings) bindingCounts.set(item.id, (bindingCounts.get(item.id) ?? 0) + 1);
  const stepIsApproved = (step: { step: string; self_check_id: string }) =>
    plan.steps.includes(step.step) && plan.checks.some(check => check.id === step.self_check_id && check.stage === 'self_check');

  for (const binding of map.bindings) {
    const { id, target, verification } = binding;
    const fail = (code: string, reason: string) => targets.set(id, { code, reason, target: target.path });
    if (bindingCounts.get(id)! > 1) {
      fail('INVALID_MAPPING', 'Duplicate binding ID.');
      continue;
    }
    if (new Set(binding.state_checks.map(check => check.id)).size !== binding.state_checks.length) {
      fail('MISSING_VERIFICATION', 'Duplicate state check ID.');
      continue;
    }
    const edit = target.kind === 'create' ? target.creation : verification.edit;
    if (edit && (!stepIsApproved(edit) || !within(target.path, plan.target_paths) ||
        !within(target.path, c.contract.repository.target_paths))) {
      fail('INVALID_TARGET', 'Creating or editing a locator requires approved write scope, plan step and self-check.');
      continue;
    }
    if (target.kind === 'create' && !existsSync(resolve(checkout, target.path))) {
      let parent = posix.dirname(target.path);
      while (!existsSync(resolve(checkout, parent))) parent = posix.dirname(parent);
      if (realpathSync(resolve(checkout, parent)) !== resolve(checkout, parent) || !statSync(resolve(checkout, parent)).isDirectory()) {
        fail('INVALID_TARGET', 'Creation path must resolve inside the checkout without symlinked directories.');
      }
      continue;
    }
    try {
      const file = resourceFile(checkout, target.path);
      if (file.physical !== resolve(checkout, target.path)) throw new Error('Target uses a symlink.');
      if (!accepted) {
        const result = inspect(target.path, verification.kind === 'runtime' ? verification.source : verification.locator);
        if (!result.ok && !(edit && result.code === 'MISSING_LOCATOR') && result.code !== 'EMPTY_FIELD') {
          fail(result.code, result.reason);
        }
      }
    } catch (error) { fail('INVALID_TARGET', String(error)); }
  }
  const counts = new Map<string, number>();
  for (const row of map.usages) counts.set(row.usage_id, (counts.get(row.usage_id) ?? 0) + 1);
  for (const usage of usages) {
    const row = declared.get(usage.usage_id);
    const binding = row && bindings.get(row.binding_id);
    const add = (code: string, reason: string) => issues.push({ ...usage, target: binding?.target.path ?? usage.target, code, reason });
    if (!row || !binding || counts.get(usage.usage_id) !== 1 || binding.asset_id !== usage.asset_id) {
      add('MISSING_USAGE_MAPPING', 'Each required usage must map once to an existing binding for its approved asset.');
      continue;
    }
    const check = binding.state_checks.find(item => item.id === row.state_check_id);
    if ((binding.verification.kind === 'runtime' || row.state_check_id || binding.state_checks.length) &&
        (!check || check.state !== usage.state)) {
      add('MISSING_VERIFICATION', 'Assign a check for the approved state.');
    }
    const issue = targets.get(binding.id);
    if (issue) add(issue.code, issue.reason);
  }
  for (const row of map.usages) if (!expected.has(row.usage_id)) {
    issues.push({ usage_id: row.usage_id, code: 'INVALID_MAPPING', reason: 'Unexpected usage ID.' });
  }
  for (const item of map.bindings) if (!map.usages.some(usage => usage.binding_id === item.id)) {
    issues.push({ asset_id: item.asset_id, target: item.target.path, code: 'INVALID_MAPPING', reason: 'Binding has no required usage.' });
  }
  if (issues.length) throw new BindingGateError('REWORK', issues);
  if (map.bindings.some(item => item.verification.kind === 'runtime') &&
      !c.contract.validation_commands.some(item => item.name === 'runtime-binding-capture')) {
    throw new BindingGateError('BLOCKED', [{ code: 'RUNTIME_RUNNER_UNAPPROVED',
      reason: 'The task contract must approve a runtime-binding-capture validation command.' }]);
  }
  return { map, approval };
}
