import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { reportProtocolEnabled } from './report-protocol.js';
import type { Workspace } from '../workspace/discovery.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

export function controllerCommand(stateRoot: string) {
  const configured = process.env.KEPLER_LOOP_CLI?.trim();
  const bundled = resolve(packageRoot, 'dist/index.js');
  const configuredBundle = configured?.match(/(?:node\s+)?['"]?([^'"\s]+\/dist\/index\.js)['"]?/i)?.[1];
  const usableConfigured = configured && (!configuredBundle || existsSync(configuredBundle));
  const command = usableConfigured ? configured : (existsSync(bundled) ? `node ${quote(bundled)}` : `npm --prefix ${quote(packageRoot)} run dev --`);
  return `${command} --controller-root ${quote(stateRoot)}`;
}

export function controllerLeaseInstructions(cli: string, taskId: string, protocol = false) {
  if (protocol) return `Read lease messages with inbox_read. Match each native sender to the recorded session for the task, round and agent. On LEASE_READY, run \`${cli} controller-lock ${taskId} --round <round> --agent <agent-id> --session <native-sender-id> --checkout <reported-checkout> --branch <reported-branch> --request <request-uuid> --message <complete-LEASE_READY-JSON>\`. Shell-quote every value. Add --unity when needs_unity is true. On LOCK_BUSY, wait and retry. Send the returned LEASE_GRANTED message to the same session. On recovery reconcile prior prompts before resending. On LEASE_DONE, run \`${cli} controller-unlock ${taskId} --round <round> --agent <agent-id> --session <native-sender-id> --token <reported-token> --message <complete-LEASE_DONE-JSON>\`. On FIX_REPORT_IN_CURRENT_SESSION send the diagnostic to that same session and keep later slots closed. Ask it to fix, finalize and resend using its current token while the lock is held. After a prior release, request a fresh LEASE_READY from that session. Use a higher report revision when resubmitting changed finalized evidence. Advance the handoff or collect after successful release.`;
  return `For actions with lock_owner=controller, use inbox_read and match the native sender ID to the recorded session for the task, round and slot. On LEASE_READY, run \`${cli} controller-lock ${taskId} --round <round> --agent <agent-id> --session <native-sender-id> --checkout <reported-checkout> --branch <reported-branch> --request <request-uuid>\`, with shell-quoted values. Add --unity when the session requests Unity. On LOCK_BUSY keep the slot waiting and retry after the conflicting lock is released. On success use session_send to prompt that same session with the LEASE_GRANTED JSON. On recovery reconcile its prior prompts before resending a grant. On LEASE_DONE from the recorded sender, after it confirms work and Unity use have stopped, run \`${cli} controller-unlock ${taskId} --round <round> --agent <agent-id> --session <native-sender-id> --token <reported-token>\`. Then advance the handoff or collect. A report file or an idle session alone does not authorize release. For rework, send the existing session a new prompt to report LEASE_READY again.`;
}

/** Hide controller storage from the checkout that contains it, unless that would disturb a running task's fingerprint. */
export function ignoreControllerStorage(db: DatabaseSync, stateRoot: string) {
  const files = ['state', 'resources/tasks'].map(folder => resolve(stateRoot, folder, '.gitignore')).filter(file => !existsSync(file));
  if (!files.length) return;
  const root = realpathSync(stateRoot);
  const active = db.prepare(`SELECT t.id, w.path FROM tasks t JOIN task_workspaces w ON w.task_id=t.id
    WHERE t.status NOT IN ('DONE','FAILED','CANCELLED') ORDER BY t.id`).all().filter(row => {
    const path = relative(String(row.path), root);
    return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
  }).map(row => String(row.id));
  if (active.length) return {
    storage_warning: 'Controller storage is not ignored by Git because unfinished tasks use the checkout that contains it. Finish or cancel them, then create a new task.',
    active_tasks: active,
  };
  for (const file of files) {
    mkdirSync(resolve(file, '..'), { recursive: true });
    writeFileSync(file, '*\n', { flag: 'wx' });
  }
}

export function installReportProtocol(resources: string) {
  const directory = resolve(resources, 'workflow');
  mkdirSync(directory, { recursive: true });
  for (const name of ['agent-report', 'implementation-plan', 'binding-map', 'lease-ready', 'lease-granted', 'lease-done']) {
    const target = name.startsWith('lease-') ? name + '.json' : name + '.schema.json';
    copyFileSync(resolve(packageRoot, 'schemas', name + '.json'), resolve(directory, target));
  }
  writeFileSync(resolve(directory, 'report-protocol-v1'), '1\n', { flag: 'wx' });
}

function orchestrationSteps(taskId: string, root: string, resources: string, staged: boolean, protocol: boolean, step: number) {
  const cli = controllerCommand(root);
  const command = (name: string, args = '') => `\`${cli} ${name} ${taskId}${args}\``;
  return `${step}. Ask the CLI for the next step with ${command('next')}. It only reads state. Do exactly the one action it returns, then ask again, until action is NONE. This task uses the ${staged ? 'staged' : 'legacy'} workflow recorded by the CLI. The returned command is an argument list: append it to \`${cli}\` and quote each argument for the current shell. When a command fails, report its error and fix the cause before asking again.
   - RUN: run the command, for example dispatch, handoff-check, collect, run-checks, integrate, verify or repair. Exit code 2 means the result needs another step, which next returns.
   - START_SESSION: for each slot run ${command('workspace-check', ' --round <round> --agent <agent-id>')}. Use session_list to match the task, round, title and exact checkout. If a native session already matches, use its ID. If none exists, call session_start in that checkout with the title and the text of prompt_path. If the match is ambiguous, stop with the conflicting details and leave leases intact. As soon as Kepler returns the native ID, write the slot-to-ID mapping to receipt_path, run the command and confirm the ID in runs before handling its lease messages. The receipt can contain just that slot or be cumulative. For agent-owned locks, have the agent retry after registration if it sees HANDOFF_WAITING.
   - RESUME_SESSION: send the reason to the listed session. Ask it to correct its report or work under a fresh lease and release again. If an Implementer reported FAIL and cannot continue in that session, run ${command('repair', ' --round <round>')}.
   - WAIT: handle incoming lease messages and wait for the listed session. A report file or an idle session alone does not authorize a release.
   - ASK_USER: tell the user the reason. Run the returned command only after they confirm that the cause is resolved.
   - RUN_INTAKE: finish the intake steps above, then run the command.
${step + 1}. ${controllerLeaseInstructions(cli, taskId, protocol)}
${step + 2}. When action is NONE, report the actual status and link the final report and evidence manifest. When a repair result contains a warning, tell the user before starting more sessions. If the user abandons the task, run ${command('cancel', ' --reason <text>')}.
${step + 3}. On restart run ${command('recover')}. Reconcile the saved round, roster, native IDs and leases with Kepler before asking for the next step. For a matching session started before its receipt was saved, record its existing ID. If a report was written without a verified release, resume the same session for a fresh lease and release when supported. With ambiguous identity or unavailable resume, report the blocker and leave the lease and roster intact. Never start a second session for a slot that already has one.`;
}

export function refreshControllerOrchestration(taskId: string, root: string, resources: string, staged: boolean) {
  const prompt = resolve(resources, 'controller.md');
  const workflow = resolve(resources, 'workflow');
  for (const name of ['agent-report', 'implementation-plan', 'binding-map']) {
    copyFileSync(resolve(packageRoot, 'schemas', name + '.json'), resolve(workflow, name + '.schema.json'));
  }
  const existing = readFileSync(prompt, 'utf8');
  // Older prompts list the commands themselves instead of calling next.
  const section = /^([0-9]+)\. (?:Start the (?:first )?execution round with|Ask the CLI for the next step).*\r?\n[\s\S]*?^[0-9]+\. On restart.*$/m;
  const match = section.exec(existing);
  if (!match) throw new Error(`Cannot locate the orchestration steps in ${prompt}.`);
  const steps = orchestrationSteps(taskId, root, resources, staged, reportProtocolEnabled(resources), Number(match[1]));
  const start = match.index;
  const updated = existing.slice(0, start) + steps.replaceAll('\n', existing.includes('\r\n') ? '\r\n' : '\n') +
    existing.slice(start + match[0].length);
  if (updated !== existing) {
    const temp = `${prompt}.${randomUUID()}.tmp`;
    writeFileSync(temp, updated);
    renameSync(temp, prompt);
  }
  return { task_id: taskId, controller_prompt: prompt, workflow: staged ? 'staged' : 'legacy', updated: updated !== existing };
}

export function writeControllerBootstrap(taskId: string, root: string, resources: string, ui: boolean, workspace: Workspace, staged = false, workflowVersion?: number) {
  const workflow = resolve(resources, 'workflow');
  const protocol = reportProtocolEnabled(resources);
  mkdirSync(workflow, { recursive: true });
  const leaseSchemas = protocol ? ['lease-ready', 'lease-granted', 'lease-done'].map(name => resolve(workflow, name + '.json')) : [];
  const ticket = resolve(resources, 'intake/raw-ticket.md');
  const contract = resolve(resources, 'intake/task-contract.json');
  const clarification = resolve(resources, 'intake/clarification-log.json');
  const requirement = resolve(resources, 'intake/requirement-contract.json');
  const figmaManifest = resolve(resources, 'intake/figma-resource-manifest.json');
  const workflowPath = resolve(workflow, 'workflow.yaml');
  const schema = resolve(workflow, 'agent-report.schema.json');
  const planSchema = resolve(workflow, 'implementation-plan.schema.json');
  const bindingSchema = resolve(workflow, 'binding-map.schema.json');
  const prompt = resolve(resources, 'controller.md');
  const manifest = resolve(resources, 'task-resources.json');
  const cli = controllerCommand(root);
  const workflowGate = workflowVersion !== undefined && workflowVersion >= 3
    ? `\n5. Create design-survey.json, export-request.json and ugui-spec.json under ${resolve(resources, 'intake')}. Run \`${cli} ugui-validate ${taskId}\`. Do not dispatch until both ugui-validate and validate-task return READY.`
    : '';

  copyFileSync(resolve(packageRoot, staged ? 'workflows/ui-figma-staged.yaml' : 'workflows/ui-figma.yaml'), workflowPath);
  copyFileSync(resolve(packageRoot, 'schemas/agent-report.json'), schema);
  if (staged || protocol) {
    copyFileSync(resolve(packageRoot, 'schemas/implementation-plan.json'), planSchema);
    copyFileSync(resolve(packageRoot, 'schemas/binding-map.json'), bindingSchema);
  }
  writeFileSync(manifest, JSON.stringify({
    task_id: taskId, status: 'awaiting_kepler_start', mode: ui ? 'ui' : 'general', ...(staged ? { workflow_version: workflowVersion ?? 2 } : {}),
    workspace, ...(protocol ? { report_protocol_version: 1 } : {}),
    attach: [ticket, workflowPath, schema, ...leaseSchemas, ...(staged || protocol ? [planSchema, bindingSchema] : []), clarification, requirement, figmaManifest, contract], controller_prompt: prompt,
  }, null, 2));
  writeFileSync(clarification, JSON.stringify({ task_id: taskId, status: 'NEEDS_CLARIFICATION', questions: [] }, null, 2));
  writeFileSync(requirement, JSON.stringify({
    task_id: taskId, title: '', objective: '', priority: 'medium', deadline: null, scope: [], out_of_scope: [],
    acceptance_criteria: [], validation_commands: [], required_evidence: [],
    design_reference: { required: ui, figma_hints: { file_url: null, file_name: null, frame_names: [], node_names: [], descriptions: [], reference_images: [] } },
    readiness: 'NEEDS_CLARIFICATION',
  }, null, 2));
  writeFileSync(contract, JSON.stringify({ task_id: taskId, status: 'PENDING' }, null, 2));
  writeFileSync(figmaManifest, JSON.stringify({ schema_version: 2, references: [], assets: [], task_id: taskId, status: ui ? 'PENDING' : 'NOT_REQUIRED', mcp_server: null, figma_files: [], frames: [], nodes: [], resources: [], candidates: [] }, null, 2));
  const intakeSteps = staged ? `2. Start one dedicated BA session in the attached checkout. BA owns ${clarification}, ${requirement} and the requirement portion of ${contract}. BA must close scope from the ticket, images and links. When changing existing UI, preserve its current behavior and data sources by default. Ask only questions whose answers can change scope or acceptance criteria. If clarification is needed, write concrete questions to ${clarification}, wait for user answers, record each answer with source \"user\", then update the log before returning READY. Never return NEEDS_CLARIFICATION with an empty questions array. A READY requirement contract does not require resolved Figma links yet.
3. If the requirement marks design_reference.required=true, start Resource Resolver to fill ${figmaManifest} using approved Figma access. The ticket's links and images are enough to begin lookup. List every required implementation asset in design_reference.assets with its node, state and field path. Persist stable usage_id values and identify each repeated occurrence separately. Resolve each to a separate approved source in manifest.assets and put QA frames in references. If multiple frames match, record candidates and ask the user to choose. If access is missing, name the resource and permission needed. Stop on BLOCKED or AMBIGUOUS. Have BA finish ${contract} using only the resolved design references, the workspace and agreed requirements, then release its lock. Run \`${cli} validate-task ${taskId} --ui\`. Stop unless the final contract passes READY.` : `2. Start one dedicated BA session in the attached checkout. Give it only the ticket, images, links, contract schema and this task's workspace metadata. BA must close scope from the ticket, images and links. When changing existing UI, preserve its current behavior and data sources by default. Ask only questions whose answers can change scope or acceptance criteria. If clarification is needed, write concrete questions to ${clarification}, wait for user answers, record each answer with source \"user\", then update the log before returning READY. Never return NEEDS_CLARIFICATION with an empty questions array. The BA session owns ${clarification}, ${requirement}, and the requirement portion of ${contract}; it must never invent Figma URLs or node IDs and must release its BA lock after the requirement is ready.
3. If the requirement contract says design_reference.required=true, start one Resource Resolver session after BA READY. It owns ${figmaManifest}, uses only the approved Figma MCP scope, records candidates, match methods, node IDs and revision, and returns BLOCKED or AMBIGUOUS when deterministic resolution fails. List every required implementation asset in design_reference.assets with its node, state and field path. Persist stable usage_id values and identify each repeated occurrence separately. Resolve each to a separate approved source in manifest.assets and put QA frames in references. If multiple frames match, surface candidates for user selection. It must not edit requirements or Unity code.
4. After Resource Resolver finishes, have BA complete ${contract} from the verified manifest, workspace and agreed requirements. Then run \`${cli} validate-task ${taskId}\`. When design_reference.required=true, do not run validation before the manifest is RESOLVED. Stop unless the final contract passes READY.`;
  writeFileSync(prompt, `# Unity kepler loop Controller: ${taskId}

Use the current Kepler Task checkout: ${workspace.path} on ${workspace.branch}.
This Controller session is long-lived across all rounds. Do not start or fork another Controller session when a round changes or the process restarts; resume this session and use the recovery step below. Never create, switch, delete or relocate branches or worktrees. Run CLI commands from the actual session working directory. Do not cd to another checkout to satisfy a guard.

1. Inspect the active Task and available Kepler workspace tools, including task_get, task_file_attach, session_list, session_start, session_send and inbox_read. Controller orchestrates sessions and leases. Do not modify project files, open Unity, run tests or perform work assigned to an execution role.
${intakeSteps}${workflowGate}
${orchestrationSteps(taskId, root, resources, staged, protocol, 5)}
`);
  return { task_id: taskId, status: 'awaiting_kepler_start', workspace, controller_prompt: prompt, task_resources: manifest };
}
