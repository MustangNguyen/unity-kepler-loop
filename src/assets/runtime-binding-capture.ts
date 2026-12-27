import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { resourceFile } from '../workspace/resource-file.js';
import { appendEvent } from '../state/events.js';
import { bindingLocatorSchema, bindingStateCheckSchema, type BindingMap, type TaskContract } from '../validation/schemas.js';
import { digestFile } from '../workspace/evidence.js';

const text = z.string().min(1);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const image = z.strictObject({ path: text, sha256 });
const sprite = z.strictObject({
  path: text, guid: z.string().regex(/^[a-f0-9]{32}$/), file_id: z.string().regex(/^-?\d+$/),
});
const observation = z.strictObject({
  binding_id: text,
  target_path: text,
  source: bindingLocatorSchema,
  destination: bindingLocatorSchema,
  sprite: sprite.nullable(),
});
const stateCapture = z.strictObject({
  state_check: bindingStateCheckSchema,
  observations: z.array(observation).min(1),
  image: image.optional(),
});
export const runtimeCaptureSchema = z.strictObject({
  schema_version: z.literal(1),
  task_id: text,
  round: z.number().int().positive(),
  run_id: z.uuid(),
  mapping_sha256: sha256,
  checkout_fingerprint: sha256,
  states: z.array(stateCapture).min(1),
});
const registrationSchema = z.strictObject({
  round: z.number().int().positive(),
  agent_id: text,
  session_id: text,
  run_id: z.uuid(),
  capture: image,
  log: image,
  sources: z.record(text, sprite),
});

export type RuntimeCaptureRegistration = z.infer<typeof registrationSchema>;
type Context = { taskId: string; round: number; resources: string };
type ApprovedMapping = { map: BindingMap; sha256: string; checkout_fingerprint: string };
type Binding = BindingMap['bindings'][number];
type StateCheck = Binding['state_checks'][number];
type Sprite = z.infer<typeof sprite>;

function writerSession(db: DatabaseSync, { taskId, round }: Context) {
  return db.prepare("SELECT agent_id,session_id FROM agent_runs WHERE round_id=? AND role='implementer'")
    .get(`${taskId}-round-${round}`);
}

export function acceptedRuntimeCapture(db: DatabaseSync, context: Context): RuntimeCaptureRegistration | undefined {
  const writer = writerSession(db, context);
  if (!writer?.session_id) return;
  const row = db.prepare(`SELECT payload FROM events WHERE task_id=? AND event_type='RUNTIME_BINDING_CAPTURE'
    AND json_extract(payload,'$.round')=? AND json_extract(payload,'$.agent_id')=?
    AND json_extract(payload,'$.session_id')=? ORDER BY id DESC LIMIT 1`)
    .get(context.taskId, context.round, writer.agent_id, writer.session_id);
  if (!row) return;
  return registrationSchema.parse(JSON.parse(String(row.payload)));
}

function checkedFile(root: string, item: z.infer<typeof image>) {
  const path = resourceFile(root, item.path).physical;
  if (digestFile(path) !== item.sha256) throw new Error(`Runtime evidence changed: ${item.path}`);
  return path;
}

function loadCapture(context: Context, registration: RuntimeCaptureRegistration) {
  checkedFile(context.resources, registration.log);
  const capturePath = checkedFile(context.resources, registration.capture);
  const capture = runtimeCaptureSchema.parse(JSON.parse(readFileSync(capturePath, 'utf8')));
  if (capture.task_id !== context.taskId || capture.round !== context.round || capture.run_id !== registration.run_id) {
    throw new Error('Runtime capture belongs to a different task, round or run.');
  }
  return capture;
}

function matchesState(actual: StateCheck, expected: StateCheck) {
  return actual.id === expected.id && actual.case_id === expected.case_id && actual.state === expected.state &&
    actual.fixture === expected.fixture && actual.ready_when === expected.ready_when &&
    actual.actions.length === expected.actions.length && actual.actions.every((action, i) => action === expected.actions[i]);
}

function matchesLocator(actual: z.infer<typeof bindingLocatorSchema>, expected: z.infer<typeof bindingLocatorSchema>) {
  return actual.game_object_path === expected.game_object_path && actual.game_object_file_id === expected.game_object_file_id &&
    actual.component === expected.component && actual.component_file_id === expected.component_file_id &&
    actual.component_index === expected.component_index && actual.field === expected.field;
}

type VerificationContext = Context & {
  mappingSha256: string; checkoutFingerprint: string; registration?: RuntimeCaptureRegistration;
  project?: string; evidence?: { path: string }[];
};

const failed = (code: string, reason: string, blocked = true) => ({ ok: false as const, code, reason, blocked });
export function createRuntimeObservationVerifier(context: VerificationContext) {
  const registration = context.registration;
  if (!registration) return () => failed('MISSING_RUNTIME_CAPTURE', 'Run the approved Play Mode capture for this round.');
  let capture;
  try { capture = loadCapture(context, registration); }
  catch (error) { return () => failed('INVALID_RUNTIME_CAPTURE', (error as Error).message); }
  if (capture.mapping_sha256 !== context.mappingSha256 || capture.checkout_fingerprint !== context.checkoutFingerprint) {
    return () => failed('STALE_RUNTIME_CAPTURE', 'Run Play Mode capture again for the current mapping and checkout.');
  }
  const observations = new Map<string, { state: z.infer<typeof stateCapture>; row: z.infer<typeof observation> }[]>();
  for (const state of capture.states) for (const row of state.observations) {
    const rows = observations.get(row.binding_id) ?? [];
    rows.push({ state, row });
    observations.set(row.binding_id, rows);
  }
  const images = new Map<string, string>();
  return (binding: Binding, check: StateCheck, expected: Sprite) => {
    const pinned = registration.sources[binding.id];
    if (!pinned || pinned.path !== expected.path || pinned.guid !== expected.guid || pinned.file_id !== expected.file_id) {
      return failed('STALE_RUNTIME_SOURCE', 'The expected source sprite changed after the runtime precheck.');
    }
    const { verification } = binding;
    if (verification.kind !== 'runtime') return failed('INVALID_RUNTIME_CAPTURE', 'Binding has no runtime locator.');
    const rows = observations.get(binding.id) ?? [];
    const matches = rows.filter(({state}) => matchesState(state.state_check, check));
    if (!matches.length) return rows.length
      ? failed('WRONG_RUNTIME_STATE', `No observation of ${binding.id} matches case ${check.case_id} and state check ${check.id}.`, false)
      : failed('MISSING_RUNTIME_OBSERVATION', `The runner did not observe ${binding.id}.`);
    if (matches.length !== 1) return failed('AMBIGUOUS_RUNTIME_OBSERVATION', `Multiple observations for ${binding.id} in ${check.id}.`, false);
    const [{ row, state }] = matches;
    if (row.target_path !== binding.target.path || !matchesLocator(row.source, verification.source) ||
        !matchesLocator(row.destination, verification.destination)) {
      return failed('WRONG_RUNTIME_LOCATOR', 'Observed source or destination locator changed.', false);
    }
    if (!row.sprite) return failed('RUNTIME_SPRITE_UNIDENTIFIED', 'The runner could not identify the live sprite.');
    if (row.sprite.guid !== expected.guid) return failed('WRONG_GUID', 'Live sprite has a different GUID.', false);
    if (row.sprite.file_id !== expected.file_id) return failed('WRONG_FILE_ID', 'Live sprite has a different local fileID.', false);
    if (row.sprite.path !== expected.path) return failed('WRONG_ASSET_PATH', 'Live sprite has a different asset path.', false);
    const evidencePaths = [registration.capture.path, registration.log.path];
    if (state.image) {
      try {
        const previous = images.get(state.image.path);
        if (previous !== state.image.sha256) {
          checkedFile(context.resources, state.image);
          images.set(state.image.path, state.image.sha256);
        }
      }
      catch (error) { return failed('INVALID_RUNTIME_CAPTURE', (error as Error).message); }
      evidencePaths.push(state.image.path);
    }
    if (context.evidence && evidencePaths.some(path => !context.evidence!.some(entry => entry.path === path))) {
      return failed('UNREGISTERED_RUNTIME_EVIDENCE', 'Register capture, runner log and screenshot as report evidence.');
    }
    return { ok: true as const, evidencePath: registration.capture.path, evidencePaths, observation: row };
  };
}

export function verifyRuntimeObservation(context: VerificationContext, binding: Binding, check: StateCheck, expected: Sprite) {
  return createRuntimeObservationVerifier(context)(binding, check, expected);
}

export function runtimeFixtureCaptured(db: DatabaseSync, context: Context, expected: {
  caseId: string; state: string; fixture: string; imageSha256: string; mappingSha256: string; checkoutFingerprint: string;
}) {
  try {
    const registration = acceptedRuntimeCapture(db, context);
    if (!registration) return false;
    const capture = loadCapture(context, registration);
    return capture.mapping_sha256 === expected.mappingSha256 && capture.checkout_fingerprint === expected.checkoutFingerprint &&
      capture.states.some(({ state_check, image }) => state_check.case_id === expected.caseId &&
        state_check.state === expected.state && state_check.fixture === expected.fixture &&
        !!image && image.sha256 === expected.imageSha256 && !!checkedFile(context.resources, image));
  } catch { return false; }
}

function runtimeJobs(map: BindingMap) {
  return map.usages.flatMap(usage => {
    const binding = map.bindings.find(item => item.id === usage.binding_id);
    if (!binding || binding.verification.kind !== 'runtime') return [];
    const check = binding.state_checks.find(item => item.id === usage.state_check_id);
    return check ? [{ binding_id: binding.id, target_path: binding.target.path, source: binding.verification.source,
      destination: binding.verification.destination, state_check: check }] : [];
  }).filter((job, i, jobs) => jobs.findIndex(other => other.binding_id === job.binding_id &&
    other.state_check.id === job.state_check.id) === i);
}

export function runRuntimeBindingCapture(db: DatabaseSync, context: Context & { contract: TaskContract },
  agentId: string, runGuard: () => ApprovedMapping, sourcePrecheck: (bindingIds: string[]) => Record<string, Sprite>,
) {
  const writer = writerSession(db, context);
  if (!writer?.session_id || writer.agent_id !== agentId) throw new Error('Runtime capture requires the active Implementer session.');
  const runners = context.contract.validation_commands.filter(item => item.name === 'runtime-binding-capture');
  if (runners.length !== 1) throw new Error('The approved contract must declare one runtime-binding-capture validation command.');
  const [runner] = runners;
  const before = runGuard();
  const jobs = runtimeJobs(before.map);
  if (!jobs.length) throw new Error('The approved mapping has no runtime binding checks.');
  const bindingIds = [...new Set(jobs.map(job => job.binding_id))];
  const sources = sourcePrecheck(bindingIds);
  if (bindingIds.some(id => !sources[id])) throw new Error('Runtime source fingerprints are missing.');
  const runId = randomUUID();
  const request = runtimeCaptureSchema.omit({ states: true }).parse({
    schema_version: 1, task_id: context.taskId, round: context.round, run_id: runId,
    mapping_sha256: before.sha256, checkout_fingerprint: before.checkout_fingerprint,
  });
  const roundPath = `evidence/round-${String(context.round).padStart(3, '0')}/runtime-capture-${runId}`;
  const directory = resolve(context.resources, roundPath);
  const temporary = mkdtempSync(resolve(tmpdir(), 'kepler-runtime-'));
  try {
    mkdirSync(directory, { recursive: true });
    const requestPath = resolve(temporary, 'request.json');
    const outputPath = resolve(temporary, 'capture.json');
    writeFileSync(requestPath, JSON.stringify({ ...request, jobs }, null, 2));
    const result = spawnSync(runner.command, {
      shell: true, cwd: context.contract.repository.path, timeout: runner.timeout_seconds * 1000,
      env: { ...process.env, KEPLER_RUNTIME_REQUEST: requestPath, KEPLER_RUNTIME_OUTPUT: outputPath },
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    const logPath = `${roundPath}/runner.log`;
    writeFileSync(resolve(context.resources, logPath), [runner.command, result.stdout, result.stderr,
      result.error?.message, `exit=${result.status} signal=${result.signal}`].filter(Boolean).join('\n'));
    if (result.status !== 0 || result.error) throw new Error(`Play Mode runner failed. See ${logPath}.`);
    const capture = runtimeCaptureSchema.parse(JSON.parse(readFileSync(outputPath, 'utf8')));
    if (Object.entries(request).some(([key, value]) => capture[key as keyof typeof request] !== value)) {
      throw new Error(`Runner output belongs to a different capture request. See ${logPath}.`);
    }
    const actual = capture.states.flatMap(state => state.observations.map(row => ({ row, check: state.state_check })));
    if (actual.length !== jobs.length || jobs.some(job => actual.filter(({ row, check }) =>
      row.binding_id === job.binding_id && row.target_path === job.target_path && matchesState(check, job.state_check) &&
      matchesLocator(row.source, job.source) && matchesLocator(row.destination, job.destination)).length !== 1)) {
      throw new Error(`Runner observations do not cover the approved jobs exactly. See ${logPath}.`);
    }
    for (const [i, state] of capture.states.entries()) {
      if (!state.image) continue;
      const path = checkedFile(temporary, state.image);
      const imageName = `image-${i}.png`;
      const destination = resolve(directory, imageName);
      copyFileSync(path, destination);
      if (digestFile(destination) !== state.image.sha256) throw new Error('Runner screenshot changed while copying.');
      state.image = { ...state.image, path: `${roundPath}/${imageName}` };
    }
    const capturePath = `${roundPath}/capture.json`;
    const physical = resolve(context.resources, capturePath);
    writeFileSync(physical, JSON.stringify(capture, null, 2));
    db.exec('BEGIN IMMEDIATE');
    try {
      const after = runGuard();
      if (before.sha256 !== after.sha256 || before.checkout_fingerprint !== after.checkout_fingerprint ||
          writer.session_id !== writerSession(db, context)?.session_id) throw new Error('Mapping, checkout or writer changed during capture.');
      const registration = registrationSchema.parse({
        round: context.round, agent_id: agentId, session_id: writer.session_id, run_id: runId,
        capture: { path: capturePath, sha256: digestFile(physical) },
        log: { path: logPath, sha256: digestFile(resolve(context.resources, logPath)) }, sources,
      });
      appendEvent(db, context.taskId, 'RUNTIME_BINDING_CAPTURE', registration);
      db.exec('COMMIT');
      return { status: 'CAPTURED', capture: capturePath, log: logPath,
        evidence: [capturePath, logPath, ...capture.states.flatMap(state => state.image ? [state.image.path] : [])] };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
