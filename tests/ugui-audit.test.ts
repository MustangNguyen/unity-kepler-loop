import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { auditUgui } from '../src/assets/ugui-audit.js';

test('serialized UGUI audit checks hierarchy and Image type', () => {
  const root = mkdtempSync(join(tmpdir(), 'ugui-audit-'));
  try {
    mkdirSync(join(root, 'Assets'), { recursive: true });
    writeFileSync(join(root, 'Assets', 'Menu.prefab'), `%YAML 1.1\n--- !u!1 &1\nGameObject:\n  m_Name: Menu\n--- !u!224 &2\nRectTransform:\n  m_GameObject: {fileID: 1}\n  m_Father: {fileID: 0}\n  m_SiblingIndex: 0\n--- !u!114 &3\nMonoBehaviour:\n  m_GameObject: {fileID: 1}\n  m_Type: 1\n  m_Sprite: {fileID: 0}\n`);
    const report = auditUgui(root, { schema_version: 1, prefab: 'Assets/Menu.prefab', nodes: [{ id: 'menu', path: 'Menu', game_object_path: 'Menu', sibling_index: 0, components: ['UnityEngine.UI.Image'], images: [{ type: 'Sliced' }] }] });
    assert.equal(report.status, 'PASS');
    assert.equal(report.checks.every(check => check.status === 'PASS'), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing serialized source blocks audit', () => {
  const report = auditUgui('/tmp/missing-kepler-project', { schema_version: 1, scene: 'Assets/Missing.unity', nodes: [] });
  assert.equal(report.status, 'BLOCKED');
});
