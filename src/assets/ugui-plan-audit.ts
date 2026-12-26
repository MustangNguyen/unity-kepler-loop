import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import type { UguiPlan } from '../resources/ugui-plan.js';
import type { UguiAuditCheck, UguiAuditReport } from './ugui-audit.js';
import { unityBlocks, unityProperties } from './unity-yaml-parser.js';

type Node = UguiPlan['nodes'][number];
type Image = NonNullable<Node['images']>[number];
type Status = UguiAuditCheck['status'];
type Ref = { file_id: string; guid?: string };
interface Component { id: string; name?: string; guid?: string; properties: Map<string, string[]> }
interface GameObject { id: string; path: string; transform?: Component; components: Component[]; parent?: string }
/** Result of checking runtime-ugui.json with validateRuntimeUguiEvidence. */
export interface RuntimeUguiCheck { valid: boolean; errors: string[]; evidence_path?: string }

const nativeTypes: Record<string, string> = {
  4: 'Transform', 20: 'Camera', 23: 'MeshRenderer', 33: 'MeshFilter', 82: 'AudioSource', 95: 'Animator',
  212: 'SpriteRenderer', 222: 'CanvasRenderer', 223: 'Canvas', 224: 'RectTransform', 225: 'CanvasGroup',
};
/** Script GUIDs shipped with com.unity.ugui, including TextMeshPro. */
const packageScripts: Record<string, string> = {
  fe87c0e1cc204ed48ad3b37840f39efc: 'Image', '1344c3c82d62a2a41a3576d8abb8e3ea': 'RawImage', '5f7201a12d95ffc409449d95f23cf332': 'Text',
  '4e29b1a8efbd4b44bb3f3716e73f07ff': 'Button', '9085046f02f69544eb97fd06b6048fe2': 'Toggle', '2fafe2cfe61f6974895a912c3755e8f1': 'ToggleGroup',
  '67db9e8f0e2ae9c40bc1e2b64352a6b4': 'Slider', '2a4db7a114972834c8e4117be1d82ba3': 'Scrollbar', '1aa08ab6e0800fa44ae55d278d1423e3': 'ScrollRect',
  '31a19414c41e5ae4aae2af33fee712f6': 'Mask', '3312d7739989d2b4e91e6319e9a96d76': 'RectMask2D', '0cd44c1031e13a943bb63640046fad76': 'CanvasScaler',
  dc42784cf147c0c48a680349fa168899: 'GraphicRaycaster', '30649d3a9faa99c48a7b1166b86bf2a0': 'HorizontalLayoutGroup',
  '59f8146938fff824cb5fd77236b75775': 'VerticalLayoutGroup', '8a8695521f0d02e499659fee002a26c2': 'GridLayoutGroup',
  '3245ec927659c4140ac4f8d17403cc18': 'ContentSizeFitter', '306cc8c2b49d7114eaa3623786fc2126': 'LayoutElement',
  '86710e43de46f6f4bac7c8e50813a599': 'AspectRatioFitter', d199490a83bb2b844b9695cbf13b01ef: 'InputField', '0d0b652f32a2cc243917e4028fa0f046': 'Dropdown',
  cfabb0440166ab443bba8876756fdfa9: 'Shadow', e19747de3f5aca642ab2be37e372fb86: 'Outline', f4688fdb7df04437aeb418b961361dc5: 'TextMeshProUGUI',
  '2da0c512f12947e489f739169773d7ca': 'TMP_InputField', '7b743370ac3e4ec2a1668f5455a8ef8a': 'TMP_Dropdown',
};
const graphics = new Set(['Image', 'RawImage', 'Text', 'TextMeshProUGUI']);
const imageTypes = ['Simple', 'Sliced', 'Tiled', 'Filled'];
const fillMethods = ['Horizontal', 'Vertical', 'Radial90', 'Radial180', 'Radial360'];
const scaleModes = ['constantpixelsize', 'scalewithscreensize', 'constantphysicalsize'];
const shortName = (type: string) => type.split('.').at(-1)!;
const scaleMode = (value: string) => scaleModes.indexOf(value.replace(/[\s_-]/g, '').toLowerCase());

const first = (component: Component | undefined, field: string) => component?.properties.get(field)?.[0];
const list = (component: Component | undefined, field: string, suffix = '') => {
  const values: string[] = [];
  for (let i = 0; ; i++) {
    const value = first(component, `${field}.Array.data[${i}]${suffix}`);
    if (value === undefined) return values;
    values.push(value);
  }
};
function reference(value: string | undefined): Ref | undefined {
  const match = value?.match(/fileID:\s*(-?\d+)(?:,\s*guid:\s*([a-f0-9]{32}))?/);
  return match ? { file_id: match[1], guid: match[2] } : undefined;
}
function numbers(value: string | undefined, keys: string): number[] | undefined {
  const result = [...keys].map(key => Number(value?.match(new RegExp(`\\b${key}:\\s*([-+0-9.eE]+)`))?.[1] ?? NaN));
  return value !== undefined && result.every(Number.isFinite) ? result : undefined;
}
const scalar = (value: string | undefined) => value === undefined || value.trim() === '' || !Number.isFinite(Number(value)) ? undefined : Number(value);
const near = (a: number[], b: number[], tolerance: number) => a.length === b.length && a.every((value, i) => Math.abs(value - b[i]) <= tolerance);

/** Unity wraps long inline mappings, so join them before reading properties by line. */
function logicalLines(lines: string[]) {
  const result: string[] = [];
  let open = false;
  for (const line of lines) {
    if (open) result[result.length - 1] += ' ' + line.trim();
    else result.push(line);
    const last = result.at(-1)!;
    open = last.split('{').length > last.split('}').length;
  }
  return result;
}

/** Find assets and scripts by GUID. The package cache is only read when project files do not answer. */
function guidIndex(root: string) {
  const load = (folder: string, accept: (name: string) => boolean) => {
    const found = new Map<string, string>();
    const walk = (directory: string) => {
      if (!existsSync(directory)) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (accept(entry.name)) {
          const guid = readFileSync(path, 'utf8').match(/^guid:\s*([a-f0-9]{32})/m)?.[1];
          if (guid) found.set(guid, relative(root, path.slice(0, -5)).replaceAll('\\', '/'));
        }
      }
    };
    walk(resolve(root, folder));
    return found;
  };
  let project: Map<string, string> | undefined;
  let packages: Map<string, string> | undefined;
  return {
    asset(guid: string) {
      project ??= new Map([...load('Packages', name => name.endsWith('.meta')), ...load('Assets', name => name.endsWith('.meta'))]);
      return project.get(guid);
    },
    script(guid: string) {
      const path = this.asset(guid) ?? (packages ??= load('Library/PackageCache', name => name.endsWith('.cs.meta'))).get(guid);
      return path?.endsWith('.cs') ? basename(path, '.cs') : undefined;
    },
  };
}
type Guids = ReturnType<typeof guidIndex>;

function loadSource(root: string, path: string, guids: Guids) {
  const file = [path, `Assets/${path}`].map(item => resolve(root, item)).find(existsSync);
  if (!file) return;
  const text = readFileSync(file, 'utf8');
  const guid = existsSync(file + '.meta') ? readFileSync(file + '.meta', 'utf8').match(/^guid:\s*([a-f0-9]{32})/m)?.[1] : undefined;
  const blocks = new Map(unityBlocks(text).map(block => {
    const properties = unityProperties(logicalLines(block.lines));
    return [block.id, { id: block.id, type: block.type, properties }] as const;
  }));
  const component = (block: { id: string; type: string; properties: Map<string, string[]> }): Component => {
    if (block.type !== '114') return { ...block, name: nativeTypes[block.type] };
    const script = reference(first(block, 'm_Script'))?.guid;
    const known = script && (packageScripts[script] ?? guids.script(script));
    const inferred = block.properties.has('m_Sprite') && block.properties.has('m_Type') ? 'Image'
      : block.properties.has('m_ShowMaskGraphic') ? 'Mask' : block.properties.has('m_Softness') ? 'RectMask2D'
        : block.properties.has('m_Text') && block.properties.has('m_FontData') ? 'Text' : undefined;
    return { ...block, name: known || inferred, guid: script };
  };
  const owned = new Map<string, Component[]>();
  for (const block of blocks.values()) {
    const owner = reference(first(block, 'm_GameObject'))?.file_id;
    if (owner && owner !== '0') owned.set(owner, [...owned.get(owner) ?? [], component(block)]);
  }
  const transformOf = (id: string) => owned.get(id)?.find(item => item.name === 'RectTransform' || item.name === 'Transform');
  const pathOf = (id: string): string => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (let current: string | undefined = id; current && !seen.has(current);) {
      seen.add(current);
      names.unshift((first(blocks.get(current), 'm_Name') ?? '').replace(/^(['"])(.*)\1$/, '$2'));
      const parent = blocks.get(reference(first(transformOf(current), 'm_Father'))?.file_id ?? '');
      current = reference(first(parent, 'm_GameObject'))?.file_id;
    }
    return names.filter(Boolean).join('/');
  };
  const objects = [...blocks.values()].filter(block => block.type === '1' && block.properties.has('m_Name')).map((block): GameObject => {
    const order = list(block, 'm_Component', '.component').map(value => reference(value)?.file_id);
    const components = [...owned.get(block.id) ?? []].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const transform = transformOf(block.id);
    const parent = blocks.get(reference(first(transform, 'm_Father'))?.file_id ?? '');
    return { id: block.id, path: pathOf(block.id), transform, components, parent: reference(first(parent, 'm_GameObject'))?.file_id };
  });
  /** Prefab instances keep their objects in another file, so record only where they are attached. */
  const instances = [...blocks.values()].filter(block => block.type === '1001').map(block => {
    const parentId = reference(first(block, 'm_Modification.m_TransformParent'))?.file_id ?? '0';
    const parent = reference(first(blocks.get(parentId), 'm_GameObject'))?.file_id;
    const names = list(block, 'm_Modification.m_Modifications', '.propertyPath');
    const name = first(block, `m_Modification.m_Modifications.Array.data[${names.indexOf('m_Name')}].value`);
    const parentPath = parent ? pathOf(parent) : '';
    return { id: block.id, guid: reference(first(block, 'm_SourcePrefab'))?.guid, parentId, attached: parentId === '0' || !!parent, parentPath,
      path: name && [parentPath, name.replace(/^(['"])(.*)\1$/, '$2')].filter(Boolean).join('/') };
  });
  const roots = list([...blocks.values()].find(block => block.type === '1660057539'), 'm_Roots').map(value => reference(value)?.file_id);
  const inInstance = (path: string) => instances.some(item => item.path ? path === item.path || path.startsWith(item.path + '/')
    : !item.attached || !item.parentPath || path.startsWith(item.parentPath + '/'));
  return { path, guid, text, yaml: text.startsWith('%YAML'), blocks, component, objects, instances, inInstance, roots };
}
type Source = NonNullable<ReturnType<typeof loadSource>>;

const matching = (object: GameObject, type: string) =>
  object.components.filter(item => item.name === shortName(type) || (item.guid && type === `SCRIPT:${item.guid}`));
const unresolved = (object: GameObject) => object.components.filter(item => !item.name);
const findNode = (source: Source, node: Node) => source.objects.filter(item =>
  item.path === node.game_object_path && (!node.game_object_file_id || item.id === node.game_object_file_id));

/** Compare every declared field of an approved plan with the serialized project. */
export function auditUguiPlan(projectRoot: string, plan: UguiPlan, runtime?: RuntimeUguiCheck): UguiAuditReport {
  const checks: UguiAuditCheck[] = [];
  const diagnostics: string[] = [];
  const guids = guidIndex(projectRoot);
  const sources = new Map<string, Source | undefined>();
  const sourceFor = (path: string) => {
    if (!sources.has(path)) sources.set(path, loadSource(projectRoot, path, guids));
    return sources.get(path);
  };
  const nodes = new Map(plan.nodes.map(node => [node.id, node]));
  const isRuntime = (node: Node) => node.authoring.kind === 'runtime';

  for (const path of new Set([...plan.scene_or_prefabs, ...plan.nodes.filter(node => !isRuntime(node)).map(node => node.scene_or_prefab)])) {
    const source = sourceFor(path);
    if (!source) diagnostics.push(`Scene or prefab source missing: ${path}`);
    else if (!source.yaml) diagnostics.push(`Missing Unity YAML header: ${path}`);
  }

  for (const node of plan.nodes.filter(item => !isRuntime(item))) {
    const source = sourceFor(node.scene_or_prefab);
    if (!source) continue;
    const add = (status: Status, field: string, expected: unknown, actual: unknown, evidence: string) => {
      checks.push({ node_id: node.id, path: node.game_object_path, check_id: `${node.id}-${field}`, field, expected, actual, status, evidence: `${node.scene_or_prefab}: ${evidence}` });
    };
    /** A missing serialized value cannot confirm the plan, so it blocks instead of failing. */
    const compare = (field: string, expected: unknown, actual: unknown, equal: boolean, evidence: string) =>
      add(actual === undefined ? 'BLOCKED' : equal ? 'PASS' : 'FAIL', field, expected, actual, evidence);
    const found = findNode(source, node);
    if (!found.length && source.inInstance(node.game_object_path)) {
      add('BLOCKED', 'game_object_path', node.game_object_path, undefined, 'the path is inside a nested prefab instance; declare the node with that prefab as scene_or_prefab');
      continue;
    }
    if (node.operation === 'remove') {
      add(found.length ? 'FAIL' : 'PASS', 'operation.remove', 'absent', found.length ? node.game_object_path : 'absent', 'serialized hierarchy');
      continue;
    }
    if (found.length !== 1) {
      add(found.length ? 'BLOCKED' : 'FAIL', 'game_object_path', node.game_object_path, found.length ? found.map(item => item.id) : undefined,
        found.length ? 'several objects share this path; declare game_object_file_id' : 'serialized hierarchy');
      continue;
    }
    const [object] = found;
    add('PASS', 'game_object_path', node.game_object_path, object.path, 'serialized hierarchy');
    const component = (field: string, type: string, index = 0) => {
      const candidate = matching(object, type)[index];
      if (!candidate) {
        const unknown = unresolved(object);
        add(unknown.length ? 'BLOCKED' : 'FAIL', field, type, undefined, unknown.length
          ? `unresolved script GUIDs: ${unknown.map(item => item.guid ?? item.id).join(', ')}` : 'serialized components');
      }
      return candidate;
    };

    const parent = node.parent_id === null ? undefined : nodes.get(node.parent_id);
    /** When the parent lives in another file, this node is the root of a prefab instanced there. */
    let instance: { source: Source; transform?: string; parent?: GameObject } | undefined;
    if (parent && isRuntime(parent)) add('BLOCKED', 'parent_id', node.parent_id, undefined, 'a runtime parent is not serialized');
    else if (parent && parent.scene_or_prefab === node.scene_or_prefab) {
      const actual = source.objects.find(item => item.id === object.parent);
      add(actual?.path === parent.game_object_path ? 'PASS' : 'FAIL', 'parent_id', parent.game_object_path, actual?.path ?? null, 'RectTransform.m_Father');
    } else if (parent) {
      const outer = sourceFor(parent.scene_or_prefab);
      const attached = source.guid ? outer?.instances.filter(item => item.guid === source.guid && item.parentPath === parent.game_object_path) : undefined;
      if (object.parent) add('FAIL', 'parent_id', parent.game_object_path, 'not the prefab root', 'only a prefab root can be attached in another source');
      else compare('parent_id', parent.game_object_path, outer && source.guid ? attached?.map(item => item.parentPath) : undefined, attached?.length === 1, `PrefabInstance in ${parent.scene_or_prefab}`);
      if (outer && attached?.length === 1) {
        const transform = [...outer.blocks.values()].find(item => reference(first(item, 'm_PrefabInstance'))?.file_id === attached[0].id &&
          reference(first(item, 'm_CorrespondingSourceObject'))?.file_id === object.transform?.id)?.id;
        instance = { source: outer, transform, parent: findNode(outer, parent)[0] };
      }
    }

    if (node.sibling_index !== undefined) {
      const holder = instance ? instance.parent : source.objects.find(item => item.id === object.parent);
      const siblings = holder ? list(holder.transform, 'm_Children').map(value => reference(value)?.file_id) : (instance?.source ?? source).roots;
      const position = siblings.indexOf(instance ? instance.transform : object.transform?.id);
      const actual = position >= 0 ? position : instance ? undefined
        : scalar(first(object.transform, 'm_RootOrder')) ?? scalar(first(object.transform, 'm_SiblingIndex'));
      compare('sibling_index', node.sibling_index, actual, actual === node.sibling_index, 'order in the parent transform');
    }

    const wanted = new Map<string, number>();
    for (const type of node.components) {
      component(`components.${type}`, type, wanted.get(type) ?? 0) && add('PASS', `components.${type}`, type, type, 'serialized components');
      wanted.set(type, (wanted.get(type) ?? 0) + 1);
    }

    if (node.rect_transform) {
      const rect = node.rect_transform;
      const transform = component('rect_transform', 'RectTransform');
      if (transform) {
        const vector = (field: string) => numbers(first(transform, field), 'xy');
        const [min, max, pivot, position, size] = ['m_AnchorMin', 'm_AnchorMax', 'm_Pivot', 'm_AnchoredPosition', 'm_SizeDelta'].map(vector);
        for (const [key, actual] of [['anchor_min', min], ['anchor_max', max], ['pivot', pivot]] as const) {
          compare(`rect_transform.${key}`, rect[key], actual, !!actual && near(rect[key], actual, 1e-4), 'serialized RectTransform');
        }
        for (const [i, key] of (['x', 'y'] as const).entries()) {
          const axis = rect[key];
          const field = `rect_transform.${key}`;
          if (axis.kind === 'driven') {
            const owner = nodes.get(axis.owner_node_id);
            const ownerSource = owner && !isRuntime(owner) ? sourceFor(owner.scene_or_prefab) : undefined;
            const driver = owner && ownerSource ? findNode(ownerSource, owner)[0] : undefined;
            const owns = driver && (matching(driver, axis.component).length > 0 || (unresolved(driver).length ? undefined : false));
            compare(field, `driven by ${axis.component} on ${axis.owner_node_id}`, owns, owns === true, 'layout component on the declared owner');
            continue;
          }
          const known = position && size && pivot && min && max;
          // Fixed axes serialize a position and size. Stretched axes read as RectTransform.offsetMin and offsetMax.
          const actual = !known ? undefined : axis.kind === 'fixed' ? [position[i], size[i]]
            : [position[i] - size[i] * pivot[i], position[i] + size[i] * (1 - pivot[i])];
          const expected = axis.kind === 'fixed' ? [axis.position, axis.size] : [axis.min, axis.max];
          const stretched = known && Math.abs(min[i] - max[i]) > 1e-4;
          compare(field, axis, actual, !!actual && stretched === (axis.kind === 'stretch') && near(expected, actual, rect.tolerance ?? 0.01),
            axis.kind === 'fixed' ? 'anchoredPosition and sizeDelta' : 'offsetMin and offsetMax');
        }
      }
    }

    if (node.clip) {
      const { clip } = node;
      const kinds = ['Mask', 'RectMask2D'].filter(kind => matching(object, kind).length);
      if (clip.kind === 'none') add(kinds.length ? 'FAIL' : 'PASS', 'clip.kind', 'none', kinds.join(', ') || 'none', 'serialized components');
      const mask = clip.kind === 'none' ? undefined : component('clip.kind', clip.kind);
      if (mask) add('PASS', 'clip.kind', clip.kind, clip.kind, 'serialized components');
      for (const [key, field, axes] of [['padding', 'm_Padding', 'xyzw'], ['softness', 'm_Softness', 'xy']] as const) {
        if (clip[key] === undefined) continue;
        const actual = numbers(first(mask, field), axes);
        compare(`clip.${key}`, clip[key], actual, !!actual && near(clip[key], actual, 0.01), `serialized ${field}`);
      }
      if (clip.show_mask_graphic !== undefined) {
        const actual = scalar(first(mask, 'm_ShowMaskGraphic'));
        compare('clip.show_mask_graphic', clip.show_mask_graphic, actual, (actual === 1) === clip.show_mask_graphic, 'serialized m_ShowMaskGraphic');
      }
      if (clip.graphic_node_id !== undefined) {
        // A Mask always clips with the Graphic on its own GameObject.
        const own = clip.graphic_node_id === node.id && object.components.some(item => graphics.has(item.name ?? ''));
        const unknown = clip.graphic_node_id === node.id && !own && unresolved(object).length > 0;
        add(own ? 'PASS' : unknown ? 'BLOCKED' : 'FAIL', 'clip.graphic_node_id', clip.graphic_node_id, own ? node.id : undefined, 'Graphic on the mask GameObject');
      }
    }

    for (const [number, image] of (node.images ?? []).entries()) {
      const target = component(`images[${number}].component`, image.component, image.component_index);
      if (target) checkImage(target, image, `images[${number}]`);
    }
    function checkImage(target: Component, image: Image, prefix: string) {
      const field = (name: string) => `${prefix}.${name}`;
      add(first(target, image.field) === undefined ? 'FAIL' : 'PASS', field('field'), image.field, first(target, image.field), 'serialized Image');
      const type = scalar(first(target, 'm_Type'));
      compare(field('type'), image.type, type === undefined ? undefined : imageTypes[type] ?? type, type !== undefined && imageTypes[type] === image.type, 'serialized m_Type');
      for (const [key, name] of [['preserve_aspect', 'm_PreserveAspect'], ['raycast_target', 'm_RaycastTarget']] as const) {
        if (image[key] === undefined) continue;
        const actual = scalar(first(target, name));
        compare(field(key), image[key], actual, (actual === 1) === image[key], `serialized ${name}`);
      }
      if (image.pixels_per_unit_multiplier !== undefined) {
        const actual = scalar(first(target, 'm_PixelsPerUnitMultiplier'));
        compare(field('pixels_per_unit_multiplier'), image.pixels_per_unit_multiplier, actual, actual !== undefined && near([image.pixels_per_unit_multiplier], [actual], 1e-4), 'serialized m_PixelsPerUnitMultiplier');
      }
      if (image.fill) {
        const [method, origin, amount, clockwise] = ['m_FillMethod', 'm_FillOrigin', 'm_FillAmount', 'm_FillClockwise'].map(name => scalar(first(target, name)));
        const complete = method !== undefined && origin !== undefined && amount !== undefined && clockwise !== undefined;
        const actual = complete ? { method: fillMethods[method], origin, amount, clockwise: clockwise === 1 } : undefined;
        compare(field('fill'), image.fill, actual, !!actual && actual.method === image.fill.method && origin === image.fill.origin &&
          near([image.fill.amount], [actual.amount], 1e-4) && actual.clockwise === image.fill.clockwise, 'serialized fill settings');
      }
      if (image.border) {
        const sprite = reference(first(target, image.field));
        const asset = sprite?.guid ? guids.asset(sprite.guid) : undefined;
        if (sprite?.file_id === '0') add('FAIL', field('border'), image.border, null, 'no sprite is assigned');
        else {
          const actual = asset && sprite ? spriteBorder(resolve(projectRoot, asset + '.meta'), sprite.file_id) : undefined;
          compare(field('border'), image.border, actual, !!actual && near(image.border, actual, 1e-3), `sprite import border [left, bottom, right, top] of ${asset ?? 'an unresolved sprite'}`);
        }
      }
    }

    for (const [number, declared] of (node.references ?? []).entries()) {
      const field = `references[${number}].${declared.field}`;
      const holder = component(field, declared.component, declared.component_index);
      if (!holder) continue;
      const actual = reference(first(holder, declared.field));
      const report = (status: Status, evidence: string) => add(status, field, declared.target_node_id ?? declared.target_component, actual, evidence);
      if (!actual) { report('FAIL', 'the component has no such serialized reference'); continue; }
      if (declared.target_node_id === null && declared.target_component === null) {
        report(actual.file_id === '0' ? 'PASS' : 'FAIL', 'the plan declares an empty reference');
        continue;
      }
      if (actual.file_id === '0') { report('FAIL', 'the reference is empty'); continue; }
      const target = declared.target_node_id === null ? undefined : nodes.get(declared.target_node_id);
      if (target && isRuntime(target)) { report('BLOCKED', 'a runtime target is not serialized'); continue; }
      const targetSource = target ? sourceFor(target.scene_or_prefab) : source;
      if (!targetSource || (actual.guid ? !targetSource.guid : targetSource !== source)) { report('BLOCKED', 'the target is in a source this reference does not identify'); continue; }
      if (actual.guid && actual.guid !== targetSource.guid) { report(target ? 'FAIL' : 'BLOCKED', 'the reference points to another asset'); continue; }
      const block = targetSource.blocks.get(actual.file_id);
      if (!block || (block.type !== '1' && !block.properties.has('m_GameObject'))) { report('BLOCKED', 'the target is inside a nested prefab instance or missing'); continue; }
      const owner = targetSource.objects.find(item => item.id === (block.type === '1' ? block.id : reference(first(block, 'm_GameObject'))?.file_id));
      const type = block.type === '1' ? 'GameObject' : targetSource.component(block).name;
      const rightNode = !target || (!!owner && findNode(targetSource, target).some(item => item.id === owner.id));
      const rightType = declared.target_component === null || type === shortName(declared.target_component);
      report(rightNode && rightType ? 'PASS' : rightNode && !type ? 'BLOCKED' : 'FAIL', `target ${owner?.path ?? block.id} (${type ?? 'unresolved script'})`);
    }
  }

  auditCanvas(plan, sourceFor, checks, diagnostics);
  const runtimeNodes = plan.nodes.filter(isRuntime);
  if (runtimeNodes.length) {
    const status: Status = !runtime ? 'BLOCKED' : runtime.valid ? 'PASS' : 'FAIL';
    checks.push({ node_id: '__runtime__', path: '', check_id: 'runtime-ugui', field: 'authoring.runtime', expected: runtimeNodes.map(node => node.id),
      actual: runtime?.errors.length ? runtime.errors : runtime?.evidence_path, status,
      evidence: runtime?.evidence_path ?? 'Runtime-authored nodes need validated runtime-ugui.json evidence.' });
  }
  const hash = createHash('sha256').update(JSON.stringify(plan));
  for (const [path, source] of [...sources].sort((a, b) => a[0] < b[0] ? -1 : 1)) hash.update(path).update(source?.text ?? '');
  const status = diagnostics.length || checks.some(item => item.status === 'BLOCKED') ? 'BLOCKED' : checks.some(item => item.status === 'FAIL') ? 'FAIL' : 'PASS';
  return { schema_version: 1, task_id: plan.task_id, status, checks, diagnostics, workspace_fingerprint: hash.digest('hex'),
    ...(runtimeNodes.length ? { runtime: { status: runtime?.valid ? 'PASS' as const : 'BLOCKED' as const, evidence: runtime?.evidence_path, reason: runtime?.errors.join('; ') || undefined } } : {}) };
}

function auditCanvas(plan: UguiPlan, sourceFor: (path: string) => Source | undefined, checks: UguiAuditCheck[], diagnostics: string[]) {
  const { canvas } = plan;
  const add = (status: Status, field: string, expected: unknown, actual: unknown, evidence: string) =>
    checks.push({ node_id: '__canvas__', path: canvas.path, check_id: `canvas-${field}`, field: `canvas.${field}`, expected, actual, status, evidence });
  if (canvas.safe_area) add('BLOCKED', 'safe_area', true, undefined, 'safe area behaviour is not serialized; cover it with a check or a UI state instead');
  if (canvas.scaler === undefined && canvas.reference_resolution === undefined) return;
  const object = plan.scene_or_prefabs.flatMap(path => sourceFor(path)?.objects ?? []).find(item => item.path === canvas.path);
  const scaler = object && matching(object, 'CanvasScaler')[0];
  if (!scaler) {
    diagnostics.push(`canvas: no CanvasScaler found at ${canvas.path} in the declared sources, so scaler and reference_resolution cannot be checked.`);
    return;
  }
  if (canvas.scaler !== undefined && shortName(canvas.scaler) !== 'CanvasScaler') {
    const expected = scaleMode(canvas.scaler);
    const actual = scalar(first(scaler, 'm_UiScaleMode'));
    add(expected < 0 || actual === undefined ? 'BLOCKED' : actual === expected ? 'PASS' : 'FAIL', 'scaler', canvas.scaler, actual === undefined ? undefined : scaleModes[actual], 'serialized m_UiScaleMode');
  }
  if (canvas.reference_resolution) {
    const actual = numbers(first(scaler, 'm_ReferenceResolution'), 'xy');
    add(!actual ? 'BLOCKED' : near(canvas.reference_resolution, actual, 0.01) ? 'PASS' : 'FAIL', 'reference_resolution', canvas.reference_resolution, actual, 'serialized m_ReferenceResolution');
  }
}

/** Unity stores borders as x left, y bottom, z right, w top. */
function spriteBorder(meta: string, fileId: string): number[] | undefined {
  if (!existsSync(meta)) return;
  const text = readFileSync(meta, 'utf8');
  if (text.match(/^\s*spriteMode:\s*(\d+)/m)?.[1] !== '2') return numbers(text.match(/^\s*spriteBorder:\s*(\{[^}]*\})/m)?.[1], 'xyzw');
  const properties = unityProperties(logicalLines(text.split(/\r?\n/)));
  for (let i = 0; ; i++) {
    const row = [...properties.entries()].filter(([key]) => key.includes(`spriteSheet.sprites.Array.data[${i}].`));
    if (!row.length) return;
    const value = (name: string) => row.find(([key]) => key.endsWith(`.data[${i}].${name}`))?.[1][0];
    if (value('internalID') === fileId) return numbers(value('border'), 'xyzw');
  }
}

/** Fields that no audit can confirm. Report them while the Planner can still change the plan. */
export function unverifiableFields(plan: UguiPlan): string[] {
  const nodes = new Map(plan.nodes.map(node => [node.id, node]));
  const { scaler, safe_area } = plan.canvas;
  return [
    ...(safe_area ? ['canvas.safe_area: cover the safe area with a check or UI state instead.'] : []),
    ...(scaler !== undefined && shortName(scaler) !== 'CanvasScaler' && scaleMode(scaler) < 0
      ? ['canvas.scaler: use CanvasScaler, ConstantPixelSize, ScaleWithScreenSize or ConstantPhysicalSize.'] : []),
    ...plan.nodes.filter(node => node.authoring.kind !== 'runtime' && node.parent_id !== null && nodes.get(node.parent_id)?.authoring.kind === 'runtime')
      .map(node => `${node.id}.parent_id: a serialized node cannot have a runtime parent; declare it as runtime or use its prefab root with parent_id null.`),
  ];
}
