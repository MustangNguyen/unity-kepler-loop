import { createHash } from 'node:crypto';
import type { FigmaResourceManifest, RequirementContract } from '../validation/schemas.js';

export interface FigmaFileRecord {
  file_key: string; url: string; name: string; revision: string; access_verified: boolean;
  frames: FigmaFrameRecord[]; resources?: FigmaResourceRecord[];
}
export interface FigmaResourceRecord {
  id: string; kind: 'image' | 'json' | 'svg' | 'file'; path?: string; sha256?: string; url?: string;
  usage_policy?: 'IMPLEMENTATION_REQUIRED' | 'REFERENCE_ONLY';
  frame_name?: string; node_id?: string;
}
export interface FigmaFrameRecord {
  name: string; node_id: string; type?: string; hierarchy?: string[]; nodes?: FigmaNodeRecord[];
}
export interface FigmaNodeRecord {
  name: string; node_id: string; type: string; parent_frame: string; text?: string; component_key?: string;
}
export interface FigmaCatalog { files: FigmaFileRecord[] }
export interface FigmaResolverInput {
  task_id: string; project_id: string; mcp: { server?: string; required: boolean; access_scope?: string };
  assets?: RequirementContract['design_reference']['assets'];
  hints: RequirementContract['design_reference']['figma_hints'];
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unique = <T>(items: T[]) => [...new Map(items.map(item => [JSON.stringify(item), item])).values()];

export function resolutionSessionKey(input: FigmaResolverInput): string {
  return `${input.task_id}:${input.project_id}:${input.mcp.server ?? 'none'}:${hash(input)}`;
}

/** Resolve only exact deterministic matches from an approved catalog. */
export function resolveFigmaResources(input: FigmaResolverInput, catalog?: FigmaCatalog): FigmaResourceManifest {
  const base = { schema_version: 2 as const, references: [], assets: [], task_id: input.task_id, mcp_server: input.mcp.server ?? null,
    figma_files: [], frames: [], nodes: [], resources: [], candidates: [], input_hash: hash(input) };
  if (!input.mcp.required) return { ...base, status: 'NOT_REQUIRED' };
  if (!input.mcp.server || !input.mcp.access_scope || !catalog) return { ...base, status: 'BLOCKED', candidates: [{ reason: 'MCP_ACCESS_UNAVAILABLE' }] };
  const files = input.hints.file_url
    ? catalog.files.filter(file => file.url === input.hints.file_url)
    : input.hints.file_name
      ? catalog.files.filter(file => file.name === input.hints.file_name)
      : [];
  if (files.length !== 1) {
    return { ...base, status: files.length > 1 ? 'AMBIGUOUS' : 'BLOCKED', candidates: files.map(file => ({ file_key: file.file_key, url: file.url, name: file.name })) };
  }
  const file = files[0];
  if (!file.access_verified || !file.revision) return { ...base, status: 'BLOCKED', candidates: [{ file_key: file.file_key, reason: 'ACCESS_OR_REVISION_MISSING' }] };
  const frames = input.hints.frame_names.length
    ? input.hints.frame_names.map(name => file.frames.filter(frame => frame.name === name)).flat()
    : file.frames.filter(frame => input.hints.descriptions.length === 0);
  if (frames.length !== input.hints.frame_names.length || unique(frames).length !== frames.length) {
    return { ...base, status: frames.length > input.hints.frame_names.length ? 'AMBIGUOUS' : 'BLOCKED', candidates: frames.map(frame => ({ name: frame.name, node_id: frame.node_id, file_key: file.file_key })) };
  }
  const nodes = input.hints.node_names.map(name => frames.flatMap(frame => (frame.nodes ?? []).filter(node => node.name === name)) ).flat();
  if (nodes.length !== input.hints.node_names.length || unique(nodes).length !== nodes.length) {
    return { ...base, status: nodes.length > input.hints.node_names.length ? 'AMBIGUOUS' : 'BLOCKED', candidates: nodes.map(node => ({ name: node.name, node_id: node.node_id, file_key: file.file_key })) };
  }
  return {
    ...base,
    status: 'RESOLVED',
    figma_files: [{ file_key: file.file_key, url: file.url, revision: file.revision, access_verified: true }],
    frames: frames.map(frame => ({ name: frame.name, node_id: frame.node_id, file_key: file.file_key, match_method: 'frame_name_and_hierarchy', confidence: 1 })),
    nodes: nodes.map(node => ({ name: node.name, node_id: node.node_id, file_key: file.file_key, type: node.type, parent_frame: node.parent_frame })),
    references: [
      ...frames.map(frame => ({ kind: 'frame' as const, purpose: 'visual_qa' as const, name: frame.name, node_id: frame.node_id, file_key: file.file_key })),
      ...nodes.map(node => ({ kind: 'node' as const, purpose: 'visual_qa' as const, name: node.name, node_id: node.node_id, file_key: file.file_key })),
    ],
    resources: (file.resources ?? []).flatMap(resource => {
      const { url, path, sha256, ...rest } = resource;
      if (!path || !sha256 || resource.usage_policy === 'IMPLEMENTATION_REQUIRED') return [];
      return [{ ...rest, path, sha256, file_key: file.file_key, revision: file.revision }];
    }),
    assets: (input.assets ?? []).map(asset => {
      const candidates = (file.resources ?? []).filter(resource =>
        resource.node_id === asset.figma_node_id && !resource.frame_name &&
        !file.frames.some(frame => frame.node_id === resource.node_id) &&
        resource.usage_policy !== 'REFERENCE_ONLY' && ['image','svg','file'].includes(resource.kind));
      const resource = candidates[0];
      const source = candidates.length !== 1
        ? { kind: 'file', status: candidates.length ? 'AMBIGUOUS' as const : 'MISSING' as const }
        : {
          kind: resource.kind, resource_id: resource.id, path: resource.path, url: resource.url,
          sha256: resource.sha256 ?? null,
          status: resource.url ? 'DOWNLOADABLE' as const : resource.path ? 'LOCAL' as const : 'MISSING' as const,
        };
      return { ...asset, purpose: 'implementation' as const, file_key: file.file_key, source };
    }),
  };
}

export function canCreateExecutionContract(requirement: RequirementContract, manifest: FigmaResourceManifest): boolean {
  return requirement.readiness === 'READY' && (requirement.design_reference.required ? manifest.status === 'RESOLVED' : manifest.status === 'NOT_REQUIRED');
}
