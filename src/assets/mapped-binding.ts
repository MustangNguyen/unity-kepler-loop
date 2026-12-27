import { basename, relative, resolve } from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { resourceFile } from '../workspace/resource-file.js';
import type { BindingLocator, BindingMap } from '../validation/schemas.js';
import { unityBlocks, unityProperties, unityReferenceValue, type UnityReference } from './unity-yaml-parser.js';

export type SpriteIdentity = { path: string; guid: string; file_id: string };
type Failure = { ok: false; code: string; reason: string; blocked?: boolean };
export const bindingFailure = (code: string, reason: string, blocked = false): Failure => ({ ok: false, code, reason, blocked });

const guidPattern = /^guid:\s*([a-f\d]{32})\s*$/im;
const componentTypes: Record<string, string> = {
  '4': 'UnityEngine.Transform', '20': 'UnityEngine.Camera', '212': 'UnityEngine.SpriteRenderer',
  '222': 'UnityEngine.CanvasRenderer', '224': 'UnityEngine.RectTransform',
};
const componentScripts: Record<string, string> = {
  fe87c0e1cc204ed48ad3b37840f39efc: 'UnityEngine.UI.Image',
};

function unityAssets(project: string) {
  const assets = new Map<string, string[]>();
  function visit(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = resolve(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.meta')) {
        const match = readFileSync(resourceFile(project, file).physical, 'utf8').match(guidPattern);
        if (!match) continue;
        const guid = match[1].toLowerCase();
        const paths = assets.get(guid) ?? [];
        paths.push(relative(project, file.slice(0, -5)).replaceAll('\\', '/'));
        assets.set(guid, paths);
      }
    }
  }
  visit(resolve(project, 'Assets'));
  return assets;
}

function parseTarget(project: string, target: string) {
  let text: string;
  try { text = readFileSync(resourceFile(project, target).physical, 'utf8'); }
  catch { return bindingFailure('MISSING_TARGET', 'Cannot read Unity target ' + target); }
  const documents = unityBlocks(text);
  if (!/^%YAML 1\.1\r?\n/.test(text) || !documents.length ||
      new Set(documents.map(doc => doc.id)).size !== documents.length) {
    return bindingFailure('INVALID_TARGET', 'Invalid Unity YAML at ' + target);
  }
  if (documents.some(doc => doc.type === '1001') || /^--- !u!\d+ &-?\d+ stripped\s*$/m.test(text)) {
    return bindingFailure('UNSUPPORTED_PREFAB_INHERITANCE', 'Use Unity-resolved evidence for ' + target, true);
  }
  const byId = new Map(documents.map(doc => [doc.id, { ...doc, properties: unityProperties(doc.lines) }]));
  const objects = [...byId.values()].filter(doc => doc.type === '1');
  const transforms = new Map<string, string>();
  for (const doc of byId.values()) {
    if (doc.type !== '4' && doc.type !== '224') continue;
    const id = unityReferenceValue(doc.properties.get('m_GameObject')?.[0] ?? '')?.file_id;
    if (id) transforms.set(id, doc.id);
  }
  function objectPath(id: string, seen = new Set<string>()): string | undefined {
    if (seen.has(id)) return;
    seen.add(id);
    const name = byId.get(id)?.properties.get('m_Name')?.[0];
    if (!name) return;
    const transform = byId.get(transforms.get(id) ?? '');
    const parentTransform = unityReferenceValue(transform?.properties.get('m_Father')?.[0] ?? '')?.file_id;
    if (!parentTransform || parentTransform === '0') return name;
    const parent = byId.get(parentTransform);
    const parentId = unityReferenceValue(parent?.properties.get('m_GameObject')?.[0] ?? '')?.file_id;
    const prefix = parentId && objectPath(parentId, seen);
    return prefix ? prefix + '/' + name : undefined;
  }
  const paths = objects.map(doc => ({ doc, path: objectPath(doc.id) }));
  return { ok: true as const, byId, paths };
}

export function createMappedLocatorReader(project: string) {
  const targets = new Map<string, ReturnType<typeof parseTarget>>();
  let assets: ReturnType<typeof unityAssets> | undefined;
  return (target: string, locator: BindingLocator): Failure | { ok: true; reference: UnityReference } => {
    if (!/^Assets\/(?:[^/\\]+\/)*[^/\\]+\.(?:prefab|unity)$/.test(target) ||
        target.split('/').some(segment => segment === '..' || segment === '.')) {
      return bindingFailure('INVALID_TARGET', 'Invalid Unity path ' + target);
    }
    try {
      const parsed = targets.get(target) ?? parseTarget(project, target);
      targets.set(target, parsed);
      if (!parsed.ok) return parsed;
      const objects = parsed.paths.filter(({ doc, path }) => path === locator.game_object_path &&
        (!locator.game_object_file_id || doc.id === locator.game_object_file_id));
      if (objects.length > 1) return bindingFailure('AMBIGUOUS_LOCATOR', 'Multiple GameObjects at ' + locator.game_object_path);
      const object = objects[0]?.doc;
      if (!object) return bindingFailure('MISSING_LOCATOR', 'Missing GameObject ' + locator.game_object_path);
      const components = [...object.properties].flatMap(([key, values]) => {
        if (!/^m_Component\.Array\.data\[\d+\]\.component$/.test(key) || values.length !== 1) return [];
        const doc = parsed.byId.get(unityReferenceValue(values[0])?.file_id ?? '');
        if (!doc || unityReferenceValue(doc.properties.get('m_GameObject')?.[0] ?? '')?.file_id !== object.id) return [];
        const script = unityReferenceValue(doc.properties.get('m_Script')?.[0] ?? '')?.guid?.toLowerCase();
        let type = componentTypes[doc.type] ?? (script && componentScripts[script]);
        if (!type && script) {
          assets ??= unityAssets(project);
          const scripts = assets.get(script) ?? [];
          if (scripts.length === 1 && scripts[0].endsWith('.cs')) type = basename(scripts[0], '.cs');
          else type = 'SCRIPT:' + script;
        }
        return type && (type === locator.component || type.split('.').at(-1) === locator.component) ? [{ doc, type }] : [];
      });
      const matches = components.filter(({ doc }, index) =>
        (locator.component_index === undefined || locator.component_index === index) &&
        (!locator.component_file_id || locator.component_file_id === doc.id));
      if (matches.length > 1) return bindingFailure('AMBIGUOUS_LOCATOR', 'Multiple matching components at ' + locator.game_object_path);
      const selected = matches[0];
      if (!selected) return bindingFailure('MISSING_LOCATOR', 'Missing component ' + locator.component);
      const fields = selected.doc.properties.get(locator.field) ?? [];
      if (fields.length > 1) return bindingFailure('AMBIGUOUS_LOCATOR', 'Ambiguous serialized field ' + locator.field);
      const ref = unityReferenceValue(fields[0] ?? '');
      if (!ref) return bindingFailure('MISSING_LOCATOR', 'Missing serialized object reference ' + locator.field);
      const guid = ref.guid?.toLowerCase();
      if (guid) assets ??= unityAssets(project);
      const paths = guid ? assets?.get(guid) : undefined;
      if (paths && paths.length > 1) return bindingFailure('AMBIGUOUS_ASSET', 'Multiple Unity assets have GUID ' + guid, true);
      return { ok: true, reference: { source_file: target, document_type: target.endsWith('.prefab') ? 'prefab' : 'scene',
        game_object_path: locator.game_object_path, game_object_file_id: object.id, component_type: selected.type,
        component_file_id: selected.doc.id, field_path: locator.field, guid, file_id: ref.file_id, asset_path: paths?.[0] } };
    } catch (error) {
      return bindingFailure('TARGET_READ_ERROR', (error as Error).message, true);
    }
  };
}

export function inspectMappedLocator(project: string, target: string, locator: BindingLocator) {
  return createMappedLocatorReader(project)(target, locator);
}

type SpriteSelection = BindingMap['bindings'][number]['expected_sprite'];

export function expectedSprite(project: string, path: string, guid: string, selection: SpriteSelection): SpriteIdentity {
  const meta = readFileSync(resourceFile(project, path + '.meta').physical, 'utf8');
  const mode = meta.match(/^  spriteMode:\s*(\d+)\s*$/m)?.[1];
  const isTextureSprite = /^TextureImporter:\s*$/m.test(meta) && /^  textureType:\s*8\s*$/m.test(meta);
  if (isTextureSprite && mode === '1' && selection.kind === 'main_sprite') {
    return { path, guid, file_id: '21300000' };
  }
  const ids = new Set<string>();
  if (isTextureSprite && mode === '2' && selection.kind === 'named_sprite') {
    const quotedName = selection.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const name = '(?:' + quotedName + '|"'+ quotedName + '"|\'' + quotedName + '\')';
    const table = meta.match(/^    nameFileIdTable:\s*\r?\n((?:^ {6}[^\r\n]+\r?\n?)*)/m)?.[1] ?? '';
    for (const match of table.matchAll(new RegExp('^ {6}' + name + ':\\s*(-?\\d+)\\s*$', 'gm'))) ids.add(match[1]);
    const pairs = meta.match(/^  internalIDToNameTable:\s*\r?\n((?:^ {2}- first:\s*\r?\n^ {6}213:[^\r\n]+\r?\n^ {4}second:[^\r\n]+\r?\n?)*)/m)?.[1] ?? '';
    for (const match of pairs.matchAll(new RegExp('^ {6}213:\\s*(-?\\d+)\\r?\\n    second:\\s*' + name + '\\s*$', 'gm'))) ids.add(match[1]);
    const lines = meta.split(/\r?\n/);
    const properties = unityProperties(lines.slice(lines.indexOf('TextureImporter:')));
    const spriteNames = [...properties].filter(([key, values]) =>
      /^spriteSheet\.sprites\.Array\.data\[\d+\]\.name$/.test(key) &&
      values.some(value => new RegExp('^' + name + '$').test(value)));
    if (spriteNames.length > 1) throw new Error('Multiple sprite sub-assets have the name ' + selection.name);
    for (const [key] of spriteNames) {
      const spriteIds = properties.get(key.replace(/\.name$/, '.internalID')) ?? [];
      for (const localId of spriteIds) if (/^-?\d+$/.test(localId) && localId !== '0') ids.add(localId);
    }
  } else if (path.endsWith('.asset')) {
    const text = readFileSync(resourceFile(project, path).physical, 'utf8');
    const sprites = unityBlocks(text).filter(doc => doc.type === '213');
    for (const sprite of sprites) {
      if (selection.kind === 'named_sprite' ? unityProperties(sprite.lines).get('m_Name')?.[0] === selection.name :
          /^  mainObjectFileID:\s*-?\d+\s*$/m.test(meta) && meta.match(/^  mainObjectFileID:\s*(-?\d+)/m)?.[1] === sprite.id) ids.add(sprite.id);
    }
  }
  if (ids.size !== 1) throw new Error('Cannot uniquely resolve sprite from Unity metadata at ' + path);
  return { path, guid, file_id: [...ids][0] };
}

export function compareSprite(expected: SpriteIdentity, observed: Partial<SpriteIdentity>) {
  if (observed.file_id === '0') return bindingFailure('EMPTY_FIELD', 'Serialized sprite field is empty');
  if (observed.guid !== expected.guid) return bindingFailure('WRONG_GUID', 'Sprite GUID differs from the approved asset');
  if (observed.file_id !== expected.file_id) return bindingFailure('WRONG_FILE_ID', 'Sprite local fileID differs from the approved sprite');
  if (observed.path !== expected.path) return bindingFailure('WRONG_ASSET_PATH', 'Sprite GUID resolves to a different or unavailable asset path');
  return { ok: true as const };
}
