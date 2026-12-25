import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acceptedRuntimeCapture, runRuntimeBindingCapture, verifyRuntimeObservation } from '../src/assets/runtime-binding-capture.js';
import type { BindingMap, TaskContract } from '../src/validation/schemas.js';

const contextFields = { taskId: 'card-ui', round: 2 };
const check = { id: 'card-a', state: 'Card', case_id: 'Card', actions: ['Home', 'Collection', 'CARD', 'A'],
  ready_when: 'Tab A selected', fixture: 'seed-card' };
const source = { game_object_path: 'Collection', component: 'Collection', field: 'art.Array.data[0]' };
const destination = { game_object_path: 'Collection/TabB', component: 'Image', field: 'sprite' };
const expected = { path: 'Assets/card.png', guid: '1'.repeat(32), file_id: '21300000' };
const binding = {
  id: 'card-rarity', asset_id: 'card-art', target: { kind: 'existing', path: 'Assets/Collection.prefab' },
  expected_sprite: { kind: 'main_sprite' }, verification: { kind: 'runtime', source, destination }, state_checks: [check],
} satisfies BindingMap['bindings'][number];

test('approved runner observations are bound to the round, checkout, state, sprite and writer session', t => {
  const root = mkdtempSync(join(tmpdir(), 'kepler-runtime-test-'));
  const resources = join(root, 'resources');
  mkdirSync(resources);
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE agent_runs (round_id, role, agent_id, session_id);
    INSERT INTO agent_runs VALUES ('card-ui-round-2', 'implementer', 'writer', 'session');
    CREATE TABLE events (id INTEGER PRIMARY KEY, task_id, event_type, payload, timestamp);`);
  const runnerPath = join(root, 'runner.cjs');
  writeFileSync(runnerPath, `
const fs = require('node:fs');
const { jobs, ...request } = JSON.parse(fs.readFileSync(process.env.KEPLER_RUNTIME_REQUEST, 'utf8'));
const states = jobs.map(({ state_check, ...observation }) => ({
  state_check, observations: [{ ...observation, sprite: ${JSON.stringify(expected)} }]
}));
fs.writeFileSync(process.env.KEPLER_RUNTIME_OUTPUT, JSON.stringify({ ...request, states }));
`);
  const contract = { repository: { path: root },
    validation_commands: [{ name: 'runtime-binding-capture', command: `node "${runnerPath}"`, timeout_seconds: 10 }],
  } as TaskContract;
  const approved = { map: { schema_version: 1, task_id: contextFields.taskId, round: contextFields.round,
    usages: [{ usage_id: 'first', binding_id: binding.id, state_check_id: check.id },
      { usage_id: 'second', binding_id: binding.id, state_check_id: check.id }], bindings: [binding],
  } satisfies BindingMap, sha256: 'a'.repeat(64), checkout_fingerprint: 'b'.repeat(64) };
  const context = { ...contextFields, resources, contract };
  const precheck = () => ({ [binding.id]: expected });
  const proof = { ...context, mappingSha256: approved.sha256, checkoutFingerprint: approved.checkout_fingerprint };
  assert.match(JSON.stringify(verifyRuntimeObservation(proof, binding, check, expected)), /MISSING_RUNTIME_CAPTURE/);
  assert.throws(() => runRuntimeBindingCapture(db, context, 'writer', (() => {
    let calls = 0;
    return () => ({ ...approved, checkout_fingerprint: calls++ ? 'c'.repeat(64) : approved.checkout_fingerprint });
  })(), precheck), /changed during capture/);
  assert.equal(acceptedRuntimeCapture(db, context), undefined);
  const result = runRuntimeBindingCapture(db, context, 'writer', () => approved, precheck);
  const registration = acceptedRuntimeCapture(db, context);
  const current = { ...proof, registration, evidence: result.evidence.map(path => ({ path })) };
  assert.equal(verifyRuntimeObservation(current, binding, check, expected).ok, true);
  assert.match(JSON.stringify(verifyRuntimeObservation({ ...current, checkoutFingerprint: 'c'.repeat(64) },
    binding, check, expected)), /STALE_RUNTIME_CAPTURE/);
  assert.match(JSON.stringify(verifyRuntimeObservation(current, binding, { ...check, fixture: 'wrong' }, expected)), /WRONG_RUNTIME_STATE/);
  assert.match(JSON.stringify(verifyRuntimeObservation(current, binding, check, { ...expected, file_id: '42' })), /STALE_RUNTIME_SOURCE/);
  writeFileSync(runnerPath, `
const fs = require('node:fs');
const { jobs, ...request } = JSON.parse(fs.readFileSync(process.env.KEPLER_RUNTIME_REQUEST, 'utf8'));
const states = jobs.map(({ state_check, ...observation }) => ({
  state_check, observations: [{ ...observation, sprite: ${JSON.stringify({ ...expected, file_id: '42' })} }]
}));
fs.writeFileSync(process.env.KEPLER_RUNTIME_OUTPUT, JSON.stringify({ ...request, states }));
`);
  const wrong = runRuntimeBindingCapture(db, context, 'writer', () => approved, precheck);
  assert.match(JSON.stringify(verifyRuntimeObservation({ ...proof, registration: acceptedRuntimeCapture(db, context),
    evidence: wrong.evidence.map(path => ({ path })) }, binding, check, expected)), /WRONG_FILE_ID/);
  writeFileSync(join(resources, result.capture), '{}');
  assert.match(JSON.stringify(verifyRuntimeObservation(current, binding, check, expected)), /INVALID_RUNTIME_CAPTURE/);
  db.exec("UPDATE agent_runs SET session_id='replacement'");
  assert.equal(acceptedRuntimeCapture(db, context), undefined);
});
