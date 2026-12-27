import { bindingChecklist } from './resources/binding-map.js';
import { runRuntimeBindingCapture } from './assets/runtime-binding-capture.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateReadiness, figmaResourceManifestSchema, assetUsageManifestSchema, taskContractSchema, taskIdSchema, leaseReadySchema, leaseGrantedSchema, leaseDoneSchema } from './validation/schemas.js';
import { effectiveTargetPaths, fetchSources, resolveSelectedSource, sourcePreflight } from './resources/asset-source.js';
import { resolveFigmaResources } from './resources/figma-resolver.js';
import { createTask, getTask, transitionTask, transitionTaskInTransaction, type TaskRecord } from './state/state-machine.js';
import { appendEvent, latestEvent, policyVersion } from './state/events.js';
import { checkDatabaseWrite, explainDatabaseError, openDatabase } from './state/database.js';
import { dispatch, recordKeplerSessions } from './orchestration/scheduler.js';
import { addReportEvidence, checkReport, finalizeReport, initReport, reportProtocolEnabled, ReportRework, requireFinalizedReport } from './orchestration/report-protocol.js';
import { type ReportRun, collectReports, calculateVerdict, writeEvidenceManifest } from './orchestration/verdict.js';
import { approveContract, assertNoAgentLocks, candidateFor, contractFor, reviewBatch, verifyIntegration } from './orchestration/finalize.js';
import { checkStates, describeFailedChecks, reclaimCheckLock, runChecks } from './orchestration/checks.js';
import { assertQaCoverage, completeRoster, qaGaps } from './orchestration/qa-coverage.js';
import { recover } from './orchestration/recovery.js';
import { nextAction } from './orchestration/next.js';
import { approvedBindingMap, auditApprovedUgui, requeueBindingWriter, auditBindings, diagnoseBindings, assertHandoffCollect, assertHandoffSlot, checkHandoff, currentCandidate, enableStagedWorkflow, failedImplementationForRepair, handoffLaunch, handoffStatus, isStagedWorkflow, qaBasis, recordHandoffRelease, refreshPreparedSources } from './orchestration/handoff.js';
import { makeAdapter } from './adapters/kepler.js';
import { controllerCommand, controllerLeaseInstructions, ignoreControllerStorage, installReportProtocol, refreshControllerOrchestration, writeControllerBootstrap } from './orchestration/controller-session.js';
import type { AgentRole } from './domain/types.js';
import { checkoutRoot, currentHead, discoverWorkspace, gitRead } from './workspace/discovery.js';
import { assertWorkspace, guardTaskWorkspace, resumeWorkspace, storeWorkspace } from './workspace/guard.js';
import { acquireWorkspaceLock, assertLockAvailable, getWorkspaceLock, lockContentBefore, lockModeFor, releaseWorkspaceLock } from './workspace/locks.js';
import { digestFile, readOnlyFingerprint, recordWorkspaceEvidence } from './workspace/evidence.js';
import { buildAssetIndex, indexPath, loadAssetIndex, projectIdFor, resolveAsset, recordNodeMapping, validateAssetProvenance, importAssetThroughGate, importAssetThroughStrictGate, resolveProject } from './assets-resolver.js';
import { readFileSync as readBytes } from 'node:fs';
import { validateVisualQaCaseArtifact, visualQaBatch, visualQaGate, visualQaPreflight, visualQaRequired, visualQaStatus, runVisualQaCompare } from './visual-qa.js';
import { loadUsageManifest, validateUsageGraph, scanRuntimeUsage, createBindingReport } from './assets/usage-scanner.js';
import { buildBindingEvidence, captureRuntimeBindings, compareBindingGraphs, createBaseline, gateBindingEvidence, loadBindingRows, serializedBindingInventory, workspaceFingerprint, type BindingExpectation, type BindingEvidence, type RuntimeBinding, type WorkMode } from './assets/binding-framework.js';
import { validateUguiWorkflowArtifacts } from './resources/ugui-intake.js';
import { uguiPlanSchema } from './resources/ugui-plan.js';
import { auditUgui, type UguiAuditReport, type UguiSpecification } from './assets/ugui-audit.js';
import { auditUguiPlan } from './assets/ugui-plan-audit.js';
import { liteArguments, runLite } from './lite/cli.js';

const roles: AgentRole[] = ['planner', 'implementer', 'tester', 'reviewer'];
const reportCommands = ['report-init', 'evidence-add', 'report-check', 'report-finalize'];
const commands = 'report-init|evidence-add|report-check|report-finalize|init|intake|controller|workspace-resume|cancel|refresh-controller|workspace-check|storage-check|agent-lock|agent-unlock|controller-lock|controller-unlock|validate-task|resource-resolve|source-preflight|source-audit|binding-checklist|requeue-binding-writer|runtime-binding-capture|dispatch|record-sessions|handoff-check|collect|verdict|repair|retry-blocked|run-checks|next|integrate|verify|recover|export-evidence|status|asset-index|asset-resolve|asset-import|asset-audit|asset-usage|visual-qa|ugui-validate|ugui-audit|lite';
const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const print = (value: unknown) => console.log(JSON.stringify(value));

async function main() {
  const lite = liteArguments(process.argv.slice(2));
  if (lite) return runLite(lite);
  const { positionals: [command, first, second], values } = parseArgs({
    allowPositionals: true, options: {
      prepare: { type: 'boolean' }, diagnose: { type: 'boolean' }, adapter: { type: 'string' }, ticket: { type: 'string' }, round: { type: 'string' },
      ui: { type: 'boolean' }, ugui: { type: 'boolean' }, help: { type: 'boolean' },
      'controller-root': { type: 'string' }, project: { type: 'string' }, file: { type: 'string' }, task: { type: 'string' }, 'asset-id': { type: 'string' }, node: { type: 'string' }, 'file-key': { type: 'string' }, revision: { type: 'string' }, 'workspace-owner': { type: 'string' },
      agent: { type: 'string' }, token: { type: 'string' }, unity: { type: 'boolean' }, catalog: { type: 'string' }, 'mcp-server': { type: 'string' }, 'access-scope': { type: 'string' },
      session: { type: 'string' }, checkout: { type: 'string' }, branch: { type: 'string' }, request: { type: 'string' },
      'report-protocol': { type: 'boolean' }, message: { type: 'string' }, role: { type: 'string' },
      standalone: { type: 'boolean' }, reason: { type: 'string' }, name: { type: 'string' },
      type: { type: 'string' }, path: { type: 'string' }, description: { type: 'string' },
      case: { type: 'string' }, frame: { type: 'string' }, reference: { type: 'string' }, implementation: { type: 'string' }, profile: { type: 'string' }, timeout: { type: 'string' }, output: { type: 'string' }, strict: { type: 'boolean' }, baseline: { type: 'string' }, after: { type: 'string' }, before: { type: 'string' }, 'change-scope': { type: 'string' }, 'work-mode': { type: 'string' }, state: { type: 'string' },
      'design-survey': { type: 'string' }, 'export-request': { type: 'string' }, 'ugui-spec': { type: 'string' },
      'runtime-evidence': { type: 'string' },
    },
  });
  const usage = `Usage: kepler-loop <${commands}> [args] [--adapter mock|manual|kepler]`;
  const stateRoot = resolve(values['controller-root'] ?? process.cwd());
  const database = resolve(stateRoot, 'state/loop.db');
  /** Commands that skip the task guard only need a read-only look at existing state. */
  const readState = <T>(read: (db: ReturnType<typeof openDatabase>) => T): T | undefined => {
    if (!existsSync(database)) return undefined;
    const db = openDatabase(database, true);
    try { return read(db); } finally { db.close(); }
  };
  const roundFor = (taskId: string) => {
    const number = Number(values.round ?? (readState(db => getTask(db, taskId)?.current_round) || 1));
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('Round must be a positive integer.');
    return number;
  };
  const projectFor = (fallback?: string) => {
    const project = resolveProject(values.project ?? fallback, stateRoot);
    const stray = resolve(project.root, 'asset-index.json');
    if (existsSync(stray)) console.error(`Warning: ${stray} was written into the project by an older version. Review and remove it.`);
    return project;
  };
  if (command === 'next') {
    const taskId = taskIdSchema.parse(first ?? values.task);
    const result = readState(db => nextAction(db, taskId, resolve(stateRoot, 'resources/tasks', taskId)));
    if (!result) throw new Error(`Controller database not found: ${database}`);
    return print(result);
  }
  if (command === 'visual-qa') {
    const sub = first;
    const taskId = taskIdSchema.parse(values.task ?? second);
    if (sub === 'preflight') return print(visualQaPreflight(stateRoot, taskId));
    if (sub === 'status') return print(visualQaStatus(stateRoot, taskId, values.round === undefined ? undefined : roundFor(taskId)));
    if (sub === 'batch') return print(visualQaBatch(stateRoot, taskId, roundFor(taskId)));
    if (sub === 'compare') {
      const caseId = String(values.case ?? values.frame ?? ''); if (!caseId) throw new Error('Provide --case CASE_ID.');
      return print(runVisualQaCompare(stateRoot, taskId, caseId, { reference: values.reference as string | undefined, implementation: values.implementation as string | undefined, round: roundFor(taskId), timeoutMs: Number(values.timeout ?? 300000) }));
    }
    throw new Error('Usage: kepler-loop visual-qa preflight|compare|batch|status --task TASK_ID');
  }
  if (command === 'ugui-validate') {
    const taskId = taskIdSchema.parse(values.task ?? first);
    const taskResources = resolve(stateRoot, 'resources/tasks', taskId);
    const options = values as Record<string, string | undefined>;
    const inputPath = (name: string) => options[name] ? resolve(String(options[name])) : resolve(taskResources, 'intake', `${name}.json`);
    const readOptional = (path: string) => existsSync(path) ? json(path) : undefined;
    const artifacts = { designSurvey: readOptional(inputPath('design-survey')), exportRequest: readOptional(inputPath('export-request')), uguiSpec: readOptional(inputPath('ugui-spec')) };
    const missing = Object.entries(artifacts).filter(([, value]) => value === undefined).map(([name]) => `${name} artifact is missing.`);
    const result = missing.length ? { valid: false, errors: missing, digests: {} } : validateUguiWorkflowArtifacts({ taskId, ...artifacts });
    if (!result.valid) process.exitCode = 2;
    return print(result);
  }
  if (command === 'ugui-audit') {
    const taskId = taskIdSchema.parse(values.task ?? first);
    const taskResources = resolve(stateRoot, 'resources/tasks', taskId);
    const round = roundFor(taskId);
    const runtimeEvidence = values['runtime-evidence'] ? resolve(values['runtime-evidence']) : undefined;
    const contractPath = resolve(taskResources, 'intake/task-contract.json');
    const contract = existsSync(contractPath) ? taskContractSchema.safeParse(json(contractPath)).data : undefined;
    const approved = !values['ugui-spec'] && contract
      ? readState(db => auditApprovedUgui(db, { taskId, round, resources: taskResources, contract }, runtimeEvidence)) : undefined;
    const auditSpec = () => {
      const specPath = values['ugui-spec'] ? resolve(values['ugui-spec']) : resolve(taskResources, 'reports', `round-${String(round).padStart(3, '0')}`, 'ugui.json');
      if (!existsSync(specPath)) throw new Error(`UGUI specification not found: ${specPath}`);
      const projectRoot = values.project || !contract ? projectFor().root : contract.repository.path;
      const spec = json(specPath) as Record<string, unknown>;
      // Runtime evidence is pinned to an accepted plan, so a loose specification cannot use it.
      const reason = 'Runtime evidence can only be validated against the accepted plan. Run ugui-audit without --ugui-spec.';
      return Array.isArray(spec.scene_or_prefabs) && Array.isArray(spec.nodes)
        ? auditUguiPlan(projectRoot, uguiPlanSchema.parse(spec), runtimeEvidence ? { valid: false, errors: [reason], evidence_path: runtimeEvidence } : undefined)
        : auditUgui(projectRoot, { ...spec as unknown as UguiSpecification, ...(runtimeEvidence ? { runtime_capture: { required: true, evidence_path: runtimeEvidence } } : {}) },
          runtimeEvidence ? { status: 'BLOCKED', evidence: runtimeEvidence, reason } : undefined);
    };
    const report: UguiAuditReport = approved ?? auditSpec();
    const output = values.output ? resolve(values.output) : resolve(taskResources, 'evidence', `round-${String(round).padStart(3, '0')}`, 'ugui-audit.json');
    mkdirSync(resolve(output, '..'), { recursive: true });
    writeFileSync(output, JSON.stringify(report, null, 2));
    if (report.status !== 'PASS') process.exitCode = 2;
    return print({ ...report, output, evidence_path: relative(taskResources, output).replaceAll('\\', '/') });
  }
  if (command === 'asset-index') {
    const sub = first;
    if (sub === 'build') {
      const { root: projectRoot, id: projectId } = projectFor();
      const idx = buildAssetIndex(projectRoot, projectId, stateRoot);
      return console.log(JSON.stringify({ project_id: projectId, path: indexPath(stateRoot, projectId), assets: idx.assets.length }));
    }
    if (sub === 'status') {
      const { root: projectRoot, id: projectId } = projectFor();
      const path = indexPath(stateRoot, projectId);
      if (!existsSync(path)) throw new Error(`Asset index not found: ${path}`);
      const idx = loadAssetIndex(path); return console.log(JSON.stringify({ project_id: idx.project_id, path, assets: idx.assets.length, generated_at: idx.generated_at }));
    }
    throw new Error('Usage: kepler-loop asset-index build|status --project PROJECT_ID|PATH');
  }
  if (command === 'asset-import') {
    if (values.standalone && (values.task || values.token || values['asset-id'])) {
      throw new Error('Use --standalone for work outside a task, or --task with --token inside one.');
    }
    if (!values.standalone && (!values.task || !values.token)) {
      throw new Error('asset-import requires --task and --token from a current write or unity lease. Use --standalone outside a task.');
    }
    const project = projectFor(values['asset-id'] && !values.project
      ? taskContractSchema.parse(json(resolve(stateRoot, 'resources/tasks', taskIdSchema.parse(values.task), 'intake/task-contract.json'))).repository.path : undefined).root;
    let checkout = realpathSync(project);
    try { checkout = checkoutRoot(project); } catch { /* A standalone project can live outside Git. */ }
    if (values.standalone) {
      const held = readState(db => db.prepare('SELECT task_id,agent_id FROM workspace_locks WHERE path=? LIMIT 1').get(checkout));
      if (held) throw new Error(`LOCK_BUSY: ${held.task_id}/${held.agent_id} holds ${checkout}. Import after it releases its lock.`);
    } else {
      const lock = readState(db => getWorkspaceLock(db, taskIdSchema.parse(values.task), values.token!));
      if (!lock || lock.mode === 'read' || lock.path !== checkout) {
        throw new Error('LEASE_REQUIRED: --token must belong to a current write or unity lease on this checkout.');
      }
    }
  }
  if ((command === 'asset-resolve' || command === 'asset-import') && values['asset-id']) {
    const taskId = taskIdSchema.parse(values.task);
    if (!values.file) throw new Error('Provide --file PATH.');
    const resources = resolve(stateRoot, 'resources/tasks', taskId);
    const contract = taskContractSchema.parse(json(resolve(resources, 'intake/task-contract.json')));
    const project = projectFor(contract.repository.path).root;
    if (contract.task_id !== taskId || project !== resolve(contract.repository.path)) {
      throw new Error('Asset selection does not match the task checkout.');
    }
    const projectId = projectIdFor(project);
    const index = loadAssetIndex(indexPath(stateRoot, projectId));
    const { result, import_path, sourceSha256 } = resolveSelectedSource(resources, values['asset-id'], values.file,
      index, project, { taskId, node: values.node, fileKey: values['file-key'], revision: values.revision });
    const registryRoot = resolve(stateRoot, 'state/projects', projectId);
    if (command === 'asset-import' && result.status === 'NOT_FOUND') {
      const imported = importAssetThroughGate(values.file, project, index, {
        figma_node_id: values.node, fileKey: values['file-key'], revision: values.revision,
        registryRoot, stateRoot, importPath: import_path, sourceSha256,
      });
      if (imported.result.status !== 'MATCH' || imported.result.selected_asset?.path !== import_path) process.exitCode = 2;
      return print({ status: imported.result.status, result: imported.result, imported_path: imported.imported_path });
    }
    if (result.status === 'MATCH') recordNodeMapping(registryRoot, values['file-key']!, values.revision!, result);
    if (result.status === 'AMBIGUOUS' || result.status === 'ERROR') process.exitCode = 2;
    return print(command === 'asset-import' ? { status: result.status, result } : { ...result, import_path });
  }
  if (command === 'asset-import') {
    const file = values.file as string | undefined; if (!file) throw new Error('Provide --file PATH.');
    const { root: projectRoot, id: projectId } = projectFor();
    const idxPath = indexPath(stateRoot, projectId); if (!existsSync(idxPath)) throw new Error(`Asset index not found: ${idxPath}. Run asset-index build first.`);
    const registryRoot = resolve(stateRoot, 'state/projects', projectId);
    const result = values.strict
      ? importAssetThroughStrictGate({ sourcePath:file, projectRoot, index:loadAssetIndex(idxPath), fileKey:String(values['file-key'] ?? ''), revision:String(values.revision ?? ''), figmaNodeId:String(values.node ?? ''), registryRoot, stateRoot })
      : importAssetThroughGate(file, projectRoot, loadAssetIndex(idxPath), { figma_node_id: values.node as string | undefined, fileKey: values['file-key'] as string | undefined, revision: values.revision as string | undefined, registryRoot, stateRoot });
    console.log(JSON.stringify({ status: result.result.status, imported_path: result.imported_path, result: result.result })); if (result.result.status === 'AMBIGUOUS' || result.result.status === 'ERROR') process.exitCode = 2; return;
  }
  if (command === 'asset-audit') {
    const { root: projectRoot, id: projectId } = projectFor();
    const result = validateAssetProvenance(resolve(stateRoot, 'state/projects', projectId), projectRoot, values.task as string | undefined);
    console.log(JSON.stringify(result)); if (!result.valid) process.exitCode = 1; return;
  }
  if (command === 'asset-usage') {
    const sub = first;
    const { root: projectRoot } = projectFor();
    const manifestPath = resolve(values.file ?? values.path ?? resolve(stateRoot, 'resources/tasks', String(values.task ?? second ?? ''), 'intake/asset-usage-manifest.json'));
    if (['scan', 'bindings', 'validate'].includes(sub ?? '')) {
      if (!existsSync(manifestPath)) throw new Error(`Asset Usage Manifest not found: ${manifestPath}`);
      const manifest = assetUsageManifestSchema.parse(loadUsageManifest(manifestPath));
      if (sub === 'scan') return print({ manifest: manifestPath, ...scanRuntimeUsage(projectRoot, manifest.assets) });
      if (sub === 'bindings') {
      const output = values.output as string | undefined; if (!output) throw new Error('Provide --output PATH.');
      const report = createBindingReport(String(values.task ?? second ?? ''), manifestPath, projectRoot, manifest.assets);
      mkdirSync(resolve(output, '..'), { recursive: true }); writeFileSync(output, JSON.stringify(report, null, 2)); print(report);
      if (report.failures.length) process.exitCode = 1; return;
      }
      if (sub === 'validate') {
        const result = validateUsageGraph(projectRoot, manifest.assets); print(result); if (!result.valid) process.exitCode = 1; return;
      }
    }
    if (sub === 'inventory') {
      const output = values.output as string | undefined;
      const rows = serializedBindingInventory(projectRoot);
      const result = { schema_version: 1, project: projectRoot, workspace_fingerprint: workspaceFingerprint(projectRoot), bindings: rows };
      if (output) { mkdirSync(resolve(output, '..'), { recursive: true }); writeFileSync(output, JSON.stringify(result, null, 2)); }
      return print(result);
    }
    if (sub === 'baseline') {
      const taskId = String(values.task ?? second ?? '');
      const outputDir = resolve(values.output ?? resolve(stateRoot, 'resources', 'tasks', taskId, 'evidence', `round-${String(roundFor(taskId)).padStart(3, '0')}`, 'baseline'));
      const expectationPath = values.file as string | undefined;
      const expectations = expectationPath && existsSync(expectationPath) ? (json(expectationPath) as any).assets ?? json(expectationPath) : [];
      const rows = Array.isArray(expectations) && expectations.length ? buildBindingEvidence(projectRoot, expectations as BindingExpectation[]) : serializedBindingInventory(projectRoot).map(row => ({ asset_id: row.guid ?? row.asset_path ?? 'unresolved', source_file: row.source_file, game_object_path: row.game_object_path, component: row.component_type, field_path: row.field_path, actual_path: row.asset_path, actual_guid: row.guid, actual_file_id: row.file_id, sprite_name: row.sprite_name, status: 'USED', confidence: 1 } as BindingEvidence));
      return print(createBaseline(String(values.task ?? second ?? ''), projectRoot, rows, outputDir));
    }
    if (sub === 'snapshot') {
      const input = values.file as string | undefined; if (!input) throw new Error('Provide --file PATH to runtime binding JSON.');
      const output = values.output as string | undefined; return print({ bindings: captureRuntimeBindings(JSON.parse(readFileSync(input, 'utf8')) as RuntimeBinding[], output) });
    }
    if (sub === 'diff') {
      const before = values.before ?? values.baseline; const after = values.after ?? values.file; if (!before || !after) throw new Error('Provide --before and --after binding JSON paths.');
      const scopeValue = values['change-scope'] as string | undefined;
      const scope = scopeValue ? (existsSync(scopeValue) ? JSON.parse(readFileSync(scopeValue, 'utf8')) : scopeValue.split(',').map(item => item.trim()).filter(Boolean)) : [];
      const diff = compareBindingGraphs(loadBindingRows(String(before)), loadBindingRows(String(after)), scope as string[]);
      const mode = (values['work-mode'] ?? 'MODIFY_EXISTING_UI') as WorkMode; const gateRows = diff.filter(item => item.change !== 'UNCHANGED').map(item => item.after ?? item.before).filter(Boolean) as BindingEvidence[]; const gate = gateBindingEvidence(mode, gateRows, diff);
      const result = { schema_version: 1, work_mode: mode, change_scope: scope, diff, gate };
      if (values.output) { mkdirSync(resolve(String(values.output), '..'), { recursive: true }); writeFileSync(String(values.output), JSON.stringify(result, null, 2)); }
      return print(result);
    }
    throw new Error('Usage: kepler-loop asset-usage scan|validate|bindings|inventory|baseline|snapshot|diff');
  }
  if (command === 'asset-resolve') {
    const taskId = String(values.task ?? first ?? ''); const file = values.file as string | undefined;
    if (!file) throw new Error('Provide --file PATH.');
    const { root: projectRoot, id: projectId } = projectFor();
    const idxPath = indexPath(stateRoot, projectId); if (!existsSync(idxPath)) throw new Error(`Asset index not found: ${idxPath}. Run asset-index build first.`);
    const result = resolveAsset({ bytes: readBytes(resolve(file)), fileName: file, figma_node_id: values.node as string | undefined }, loadAssetIndex(idxPath), projectRoot);
    if (values['file-key'] && values.revision && values.node) recordNodeMapping(resolve(stateRoot, 'state/projects', projectId), String(values['file-key']), String(values.revision), result);
    console.log(JSON.stringify(result)); if (result.status === 'ERROR' || result.status === 'AMBIGUOUS') process.exitCode = 2; return;
  }
  if (command === 'resource-resolve') {
    const taskId = String(values.task ?? first ?? '');
    if (!taskId) throw new Error('Task ID is required.');
    const resourcesDir = resolve(stateRoot, 'resources', 'tasks', taskId);
    const requirementPath = resolve(resourcesDir, 'intake/requirement-contract.json');
    if (!existsSync(requirementPath)) throw new Error(`Requirement contract not found: ${requirementPath}`);
    const requirement = JSON.parse(readFileSync(requirementPath, 'utf8')) as { design_reference: { required: boolean; assets?: any; figma_hints: any } };
    const catalog = values.catalog ? JSON.parse(readFileSync(resolve(String(values.catalog)), 'utf8')) : undefined;
    const result = resolveFigmaResources({ task_id: taskId, project_id: String(values.project ?? ''), mcp: { server: values['mcp-server'] as string | undefined, required: requirement.design_reference.required, access_scope: values['access-scope'] as string | undefined }, assets: requirement.design_reference.assets, hints: requirement.design_reference.figma_hints }, catalog);
    mkdirSync(resolve(resourcesDir, 'intake'), { recursive: true });
    writeFileSync(resolve(resourcesDir, 'intake/figma-resource-manifest.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result)); if (result.status === 'BLOCKED' || result.status === 'AMBIGUOUS') process.exitCode = 2; return;
  }

  if (values.help) return console.log(usage);
  if (!command || !commands.split('|').includes(command)) throw new Error(usage);
  const isIntake = command === 'intake' || command === 'controller';
  const ticketPath = values.ticket ?? first;
  if (isIntake && !ticketPath) throw new Error('Provide --ticket PATH.');
  const raw = isIntake ? readFileSync(ticketPath!, 'utf8') : undefined;
  if (isIntake && !raw?.trim()) throw new Error('Ticket is empty.');
  const id = isIntake
    ? (values.ticket ? first : second) ?? `task-${createHash('sha256').update(raw!).digest('hex').slice(0, 12)}`
    : first;
  if (id !== undefined) taskIdSchema.parse(id);
  if (!id && command !== 'init' && command !== 'recover') throw new Error('Task ID is required.');
  const adapterName = values.adapter ?? 'manual';
  const sessionPath = process.cwd();
  const resources = resolve(stateRoot, 'resources', 'tasks', id ?? '');
  const intake = resolve(resources, 'intake');
  if (values.diagnose && command !== 'source-audit') throw new Error('--diagnose is only supported by source-audit.');
  const auditDiagnostic = command === 'source-audit' && values.diagnose;
  const refreshSources = command === 'source-preflight' && values.prepare;
  const adapter = ['dispatch', 'repair', 'retry-blocked', 'integrate', 'handoff-check'].includes(command) ? makeAdapter(adapterName, resources) : undefined;
  const db = (() => {
    try { return openDatabase(database, reportCommands.includes(command) || !!refreshSources || !!auditDiagnostic || command === 'binding-checklist'); }
    catch (error) { throw explainDatabaseError(error, database); }
  })();
  try {
    if (command === 'init') return print({ initialized: true, database });
    if (command === 'recover') {
      const tasks = recover(db, id).map(recovered => {
        const task = recovered.runs.some(run => run.lock_owner === 'controller')
          ? { ...recovered, lease_instructions: controllerLeaseInstructions(controllerCommand(stateRoot), recovered.id, reportProtocolEnabled(resolve(stateRoot, 'resources/tasks', recovered.id))) }
          : recovered;
        if (task.status === 'INTEGRATING') return { ...task, verify_result: latestEvent(db, task.id, 'VERIFY_RESULT', task.current_round)?.payload };
        if (!['DISPATCHING', 'EXECUTING'].includes(task.status) || !task.runs.length) return task;
        const taskResources = resolve(stateRoot, 'resources', 'tasks', task.id);
        const saved = handoffStatus(db, task.id, task.current_round);
        try {
          const current = handoffLaunch(db, { taskId: task.id, round: task.current_round, resources: taskResources, contract: contractFor(db, taskResources, task.id) });
          return { ...task, handoff: { ...current, ...(saved?.stage === current.stage && current.status === 'READY' &&
            !current.launchable.length && saved.status !== 'READY' ? saved : {}) } };
        } catch (error) {
          return { ...task, handoff: { ...saved, status: 'BLOCKED', reason: String(error) } };
        }
      });
      return print({ recovered: tasks.length, tasks });
    }
    const taskId = id!;
    const existing = getTask(db, taskId);
    // A repair that was just prepared is still addressed by the round it repairs.
    const defaultRound = command === 'dispatch' && existing && ['READY', 'REPAIRING'].includes(existing.status) ? existing.current_round + 1
      : command === 'repair' && existing?.status === 'DISPATCHING' && existing.current_round > 1 ? existing.current_round - 1
        : existing?.current_round || 1;
    const round = isIntake || command === 'validate-task' ? defaultRound : Number(values.round ?? second ?? defaultRound);
    if (!Number.isSafeInteger(round) || round < 1) throw new Error('Round must be a positive integer.');
    if (refreshSources) {
      const task = getTask(db, taskId);
      const lease = values.token && getWorkspaceLock(db, taskId, values.token);
      if (!task?.workspace || task.current_round !== round || task.status !== 'EXECUTING' || !lease ||
          lease.round !== round || lease.mode === 'read') throw new Error('Source refresh requires the current Implementer lease.');
      const workspace = assertWorkspace(task.workspace, sessionPath);
      const contract = contractFor(db, resources, taskId);
      if (lease.path !== workspace.path || resolve(contract.repository.path) !== workspace.path) {
        throw new Error('Source refresh checkout does not match the task.');
      }
      const reason = refreshPreparedSources(db, { taskId, round, resources, contract }, lease.agent_id);
      if (reason) process.exitCode = 2;
      return print(reason ? { status: 'BLOCKED', reason } : { status: 'READY' });
    }
    if (isIntake) {
      const ticket = resolve(intake, 'raw-ticket.md');
      if (existsSync(ticket) && readFileSync(ticket, 'utf8') !== raw) throw new Error('Task ID already has a different ticket.');
      const title = raw!.split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean) ?? taskId;
      const owner = values['workspace-owner'] ?? (command === 'controller' ? 'kepler' : 'user');
      if (owner !== 'user' && owner !== 'kepler') throw new Error('Workspace owner must be kepler or user.');
      if (existing?.workspace) guardTaskWorkspace(db, taskId, sessionPath);
      const storage = existing ? undefined : ignoreControllerStorage(db, stateRoot);
      const snapshot = discoverWorkspace(sessionPath, owner);
      const task = createTask(db, { id: taskId, title, policyVersion: 2 });
      if (!existing && command === 'controller' && values.ui) enableStagedWorkflow(db, taskId);
      if (!existing && values['report-protocol']) installReportProtocol(resources);
      storeWorkspace(db, taskId, snapshot);
      mkdirSync(intake, { recursive: true });
      writeFileSync(ticket, raw!);
      if (task.status === 'CREATED') transitionTask(db, taskId, 'INTAKE', 'raw ticket accepted', 'controller');
      const current = getTask(db, taskId)!;
      if (command !== 'controller') return print({ ...current, ...storage });
      const staged = isStagedWorkflow(db, taskId);
      const bootstrap = resolve(resources, 'task-resources.json');
      if (existsSync(bootstrap)) return print({
        task_id: taskId, status: current.status, workspace: current.workspace,
        controller_prompt: resolve(resources, 'controller.md'), task_resources: bootstrap,
      });
      return print({ ...writeControllerBootstrap(taskId, stateRoot, resources, staged || !!values.ui, current.workspace!, staged, values.ugui ? 3 : undefined), ...storage });
    }
    const task = getTask(db, taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const staged = isStagedWorkflow(db, taskId);
    const protocol = reportProtocolEnabled(resources);
    const stagedRound = (number: number) => isStagedWorkflow(db, taskId, number) && !db.prepare(
      "SELECT 1 FROM agent_runs WHERE round_id=? AND role='integrator'"
    ).get(`${taskId}-round-${number}`);
    const handoffContext = (number: number) => ({ taskId, round: number, resources, contract: contractFor(db, resources, taskId) });
    if (command === 'binding-checklist') return print(bindingChecklist(handoffContext(round)));
    if (command === 'requeue-binding-writer') {
      guardTaskWorkspace(db, taskId, sessionPath);
      if (!values.session) throw new Error('Provide the stopped session ID with --session.');
      const context = handoffContext(round);
      requeueBindingWriter(db, context, String(values.session));
      return print(handoffLaunch(db, context));
    }
    if (auditDiagnostic) {
      if (!Number.isSafeInteger(round) || round < 1 || round > task.current_round || !task.workspace) {
        throw new Error('Use an existing task round for source-audit --diagnose.');
      }
      const workspace = assertWorkspace(task.workspace, sessionPath);
      const context = handoffContext(round);
      if (resolve(context.contract.repository.path) !== workspace.path) throw new Error('Diagnostic checkout does not match the task.');
      const diagnostic = diagnoseBindings(db, context);
      if (diagnostic.counts.blocked || diagnostic.counts.unresolved || diagnostic.errors.length) process.exitCode = 2;
      return print(diagnostic);
    }
    if (command === 'refresh-controller') {
      return print(refreshControllerOrchestration(taskId, stateRoot, resources, isStagedWorkflow(db, taskId, task.current_round || 1)));
    }
    if (['cancel', 'run-checks', 'collect', 'verdict', 'repair', 'retry-blocked', 'integrate', 'verify'].includes(command)) reclaimCheckLock(db, taskId);
    if (command === 'workspace-resume') return print(resumeWorkspace(db, taskId, sessionPath));
    if (command === 'cancel') {
      if (!values.reason?.trim()) throw new Error('Provide --reason TEXT.');
      return print(transitionTask(db, taskId, 'CANCELLED', values.reason.trim(), 'controller', () => assertNoAgentLocks(db, taskId)));
    }
    if (command === 'status') return print({ ...task, handoff: handoffStatus(db, taskId, task.current_round) });
    const agentRun = (number: number, agentId: string) => db.prepare(
      'SELECT id,agent_id,role,status,report_path,session_id,lock_owner FROM agent_runs WHERE round_id=? AND agent_id=?'
    ).get(`${taskId}-round-${number}`, agentId);
    const slotFor = (number: number, agentId: string) => {
      const run = agentRun(number, agentId) as (ReportRun & { status: string }) | undefined;
      if (!run?.session_id || !run.report_path) throw new Error('Record the session for this report slot first.');
      return { taskId, round: number, resources, run };
    };
    const assertRoundFinalized = (number: number) => {
      if (!protocol) return;
      const runs = db.prepare('SELECT agent_id FROM agent_runs WHERE round_id=? ORDER BY agent_id').all(`${taskId}-round-${number}`);
      for (const run of runs) requireFinalizedReport(db, slotFor(number, String(run.agent_id)));
    };
    if (reportCommands.includes(command)) {
      if (!protocol) throw new Error('This task was created without --report-protocol.');
      if (round !== task.current_round) throw new Error('Use the current round for report commands.');
      const slot = slotFor(round, taskIdSchema.parse(values.agent));
      if (!task.workspace) throw new Error('Task has no workspace.');
      const workspace = assertWorkspace(task.workspace, sessionPath);
      if (command === 'report-check') {
        const { revision } = checkReport(db, slot);
        return print({ status: 'READY', revision, report_path: slot.run.report_path });
      }
      if (!['RUNNING', 'PREPARED'].includes(slot.run.status)) throw new Error('Use an active report slot.');
      if (command === 'report-init') return print(initReport(slot, values.role));
      if (command === 'evidence-add') return print(addReportEvidence(slot, {
        type: values.type, path: values.path, description: values.description,
      }));
      return print(finalizeReport(db, slot, workspace));
    }
    if (command === 'agent-unlock' || command === 'controller-unlock') {
      const controllerUnlock = command === 'controller-unlock';
      const token = values.token;
      if (!token) throw new Error('Provide the token from the lock grant.');
      const lock = getWorkspaceLock(db, taskId, token);
      if (!lock) return print({ released: false });
      const run = agentRun(lock.round, lock.agent_id) as (ReportRun & { lock_owner: string }) | undefined;
      if (controllerUnlock) {
        if (run?.lock_owner !== 'controller' || !values.session || run.session_id !== values.session ||
            lock.round !== round || lock.agent_id !== values.agent) {
          throw new Error('LEASE_SESSION_MISMATCH: lock does not belong to the recorded session and slot.');
        }
      } else if (run?.lock_owner === 'controller') {
        throw new Error('CONTROLLER_LOCK_REQUIRED: the Controller releases this slot.');
      }
      const workspace = guardTaskWorkspace(db, taskId, sessionPath);
      let evidence: string | undefined;
      let violation: string | undefined;
      const released = releaseWorkspaceLock(db, taskId, token, () => {
        if (controllerUnlock && !protocol && (!run?.report_path || !existsSync(run.report_path))) {
          throw new Error('LEASE_REPORT_MISSING: waiting for the session report before releasing the lock.');
        }
        if (protocol && lock.round > 0) {
          const slot = slotFor(lock.round, lock.agent_id);
          const finalized = requireFinalizedReport(db, slot, { token, workspace });
          if (controllerUnlock) {
            let message;
            try { message = leaseDoneSchema.parse(JSON.parse(values.message ?? '')); }
            catch (error) { throw new ReportRework(lock.agent_id, [{ path: 'message', code: 'LEASE_DONE_SCHEMA', message: String(error) }]); }
            if (message.task_id !== taskId || message.round !== lock.round || message.agent_id !== lock.agent_id ||
                message.session_id !== values.session || message.token !== token ||
                message.report_path !== finalized.report_path || message.report_sha256 !== finalized.report_sha256) {
              throw new ReportRework(lock.agent_id, [{ path: 'message', code: 'LEASE_DONE_MISMATCH', message: 'Send LEASE_DONE with the current lease and finalized report path and digest.' }]);
            }
          }
        }
        if (lock.mode === 'read') {
          const statusAfter = gitRead(workspace.path, 'status', '--porcelain=v1');
          const headAfter = currentHead(workspace.path);
          const contentBefore = lockContentBefore(db, token);
          if (statusAfter !== lock.status_before || headAfter !== lock.head_before ||
              (contentBefore !== null && contentBefore !== readOnlyFingerprint(workspace, stateRoot))) {
            violation = `Read-only agent changed checkout: ${lock.agent_id}`;
            if (!['BLOCKED', 'FAILED', 'DONE', 'CANCELLED'].includes(getTask(db, taskId)!.status)) {
              transitionTaskInTransaction(db, taskId, 'BLOCKED', 'ROLE_VIOLATION', 'controller');
            }
          }
        }
        const contractPath = resolve(intake, 'task-contract.json');
        const contract = existsSync(contractPath) ? taskContractSchema.safeParse(json(contractPath)) : undefined;
        const directory = resolve(resources, 'evidence', `round-${String(lock.round).padStart(3, '0')}`);
        const report = run?.report_path;
        const basis = !violation && stagedRound(lock.round) && (run?.role === 'tester' || run?.role === 'reviewer')
          ? qaBasis(db, handoffContext(lock.round)) : undefined;
        evidence = recordWorkspaceEvidence(workspace, lock.mode, directory, lock.agent_id,
          contract?.data ? effectiveTargetPaths(resources, contract.data) : [], lock.head_before, report, basis, !!run);
        if (run) {
          const sha = !violation && report && existsSync(report) ? digestFile(report) : null;
          recordHandoffRelease(db, { taskId, round: lock.round, resources }, run, sha,
            contract?.data ? candidateFor(db, { taskId, round: lock.round, resources, contract: contract.data }) : null);
        }
      });
      return print({ released, evidence, ...(violation ? { violation } : {}) });
    }
    const workspace = guardTaskWorkspace(db, taskId, sessionPath);
    if (command === 'storage-check') {
      checkDatabaseWrite(db);
      return print({ writable: true, database });
    }
    if (command === 'workspace-check' && !values.agent) return print({ workspace });
    if (command === 'agent-lock' || command === 'controller-lock' || command === 'workspace-check') {
      const controllerLock = command === 'controller-lock';
      const agentId = taskIdSchema.parse(values.agent);
      const ba = agentId === 'ba';
      if (ba ? !['INTAKE', 'BA_ANALYZING', 'BLOCKED'].includes(task.status)
        : task.current_round !== round || !['DISPATCHING', 'EXECUTING', 'INTEGRATING'].includes(task.status)) {
        throw new Error('Agent is not in an active task phase.');
      }
      const run = ba ? undefined : agentRun(round, agentId);
      const check = ba ? undefined : () => assertHandoffSlot(db, handoffContext(round), agentId,
        command !== 'workspace-check', controllerLock ? values.session : undefined);
      const role = ba ? 'ba' : run?.role;
      if (typeof role !== 'string') throw new Error('No active run for this agent.');
      if (controllerLock) {
        if (run?.lock_owner !== 'controller' || run.status !== 'RUNNING' || !values.session || run.session_id !== values.session) {
          throw new Error('LEASE_SESSION_MISMATCH: record the native session ID for this slot before granting a lock.');
        }
        if (values.checkout !== workspace.path || values.branch !== workspace.branch) {
          throw new Error(`LEASE_WORKSPACE_MISMATCH: the session must report checkout ${workspace.path} on branch ${workspace.branch}.`);
        }
        if (!values.request || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(values.request)) {
          throw new Error('Provide the request UUID from LEASE_READY with --request.');
        }
        if (protocol) {
          const ready = leaseReadySchema.parse(JSON.parse(values.message ?? ''));
          if (ready.task_id !== taskId || ready.round !== round || ready.agent_id !== agentId ||
              ready.session_id !== values.session || ready.checkout !== values.checkout || ready.branch !== values.branch ||
              ready.request_id !== values.request || ready.needs_unity !== !!values.unity) {
            throw new Error('LEASE_READY_MISMATCH: inbox message and recorded session or grant arguments differ.');
          }
        }
      } else if (command === 'agent-lock' && run?.lock_owner === 'controller') {
        throw new Error('CONTROLLER_LOCK_REQUIRED: wait for the Controller to grant this slot.');
      }
      const request = { taskId, round: ba ? 0 : round, agentId, mode: lockModeFor(role, values.unity), sessionPath, controllerRoot: stateRoot,
        requestId: controllerLock ? values.request!.toLowerCase() : undefined };
      if (command === 'workspace-check') {
        check?.();
        assertLockAvailable(db, workspace.path, request);
        if (run?.lock_owner !== 'controller') checkDatabaseWrite(db);
        return print({ workspace, lock: request.mode });
      }
      const grant = acquireWorkspaceLock(db, request, check);
      if (controllerLock && protocol) return print(leaseGrantedSchema.parse({
        protocol_version: 1, type: 'LEASE_GRANTED', task_id: taskId, round, agent_id: agentId,
        request_id: request.requestId, token: grant.token, mode: grant.mode, checkout: workspace.path,
        branch: workspace.branch, created_at: new Date().toISOString(),
      }));
      return print(controllerLock ? { ...grant, event: 'LEASE_GRANTED', task_id: taskId, round, agent_id: agentId,
        session_id: values.session, request_id: request.requestId } : grant);
    }
    if (command === 'validate-task') {
      const path = resolve(intake, 'task-contract.json');
      const input = second ? json(second) : existsSync(path) ? json(path) : undefined;
      const manifest = resolve(resources, 'task-resources.json');
      const mode = existsSync(manifest) ? (json(manifest) as { mode?: string }).mode : undefined;
      let result = evaluateReadiness(input, {
        taskId, ui: mode === 'ui' || !!values.ui || !!(input as { figma?: { url?: string } } | undefined)?.figma?.url,
      });
      const workflowVersion = existsSync(manifest) ? Number((json(manifest) as { workflow_version?: number }).workflow_version ?? 0) : 0;
      if (result.readiness === 'READY' && workflowVersion >= 3) {
        const ugui = validateUguiWorkflowArtifacts({ taskId,
          designSurvey: existsSync(resolve(intake, 'design-survey.json')) ? json(resolve(intake, 'design-survey.json')) : undefined,
          exportRequest: existsSync(resolve(intake, 'export-request.json')) ? json(resolve(intake, 'export-request.json')) : undefined,
          uguiSpec: existsSync(resolve(intake, 'ugui-spec.json')) ? json(resolve(intake, 'ugui-spec.json')) : undefined,
        });
        if (!ugui.valid) result = { readiness: 'BLOCKED', blocking_questions: ugui.errors.map(error => `UGUI_BLOCKED: ${error}`) };
      }
      if (result.readiness === 'READY' && input && typeof input === 'object' && 'design_reference' in (input as object)) {
        const contract = input as { design_reference?: { required?: boolean } };
        const manifestPath = resolve(intake, 'figma-resource-manifest.json');
        const manifest = existsSync(manifestPath) ? figmaResourceManifestSchema.safeParse(json(manifestPath)) : undefined;
        const manifestData = manifest && manifest.success ? manifest.data : undefined;
        if (!manifestData && contract.design_reference?.required) {
          result = { readiness: 'BLOCKED', blocking_questions: ['RESOURCE_BLOCKED: Figma resource manifest is missing or invalid.'] };
        } else if (contract.design_reference?.required && manifestData && manifestData.status !== 'RESOLVED') {
          const reason = manifestData.status === 'AMBIGUOUS' ? 'AMBIGUOUS' : 'RESOURCE_BLOCKED';
          result = { readiness: 'BLOCKED', blocking_questions: [`${reason}: Figma resources are not resolved.`] };
        } else if (!contract.design_reference?.required && manifestData && manifestData.status !== 'NOT_REQUIRED') {
          result = { readiness: 'BLOCKED', blocking_questions: ['RESOURCE_BLOCKED: Non-Figma task requires a NOT_REQUIRED manifest.'] };
        }
      }
      if (result.readiness === 'READY') {
        const contract = taskContractSchema.parse(input);
        const path = resolve(workspace.path, contract.repository.path);
        if (!existsSync(path) || realpathSync(path) !== workspace.path) {
          result = { readiness: 'BLOCKED', blocking_questions: ['Contract repository.path must match the Task checkout.'] };
        } else {
          if (!['INTAKE', 'BA_ANALYZING', 'BLOCKED', 'READY'].includes(task.status) || (task.status === 'BLOCKED' && task.reason === 'AGENT_BLOCKED')) {
            throw new Error('The task has left intake; do not reapprove its contract.');
          }
          approveContract(db, contract);
          if (second) {
            mkdirSync(intake, { recursive: true });
            writeFileSync(resolve(intake, 'task-contract.json'), JSON.stringify(input, null, 2));
          }
        }
      }
      if (task.status === 'INTAKE' || ['RESOURCE_BLOCKED', 'AMBIGUOUS', 'NEEDS_CLARIFICATION'].includes(task.status) || (task.status === 'BLOCKED' && result.readiness === 'READY')) {
        transitionTask(db, taskId, 'BA_ANALYZING', 'contract review started', 'ba');
      }
      if (getTask(db, taskId)?.status === 'BA_ANALYZING') {
        const gateState = result.readiness === 'READY' ? 'READY'
          : result.blocking_questions.some(question => question.startsWith('AMBIGUOUS:')) ? 'AMBIGUOUS'
            : result.blocking_questions.some(question => question.startsWith('RESOURCE_BLOCKED:')) ? 'RESOURCE_BLOCKED' : 'BLOCKED';
        transitionTask(db, taskId, gateState, gateState === 'READY' ? 'readiness gate' : gateState, 'ba');
      }
      if (task.status === 'READY' && result.readiness !== 'READY') throw new Error('Cannot replace an approved contract with a blocked contract.');
      mkdirSync(intake, { recursive: true });
      writeFileSync(resolve(intake, 'readiness.json'), JSON.stringify(result, null, 2));
      return print(result);
    }
    const prepare = async (number: number, roster: AgentRole[], instruction?: string) => {
      const contract = handoffContext(number).contract;
      const controllerLocks = adapterName === 'manual' && isStagedWorkflow(db, taskId, number);
      const batch = await dispatch(db, adapter!, taskId, number, roster, resources, sessionPath, controllerCommand(stateRoot), instruction, contract, controllerLocks);
      return { ...batch, adapter: adapterName,
        ...(batch.runs.some(run => run.lock_owner === 'controller')
          ? { lease_instructions: controllerLeaseInstructions(controllerCommand(stateRoot), taskId, protocol) } : {}),
      };
    };
    const plannedRepair = (number: number) => latestEvent(db, taskId, 'REPAIR_PLANNED', number)?.payload as
      { roles: AgentRole[]; instruction: string } | undefined;
    /** Record the next round's roster with the transition, so a crash before dispatch can resume it. */
    const startRepair = (reason: string, from: number, roster: AgentRole[], instruction: string, check: (current: TaskRecord) => void) => {
      transitionTask(db, taskId, 'REPAIRING', reason, 'controller', current => {
        check(current);
        appendEvent(db, taskId, 'REPAIR_PLANNED', { round: from + 1, roles: roster, instruction });
      });
      return prepare(from + 1, roster, instruction);
    };
    const repairCount = () => {
      const count = Number(db.prepare(`SELECT count(*) AS count FROM events WHERE task_id=? AND event_type='STATE_TRANSITION'
        AND json_extract(payload,'$.to')='REPAIRING' AND json_extract(payload,'$.actor')<>'workspace-resume'
        AND json_extract(payload,'$.reason') NOT IN ('retrying blocked agents after controller recovery','visual QA cases were supplied after an agent blocker')`).get(taskId)?.count);
      return { repair_count: count, ...(count >= 3 ? { warning: `This is repair round ${count}. Tell the user before starting more sessions.` } : {}) };
    };
    /** A rejecting reviewer needs a code change; other gaps only need that role to run again. */
    const withUncoveredQa = (affected: AgentRole[]): AgentRole[] => {
      if (policyVersion(db, taskId) < 2) return affected;
      const gaps = qaGaps(db, taskId, resources, currentCandidate(db, handoffContext(task.current_round))).filter(gap => !affected.includes(gap.role));
      return [...affected, ...gaps.map(gap => gap.role), ...(gaps.some(gap => gap.reason === 'FAIL') ? ['implementer' as const] : [])];
    };
    if (command === 'run-checks') {
      const result = await runChecks(db, handoffContext(task.current_round), sessionPath, { name: values.name, unity: values.unity });
      if (result.status !== 'PASS') process.exitCode = 2;
      return print(result);
    }
    if (command === 'runtime-binding-capture') {
      const token = values.token;
      const context = handoffContext(round);
      const assertCaptureLease = () => {
        const lease = token && getWorkspaceLock(db, taskId, token);
        const current = getTask(db, taskId);
        if (current?.current_round !== round || current.status !== 'EXECUTING' || !current.workspace ||
            !lease || lease.round !== round || lease.mode !== 'unity' || lease.path !== current.workspace.path) {
          throw new Error('Runtime capture requires the current Implementer Unity lease.');
        }
        assertWorkspace(current.workspace, sessionPath);
        return lease;
      };
      const lease = assertCaptureLease();
      return print(runRuntimeBindingCapture(db, context, lease.agent_id, () => {
        assertCaptureLease();
        return approvedBindingMap(db, context);
      }, bindingIds => {
        const diagnostic = diagnoseBindings(db, context);
        if (!('bindings' in diagnostic)) throw new Error(diagnostic.errors.join(' ') || 'Runtime binding diagnostic is unavailable.');
        const sources = new Map(diagnostic.bindings.map(row => [row.id, row.serialized]));
        return Object.fromEntries(bindingIds.map(id => {
          const source = sources.get(id);
          if (!source || !source.ok) {
            throw new Error(`Runtime source precheck failed for ${id}: ${source?.reason ?? diagnostic.errors.join(' ')}`);
          }
          return [id, source.expected];
        }));
      }));
    }
    if (command === 'source-audit') {
      return print({ status: 'READY', evidence: auditBindings(db, handoffContext(round)) });
    }
    if (command === 'source-preflight') {
      const result = await fetchSources(handoffContext(round), values.catalog ? JSON.parse(readFileSync(values.catalog, 'utf8')) : undefined);
      if (result.status === 'BLOCKED') process.exitCode = 2;
      return print(result);
    }
    if (command === 'handoff-check') {
      if (task.status === 'INTEGRATING') throw new Error('Use integrate or verify for the Integrator slot.');
      if (task.current_round === round && ['READY', 'REPAIRING'].includes(task.status)) {
        return print(await prepare(round, []));
      }
      const planned = task.status === 'REPAIRING' && round === task.current_round + 1 ? plannedRepair(round) : undefined;
      if (planned) return print(await prepare(round, planned.roles, planned.instruction));
      let result = checkHandoff(db, handoffContext(round));
      if (result.stage === 'IMPLEMENT' && result.reason?.startsWith('Run source-preflight')) {
        const fetched = await fetchSources(handoffContext(round));
        if (fetched.status === 'BLOCKED') {
          const blocked = { ...result, reason: fetched.blocking_reasons.join(' ') };
          appendEvent(db, taskId, 'HANDOFF_STATUS', { round, ...blocked });
          return print({ ...blocked, launchable: [] });
        }
        result = checkHandoff(db, handoffContext(round));
      }
      if (result.status === 'READY' && result.stage !== 'COLLECT') {
        const batch = await prepare(round, []);
        return print(batch);
      }
      return print({ ...result, launchable: [] });
    }
    if (command === 'dispatch') {
      const context = handoffContext(round);
      if (round === task.current_round + 1 && ['READY', 'REPAIRING'].includes(task.status) && !stagedRound(round)) {
        const { report } = sourcePreflight(context);
        if (report.status === 'BLOCKED' || report.assets.length) enableStagedWorkflow(db, taskId, round);
      }
      return print(await prepare(round, roles));
    }
    if (command === 'record-sessions') {
      const currentReceipt = resolve(resources, `session-receipt-round-${round}.json`);
      const entries = json(round === 1 && !existsSync(currentReceipt) ? resolve(resources, 'session-receipt.json') : currentReceipt);
      if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
          Object.values(entries).some(id => typeof id !== 'string')) throw new Error('Expected an agent-to-session JSON object.');
      return print({ round, runs: recordKeplerSessions(db, taskId, round, entries as Record<string, string>,
        resources, () => handoffContext(round).contract) });
    }
    if (command === 'collect' || command === 'verdict') {
      if (['BLOCKED', 'FAILED'].includes(task.status)) return print({ task });
      assertNoAgentLocks(db, taskId);
      assertRoundFinalized(round);
      const result = reviewBatch(db, taskId, round, resources,
        stagedRound(round) ? () => assertHandoffCollect(db, handoffContext(round)) : undefined);
      return print(command === 'verdict' ? { ...result.verdict, task: result.task } : {
        collected: result.reports.length, verdict: result.verdict, task: result.task,
      });
    }
    if (command === 'repair') {
      const contract = contractFor(db, resources, taskId);
      const existing = db.prepare("SELECT id FROM rounds WHERE task_id=? AND number=?").get(taskId, round + 1);
      if (existing && task.current_round === round + 1 && ['REPAIRING', 'DISPATCHING', 'EXECUTING'].includes(task.status)) {
        return print({ ...await prepare(round + 1, []), ...repairCount() });
      }
      const planned = task.status === 'REPAIRING' && task.current_round === round ? plannedRepair(round + 1) : undefined;
      if (planned) return print({ ...await prepare(round + 1, planned.roles, planned.instruction), ...repairCount() });
      const previous = resolve(resources, 'reports', `round-${String(round).padStart(3, '0')}`);
      const instruction = `Repair only findings from round ${round}. Read the previous reports under ${previous}. Re-check the affected acceptance criteria. Report whether the findings were resolved.`;
      const implementationFailure = 'failed implementation handoff before QA';
      const resumingImplementationRepair = task.status === 'REPAIRING' && db.prepare(
        "SELECT json_extract(payload,'$.reason') AS reason FROM events WHERE task_id=? AND event_type='STATE_TRANSITION' ORDER BY id DESC LIMIT 1"
      ).get(taskId)?.reason === implementationFailure;
      if (stagedRound(round) && (task.status === 'EXECUTING' || resumingImplementationRepair)) {
        if (round !== task.current_round) throw new Error('Use the current round for implementation repair.');
        if (round >= 3) throw new Error('Implementation repair limit reached (two repair rounds).');
        const verifyFailure = () => {
          assertNoAgentLocks(db, taskId);
          const writer = failedImplementationForRepair(db, { taskId, round, resources, contract });
          if (protocol) requireFinalizedReport(db, { taskId, round, resources, run: writer });
        };
        const roster = completeRoster(['implementer']);
        if (resumingImplementationRepair) {
          verifyFailure();
          return print({ ...await prepare(round + 1, roster, instruction), ...repairCount() });
        }
        return print({ ...await startRepair(implementationFailure, round, roster, instruction, current => {
          if (current.status !== 'EXECUTING' || current.current_round !== round) {
            throw new Error('Execution round changed during repair preparation.');
          }
          verifyFailure();
        }), ...repairCount() });
      }
      if (task.status === 'INTEGRATING') {
        if (task.current_round !== round) throw new Error('Use the current round for repair after integration.');
        const result = latestEvent(db, taskId, 'VERIFY_RESULT', round)?.payload;
        return print({ ...await startRepair('verification requires repair', round, completeRoster(['implementer']),
          `${instruction} Verification of the integration round stopped with ${result?.reason}: ${result?.errors?.join(' ')} ${
            describeFailedChecks(resources, checkStates(db, handoffContext(round), result?.candidate_digest))}`.trim(), current => {
            assertNoAgentLocks(db, taskId);
            if (current.status !== 'INTEGRATING' || result?.status !== 'REPAIR_REQUIRED' ||
                latestEvent(db, taskId, 'VERIFY_RESULT', round)?.payload.status !== 'REPAIR_REQUIRED' ||
                result.candidate_digest !== candidateFor(db, handoffContext(round))) {
              throw new Error(`Repair after integration requires a REPAIR_REQUIRED result for the current candidate. Run verify ${taskId} first.`);
            }
          }), ...repairCount() });
      }
      const blockedVisualQa = task.status === 'BLOCKED' && task.reason === 'AGENT_BLOCKED' && visualQaRequired(contract, resources)
        ? validateVisualQaCaseArtifact(contract, resources, true) : undefined;
      if (blockedVisualQa?.reasons.length === 0) {
        return print(await startRepair('visual QA cases were supplied after an agent blocker', task.current_round, completeRoster(withUncoveredQa(['tester'])),
          'Visual QA cases are now available. Re-run preflight, capture runtime implementation screenshots, and complete every required comparison.',
          () => assertNoAgentLocks(db, taskId)));
      }
      if (task.current_round !== round || !['REVIEWING', 'REPAIRING'].includes(task.status)) throw new Error('Review the current round before repair.');
      assertNoAgentLocks(db, taskId);
      const candidate = policyVersion(db, taskId) >= 2 ? currentCandidate(db, handoffContext(round)) : undefined;
      const failedChecks = candidate ? describeFailedChecks(resources, checkStates(db, handoffContext(round), candidate)) : '';
      const drifted = !!candidate && qaGaps(db, taskId, resources, candidate).some(gap => gap.reason === 'CANDIDATE_CHANGED');
      // A failing command or a changed candidate already justifies new work, even when every report passed.
      const reports = collectReports(db, taskId, round, resources, stagedRound(round) && !failedChecks && !drifted ? () => {
        assertNoAgentLocks(db, taskId);
        assertHandoffCollect(db, handoffContext(round));
      } : undefined);
      const verdict = calculateVerdict(reports);
      if (verdict.status !== 'FAIL' && !failedChecks && !drifted) throw new Error('Repair requires a failed review; blocked work needs its inputs resolved.');
      const affected = reports.filter(report => verdict.affected_agents.includes(report.agent_id)).map(report => report.role);
      const roster = completeRoster(affected.includes('planner') ? ['planner'] : ['implementer']);
      const detail = [instruction, failedChecks, drifted ? 'The checkout changed after QA. Review those changes and finish or revert them.' : ''].filter(Boolean).join(' ');
      if (task.status === 'REPAIRING') return print({ ...await prepare(round + 1, roster, detail), ...repairCount() });
      return print({ ...await startRepair(failedChecks ? 'failed validation commands require repair' : drifted ? 'candidate changed after QA' : 'failed reports require repair',
        round, roster, detail, () => assertNoAgentLocks(db, taskId)), ...repairCount() });
    }
    if (command === 'retry-blocked') {
      if (task.status !== 'BLOCKED' || task.reason !== 'AGENT_BLOCKED') {
        throw new Error('retry-blocked requires task status BLOCKED with reason AGENT_BLOCKED.');
      }
      const blocked = db.prepare("SELECT role FROM agent_runs WHERE round_id=? AND status='BLOCKED' ORDER BY agent_id")
        .all(`${taskId}-round-${task.current_round}`) as Array<{ role: AgentRole }>;
      assertNoAgentLocks(db, taskId);
      contractFor(db, resources, taskId);
      const visualQa = visualQaGate(stateRoot, taskId, resources, task.current_round);
      if (!blocked.length && visualQa.status === 'PASS') throw new Error('No BLOCKED agent runs found for the current round.');
      const nextRound = task.current_round + 1;
      const affected = new Set(blocked.map(run => run.role));
      if (visualQa.required) affected.add('tester');
      if (visualQa.required && !visualQa.cases.length) {
        affected.add('planner');
      }
      const restartHandoff = !stagedRound(task.current_round) && (affected.has('implementer') || affected.has('planner'));
      if (restartHandoff && !isStagedWorkflow(db, taskId, nextRound)) enableStagedWorkflow(db, taskId, nextRound);
      const instruction = restartHandoff
        ? `Use the approved contract and round ${task.current_round} reports. Record a fresh plan, complete the blocked implementation and verify the resulting candidate.`
        : `Read the round ${task.current_round} reports and complete the previously blocked work for your role.`;
      const roster = completeRoster(restartHandoff ? roles : withUncoveredQa([...affected]));
      const batch = await startRepair('retrying blocked agents after controller recovery', task.current_round, roster, instruction, () => assertNoAgentLocks(db, taskId));
      const cli = controllerCommand(stateRoot);
      return print({
        ...batch,
        storage_check: `${cli} storage-check ${taskId}`,
        ...(batch.stage ? {
          record_sessions: `${cli} record-sessions ${taskId} --round ${nextRound}`,
          handoff_check: `${cli} handoff-check ${taskId} --round ${nextRound} --adapter ${adapterName}`,
          launch_instructions: 'Start only launchable slots. Record each native session ID as soon as it starts. After the report and lock release, run handoff_check. During QA, wait for the Tester to release its Unity lock before starting the Reviewer.',
        } : {}),
      });
    }
    if (command === 'integrate') {
      if (task.status === 'REVIEWING') {
        assertNoAgentLocks(db, taskId);
        assertRoundFinalized(task.current_round);
        const check = stagedRound(task.current_round) ? () => {
          assertNoAgentLocks(db, taskId);
          try { assertHandoffCollect(db, handoffContext(task.current_round)); }
          catch (error) { throw new Error(`${String(error)} Restore the reviewed checkout and evidence, or run repair to review the current content.`); }
        } : undefined;
        if (!calculateVerdict(collectReports(db, taskId, task.current_round, resources, check)).pass) throw new Error('Integration requires a passing batch.');
        if (policyVersion(db, taskId) >= 2) {
          const context = handoffContext(task.current_round);
          const candidate = currentCandidate(db, context);
          assertQaCoverage(db, context, candidate);
          const states = checkStates(db, context, candidate);
          const names = (status: string) => states.filter(item => item.status === status).map(item => item.name).join(', ');
          if (names('FAIL')) throw new Error(`CHECK_FAILED: ${names('FAIL')}. Run repair ${taskId} --round ${task.current_round}.`);
          if (names('MISSING')) throw new Error(`CHECKS_REQUIRED: ${names('MISSING')} has no passing receipt for the current candidate. Run run-checks ${taskId}.`);
        }
        const visualQa = visualQaGate(stateRoot, taskId, resources, task.current_round);
        if (visualQa.status !== 'PASS') throw new Error(`Visual QA gate ${visualQa.status}: ${JSON.stringify(visualQa)}`);
        transitionTask(db, taskId, 'INTEGRATING', 'passing batch ready for integration', 'controller');
      } else if (task.status !== 'INTEGRATING') {
        if (['VERIFYING', 'DONE', 'FAILED'].includes(task.status)) return print(task);
        throw new Error('Integration requires a passing review.');
      }
      const existing = db.prepare("SELECT id FROM agent_runs WHERE round_id=? AND role='integrator'").get(`${taskId}-round-${task.current_round}`);
      if (existing) return print(await prepare(task.current_round, ['integrator']));
      const context = handoffContext(task.current_round);
      const receipts = policyVersion(db, taskId) >= 2 ? checkStates(db, context, currentCandidate(db, context)) : undefined;
      const commit = bindingChecklist(context).required
        ? 'Do not commit: the approved binding evidence is pinned to the current HEAD.'
        : 'You may commit the reviewed content, without changing it.';
      const commandProof = receipts
        ? `The Controller already ran the validation commands. Read these passing receipts instead of running them again: ${receipts.map(item => `${item.name}: ${item.receipt?.log_path}`).join(', ') || 'none required'}.`
        : 'Run contract validation commands exactly as listed, within their timeouts, and save exit codes, durations and logs. For a mapped runtime candidate, the Controller reuses its registered runtime-binding-capture evidence on the same checkout.';
      return print(await prepare(task.current_round + 1, ['integrator'],
        `Verify the reviewed candidate on the shared checkout under your write lock. Do not edit files in the approved target paths; report FAIL when a change is needed. ${commit} Do not merge or switch branches. ${commandProof} Verify every required acceptance criterion. In acceptance_results map each required criterion ID to status and evidence_path. In evidence_requirements map the exact required_evidence strings to actual paths. Put those artifacts in evidence too. Return FAIL or BLOCKED when verification does not pass. Write the report before releasing the lock.`));
    }
    if (command === 'verify') {
      const result = verifyIntegration(db, taskId, resources);
      if (['REWORK', 'CHECKS_REQUIRED', 'REPAIR_REQUIRED'].includes(result.status)) process.exitCode = 2;
      return print(result);
    }
    if (command === 'export-evidence') return print({ path: writeEvidenceManifest(db, taskId, task.current_round, resolve(resources, 'final/evidence-manifest.json'), resources) });
  } catch (error) {
    if (error instanceof ReportRework) {
      process.exitCode = 1;
      return print(error.result());
    }
    throw explainDatabaseError(error, database);
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
