import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { implementer, planFile, planner, prefab, reviewer, setup, taskId, tester } from './helpers/handoff.js';

test('required asset mapping gates PLAN, pins the dispatch, and survives source fetch', t => {
  const f = setup(t, false, true, false, ['src', 'Assets/UI']);
  const manifest = JSON.parse(readFileSync(join(f.resources, 'intake/figma-resource-manifest.json'), 'utf8'));
  const source = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const path = 'intake/icon.png';
  mkdirSync(join(f.checkout, 'Assets'));
  const usage = [
    { usage_id: 'open-icon', state: 'OPEN', field_path: 'm_Sprite' },
    { usage_id: 'closed-icon', state: 'CLOSED', field_path: 'm_Sprite' },
  ];
  const writeManifest = (sourceStatus: 'LOCAL' | 'MISSING') => f.file('intake/figma-resource-manifest.json', {
    ...manifest, schema_version: 2, references: [{ kind: 'frame', purpose: 'visual_qa', node_id: '1:2' }],
    assets: [{ asset_id: 'icon', figma_node_id: '2:3', purpose: 'implementation',
      source: { kind: 'png', status: sourceStatus, path, sha256: createHash('sha256').update(source).digest('hex') },
      expected_usage: usage }],
  });
  writeManifest('MISSING');
  f.exec('dispatch', taskId);
  f.receipt({ [planner]: 'session-plan' });
  const lock = f.lock(planner);
  f.submitPlan(['Assets/UI']);
  f.unlock(lock.token);
  const missing = f.handoff();
  assert.equal(missing.stage, 'PLAN');
  assert.equal(missing.status, 'REWORK');
  assert.deepEqual(missing.issues.map((issue: { code: string }) => issue.code), ['MISSING_TARGET', 'MISSING_TARGET']);
  assert.deepEqual(missing.launchable, []);

  const mappingPath = planFile.replace('.plan.json', '.bindings.json');
  const mapping = {
    schema_version: 1, task_id: taskId, round: 1,
    usages: usage.map(item => ({ usage_id: item.usage_id, binding_id: 'shared' })),
    bindings: [{
      id: 'shared', asset_id: 'icon',
      target: { kind: 'create', path: 'Assets/UI/Screen.prefab', creation: { step: 'Update layout', self_check_id: 'open-close' } },
      expected_sprite: { kind: 'main_sprite' },
      verification: { kind: 'serialized', locator: { game_object_path: 'Screen/Icon', component: 'Image', field: 'm_Sprite' } },
      state_checks: [],
    }],
  };
  const submitMapping = (value: unknown, revision: number) => {
    const lease = f.lock(planner);
    f.submitPlan(['Assets/UI'], revision);
    const plan = JSON.parse(readFileSync(join(f.resources, planFile), 'utf8'));
    f.file(planFile, { ...plan, binding_map_path: mappingPath });
    f.file(mappingPath, value);
    f.report(planner, 'planner', { revision, evidence: [planFile, mappingPath].map(path => ({
      path, type: 'log' as const, description: 'Planner deliverable',
    })) });
    f.unlock(lease.token);
    return f.handoff();
  };
  const wrong = structuredClone(mapping);
  wrong.bindings[0].asset_id = 'different-icon';
  assert.equal(submitMapping(wrong, 2).issues[0].code, 'MISSING_USAGE_MAPPING');
  const outside = structuredClone(mapping);
  outside.bindings[0].target.path = 'Assets/Outside.prefab';
  assert.equal(submitMapping(outside, 3).issues[0].code, 'INVALID_TARGET');
  assert.equal(submitMapping({ ...mapping, usages: [], bindings: [] }, 4).issues.length, 2);

  const blocked = submitMapping(mapping, 5);
  assert.equal(blocked.stage, 'IMPLEMENT');
  assert.equal(blocked.status, 'BLOCKED');
  assert.match(blocked.reason, /icon: implementation asset source is missing/);
  f.reject('agent-lock', taskId, '--agent', implementer);
  writeFileSync(join(f.resources, path), source);
  writeManifest('LOCAL');
  const ready = f.handoff();
  assert.deepEqual(ready.launchable, [implementer]);
  const manifestBytes = readFileSync(ready.manifest, 'utf8');
  assert.equal(JSON.parse(manifestBytes).actions[implementer].handoff.binding_map_path, mappingPath);
  assert.equal(f.handoff().manifest, ready.manifest);
  assert.equal(readFileSync(ready.manifest, 'utf8'), manifestBytes);

  f.file(mappingPath, wrong);
  assert.equal(f.handoff().stage, 'PLAN');
  assert.deepEqual(f.handoff().launchable, []);
  writeManifest('LOCAL');
  f.file(mappingPath, mapping);
  assert.deepEqual(f.handoff().launchable, [implementer]);
  f.receipt({ [implementer]: 'old-binding-session' });
  f.file(mappingPath, wrong);
  const replacement = structuredClone(mapping);
  replacement.bindings[0].id = 'shared-revised';
  replacement.usages.forEach(item => { item.binding_id = 'shared-revised'; });
  const superseded = submitMapping(replacement, 6);
  assert.equal(superseded.status, 'BLOCKED');
  assert.match(superseded.reason, /requeue-binding-writer/);
  f.exec('requeue-binding-writer', taskId, '--session', 'old-binding-session');
  const revised = f.handoff();
  assert.deepEqual(revised.launchable, [implementer]);
  f.reject('record-sessions', taskId);
  f.receipt({ [implementer]: 'fresh-binding-session' });
  const implementation = f.lock(implementer);
  assert.match(f.reject('source-audit', taskId), /MISSING_TARGET/);
  mkdirSync(join(f.checkout, 'Assets/Figma'));
  mkdirSync(join(f.checkout, 'Assets/UI'));
  const guid = 'a'.repeat(32);
  writeFileSync(join(f.checkout, 'Assets/Figma/icon.png'), source);
  writeFileSync(join(f.checkout, 'Assets/Figma/icon.png.meta'), `guid: ${guid}\nTextureImporter:\n  textureType: 8\n  spriteMode: 1\n`);
  writeFileSync(join(f.checkout, 'Assets/UI/Screen.prefab'), [
    '%YAML 1.1', '--- !u!1 &1', 'GameObject:', '  m_Name: Screen',
    '--- !u!224 &10', 'RectTransform:', '  m_GameObject: {fileID: 1}', '  m_Father: {fileID: 0}',
    '--- !u!1 &2', 'GameObject:', '  m_Name: Icon', '  m_Component:', '  - component: {fileID: 20}',
    '--- !u!224 &11', 'RectTransform:', '  m_GameObject: {fileID: 2}', '  m_Father: {fileID: 10}',
    '--- !u!114 &20', 'MonoBehaviour:', '  m_GameObject: {fileID: 2}',
    '  m_Script: {fileID: 11500000, guid: fe87c0e1cc204ed48ad3b37840f39efc, type: 3}',
    `  m_Sprite: {fileID: 21300000, guid: ${guid}, type: 3}`,
  ].join('\n'));
  const audited = f.exec('source-audit', taskId);
  const assignment = JSON.parse(readFileSync(revised.manifest, 'utf8')).actions[implementer].handoff;
  const smoke = 'evidence/round-001/implementer.log';
  f.file(smoke, 'verified');
  f.report(implementer, 'implementer', {
    plan_sha256: assignment.plan_sha256, binding_map_sha256: assignment.binding_map_sha256,
    self_checks: [{ id: 'open-close', status: 'PASS', evidence_path: smoke }],
    evidence: [smoke, ...audited.evidence].map(path => ({ path, type: 'log' as const, description: 'Verified' })),
  });
  f.unlock(implementation.token);
  assert.deepEqual(f.handoff().launchable, [tester]);
  const artifact = JSON.parse(readFileSync(join(f.resources, 'evidence/round-001/asset-bindings.json'), 'utf8'));
  assert.deepEqual(artifact.summary.usages, { total: 2, verified: 2, blocked: 0, unresolved: 0 });
  assert.equal(artifact.summary.physical_bindings, 1);

  f.receipt({ [tester]: 'mapped-tester' });
  const testLease = f.lock(tester);
  f.submitVisualQa();
  f.report(tester, 'tester');
  f.unlock(testLease.token);
  assert.deepEqual(f.handoff().launchable, [reviewer]);
  f.receipt({ [reviewer]: 'mapped-reviewer' });
  const reviewLease = f.lock(reviewer);
  f.report(reviewer, 'reviewer');
  f.unlock(reviewLease.token);
  const reviewed = f.exec('collect', taskId).verdict;
  assert.deepEqual(reviewed.binding.sources, { total: 1, verified: 1 });
  assert.equal(reviewed.binding.usages.total, 2);
  assert.equal(reviewed.visual_qa.counts.total, 1);
  assert.equal(f.exec('run-checks', taskId).status, 'PASS');
  const integration = f.exec('integrate', taskId);
  assert.deepEqual(integration.launchable, [planner]);
  f.receipt({ [planner]: 'mapped-integrator' }, 2);
  const finalLease = f.lock(planner, '--round', '2');
  f.report(planner, 'integrator', {
    acceptance_results: [{ id: 'AC-1', status: 'PASS', evidence_path: smoke }],
    commands: [{ command: 'git diff --check', exit_code: 0, duration_ms: 10, log_path: smoke }],
    evidence_requirements: [{ requirement: 'UI smoke log', path: smoke }],
    evidence: [{ type: 'log', path: smoke, description: 'Verified' }],
  }, 2);
  f.unlock(finalLease.token);
  const target = join(f.checkout, 'Assets/UI/Screen.prefab');
  const original = readFileSync(target);
  writeFileSync(target, Buffer.concat([original, Buffer.from('\n# stale checkout')]));
  const stale = f.open('verify', taskId);
  assert.equal(stale.status, 'REPAIR_REQUIRED');
  assert.match(stale.errors.join(), /CANDIDATE_CHANGED/);
  writeFileSync(target, original);
  assert.equal(f.exec('verify', taskId).status, 'DONE');


});
