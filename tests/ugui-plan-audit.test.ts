import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { auditUguiPlan, unverifiableFields, type RuntimeUguiCheck } from '../src/assets/ugui-plan-audit.js';
import { uguiPlanSchema } from '../src/resources/ugui-plan.js';

const IMAGE = 'fe87c0e1cc204ed48ad3b37840f39efc';
const BUTTON = '4e29b1a8efbd4b44bb3f3716e73f07ff';
const RECT_MASK = '3312d7739989d2b4e91e6319e9a96d76';
const SPRITE = 'a'.repeat(32);
const POPUP = 'b'.repeat(32);
const CUSTOM = 'c'.repeat(32);

const object = (id: number, name: string, components: number[]) =>
  `--- !u!1 &${id}\nGameObject:\n  m_Component:\n${components.map(item => `  - component: {fileID: ${item}}\n`).join('')}  m_Name: ${name}\n`;
const rect = (id: number, owner: number, parent: number, children: number[] = [], extra = '') =>
  `--- !u!224 &${id}\nRectTransform:\n  m_GameObject: {fileID: ${owner}}\n` +
  (children.length ? `  m_Children:\n${children.map(item => `  - {fileID: ${item}}\n`).join('')}` : '  m_Children: []\n') +
  `  m_Father: {fileID: ${parent}}\n${extra || '  m_AnchorMin: {x: 0, y: 1}\n  m_AnchorMax: {x: 1, y: 1}\n  m_AnchoredPosition: {x: 5, y: -20}\n  m_SizeDelta: {x: -30, y: 40}\n  m_Pivot: {x: 0.5, y: 1}\n'}`;
const script = (id: number, owner: number, guid: string, fields = '') =>
  `--- !u!114 &${id}\nMonoBehaviour:\n  m_GameObject: {fileID: ${owner}}\n  m_Script: {fileID: 11500000, guid: ${guid}, type: 3}\n${fields}`;
const sliced = `  m_RaycastTarget: 1\n  m_Sprite: {fileID: 21300000, guid: ${SPRITE}, type: 3}\n  m_Type: 1\n  m_PreserveAspect: 0\n  m_PixelsPerUnitMultiplier: 1\n`;

function project(t: TestContext, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ugui-plan-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const all: Record<string, string> = {
    'Assets/Menu.prefab': '%YAML 1.1\n' + object(1, 'Menu', [2, 3]) + rect(2, 1, 0, [22, 12]) + script(3, 1, RECT_MASK, '  m_Padding: {x: 1, y: 2, z: 3,\n    w: 4}\n  m_Softness: {x: 0, y: 6}\n') +
      object(11, 'Panel', [12, 13, 14]) + rect(12, 11, 2) + script(13, 11, IMAGE, sliced) + script(14, 11, BUTTON, '  m_TargetGraphic: {fileID: 13}\n  m_Empty: {fileID: 0}\n') +
      object(21, 'Close', [22, 23]) + rect(22, 21, 2) + script(23, 21, CUSTOM),
    'Assets/Popup.prefab': '%YAML 1.1\n' + object(5, 'Popup', [6, 7]) + rect(6, 5, 0) + script(7, 5, IMAGE, sliced),
    'Assets/Popup.prefab.meta': `fileFormatVersion: 2\nguid: ${POPUP}\n`,
    'Assets/panel.png.meta': `fileFormatVersion: 2\nguid: ${SPRITE}\nTextureImporter:\n  spriteMode: 1\n  spriteBorder: {x: 10, y: 20, z: 30, w: 40}\n`,
    'Assets/CloseButton.cs.meta': `fileFormatVersion: 2\nguid: ${CUSTOM}\n`,
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
const node = (id: string, path: string, extra: Record<string, unknown> = {}) => ({
  id, locator: id, scene_or_prefab: 'Assets/Menu.prefab', parent_id: null, game_object_path: path, operation: 'reuse',
  authoring: { kind: 'scene_or_prefab' }, components: ['UnityEngine.RectTransform'], ...extra,
});
const panel = (extra: Record<string, unknown> = {}) => node('panel', 'Menu/Panel', {
  parent_id: 'menu', sibling_index: 1, components: ['UnityEngine.RectTransform', 'UnityEngine.UI.Image', 'Button'],
  rect_transform: { anchor_min: [0, 1], anchor_max: [1, 1], pivot: [0.5, 1], x: { kind: 'stretch', min: 20, max: -10 }, y: { kind: 'fixed', position: -20, size: 40 } },
  images: [{ component: 'UnityEngine.UI.Image', field: 'm_Sprite', type: 'Sliced', border: [10, 20, 30, 40], preserve_aspect: false, raycast_target: true, pixels_per_unit_multiplier: 1 }],
  references: [{ component: 'Button', field: 'm_TargetGraphic', target_node_id: 'panel', target_component: 'Image' }, { component: 'Button', field: 'm_Empty', target_node_id: null, target_component: null }],
  ...extra,
});
const menu = node('menu', 'Menu', { clip: { kind: 'RectMask2D', padding: [1, 2, 3, 4], softness: [0, 6] } });
const planOf = (nodes: unknown[], extra: Record<string, unknown> = {}) => uguiPlanSchema.parse({
  schema_version: 1, task_id: 'task', round: 1, planner_agent_id: 'planner', contract_sha256: 'a'.repeat(64),
  scene_or_prefabs: ['Assets/Menu.prefab'], canvas: { path: 'Canvas' }, nodes,
  states: [{ id: 'open', entry_point: 'Open', actions: ['open'], expected: 'visible', nodes: ['menu'], acceptance_ids: [] }], ...extra,
});
const problems = (root: string, nodes: unknown[], extra = {}, runtime?: RuntimeUguiCheck) => {
  const report = auditUguiPlan(root, planOf(nodes, extra), runtime);
  return { status: report.status, fields: report.checks.filter(item => item.status !== 'PASS').map(item => `${item.node_id}.${item.field} ${item.status}`), diagnostics: report.diagnostics };
};
const pass = { status: 'PASS', fields: [], diagnostics: [] };

test('a correct plan passes, including stretch offsets, sliced border, mask and references', t => {
  assert.deepEqual(problems(project(t), [menu, panel(), node('close', 'Menu/Close', { parent_id: 'menu', sibling_index: 0, components: ['CloseButton'] })]), pass);
});

test('every wrong layout, image, clip or reference value is reported', t => {
  const root = project(t);
  const right = panel() as Record<string, any>;
  const cases: Array<[unknown[], string]> = [
    [[menu, panel({ rect_transform: { ...right.rect_transform, anchor_min: [0, 0] } })], 'panel.rect_transform.anchor_min FAIL'],
    [[menu, panel({ rect_transform: { ...right.rect_transform, x: { kind: 'stretch', min: 20, max: 10 } } })], 'panel.rect_transform.x FAIL'],
    [[menu, panel({ rect_transform: { ...right.rect_transform, y: { kind: 'driven', owner_node_id: 'menu', component: 'VerticalLayoutGroup' } } })], 'panel.rect_transform.y FAIL'],
    [[menu, panel({ images: [{ ...right.images[0], border: [10, 20, 30, 41] }] })], 'panel.images[0].border FAIL'],
    [[menu, panel({ images: [{ ...right.images[0], fill: { method: 'Horizontal', origin: 0, amount: 1, clockwise: true } }] })], 'panel.images[0].fill BLOCKED'],
    [[menu, panel({ references: [{ component: 'Button', field: 'm_TargetGraphic', target_node_id: 'menu', target_component: null }] })], 'panel.references[0].m_TargetGraphic FAIL'],
    [[menu, panel({ sibling_index: 0 })], 'panel.sibling_index FAIL'],
    [[menu, panel({ parent_id: null }), node('ghost', 'Menu/Ghost')], 'ghost.game_object_path FAIL'],
    [[{ ...menu, clip: { kind: 'none' } }], 'menu.clip.kind FAIL'],
    [[{ ...menu, clip: { kind: 'RectMask2D', padding: [1, 2, 3, 5] } }], 'menu.clip.padding FAIL'],
    [[menu, panel({ operation: 'remove' })], 'panel.operation.remove FAIL'],
  ];
  for (const [nodes, expected] of cases) assert.deepEqual(problems(root, nodes).fields, [expected]);
  assert.deepEqual(problems(root, [menu, node('gone', 'Menu/Gone', { operation: 'remove' })]), pass);
});

test('nodes from a second prefab are read there, and nested prefab content blocks elsewhere', t => {
  const instance = `--- !u!1001 &90\nPrefabInstance:\n  m_Modification:\n    m_TransformParent: {fileID: 2}\n    m_Modifications:\n    - target: {fileID: 5, guid: ${POPUP}, type: 3}\n      propertyPath: m_Name\n      value: Popup\n      objectReference: {fileID: 0}\n  m_SourcePrefab: {fileID: 100100000, guid: ${POPUP}, type: 3}\n` +
    `--- !u!224 &91 stripped\nRectTransform:\n  m_CorrespondingSourceObject: {fileID: 6, guid: ${POPUP}, type: 3}\n  m_PrefabInstance: {fileID: 90}\n`;
  const root = project(t, { 'Assets/Menu.prefab': '%YAML 1.1\n' + object(1, 'Menu', [2]) + rect(2, 1, 0, [91]) + instance });
  const base = node('menu', 'Menu');
  const popup = (extra = {}) => node('popup', 'Popup', { scene_or_prefab: 'Assets/Popup.prefab', parent_id: 'menu', sibling_index: 0, ...extra });
  assert.deepEqual(problems(root, [base, popup()], { scene_or_prefabs: ['Assets/Menu.prefab', 'Assets/Popup.prefab'] }), pass);
  assert.deepEqual(problems(root, [base, popup({ sibling_index: 1 })]).fields, ['popup.sibling_index FAIL']);
  const nested = problems(root, [base, node('inner', 'Menu/Popup', { parent_id: 'menu' })]);
  assert.deepEqual([nested.status, nested.fields], ['BLOCKED', ['inner.game_object_path BLOCKED']]);
  assert.equal(problems(root, [base], { scene_or_prefabs: ['Assets/Missing.prefab'] }).status, 'BLOCKED');
});

test('runtime nodes depend on validated evidence, not on serialized YAML', t => {
  const root = project(t);
  const row = node('row', 'Menu/Row(Clone)', { parent_id: 'menu', operation: 'create', authoring: { kind: 'runtime', script: 'Rows', trigger: 'Open', exception_reason: 'Dynamic list' } });
  assert.equal(problems(root, [menu, row]).status, 'BLOCKED');
  assert.equal(problems(root, [menu, row], {}, { valid: false, errors: ['stale'] }).status, 'FAIL');
  assert.deepEqual(problems(root, [menu, row], {}, { valid: true, errors: [], evidence_path: 'runtime-ugui.json' }), pass);
});

test('missing data blocks instead of failing or passing', t => {
  const root = project(t, {
    'Assets/panel.png.meta': `guid: ${SPRITE}\nTextureImporter:\n  spriteMode: 2\n  spriteSheet:\n    sprites:\n    - serializedVersion: 2\n      name: other\n      border: {x: 0, y: 0, z: 0, w: 0}\n      internalID: 7\n    - serializedVersion: 2\n      name: panel\n      border: {x: 10, y: 20, z: 30, w: 40}\n      internalID: 21300000\n`,
    'Assets/CloseButton.cs.meta': '',
  });
  assert.deepEqual(problems(root, [menu, panel()]), pass);
  assert.deepEqual(problems(root, [menu, node('close', 'Menu/Close', { components: ['CloseButton'] })]).fields, ['close.components.CloseButton BLOCKED']);
  assert.deepEqual(problems(root, [menu], { canvas: { path: 'Canvas', safe_area: true } }).fields, ['__canvas__.canvas.safe_area BLOCKED']);
  assert.equal(problems(root, [menu], { canvas: { path: 'Canvas', reference_resolution: [1080, 2160] } }).status, 'BLOCKED');
  assert.equal(unverifiableFields(planOf([menu], { canvas: { path: 'Canvas', safe_area: true, scaler: 'Custom' } })).length, 2);
});
