import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { implementer, planner, prefab, setup, taskId } from './handoff.js';

export const screen = (anchor: number) => `%YAML 1.1\n--- !u!1 &1\nGameObject:\n  m_Name: Screen\n--- !u!224 &2\nRectTransform:\n  m_GameObject: {fileID: 1}\n  m_Father: {fileID: 0}\n` +
  `  m_AnchorMin: {x: 0, y: 0}\n  m_AnchorMax: {x: ${anchor}, y: 1}\n  m_AnchoredPosition: {x: 0, y: 0}\n  m_SizeDelta: {x: 0, y: 0}\n  m_Pivot: {x: 0.5, y: 0.5}\n`;
const stretch = { kind: 'stretch', min: 0, max: 0 };
const ugui = (safeArea = false) => ({
  scene_or_prefabs: [prefab], canvas: { path: 'Canvas', ...(safeArea ? { safe_area: true } : {}) },
  nodes: [{ id: 'screen', locator: 'screen', scene_or_prefab: prefab, parent_id: null, game_object_path: 'Screen', operation: 'reuse',
    authoring: { kind: 'scene_or_prefab' }, components: ['RectTransform'], rect_transform: { anchor_min: [0, 0], anchor_max: [1, 1], pivot: [0.5, 0.5], x: stretch, y: stretch } }],
  states: [{ id: 'open', entry_point: 'Open', actions: ['open'], expected: 'visible', nodes: ['screen'], acceptance_ids: ['AC-1'] }],
});

/** Take a UGUI task to the Implementer, whose reports register ugui-audit.json. */
export function setupUgui(t: TestContext) {
  const f = setup(t);
  f.exec('dispatch', taskId);
  f.receipt({ [planner]: 'session-plan' });
  let lock = f.lock(planner);
  f.submitPlan([prefab], 1, 1, ugui(true));
  f.unlock(lock.token);
  assert.match(f.handoff().reason, /canvas\.safe_area/);
  lock = f.lock(planner);
  const plan = f.submitPlan([prefab], 2, 1, ugui());
  f.unlock(lock.token);
  const implementation = f.handoff();
  assert.equal(implementation.status, 'READY');
  assert.match(f.actions(implementation.manifest)[implementer].prompt, /ugui-audit ui-handoff --round 1/);
  f.receipt({ [implementer]: 'session-write' });

  const evidence = 'evidence/round-001/ugui-audit.json';
  let revision = 0;
  const submit = (content: string, change?: (audit: Record<string, unknown>) => Record<string, unknown>) => {
    lock = f.lock(implementer);
    writeFileSync(join(f.checkout, prefab), content);
    f.submitSelfCheck(implementer, plan, ++revision);
    const report = join(f.resources, `reports/round-001/${implementer}.json`);
    const value = JSON.parse(readFileSync(report, 'utf8'));
    value.evidence.push({ type: 'log', path: evidence, description: 'UGUI audit' });
    writeFileSync(report, JSON.stringify(value));
    let status = 'PASS';
    try { status = f.exec('ugui-audit', taskId).status; } catch { status = 'FAIL'; }
    const audit = JSON.parse(readFileSync(join(f.resources, evidence), 'utf8'));
    if (change) f.file(evidence, change(audit));
    f.unlock(lock.token);
    return { status, audit, result: f.handoff() };
  };
  return { plan, submit };
}
