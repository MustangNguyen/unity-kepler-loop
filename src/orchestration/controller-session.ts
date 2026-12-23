import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Workspace } from '../workspace/discovery.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

export function controllerCommand(stateRoot: string) {
  return `node ${quote(resolve(packageRoot, 'dist/index.js'))} --controller-root ${quote(stateRoot)}`;
}

export function writeControllerBootstrap(taskId: string, root: string, resources: string, ui: boolean, workspace: Workspace) {
  const workflow = resolve(resources, 'workflow');
  mkdirSync(workflow, { recursive: true });
  const ticket = resolve(resources, 'intake/raw-ticket.md');
  const contract = resolve(resources, 'intake/task-contract.json');
  const clarification = resolve(resources, 'intake/clarification-log.json');
  const requirement = resolve(resources, 'intake/requirement-contract.json');
  const figmaManifest = resolve(resources, 'intake/figma-resource-manifest.json');
  const workflowPath = resolve(workflow, 'workflow.yaml');
  const schema = resolve(workflow, 'agent-report.schema.json');
  const prompt = resolve(resources, 'controller.md');
  const manifest = resolve(resources, 'task-resources.json');
  const dispatch = resolve(resources, 'manual', taskId, 'round-1', 'kepler-dispatch.json');
  const receipt = resolve(resources, 'session-receipt-round-<round>.json');
  const cli = controllerCommand(root);

  copyFileSync(resolve(packageRoot, 'workflows/ui-figma.yaml'), workflowPath);
  copyFileSync(resolve(packageRoot, 'schemas/agent-report.json'), schema);
  writeFileSync(manifest, JSON.stringify({
    task_id: taskId, status: 'awaiting_kepler_start', mode: ui ? 'ui' : 'general',
    workspace, attach: [ticket, workflowPath, schema, clarification, requirement, figmaManifest, contract], controller_prompt: prompt,
  }, null, 2));
  writeFileSync(clarification, JSON.stringify({ task_id: taskId, status: 'NEEDS_CLARIFICATION', questions: [] }, null, 2));
  writeFileSync(requirement, JSON.stringify({
    task_id: taskId, title: '', objective: '', priority: 'medium', deadline: null, scope: [], out_of_scope: [],
    acceptance_criteria: [], validation_commands: [], required_evidence: [],
    design_reference: { required: ui, figma_hints: { file_url: null, file_name: null, frame_names: [], node_names: [], descriptions: [], reference_images: [] } },
    readiness: 'NEEDS_CLARIFICATION',
  }, null, 2));
  writeFileSync(contract, JSON.stringify({ task_id: taskId, status: 'PENDING' }, null, 2));
  writeFileSync(figmaManifest, JSON.stringify({ schema_version: 1, task_id: taskId, status: ui ? 'PENDING' : 'NOT_REQUIRED', mcp_server: null, figma_files: [], frames: [], nodes: [], candidates: [] }, null, 2));
  writeFileSync(prompt, `# Unity kepler loop Controller: ${taskId}

Use the current Kepler Task checkout: ${workspace.path} on ${workspace.branch}.
This Controller session is long-lived across all rounds. Do not start or fork another Controller session when a round changes or the process restarts; resume this session and use step 8. Never create, switch, delete or relocate branches or worktrees. Run CLI commands from the actual session working directory. Do not cd to another checkout to satisfy a guard.

1. Inspect the active Task and available Kepler workspace tools, including task_get, task_file_attach, session_list, session_start and inbox_read. Controller is orchestration-only: do not inspect or modify project files, open Unity, run tests, acquire an agent lock, or perform BA, QA, planning, implementation, review or integration work.
2. Start one dedicated BA session in the attached checkout. Give it only the ticket, workflow, contract schema and this task's workspace metadata. The BA session owns ${clarification}, ${requirement}, and then the requirement portion of ${contract}; it must record user answers, never invent Figma URLs or node IDs, release its BA lock and stop. Controller only waits for that report, then runs \`${cli} validate-task ${taskId}${ui ? ' --ui' : ''}\`. Stop unless READY.
3. If the requirement contract says design_reference.required=true, start one Resource Resolver session after BA READY. It owns ${figmaManifest}, uses only the approved Figma MCP scope, records candidates, match methods, node IDs and revision, and returns BLOCKED or AMBIGUOUS when deterministic resolution fails. It must not edit requirements or Unity code.
4. Start the execution round with \`${cli} dispatch ${taskId} --round 1 --adapter manual\`. The round manifest is ${dispatch}. Preparation does not start sessions.
5. For every execution, repair or integration batch, use the manifest returned by the command. Before each launch run \`${cli} workspace-check ${taskId} --round <round> --agent <agent-id>\`. Start a new session_start for every manifest action in the exact workspace, including the same role in a new round. Never reuse a session from a previous round. Use only the manifest title and prompt as input. Pass repairs only through the task contract, checkout, and relevant report or evidence files. If relaunching this exact task/round/action, reconcile its existing session to avoid a duplicate. Finish the planner before the implementer. Start validation and review only after the writer releases its lock. Sessions acquire their own lock before work. Never release a lock while its holder may still be working.
6. Record each batch's real native IDs in ${receipt}, replacing <round> with the number from the manifest. Run \`${cli} record-sessions ${taskId} --round <round>\`. While waiting on the native inbox, check expected report files and lock release. Do not invent IDs, reports, test results or evidence.
7. For an execution or repair round run \`${cli} collect ${taskId} --round <round>\`. If PASS, run \`${cli} integrate ${taskId} --adapter manual\` and start the single Integrator from its manifest as in steps 4–6. For FAIL with task still REVIEWING, run \`${cli} repair ${taskId} --round <round> --adapter manual\`, start only the returned repair slots, and repeat collection. Stop and surface the exact reason for BLOCKED or FAILED.
8. When the Integrator has completed and released its lock run \`${cli} verify ${taskId}\`. Report the actual final status and links to the integration report and evidence manifest. Do not announce DONE unless the CLI returns DONE.
9. On restart, first run \`${cli} recover ${taskId}\` and use persisted phase, slots and session IDs. Resume a stopped session only via a supported Kepler operation on that same session. If the operation is unavailable or state is ambiguous, ask for help; do not start a duplicate or clear a lease. For an already collected REVIEWING round repeat collection to read the verdict. For INTEGRATING reconcile its manifest and run verify once the Integrator report and lock release are present.
`);
  return { task_id: taskId, status: 'awaiting_kepler_start', workspace, controller_prompt: prompt, task_resources: manifest };
}
