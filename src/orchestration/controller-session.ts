import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

export function installReportProtocol(resources: string) {
  const directory = resolve(resources, 'workflow');
  mkdirSync(directory, { recursive: true });
  for (const name of ['agent-report', 'implementation-plan', 'lease-ready', 'lease-granted', 'lease-done']) {
    const target = name.startsWith('lease-') ? name + '.json' : name + '.schema.json';
    copyFileSync(resolve(packageRoot, 'schemas', name + '.json'), resolve(directory, target));
  }
  writeFileSync(resolve(directory, 'report-protocol-v1'), '1\n', { flag: 'wx' });
}

export function writeControllerBootstrap(taskId: string, root: string, resources: string, ui: boolean, workspace: Workspace, staged = false) {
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
  const prompt = resolve(resources, 'controller.md');
  const manifest = resolve(resources, 'task-resources.json');
  const dispatch = resolve(resources, 'manual', taskId, 'round-1', staged ? 'kepler-dispatch-plan.json' : 'kepler-dispatch.json');
  const receipt = resolve(resources, 'session-receipt-round-<round>.json');
  const cli = controllerCommand(root);

  copyFileSync(resolve(packageRoot, staged ? 'workflows/ui-figma-staged.yaml' : 'workflows/ui-figma.yaml'), workflowPath);
  copyFileSync(resolve(packageRoot, 'schemas/agent-report.json'), schema);
  if (staged || protocol) copyFileSync(resolve(packageRoot, 'schemas/implementation-plan.json'), planSchema);
  writeFileSync(manifest, JSON.stringify({
    task_id: taskId, status: 'awaiting_kepler_start', mode: ui ? 'ui' : 'general', ...(staged ? { workflow_version: 2 } : {}),
    workspace, ...(protocol ? { report_protocol_version: 1 } : {}),
    attach: [ticket, workflowPath, schema, ...leaseSchemas, ...(staged || protocol ? [planSchema] : []), clarification, requirement, figmaManifest, contract], controller_prompt: prompt,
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
  const launchOrder = staged
    ? 'For execution and repair, launch only actions listed under launchable in the CLI response and authorized by workspace-check. Treat actions already assigned a native session ID as existing sessions. In QA, let Tester finish and release its lease before Reviewer starts. Use the current QA manifest for both. Never start a later stage from a previously read manifest.'
    : 'Finish the planner before the implementer. Start validation and review only after the writer releases its lock.';
  const handoff = staged
    ? ` For execution and repair, record each newly started slot immediately; the receipt may contain only the newly started slots, and you may submit it repeatedly. After the Planner or Implementer report and lock release, run \`${cli} handoff-check ${taskId} --round <round> --adapter manual\`. On WAITING, wait for the relevant report or lock release. On READY/PLAN, reconcile or launch the Planner. On READY/IMPLEMENT, launch the Implementer from the returned manifest and repeat this check after its handoff. On READY/QA, launch the QA slots in the returned manifest and proceed to collection after their reports and lock releases. If dispatch already opened only QA slots, wait for their reports and lock releases before collecting. On READY/COLLECT, proceed to collection. On REWORK or BLOCKED, surface the named issue and keep later slots closed. When it is resolved, continue the same slot using its existing native session; resume or restart that session only through a supported operation. If it cannot continue, ask for help. The agent must submit a higher report revision after rework. Integrator does not use staged handoff checks.`
    : '';
  const intakeSteps = staged ? `2. Start one dedicated BA session in the attached checkout. BA owns ${clarification}, ${requirement} and the requirement portion of ${contract}. BA must close scope from the ticket, images and links. For an existing popup merge, preserve current behavior and data sources by default. Ask only questions whose answers can change scope or acceptance criteria. If clarification is needed, write concrete questions to ${clarification}, wait for user answers, record each answer with source \"user\", then update the log before returning READY. Never return NEEDS_CLARIFICATION with an empty questions array. A READY requirement contract does not require resolved Figma links yet.
3. If the requirement marks design_reference.required=true, start Resource Resolver to fill ${figmaManifest} using approved Figma access. Ticket 213's link and images are enough to begin lookup. List every required implementation asset in design_reference.assets with its node, state and field path. Resolve each to a separate approved source in manifest.assets and put QA frames in references. If multiple frames match, record candidates and ask the user to choose. If access is missing, name the resource and permission needed. Stop on BLOCKED or AMBIGUOUS. Have BA finish ${contract} using only the resolved design references, the workspace and agreed requirements, then release its lock. Run \`${cli} validate-task ${taskId} --ui\`. Stop unless the final contract passes READY.` : `2. Start one dedicated BA session in the attached checkout. Give it only the ticket, images, links, contract schema and this task's workspace metadata. BA must close scope from the ticket, images and links. For an existing popup merge, preserve current behavior and data sources by default. Ask only questions whose answers can change scope or acceptance criteria. If clarification is needed, write concrete questions to ${clarification}, wait for user answers, record each answer with source \"user\", then update the log before returning READY. Never return NEEDS_CLARIFICATION with an empty questions array. The BA session owns ${clarification}, ${requirement}, and the requirement portion of ${contract}; it must never invent Figma URLs or node IDs and must release its BA lock after the requirement is ready.
3. If the requirement contract says design_reference.required=true, start one Resource Resolver session after BA READY. It owns ${figmaManifest}, uses only the approved Figma MCP scope, records candidates, match methods, node IDs and revision, and returns BLOCKED or AMBIGUOUS when deterministic resolution fails. List every required implementation asset in design_reference.assets with its node, state and field path. Resolve each to a separate approved source in manifest.assets and put QA frames in references. If multiple frames match, surface candidates for user selection. It must not edit requirements or Unity code.
4. After Resource Resolver finishes, have BA complete ${contract} from the verified manifest, workspace and agreed requirements. Then run \`${cli} validate-task ${taskId}\`. When design_reference.required=true, do not run validation before the manifest is RESOLVED. Stop unless the final contract passes READY.`;
  writeFileSync(prompt, `# Unity kepler loop Controller: ${taskId}

Use the current Kepler Task checkout: ${workspace.path} on ${workspace.branch}.
This Controller session is long-lived across all rounds. Do not start or fork another Controller session when a round changes or the process restarts; resume this session and use step 9. Never create, switch, delete or relocate branches or worktrees. Run CLI commands from the actual session working directory. Do not cd to another checkout to satisfy a guard.

1. Inspect the active Task and available Kepler workspace tools, including task_get, task_file_attach, session_list, session_start, session_send and inbox_read. Controller orchestrates sessions and leases. Do not modify project files, open Unity, run tests or perform work assigned to an execution role.
${intakeSteps}
5. Start the execution round with \`${cli} dispatch ${taskId} --round 1 --adapter manual\`. The round manifest is ${dispatch}. Preparation does not start sessions.
6. For every execution, repair or integration batch, use the manifest returned by the command. Before each launch run \`${cli} workspace-check ${taskId} --round <round> --agent <agent-id>\`. Start native sessions only in the exact workspace. Never reuse a session from a previous round. Use only the manifest title and prompt as input. Pass repairs only through the task contract, checkout, and relevant report or evidence files. Before calling session_start, reconcile by task, round and action to avoid a duplicate, including a native session started before its ID was recorded. ${launchOrder} Actions with lock_owner=agent acquire and release their own locks.
7. Record each launched action's real native ID in ${receipt}, replacing <round> with the number from the manifest. Run \`${cli} record-sessions ${taskId} --round <round>\`. While waiting on the native inbox, check expected report files and lock release. If a session has ended without its report or lock release, report the missing artifact or active lock. Do not invent IDs, reports, test results or evidence.${handoff}
   ${controllerLeaseInstructions(cli, taskId, protocol)}
8. For an execution or repair round run \`${cli} collect ${taskId} --round <round>\`. If PASS, run \`${cli} integrate ${taskId} --adapter manual\` and start the single Integrator from its manifest as in steps 5–7. For FAIL with task still REVIEWING, run \`${cli} repair ${taskId} --round <round> --adapter manual\`, start only the returned repair slots, and repeat collection. Stop and surface the exact reason for BLOCKED or FAILED.
9. When the Integrator has completed and released its lock run \`${cli} verify ${taskId}\`. Report the actual final status and links to the integration report and evidence manifest. Do not announce DONE unless the CLI returns DONE.
10. On restart, first run \`${cli} recover ${taskId}\` and use persisted phase, slots and session IDs.${staged ? ' In a staged execution or repair round, use the saved handoff stage to reconcile native sessions and repeat handoff-check when needed.' : ''} Resume a stopped session only via a supported Kepler operation on that same session. If the operation is unavailable or state is ambiguous, ask for help; do not start a duplicate or clear a lease. For an already collected REVIEWING round repeat collection to read the verdict. For INTEGRATING reconcile its manifest and run verify once the Integrator report and lock release are present.
`);
  return { task_id: taskId, status: 'awaiting_kepler_start', workspace, controller_prompt: prompt, task_resources: manifest };
}
