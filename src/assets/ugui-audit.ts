import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { readdirSync } from 'node:fs';
import { parseUnityYaml, type UnityReference } from './unity-yaml-parser.js';

export type UguiAuditStatus = 'PASS' | 'FAIL' | 'BLOCKED';
export interface UguiNodeSpec {
  id: string; path: string; game_object_path?: string; game_object_file_id?: string;
  parent_id?: string | null; sibling_index?: number;
  operation?: 'reuse'|'create'|'reparent'|'replace'|'remove';
  creation?: { kind: 'authored'|'runtime'; template_node_id?: string; script?: string; trigger?: string; cleanup?: string; exception?: string };
  components?: string[];
  rect_transform?: Record<string, unknown>;
  clip?: { kind: 'none'|'RectMask2D'|'Mask'; [key: string]: unknown };
  images?: Array<{ component_index?: number; field?: string; type: 'Simple'|'Sliced'|'Tiled'|'Filled'; binding_ids?: string[]; border?: Record<string, number>; pixels_per_unit_multiplier?: number; preserve_aspect?: boolean; [key: string]: unknown }>;
  references?: Array<{ component: string; component_index?: number; field: string; target_node_id?: string; target_component?: string }>;
  checks?: Array<{ state_id?: string; check_id: string; acceptance_ids?: string[] }>;
}
export interface UguiSpecification { schema_version?: number; task_id?: string; scene?: string; prefab?: string; nodes: UguiNodeSpec[]; states?: unknown[]; runtime_capture?: { required?: boolean; evidence_path?: string } }
export interface UguiAuditCheck { node_id: string; path: string; check_id: string; field: string; expected: unknown; actual: unknown; status: 'PASS'|'FAIL'|'BLOCKED'; evidence: string }
export interface UguiAuditReport { schema_version: 1; task_id?: string; status: UguiAuditStatus; checks: UguiAuditCheck[]; diagnostics: string[]; workspace_fingerprint: string; runtime?: { status: 'PASS'|'BLOCKED'; evidence?: string; reason?: string } }

export function auditUguiPlan(projectRoot: string, plan: { task_id?: string; scene_or_prefabs: string[]; nodes: Array<{ id: string; game_object_path: string; parent_id?: string | null; sibling_index?: number; components?: string[]; images?: Array<{ component_index?: number; type: 'Simple'|'Sliced'|'Tiled'|'Filled'; field?: string }>; references?: Array<{ component: string; field: string; target_node_id?: string; target_component?: string }>; }>; }, runtime?: { status?: 'PASS'|'BLOCKED'; evidence?: string; reason?: string }) {
  const source = plan.scene_or_prefabs[0];
  const spec: UguiSpecification = { schema_version: 1, task_id: plan.task_id, prefab: source, nodes: plan.nodes.map(node => ({
    id: node.id, path: node.game_object_path, game_object_path: node.game_object_path, parent_id: node.parent_id,
    sibling_index: node.sibling_index, components: node.components, images: node.images, references: node.references,
  })) };
  return auditUgui(projectRoot, spec, runtime);
}

function guidExists(root: string, guid: string): boolean { const walk=(dir:string):boolean=>{ if(!existsSync(dir)) return false; for(const entry of readdirSync(dir,{withFileTypes:true})){ const path=resolve(dir,entry.name); if(entry.isDirectory() && walk(path)) return true; if(entry.isFile() && entry.name.endsWith('.meta')) { try { if(readFileSync(path,'utf8').includes(`guid: ${guid}`)) return true; } catch {} } } return false; }; return walk(resolve(root,'Assets')); }
function sourcePath(root: string, spec: UguiSpecification): string | undefined {
  const candidate = spec.scene ?? spec.prefab;
  if (!candidate) return undefined;
  const p = resolve(root, candidate.startsWith('Assets/') ? candidate : `Assets/${candidate}`);
  return existsSync(p) ? p : undefined;
}
function blocks(text: string) {
  const out: Array<{ type:string; id:string; lines:string[] }> = []; let current: {type:string;id:string;lines:string[]} | undefined;
  for (const line of text.split(/\r?\n/)) { const h = line.match(/^--- !u!(\d+) &(-?\d+)/); if (h) { if (current) out.push(current); current={type:h[1],id:h[2],lines:[]}; } else if (current) current.lines.push(line); }
  if (current) out.push(current); return out;
}
function val(lines: string[], re: RegExp): string | undefined { return lines.find(x=>re.test(x))?.match(re)?.[1]; }
function goData(text: string) {
  const bs = blocks(text); const byId = new Map(bs.map(b=>[b.id,b])); const goName = new Map<string,string>(); const trans = new Map<string,{id:string; go?:string; parent?:string; sibling?:number}>();
  for (const b of bs) if (b.type==='1') goName.set(b.id, val(b.lines,/^\s*m_Name:\s*(.*)$/) ?? '');
  for (const b of bs) if (b.type==='4' || b.type==='224') trans.set(b.id,{id:b.id,go:val(b.lines,/^\s*m_GameObject:\s*\{[^}]*fileID:\s*(-?\d+)/),parent:val(b.lines,/^\s*m_Father:\s*\{[^}]*fileID:\s*(-?\d+)/),sibling:Number(val(b.lines,/^\s*m_SiblingIndex:\s*(-?\d+)/) ?? -1)});
  const path = (go?: string) => { const names:string[]=[]; const seen=new Set<string>(); let cur=go; while(cur && !seen.has(cur)){seen.add(cur); names.unshift(goName.get(cur)??''); const t=[...trans.entries()].find(([,v])=>v.go===cur)?.[1]; cur=t?.parent ? trans.get(t.parent)?.go : undefined;} return names.filter(Boolean).join('/'); };
  const components = new Map<string, Array<{type:string; id:string; lines:string[]; index:number}>>();
  for (const b of bs) {
    if (b.type === '1' || b.type === '4' || b.type === '224') continue;
    const go = val(b.lines, /^\s*m_GameObject:\s*\{[^}]*fileID:\s*(-?\d+)/);
    if (!go) continue;
    let type = `UnityType:${b.type}`;
    if (b.type === '114') type = `SCRIPT:${val(b.lines, /^\s*m_Script:\s*\{[^}]*guid:\s*([a-f0-9]{32})/) ?? 'unknown'}`;
    else if (b.type === '20') type = 'UnityEngine.Camera';
    else if (b.type === '33') type = 'UnityEngine.MeshRenderer';
    else if (b.type === '222') type = 'UnityEngine.CanvasRenderer';
    const arr = components.get(go) ?? [];
    arr.push({ type, id: b.id, lines: b.lines, index: arr.length });
    components.set(go, arr);
  }

  return {path, trans, components, goName, blocks: bs};
}
function fingerprint(root:string, p:string|undefined, spec:UguiSpecification) { const h=createHash('sha256'); h.update(JSON.stringify(spec)); if(p) h.update(readFileSync(p)); h.update(root); return h.digest('hex'); }
function numeric(lines: string[], field: string): number | undefined {
  const line = lines.find(item => new RegExp(`^\\s*${field}:`).test(item));
  const value = line?.match(/:\s*([-+0-9.eE]+)/)?.[1];
  return value === undefined ? undefined : Number(value);
}
function spriteImport(projectRoot: string, assetPath?: string) {
  if (!assetPath) return undefined;
  const metaPath = `${resolve(projectRoot, assetPath)}.meta`;
  if (!existsSync(metaPath)) return undefined;
  const text = readFileSync(metaPath, 'utf8');
  const border = text.match(/^\s*spriteBorder:\s*\{x:\s*([-+0-9.eE]+),\s*y:\s*([-+0-9.eE]+),\s*z:\s*([-+0-9.eE]+),\s*w:\s*([-+0-9.eE]+)\s*\}/m);
  const ppu = text.match(/^\s*spritePixelsToUnits:\s*([-+0-9.eE]+)/m)?.[1];
  return { border: border ? { left: Number(border[1]), bottom: Number(border[2]), right: Number(border[3]), top: Number(border[4]) } : undefined, pixels_per_unit: ppu === undefined ? undefined : Number(ppu), path: assetPath };
}
function normalizedBorder(value: Record<string, number> | undefined) {
  if (!value) return undefined;
  if ('left' in value) return [value.left, value.bottom, value.right, value.top];
  if ('x' in value) return [value.x, value.y, value.z, value.w];
  return undefined;
}
function check(status: UguiAuditCheck['status'], node:UguiNodeSpec, field:string, expected:unknown, actual:unknown, evidence:string, checkId=`${node.id}-${field}`): UguiAuditCheck { return {node_id:node.id,path:node.path,check_id:checkId,field,expected,actual,status,evidence}; }
export function auditUgui(projectRoot:string, spec:UguiSpecification, runtime?: { status?: 'PASS'|'BLOCKED'; evidence?: string; reason?: string }): UguiAuditReport {
  const diagnostics:string[]=[]; const p=sourcePath(projectRoot,spec); const checks:UguiAuditCheck[]=[];
  if (spec.schema_version !== undefined && spec.schema_version !== 1) diagnostics.push(`Unsupported UGUI schema version: ${spec.schema_version}`);
  if (!p) diagnostics.push('Scene or prefab source missing.');
  if (p) { const text=readFileSync(p,'utf8'); const data=goData(text); const parsed=parseUnityYaml(p,projectRoot); diagnostics.push(...parsed.diagnostics); const prefabInstances=data.blocks.filter(b=>b.type==='1001'); for (const instance of prefabInstances) { const source=instance.lines.find(l=>/^\s*m_SourcePrefab:/.test(l)); const guid=source?.match(/guid:\s*([a-f0-9]{32})/)?.[1]; if (guid && !guidExists(projectRoot, guid)) diagnostics.push(`Prefab source GUID ${guid} is unresolved.`); const modifications=instance.lines.filter(l=>/^\s*propertyPath:/.test(l)); if (modifications.length) checks.push({node_id:'__prefab__',path:p,check_id:`prefab-overrides-${instance.id}`,field:'prefab_overrides',expected:'resolved',actual:modifications.length,status:'PASS',evidence:'serialized PrefabInstance modifications'}); }
    for (const node of spec.nodes) {
      const target=node.game_object_path ?? node.path; const go=[...data.goName.entries()].find(([id])=>data.path(id)===target)?.[0];
      if (!go) { checks.push(check('FAIL',node,'game_object_path',target,undefined,'serialized hierarchy')); continue; }
      checks.push(check('PASS',node,'game_object_path',target,target,'serialized hierarchy'));
      const comps=data.components.get(go)??[]; for (const expected of node.components??[]) { const found=comps.find(c=>c.type===expected || (expected==='UnityEngine.UI.Image' && c.lines.some(l=>/^\s*m_Sprite:/.test(l))) || (expected==='UnityEngine.UI.Text' && c.lines.some(l=>/^\s*m_Text:/.test(l)))); const actual=found?.type ?? (found ? expected : undefined); checks.push(check(actual?'PASS':'FAIL',node,'components',expected,actual,'serialized components')); }
      const tr=[...data.trans.entries()].find(([,v])=>v.go===go)?.[1];
      if (node.sibling_index !== undefined) checks.push(check(tr?.sibling===node.sibling_index?'PASS':'FAIL',node,'sibling_index',node.sibling_index,tr?.sibling,'RectTransform.m_SiblingIndex'));
      const rectBlock=tr ? data.blocks.find(b=>b.id===tr.id) : undefined;
      if (node.rect_transform && rectBlock) {
        const vec=(field:string)=>{const line=rectBlock.lines.find(l=>new RegExp(`^\\s*${field}:`).test(l));const m=line?.match(/x:\s*([-+0-9.eE]+).*y:\s*([-+0-9.eE]+)/);return m?[Number(m[1]),Number(m[2])]:undefined;};
        for (const [key,field] of [['anchor_min','m_AnchorMin'],['anchor_max','m_AnchorMax'],['pivot','m_Pivot']] as const) if ((node.rect_transform as any)[key]!==undefined) {const actual=vec(field);const expected=(node.rect_transform as any)[key];checks.push(check(JSON.stringify(actual)===JSON.stringify(expected)?'PASS':'FAIL',node,`rect_transform.${key}`,expected,actual,'serialized RectTransform'));}
      }
      if (node.clip) { const mask=comps.find(c=>c.lines.some(l=>/^\s*m_ShowMaskGraphic:/.test(l)||/^\s*m_Padding:/.test(l)||/^\s*m_Softness:/.test(l))); const actual=mask?(mask.lines.some(l=>/^\s*m_ShowMaskGraphic:/.test(l))?'Mask':'RectMask2D'):'none'; checks.push(check(actual===node.clip.kind?'PASS':'FAIL',node,'clip.kind',node.clip.kind,actual,'serialized mask component')); if (mask) { const vec=(field:string)=>{const line=mask.lines.find(l=>new RegExp('^\\s*'+field+':').test(l)); const m=line?.match(/x:\s*([-+0-9.eE]+).*y:\s*([-+0-9.eE]+)(?:.*z:\s*([-+0-9.eE]+).*w:\s*([-+0-9.eE]+))?/); return m ? [Number(m[1]),Number(m[2]),m[3]===undefined?undefined:Number(m[3]),m[4]===undefined?undefined:Number(m[4])] : undefined;}; const expected=node.clip as Record<string,unknown>; for (const [key,field] of [['padding','m_Padding'],['softness','m_Softness']] as const) if (expected[key]!==undefined) { const actual=vec(field); checks.push(check(JSON.stringify(actual)===JSON.stringify(expected[key])?'PASS':'FAIL',node,`clip.${key}`,expected[key],actual,'serialized mask component')); } if (expected.show_mask_graphic!==undefined) { const actual=mask.lines.find(l=>/^\s*m_ShowMaskGraphic:/.test(l))?.split(':')[1]?.trim()==='1'; checks.push(check(actual===expected.show_mask_graphic?'PASS':'FAIL',node,'clip.show_mask_graphic',expected.show_mask_graphic,actual,'serialized mask component')); } } }
      if (node.images?.length) { const imgs=comps.filter(c=>c.type==='UnityEngine.UI.Image' || c.lines.some(l=>/m_Sprite:/.test(l))); for (const image of node.images) { const c=imgs[image.component_index??0]; const raw = c ? val(c.lines,/^\s*m_Type:\s*(\S+)/) : undefined; const imageTypes: Record<string,string> = {'0':'Simple','1':'Sliced','2':'Tiled','3':'Filled'}; const actual = raw ? (imageTypes[raw] ?? raw) : undefined; checks.push(check(actual===image.type?'PASS':'FAIL',node,'Image.type',image.type,actual,'serialized Image')); if (c && image.pixels_per_unit_multiplier !== undefined) { const actualPpu=numeric(c.lines,'m_PixelsPerUnitMultiplier'); checks.push(check(actualPpu===image.pixels_per_unit_multiplier?'PASS':'FAIL',node,'Image.pixels_per_unit_multiplier',image.pixels_per_unit_multiplier,actualPpu,'serialized Image')); } if (c && image.border) { const parsedRef=parsed.references.find(ref=>ref.component_file_id===c.id && ref.field==='m_Sprite'); const imported=spriteImport(projectRoot,parsedRef?.asset_path); const actualBorder=imported?.border; checks.push(check(actualBorder && JSON.stringify(normalizedBorder(actualBorder))===JSON.stringify(normalizedBorder(image.border))?'PASS':'FAIL',node,'sprite.border',image.border,actualBorder,'TextureImporter spriteBorder')); } } }
      for (const ref of node.references??[]) { const c=comps.find(x=>x.type===ref.component || (ref.component==='UnityEngine.UI.Image' && x.lines.some(l=>/^\s*m_Sprite:/.test(l))) || (ref.component==='UnityEngine.UI.Text' && x.lines.some(l=>/^\s*m_Text:/.test(l)))); const actual=c?.lines.find(l=>new RegExp('^\\s*'+ref.field+':').test(l))?.trim(); const target=ref.target_node_id?spec.nodes.find(n=>n.id===ref.target_node_id):undefined; const targetGo=target?[...data.goName.entries()].find(([id])=>data.path(id)===(target.game_object_path??target.path))?.[0]:undefined; const actualFile=actual?.match(/fileID:\s*(-?\d+)/)?.[1]; const status=actual===undefined?'FAIL':(targetGo&&actualFile&&targetGo!==actualFile?'FAIL':'PASS'); checks.push(check(status,node,'reference.'+ref.field,ref.target_node_id??ref.target_component,actual,'serialized component field target')); }
    }
  }
  if (spec.runtime_capture?.required) { if (runtime?.status==='PASS') checks.push({node_id:'__runtime__',path:'',check_id:'runtime-capture',field:'runtime',expected:'PASS',actual:runtime.evidence,status:'PASS',evidence:runtime.evidence??'runtime'}); else diagnostics.push(runtime?.reason ?? 'Runtime capture required but unavailable.'); }
  const status:UguiAuditStatus=diagnostics.length?'BLOCKED':checks.some(c=>c.status==='FAIL')?'FAIL':'PASS'; return {schema_version:1,task_id:spec.task_id,status,checks,diagnostics,workspace_fingerprint:fingerprint(projectRoot,p,spec),runtime:runtime?{status:runtime.status??'BLOCKED',evidence:runtime.evidence,reason:runtime.reason}:undefined};
}
