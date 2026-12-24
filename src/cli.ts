import { createHash } from 'node:crypto';
import { existsSync, readFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evaluateReadiness, figmaResourceManifestSchema, taskContractSchema, taskIdSchema } from './validation/schemas.js';
import { resolveFigmaResources } from './resources/figma-resolver.js';
import { createTask, getTask, transitionTask } from './state/state-machine.js';
import { openDatabase } from './state/database.js';
import { dispatch, recordKeplerSessions } from './orchestration/scheduler.js';
import { collectReports, calculateVerdict, writeEvidenceManifest } from './orchestration/verdict.js';
import { approveContract, assertNoAgentLocks, contractFor, reviewBatch, verifyIntegration } from './orchestration/finalize.js';
import { recover } from './orchestration/recovery.js';
import { makeAdapter } from './adapters/kepler.js';
import { controllerCommand, writeControllerBootstrap } from './orchestration/controller-session.js';
import type { AgentRole } from './domain/types.js';
import { currentHead, discoverWorkspace, gitRead } from './workspace/discovery.js';
import { guardTaskWorkspace, storeWorkspace } from './workspace/guard.js';
import { acquireWorkspaceLock, assertLockAvailable, getWorkspaceLock, lockModeFor, releaseWorkspaceLock } from './workspace/locks.js';
import { recordWorkspaceEvidence } from './workspace/evidence.js';
import { buildAssetIndex, indexPath, loadAssetIndex, projectIdFor, resolveAsset, recordNodeMapping, validateAssetProvenance, importAssetThroughGate } from './assets-resolver.js';
import { readFileSync as readBytes } from 'node:fs';
import { visualQaBatch, visualQaGate, visualQaPreflight, visualQaStatus, runVisualQaCompare } from './visual-qa.js';

const roles: AgentRole[] = ['planner', 'implementer', 'tester', 'reviewer'];
const commands = 'init|intake|controller|workspace-check|agent-lock|agent-unlock|validate-task|resource-resolve|dispatch|record-sessions|collect|verdict|repair|retry-blocked|integrate|verify|recover|export-evidence|status|asset-index|asset-resolve|asset-import|asset-audit|visual-qa';
const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const print = (value: unknown) => console.log(JSON.stringify(value));

async function main() {
  const { positionals: [command, first, second], values } = parseArgs({
    allowPositionals: true, options: {
      adapter: { type: 'string' }, ticket: { type: 'string' }, round: { type: 'string' },
      ui: { type: 'boolean' }, help: { type: 'boolean' },
      'controller-root': { type: 'string' }, project: { type: 'string' }, file: { type: 'string' }, task: { type: 'string' }, node: { type: 'string' }, 'file-key': { type: 'string' }, revision: { type: 'string' }, 'workspace-owner': { type: 'string' },
      agent: { type: 'string' }, token: { type: 'string' }, unity: { type: 'boolean' }, catalog: { type: 'string' }, 'mcp-server': { type: 'string' }, 'access-scope': { type: 'string' },
      case: { type: 'string' }, frame: { type: 'string' }, reference: { type: 'string' }, implementation: { type: 'string' }, profile: { type: 'string' }, timeout: { type: 'string' },
    },
  });
  const usage = `Usage: kepler-loop <${commands}> [args] [--adapter mock|manual|kepler]`;
  const stateRoot = resolve(values['controller-root'] ?? process.cwd());
  if (command === 'visual-qa') {
    const sub = first; const taskId = String(values.task ?? second ?? '');
    if (!taskId) throw new Error('Visual QA task ID is required (use --task TASK_ID).');
    if (sub === 'preflight') return print(visualQaPreflight(stateRoot, taskId));
    if (sub === 'status') return print(visualQaStatus(stateRoot, taskId));
    if (sub === 'batch') return print(visualQaBatch(stateRoot, taskId, Number(values.round ?? 1)));
    if (sub === 'compare') {
      const caseId = String(values.case ?? values.frame ?? ''); if (!caseId) throw new Error('Provide --case CASE_ID.');
      return print(runVisualQaCompare(stateRoot, taskId, caseId, { reference: values.reference as string | undefined, implementation: values.implementation as string | undefined, round: Number(values.round ?? 1), timeoutMs: Number(values.timeout ?? 300000) }));
    }
    throw new Error('Usage: kepler-loop visual-qa preflight|compare|batch|status --task TASK_ID');
  }
  if (command === 'asset-index') {
    const sub = first;
    if (sub === 'build') {
      const projectRoot = resolve(values.project ?? process.cwd());
      const projectId = values.project && !String(values.project).includes('/') ? String(values.project) : projectIdFor(projectRoot);
      const idx = buildAssetIndex(projectRoot, projectId, stateRoot);
      return console.log(JSON.stringify({ project_id: projectId, path: indexPath(stateRoot, projectId), assets: idx.assets.length }));
    }
    if (sub === 'status') {
      const projectRoot = resolve(values.project ?? process.cwd());
      const projectId = values.project && !String(values.project).includes('/') ? String(values.project) : projectIdFor(projectRoot);
      const path = indexPath(stateRoot, projectId);
      if (!existsSync(path)) throw new Error(`Asset index not found: ${path}`);
      const idx = loadAssetIndex(path); return console.log(JSON.stringify({ project_id: idx.project_id, path, assets: idx.assets.length, generated_at: idx.generated_at }));
    }
    throw new Error('Usage: kepler-loop asset-index build|status --project PROJECT_ID|PATH');
  }
  if (command === 'asset-import') {
    const file = values.file as string | undefined; if (!file) throw new Error('Provide --file PATH.');
    const projectRoot = resolve(values.project ?? process.cwd()); const projectId = values.project && !String(values.project).includes('/') ? String(values.project) : projectIdFor(projectRoot);
    const idxPath = indexPath(stateRoot, projectId); if (!existsSync(idxPath)) throw new Error(`Asset index not found: ${idxPath}. Run asset-index build first.`);
    const result = importAssetThroughGate(file, projectRoot, loadAssetIndex(idxPath), { figma_node_id: values.node as string | undefined, fileKey: values['file-key'] as string | undefined, revision: values.revision as string | undefined, registryRoot: resolve(stateRoot, 'state/projects', projectId) });
    console.log(JSON.stringify({ status: result.result.status, imported_path: result.imported_path, result: result.result })); if (result.result.status === 'AMBIGUOUS' || result.result.status === 'ERROR') process.exitCode = 2; return;
  }
  if (command === 'asset-audit') {
    const projectRoot = resolve(values.project ?? process.cwd());
    const projectId = values.project && !String(values.project).includes('/') ? String(values.project) : projectIdFor(projectRoot);
    const result = validateAssetProvenance(resolve(stateRoot, 'state/projects', projectId), projectRoot, values.task as string | undefined);
    console.log(JSON.stringify(result)); if (!result.valid) process.exitCode = 1; return;
  }
  if (command === 'asset-resolve') {
    const taskId = String(values.task ?? first ?? ''); const file = values.file as string | undefined;
    if (!file) throw new Error('Provide --file PATH.');
    const projectRoot = resolve(values.project ?? process.cwd()); const projectId = values.project && !String(values.project).includes('/') ? String(values.project) : projectIdFor(projectRoot);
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
    const requirement = JSON.parse(readFileSync(requirementPath, 'utf8')) as { design_reference: { required: boolean; figma_hints: any } };
    const catalog = values.catalog ? JSON.parse(readFileSync(resolve(String(values.catalog)), 'utf8')) : undefined;
    const result = resolveFigmaResources({ task_id: taskId, project_id: String(values.project ?? ''), mcp: { server: values['mcp-server'] as string | undefined, required: requirement.design_reference.required, access_scope: values['access-scope'] as string | undefined }, hints: requirement.design_reference.figma_hints }, catalog);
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
  const round = Number(values.round ?? second ?? 1);
  if (['dispatch', 'repair', 'record-sessions', 'collect', 'verdict', 'agent-lock', 'workspace-check'].includes(command) &&
      (!Number.isSafeInteger(round) || round < 1)) throw new Error('Round must be a positive integer.');
  const adapter = ['dispatch', 'repair', 'retry-blocked', 'integrate'].includes(command) ? makeAdapter(adapterName, resources) : undefined;
  const database = resolve(stateRoot, 'state/loop.db');
  const db = openDatabase(database);
  try {
    if (command === 'init') return print({ initialized: true, database });
    if (command === 'recover') {
      const tasks = recover(db, id);
      return print({ recovered: tasks.length, tasks });
    }
    const taskId = id!;
    if (isIntake) {
      const ticket = resolve(intake, 'raw-ticket.md');
      if (existsSync(ticket) && readFileSync(ticket, 'utf8') !== raw) throw new Error('Task ID already has a different ticket.');
      const title = raw!.split('\n').map(line => line.replace(/^#+\s*/, '').trim()).find(Boolean) ?? taskId;
      const owner = values['workspace-owner'] ?? (command === 'controller' ? 'kepler' : 'user');
      if (owner !== 'user' && owner !== 'kepler') throw new Error('Workspace owner must be kepler or user.');
      const existing = getTask(db, taskId);
      if (existing?.workspace) guardTaskWorkspace(db, taskId, sessionPath);
      const snapshot = discoverWorkspace(sessionPath, owner);
      const task = createTask(db, { id: taskId, title });
      storeWorkspace(db, taskId, snapshot);
      mkdirSync(intake, { recursive: true });
      writeFileSync(ticket, raw!);
      if (task.status === 'CREATED') transitionTask(db, taskId, 'INTAKE', 'raw ticket accepted', 'controller');
      const current = getTask(db, taskId)!;
      return print(command === 'controller' ? writeControllerBootstrap(taskId, stateRoot, resources, !!values.ui, current.workspace!) : current);
    }
    const task = getTask(db, taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (command === 'status') return print(task);
    if (command === 'agent-unlock') {
      if (!values.token) throw new Error('Provide --token from agent-lock.');
      const lock = getWorkspaceLock(db, taskId, values.token);
      if (!lock) return print({ released: false });
      let evidence: string;
      let violation: string | undefined;
      try {
        const workspace = guardTaskWorkspace(db, taskId, sessionPath);
        if (lock.mode === 'read') {
          const statusAfter = gitRead(workspace.path, 'status', '--porcelain=v1');
          const headAfter = currentHead(workspace.path);
          if (statusAfter !== lock.status_before || headAfter !== lock.head_before) {
            violation = `Read-only agent changed checkout: ${lock.agent_id}`;
            if (!['BLOCKED', 'FAILED', 'DONE', 'CANCELLED'].includes(task.status)) {
              transitionTask(db, taskId, 'BLOCKED', 'ROLE_VIOLATION', 'controller');
            }
          }
        }
        const contractPath = resolve(intake, 'task-contract.json');
        const contract = existsSync(contractPath) ? taskContractSchema.safeParse(json(contractPath)) : undefined;
        const directory = resolve(resources, 'evidence', `round-${String(lock.round).padStart(3, '0')}`);
        const integrator = db.prepare("SELECT report_path FROM agent_runs WHERE round_id=? AND agent_id=? AND role='integrator'")
          .get(`${taskId}-round-${lock.round}`, lock.agent_id);
        const report = typeof integrator?.report_path === 'string' ? integrator.report_path : undefined;
        evidence = recordWorkspaceEvidence(workspace, lock.mode, directory, lock.agent_id, contract?.data?.repository.target_paths ?? [], lock.head_before, report);
      } finally {
        releaseWorkspaceLock(db, taskId, values.token);
      }
      return print({ released: true, evidence, ...(violation ? { violation } : {}) });
    }
    const workspace = guardTaskWorkspace(db, taskId, sessionPath);
    if (command === 'workspace-check' && !values.agent) return print({ workspace });
    if (command === 'agent-lock' || command === 'workspace-check') {
      const agentId = taskIdSchema.parse(values.agent);
      const ba = agentId === 'ba';
      if (ba ? !['INTAKE', 'BA_ANALYZING', 'BLOCKED'].includes(task.status)
        : task.current_round !== round || !['DISPATCHING', 'EXECUTING', 'INTEGRATING'].includes(task.status)) {
        throw new Error('Agent is not in an active task phase.');
      }
      const run = ba ? undefined : db.prepare("SELECT role FROM agent_runs WHERE round_id=? AND agent_id=? AND status IN ('PREPARED','RUNNING')").get(`${taskId}-round-${round}`, agentId);
      const role = ba ? 'ba' : run?.role;
      if (typeof role !== 'string') throw new Error('No active run for this agent.');
      const request = { taskId, round: ba ? 0 : round, agentId, mode: lockModeFor(role, values.unity), sessionPath };
      if (command === 'workspace-check') {
        assertLockAvailable(db, workspace.path, request);
        return print({ workspace, lock: request.mode });
      }
      return print(acquireWorkspaceLock(db, request));
    }
    if (command === 'validate-task') {
      const path = resolve(intake, 'task-contract.json');
      const input = second ? json(second) : existsSync(path) ? json(path) : undefined;
      const manifest = resolve(resources, 'task-resources.json');
      const mode = existsSync(manifest) ? (json(manifest) as { mode?: string }).mode : undefined;
      let result = evaluateReadiness(input, {
        taskId, ui: mode === 'ui' || !!values.ui || !!(input as { figma?: { url?: string } } | undefined)?.figma?.url,
      });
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
      const batch = await dispatch(db, adapter!, taskId, number, roster, resources, sessionPath, controllerCommand(stateRoot), instruction);
      return print({ ...batch, adapter: adapterName, manifest: adapterName === 'manual'
        ? resolve(resources, 'manual', taskId, `round-${number}`, 'kepler-dispatch.json') : undefined });
    };
    if (command === 'dispatch') {
      contractFor(db, resources, taskId);
      return await prepare(round, roles);
    }
    if (command === 'record-sessions') {
      const currentReceipt = resolve(resources, `session-receipt-round-${round}.json`);
      const entries = json(round === 1 && !existsSync(currentReceipt) ? resolve(resources, 'session-receipt.json') : currentReceipt);
      if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
          Object.values(entries).some(id => typeof id !== 'string')) throw new Error('Expected an agent-to-session JSON object.');
      return print({ round, runs: recordKeplerSessions(db, taskId, round, entries as Record<string, string>) });
    }
    if (command === 'collect' || command === 'verdict') {
      if (['BLOCKED', 'FAILED'].includes(task.status)) return print({ task });
      const result = reviewBatch(db, taskId, round, resources);
      return print(command === 'verdict' ? { ...result.verdict, task: result.task } : {
        collected: result.reports.length, verdict: result.verdict, task: result.task,
      });
    }
    if (command === 'repair') {
      contractFor(db, resources, taskId);
      const existing = db.prepare("SELECT id FROM rounds WHERE task_id=? AND number=?").get(taskId, round + 1);
      const previous = resolve(resources, 'reports', `round-${String(round).padStart(3, '0')}`);
      const instruction = `Repair only findings from round ${round}. Read the previous reports under ${previous}. Re-check the affected acceptance criteria. Report whether the findings were resolved.`;
      if (existing && task.current_round === round + 1 && ['REPAIRING', 'DISPATCHING', 'EXECUTING'].includes(task.status)) {
        return await prepare(round + 1, [], instruction);
      }
      if (task.current_round !== round || !['REVIEWING', 'REPAIRING'].includes(task.status)) throw new Error('Review the current round before repair.');
      assertNoAgentLocks(db, taskId);
      const reports = collectReports(db, taskId, round, resources);
      const verdict = calculateVerdict(reports);
      if (verdict.status !== 'FAIL') throw new Error('Repair requires a failed review; blocked work needs its inputs resolved.');
      const failed = reports.filter(report => verdict.affected_agents.includes(report.agent_id));
      const affected = new Set(failed.map(report => report.role));
      if (failed.some(report => report.role === 'tester' || report.role === 'reviewer')) affected.add('implementer');
      if (task.status === 'REVIEWING') transitionTask(db, taskId, 'REPAIRING', 'failed reports require repair', 'controller');
      return await prepare(round + 1, [...affected], instruction);
    }
    if (command === 'retry-blocked') {
      if (task.status !== 'BLOCKED' || task.reason !== 'AGENT_BLOCKED') {
        throw new Error('retry-blocked requires task status BLOCKED with reason AGENT_BLOCKED.');
      }
      const blocked = db.prepare("SELECT role FROM agent_runs WHERE round_id=? AND status='BLOCKED' ORDER BY agent_id")
        .all(`${taskId}-round-${task.current_round}`) as Array<{ role: AgentRole }>;
      if (!blocked.length) throw new Error('No BLOCKED agent runs found for the current round.');
      transitionTask(db, taskId, 'REPAIRING', 'retrying blocked agents after controller recovery', 'controller');
      const affected = [...new Set(blocked.map(run => run.role))];
      const instruction = `Retry only the previously blocked ${affected.join(', ')} checks from round ${task.current_round}. Controller storage is writable now. Read existing reports and complete missing validation/evidence. Do not redo implementation unless required by a concrete finding.`;
      return await prepare(task.current_round + 1, affected, instruction);
    }
    if (command === 'integrate') {
      if (task.status === 'REVIEWING') {
        assertNoAgentLocks(db, taskId);
        if (!calculateVerdict(collectReports(db, taskId, task.current_round, resources)).pass) throw new Error('Integration requires a passing batch.');
        contractFor(db, resources, taskId);
        transitionTask(db, taskId, 'INTEGRATING', 'passing batch ready for integration', 'controller');
      } else if (task.status !== 'INTEGRATING') {
        if (['VERIFYING', 'DONE', 'FAILED'].includes(task.status)) return print(task);
        throw new Error('Integration requires a passing review.');
      }
      const existing = db.prepare("SELECT id FROM agent_runs WHERE round_id=? AND role='integrator'").get(`${taskId}-round-${task.current_round}`);
      return await prepare(existing ? task.current_round : task.current_round + 1, ['integrator'],
        'Finalize the candidate on the shared checkout under your write lock. Do not merge or switch branches. Run every contract validation command exactly as listed, within its timeout, and save its exit code, duration and log. Verify every required acceptance criterion. In acceptance_results map each required criterion ID to status and evidence_path. In evidence_requirements map the exact required_evidence strings to actual paths. Put those artifacts in evidence too. Return FAIL or BLOCKED when verification does not pass. Write the report before releasing the lock.');
    }
    if (command === 'verify') {
      return print(verifyIntegration(db, taskId, resources));
    }
    if (command === 'export-evidence') return print({ path: writeEvidenceManifest(db, taskId, task.current_round, resolve(resources, 'final/evidence-manifest.json'), resources) });
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
