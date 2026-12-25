import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';

export interface UnityReference {
  source_file: string;
  document_type: 'scene' | 'prefab' | 'asset' | 'uxml';
  game_object?: string;
  game_object_file_id?: string;
  game_object_path?: string;
  component_type?: string;
  component_file_id?: string;
  field?: string;
  field_path?: string;
  guid?: string;
  file_id?: string;
  asset_path?: string;
  sprite_name?: string;
}
export interface UnityParseResult { references: UnityReference[]; diagnostics: string[]; }
type Block = { id: string; type: string; lines: string[] };
type ObjectInfo = Block & { name?: string; gameObjectId?: string; parentTransformId?: string; scriptGuid?: string };
const typeFor = (p: string): UnityReference['document_type'] => p.endsWith('.unity') ? 'scene' : p.endsWith('.prefab') ? 'prefab' : p.endsWith('.uxml') ? 'uxml' : 'asset';
const builtins = new Map([
  ['1', 'UnityEngine.GameObject'], ['4', 'UnityEngine.Transform'], ['20', 'UnityEngine.Camera'], ['33', 'UnityEngine.MeshRenderer'],
  ['54', 'UnityEngine.Rigidbody'], ['114', 'UnityEngine.MonoBehaviour'], ['222', 'UnityEngine.CanvasRenderer'], ['224', 'UnityEngine.RectTransform'],
]);
const cache = new Map<string, { mtime: number; size: number; result: UnityParseResult }>();
function blocks(text: string): Block[] { const result: Block[] = []; let current: Block | undefined; for (const line of text.split(/\r?\n/)) { const header = line.match(/^--- !u!(\d+) &(-?\d+)/); if (header) { if (current) result.push(current); current = { type: header[1], id: header[2], lines: [] }; } else if (current) current.lines.push(line); } if (current) result.push(current); return result; }
function value(lines: string[], pattern: RegExp): string | undefined { return lines.find(line => pattern.test(line))?.match(pattern)?.[1]; }
function referenceValue(text: string): { file_id: string; guid?: string } | undefined { const m = text.match(/\{[^}]*fileID:\s*(-?\d+)(?:,\s*guid:\s*([a-f0-9]{32}))?[^}]*\}/i); return m ? { file_id: m[1], guid: m[2] } : undefined; }
function fieldPathFor(lines: string[], index: number): string | undefined { const refIndent = lines[index].search(/\S|$/); const parts: Array<{ indent: number; key: string }> = []; const isArrayItem = /^\s*-\s*\{/.test(lines[index]); let arrayIndex = -1; if (isArrayItem) { let seen = 0; for (let i = index - 1; i >= 0; i -= 1) { if (/^\s*-\s*\{/.test(lines[i])) seen += 1; else if (/^[ \t]*[A-Za-z_][\w.\[\]-]*:\s*$/.test(lines[i])) { arrayIndex = seen; break; } } if (arrayIndex < 0) arrayIndex = 0; } for (let i = index; i >= 0; i -= 1) { const m = lines[i].match(/^(\s*)([A-Za-z_][\w.\[\]-]*):(?:\s|$)/); if (!m) continue; const indent = m[1].length; if (i === index || indent < refIndent) { parts.unshift({ indent, key: m[2] }); if (indent === 0 || parts.length > 32) break; } } const path = parts.map(part => part.key).join('.'); return isArrayItem ? `${path}.data[${arrayIndex}]` : path || undefined; }
function assetIndex(projectRoot?: string): Map<string, string> { const result = new Map<string, string>(); if (!projectRoot) return result; const walk = (root: string) => { if (!existsSync(root)) return; for (const entry of readdirSync(root, { withFileTypes: true })) { const path = resolve(root, entry.name); if (entry.isDirectory()) walk(path); else if (entry.name.endsWith('.meta')) { const guid = readFileSync(path, 'utf8').match(/^guid:\s*([a-f0-9]{32})/m)?.[1]; if (guid) result.set(guid, relative(projectRoot, path.slice(0, -5)).replaceAll('\\', '/')); } } }; walk(resolve(projectRoot, 'Assets')); return result; }
function spriteName(projectRoot: string | undefined, assetPath: string | undefined, fileId: string | undefined): string | undefined { if (!projectRoot || !assetPath || !fileId) return undefined; const path = resolve(projectRoot, assetPath); if (!existsSync(path) || !/\.(asset|spriteatlas|png|jpg|jpeg|psd)$/i.test(path)) return undefined; const text = readFileSync(path, 'utf8'); const start = text.search(new RegExp(`--- !u!213 &${fileId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n`)); const direct = start < 0 ? undefined : text.slice(start, start + 1000).match(/^\s*m_Name:\s*(.+)$/m)?.[1]?.trim(); if (direct) return direct; const meta = `${path}.meta`; if (existsSync(meta)) { const line = readFileSync(meta, 'utf8').match(new RegExp(`^\\s*${fileId.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}:\\s*(.+)$`, 'm')); if (line) return line[1].trim(); } return undefined; }
export function parseUnityYaml(path: string, projectRoot?: string): UnityParseResult {
  const st = statSync(path); const key = `${path}|unity-yaml-v2`; const hit = cache.get(key); if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.result;
  const text = readFileSync(path, 'utf8'); const diagnostics: string[] = []; if (!text.includes('%YAML')) diagnostics.push('Missing Unity YAML header.');
  const parsed = blocks(text).map(block => ({ ...block, name: block.type === '1' ? value(block.lines, /^\s*m_Name:\s*(.*)$/) : undefined, gameObjectId: block.type !== '1' ? value(block.lines, /^\s*m_GameObject:\s*\{[^}]*fileID:\s*(-?\d+)/) : undefined, parentTransformId: block.type === '4' || block.type === '224' ? value(block.lines, /^\s*m_Father:\s*\{[^}]*fileID:\s*(-?\d+)/) : undefined, scriptGuid: block.type === '114' ? value(block.lines, /^\s*m_Script:\s*\{[^}]*guid:\s*([a-f0-9]{32})/) : undefined })) as ObjectInfo[];
  const byId = new Map(parsed.map(item => [item.id, item])); const goByTransform = new Map<string, ObjectInfo>(); const transformByGo = new Map<string, ObjectInfo>();
  for (const item of parsed) if (item.type === '4' || item.type === '224') { if (item.gameObjectId) transformByGo.set(item.gameObjectId, item); goByTransform.set(item.id, item); }
  const objectPath = (goId: string | undefined): string | undefined => { if (!goId) return undefined; const names: string[] = []; let currentGo = byId.get(goId); const seen = new Set<string>(); while (currentGo && !seen.has(currentGo.id)) { seen.add(currentGo.id); if (currentGo.name) names.unshift(currentGo.name); const transform = transformByGo.get(currentGo.id); const parentTransform = transform?.parentTransformId ? goByTransform.get(transform.parentTransformId) : undefined; currentGo = parentTransform?.gameObjectId ? byId.get(parentTransform.gameObjectId) : undefined; } return names.join('/') || undefined; };
  const guidPaths = assetIndex(projectRoot); const refs: UnityReference[] = []; const source = projectRoot ? relative(projectRoot, path).replaceAll('\\', '/') : path;
  for (const item of parsed) { if (item.type === '1' || item.type === '4' || item.type === '224') continue; const componentType = builtins.get(item.type) ?? (item.scriptGuid ? `SCRIPT:${item.scriptGuid}` : `UnityType:${item.type}`); for (let index = 0; index < item.lines.length; index += 1) { const ref = referenceValue(item.lines[index]); if (!ref?.guid) continue; const fieldPath = fieldPathFor(item.lines, index); const assetPath = guidPaths.get(ref.guid); refs.push({ source_file: source, document_type: typeFor(path), game_object: byId.get(item.gameObjectId ?? '')?.name, game_object_file_id: item.gameObjectId, game_object_path: objectPath(item.gameObjectId), component_type: componentType, component_file_id: item.id, field: fieldPath?.split('.').at(-1), field_path: fieldPath, guid: ref.guid, file_id: ref.file_id, asset_path: assetPath, sprite_name: spriteName(projectRoot, assetPath, ref.file_id) }); } }
  const result = { references: refs, diagnostics }; cache.set(key, { mtime: st.mtimeMs, size: st.size, result }); return result;
}
export function parseUnityFiles(projectRoot: string, paths?: string[]): UnityParseResult { const all: UnityParseResult = { references: [], diagnostics: [] }; const list = paths?.map(p => resolve(projectRoot, p)) ?? []; for (const path of list) if (existsSync(path)) { const result = parseUnityYaml(path, projectRoot); all.references.push(...result.references); all.diagnostics.push(...result.diagnostics.map(diagnostic => `${path}: ${diagnostic}`)); } return all; }

/** Parse Unity's serialized property paths without guessing from a matching GUID. */
export function unityProperties(lines: string[]) {
  const properties = new Map<string, string[]>();
  const parents: Array<{ indent: number; key: string; index: number }> = [];
  for (const line of lines.slice(1)) {
    const field = line.match(/^( *)([A-Za-z_][\w-]*):\s*(.*)$/);
    const item = line.match(/^( *)-\s+(.*)$/);
    if (!field && !item) continue;
    const indent = (field ?? item)![1].length;
    while (parents.length && (item ? parents.at(-1)!.indent > indent : parents.at(-1)!.indent >= indent)) {
      parents.pop();
    }
    if (item) {
      const parent = parents.at(-1);
      if (!parent) continue;
      const key = 'Array.data[' + parent.index++ + ']';
      const subfield = item[2].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      const path = [...parents.map(entry => entry.key), key];
      if (subfield) {
        path.push(subfield[1]);
        parents.push({ indent: indent + 1, key, index: 0 });
        if (!subfield[2]) parents.push({ indent: indent + 2, key: subfield[1], index: 0 });
      }
      const name = path.join('.');
      properties.set(name, [...(properties.get(name) ?? []), subfield ? subfield[2] : item[2]]);
    } else if (field) {
      const name = [...parents.map(entry => entry.key), field[2]].join('.');
      properties.set(name, [...(properties.get(name) ?? []), field[3]]);
      if (!field[3]) parents.push({ indent, key: field[2], index: 0 });
    }
  }
  return properties;
}

export { blocks as unityBlocks, referenceValue as unityReferenceValue };
