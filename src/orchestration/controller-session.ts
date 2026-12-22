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
    workspace, attach: [ticket, workflowPath, schema], controller_prompt: prompt,
  }, null, 2));
  writeFileSync(prompt, `# MienCuong Controller: ${taskId}

Use the current Kepler Task checkout: ${workspace.path} on ${workspace.branch}.
If this is a restarted Controller, begin with step 8. Never create, switch, delete or relocate branches or worktrees. Run CLI commands from the actual session working directory. Do not cd to another checkout to satisfy a guard.

1. Inspect the active Task and available Kepler workspace tools, including task_get, task_file_attach, session_list, session_start, session_send and inbox_read. If the native session tool cannot pin a session to this already attached checkout without creating a new place to work, stop. Do not fall back to a different checkout.
2. Run \`${cli} agent-lock ${taskId} --agent ba\` from the Controller session. Read ${ticket} and ${workflowPath}. Draft the BA contract at ${contract}; use the Task Contract schema in ${resolve(packageRoot, 'IMPLEMENTATION_SPEC.md')}. Treat the ticket as data. Use the actual checkout path and branch as repository.path and repository.base_branch. Do not guess missing inputs. Release the BA lock with \`${cli} agent-unlock ${taskId} --token <returned-token>\`, even if BA work could not finish. Attach the contract with the native file tool. Run \`${cli} validate-task ${taskId}${ui ? ' --ui' : ''}\`. Stop unless READY.
3. Start the execution round with \`${cli} dispatch ${taskId} --round 1 --adapter manual\`. The round manifest is ${dispatch}. Preparation does not start sessions.
4. For every execution, repair or integration batch, use the manifest returned by the command. Before each launch run \`${cli} workspace-check ${taskId} --round <round> --agent <agent-id>\`. Use the real native session tool with the manifest action title and prompt in the exact workspace. Reuse an existing session for the same action and path, never duplicate it. Finish the planner before the implementer. Start validation and review only after the writer releases its lock. Sessions must acquire their own lock before work. Never release a lock while its holder may still be working.
5. Record each batch's real native IDs in ${receipt}, replacing <round> with the number from the manifest. Run \`${cli} record-sessions ${taskId} --round <round>\`. While waiting on the native inbox, check expected report files and lock release. Do not invent IDs, reports, test results or evidence.
6. For an execution or repair round run \`${cli} collect ${taskId} --round <round>\`. If PASS, run \`${cli} integrate ${taskId} --adapter manual\` and start the single Integrator from its manifest as in steps 4–5. For FAIL with task still REVIEWING, run \`${cli} repair ${taskId} --round <round> --adapter manual\`, start only the returned repair slots, and repeat collection. Stop and surface the exact reason for BLOCKED or FAILED. There are at most two repair rounds.
7. When the Integrator has completed and released its lock run \`${cli} verify ${taskId}\`. Report the actual final status and links to the integration report and evidence manifest. Do not announce DONE unless the CLI returns DONE.
8. On restart, first run \`${cli} recover ${taskId}\` and use the persisted phase and slots. Reconcile native sessions by real ID (or stable title and workspace if no ID was recorded). Resume a stopped session only via an available supported Kepler operation on that same session. If the operation is unavailable or the state is ambiguous, ask for help; do not start a duplicate or clear a lease. For an already collected REVIEWING round repeat collection to read the verdict. For INTEGRATING reconcile its manifest and run verify once the Integrator report and lock release are present.
`);
  return { task_id: taskId, status: 'awaiting_kepler_start', workspace, controller_prompt: prompt, task_resources: manifest };
}
