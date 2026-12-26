import { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Workspace } from '../workspace/discovery.js';
import { reportProtocolEnabled } from '../orchestration/report-protocol.js';
import { lockModeFor } from '../workspace/locks.js';

export interface CreateTaskInput { title: string; objective: string; repositoryPath: string; }
export interface ResourceInput { path: string; kind: string; }
export interface StartActionInput { taskId: string; round: number; agentId: string; role: string; prompt: string; workspace?: Workspace; controllerCommand?: string; resourcesDir?: string; reportPath?: string; manifestStage?: string; generation?: number; handoff?: { plan_path: string; plan_sha256: string; binding_map_path: string; binding_map_sha256?: string; checklist_sha256?: string }; lockOwner?: 'agent' | 'controller'; }
export interface KeplerTask { id: string; title: string; status: 'created'; }
export interface KeplerSession { id: string; status: 'prepared'|'running'|'stopped'|'failed'|'completed'; prompt?: string; }
export interface KeplerAdapter { createTask(input: CreateTaskInput): Promise<KeplerTask>; attachResource(taskId: string, resource: ResourceInput): Promise<void>; startAction(input: StartActionInput): Promise<KeplerSession>; sendPrompt(sessionId: string, prompt: string): Promise<void>; getSession(sessionId: string): Promise<KeplerSession>; stopSession(sessionId: string): Promise<void>; resumeSession(sessionId: string): Promise<void>; restartSession(sessionId: string): Promise<void>; }

const reportSchemaPath = fileURLToPath(new URL('../../schemas/agent-report.json', import.meta.url));

function visualQaInstructions(role: string, command: string, taskId: string, round: number, resources: string) {
 const qa = `${command} visual-qa`;
 const task = `--task ${taskId}`;
 const currentRound = `--round ${round}`;
 const cases = resolve(resources, 'intake/visual-qa-cases.json');
 const reports = `evidence/round-${String(round).padStart(3, '0')}/visual-qa`;
 const byRole: Record<string, string[]> = {
  planner: [
   `Read the approved cases from the task contract or ${cases}.`,
   `Create or update ${cases} as a JSON array before submitting the plan. Each case needs case_id, figma_file_key, figma_revision, figma_node_id, reference_image, implementation_image, viewport { width, height, scale }, thresholds { max_difference, min_similarity }, and required. Use approved exports from the Figma resource manifest and agreed thresholds. Record how to reach each UI state in the plan. Surface missing inputs as BLOCKED. Do not submit PASS while this file is missing, invalid, or has zero required cases.`,
  ],
  implementer: [
   'Use the approved references and viewports from the plan for your self-check. Tell the Tester how to reproduce each affected UI state in your handoff.',
  ],
  tester: [
   `Run ${qa} preflight ${task}. A missing planned implementation image is expected before capture. Use case_details and the plan to capture fresh screenshots of the current candidate under your own evidence directory. Run after acquiring the Unity lease when Unity is needed. Match each approved reference's viewport and UI state.`,
   `For each required case run ${qa} compare ${task} ${currentRound} --case CASE_ID --implementation SCREENSHOT. Use an absolute screenshot path or one relative to the task resources. Use the case's approved reference. Inspect the JSON status, annotated diff and heatmap and attach ${reports}/CASE_ID/report.json and available artifacts to your report.`,
   'Report FAIL for a failed comparison and BLOCKED for missing inputs or a tool error. Include the case ID and concrete differences or blocker. Submit PASS only after every required case passes.',
  ],
  reviewer: [
   `After Tester completes, read each report.json under ${reports}. Inspect the screenshots and diffs against the approved design and link the evidence. Report FAIL for visual mismatches and BLOCKED for missing or unusable evidence.`,
  ],
  integrator: [
   `Read the accepted Tester reports under evidence/round-${String(round - 1).padStart(3, '0')}/visual-qa before final verification. If the UI needs a change, report FAIL so that a repair round can make and review it.`,
  ],
 };
 const steps = byRole[role];
 return steps ? ['Use the following Visual QA steps when design_reference.required is true in the task contract or, if absent there, in the requirement contract.', ...steps] : [];
}

export function agentPrompt(input: StartActionInput): string {
 const { taskId, round, agentId, role, workspace } = input;
 const resources = resolve(input.resourcesDir ?? 'resources');
 const command = input.controllerCommand ?? 'npm run dev --';
 const suffix = `${taskId} --round ${round} --agent ${agentId}`;
 const managed = input.lockOwner === 'controller';
 const protocol = role !== 'ba' && reportProtocolEnabled(resources);
 const report = input.reportPath ?? resolve(resources, 'reports', 'round-' + String(round).padStart(3, '0'), agentId + '.json');
 const unlock = `Run ${command} agent-unlock ${taskId} --token <returned-token> from the same directory.`;
 return [
  `Role: ${role} | Task: ${taskId} | Round: ${round} | Agent: ${agentId}`,
  `Workspace: ${workspace?.path ?? '(mock)'} | Branch: ${workspace?.branch ?? '(mock)'}`,
  ...(managed ? [
    "Before any work, run git rev-parse --show-toplevel and git branch --show-current in your actual working directory. Do not cd to make a check pass.",
    `End your first turn with a LEASE_READY message to the Controller containing task ${taskId}, round ${round}, agent ${agentId}, a freshly generated request UUID, the observed checkout and branch, and whether you need Unity. If checkout or branch differs from the assignment, report WORKSPACE_CHANGED and stop.`,
    ...(protocol ? [`Send the complete LEASE_READY JSON using ${resolve(resources, 'workflow/lease-ready.json')}. Include your native session_id and created_at. Expect LEASE_GRANTED using ${resolve(resources, 'workflow/lease-granted.json')}.`] : []),
    'Start work only after a LEASE_GRANTED prompt from the Controller matching this slot and your newest request UUID. Recheck the checkout and branch and use a Unity grant before opening Unity or using Unity MCP. Treat a repeated grant with an already used token as a duplicate. Leave controller SQLite access to the Controller.',
  ] : [
    `From this session run ${command} storage-check ${taskId}. On CONTROLLER_STORAGE_READONLY, report BLOCKED with the command output and stop.`,
    `Preflight: from your actual Kepler session working directory run ${command} agent-lock ${suffix}. Do not cd to make this check pass.`,
    ...(input.manifestStage ? [
      'If HANDOFF_WAITING, wait for the Controller to record your native session ID before retrying the lock.',
      ...(role === 'implementer' ? ['If this work uses Unity or Unity MCP, add --unity to that initial agent-lock command.'] : []),
    ] : []),
    'Do no task work until you hold the returned lock token. If HANDOFF_WAITING, wait for the Controller to record your native session ID and retry. If LOCK_BUSY, wait for the Controller; if WORKSPACE_CHANGED, stop.',
  ]),
  `Read: ${resolve(resources, 'intake/task-contract.json')}, ${resolve(resources, 'intake/requirement-contract.json')}, and the repository README.`,
  `Scope: ${role === 'implementer' ? 'edit only approved target paths in this checkout' : role === 'integrator' ? 'verify the reviewed content without changing approved target paths' : 'repository read-only; write only reports and evidence'}`,
  ...(role === 'ba' || role === 'planner' || role === 'reviewer'
    ? ['Hard role boundary: do not open Unity, call Unity MCP, or create/change/delete any scene, prefab, asset, script, or other checkout file.']
    : []),
  'Never create, change or remove a worktree or branch, edit controller state or other agents’ reports, or claim PASS without evidence.',
  ...visualQaInstructions(role, command, taskId, round, resources),
  ...(role === 'implementer' ? ['Read each required implementation source in intake/figma-resource-manifest.json and its intake/asset-source-provenance.json evidence. Verify the local file and hash. For DOWNLOADABLE without a local file, run source-preflight for the task to fetch and record provenance first. Run asset-resolve --file with the absolute source path, --node, --file-key and --revision after verifying the file. Include --task and --asset-id for each prepared source in both asset commands. Reuse MATCH. For NOT_FOUND use asset-import once with --token set to your current lease token, refresh the index and record the Unity path and GUID. Report BLOCKED for missing, ambiguous or invalid sources or resolution errors. Never import a full-screen reference, invent a substitute or call an importer before resolution.'] : []),
  ...(role === 'ba' ? [
    'BA gate: own clarification-log.json and requirement-contract.json. Close scope from the ticket, images and links. When changing existing UI, preserve its current behavior and data sources unless the ticket says otherwise.',
    'Ask only questions whose answers can change scope or acceptance criteria. If clarification is needed, write concrete questions to clarification-log.json, wait for user answers, record each answer with source: "user", then update the log before returning READY. Never return NEEDS_CLARIFICATION with questions: [].',
    'Never invent Figma URLs, frame IDs, node IDs, or asset choices. Resource Resolver owns Figma lookup after the requirement is READY.',
  ] : []),
  `Report artifact: ${report}`,
  `Evidence: write under ${resolve(resources, 'evidence')} and use paths relative to ${resources} in your report.`,
  `Schema: ${reportSchemaPath}`,
  ...(protocol ? [
    `1. Run ${command} report-init ${suffix} --role ${role}.`,
    `2. Write work artifacts under Resources. Register each with ${command} evidence-add ${suffix} --type <type> --path <path> --description <description>. Use log for command logs and visual QA report JSON.`,
    `3. Fill in the report template at ${report}. The CLI fills evidence from staging. Use Resources-relative paths for result references. Start at revision 1 and increment after changing a finalized submission or getting a fresh lease.`,
    ...(role === 'planner' && !input.manifestStage ? [
      `Write your plan to ${report.replace(/\.json$/, '.plan.json')}, following ${resolve(resources, 'workflow/implementation-plan.schema.json')}. Register it as log evidence.`,
    ] : []),
    `4. Run ${command} report-check ${suffix}.`,
    '5. Fix any report or evidence errors in this session and repeat the check.',
    `6. Stop checkout edits and close Unity if used. Run ${command} report-finalize ${suffix}.`,
    managed
      ? `7. Send LEASE_DONE through the native inbox using ${resolve(resources, 'workflow/lease-done.json')}. Include the current token, session_id, unity_stopped=true, created_at and the returned report_path and report_sha256. If release returns REWORK, fix and resubmit in this session.`
      : `7. ${unlock} If release returns REWORK, fix and resubmit in this session.`,
  ] : [managed
    ? 'When work ends, including failure, write the report and evidence, stop editing, release Unity if used, and end the turn with a LEASE_DONE message containing the grant token. Wait for a fresh grant before rework.'
    : `When work ends (including failure), stop editing or close/release Unity, then run ${command} agent-unlock ${taskId} --token <returned-token> from the same directory.`]),
  `Instructions: ${input.manifestStage ? input.prompt.replaceAll('\\', '/') : input.prompt}`,
 ].join('\n');
}

export class MockKeplerAdapter implements KeplerAdapter {
 private tasks = new Map<string, KeplerTask>(); private sessions = new Map<string, KeplerSession>();
 async createTask(input: CreateTaskInput) { const task={id:randomUUID(),title:input.title,status:'created' as const}; this.tasks.set(task.id,task); return task; }
 async attachResource() { return; }
 async startAction(input: StartActionInput) { const session={id:randomUUID(),status:'running' as const,prompt:agentPrompt(input)}; this.sessions.set(session.id,session); return session; }
 async sendPrompt(id:string,prompt:string){const s=this.sessions.get(id);if(!s)throw new Error(`Session not found: ${id}`);s.prompt=prompt;}
 async getSession(id:string){const s=this.sessions.get(id);if(!s)throw new Error(`Session not found: ${id}`);return {...s};}
 async stopSession(id:string){const s=this.sessions.get(id);if(!s)throw new Error(`Session not found: ${id}`);s.status='stopped';}
 async resumeSession(id:string){const s=this.sessions.get(id);if(!s)throw new Error(`Session not found: ${id}`);s.status='running';}
 async restartSession(id:string){const s=this.sessions.get(id);if(!s)throw new Error(`Session not found: ${id}`);s.status='running';}
}

export class ManualKeplerAdapter implements KeplerAdapter {
 constructor(private readonly root='resources') {}
 async createTask(input:CreateTaskInput){const id=randomUUID();return {id,title:input.title,status:'created' as const};}
 async attachResource(taskId:string,resource:ResourceInput){const dir=resolve(this.root,'manual',taskId);mkdirSync(dir,{recursive:true});writeFileSync(resolve(dir,`${resource.kind}.json`),JSON.stringify(resource,null,2));}
 async startAction(input: StartActionInput): Promise<KeplerSession> {
  return this.prepareActions([input], false)[0];
 }
 prepareActions(inputs: StartActionInput[], replace = true): KeplerSession[] {
  if (!inputs.length) return [];
  const input = inputs[0];
  const dir = resolve(this.root, 'manual', input.taskId, `round-${input.round}`);
  mkdirSync(dir, { recursive: true });
  const manifestPath = resolve(dir, input.manifestStage ? `kepler-dispatch-${input.manifestStage}.json` : 'kepler-dispatch.json');
  const manifest = !replace && existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {
   task_id: input.taskId, round: input.round, status: 'prepared', actions: {},
  };
  const sessions = inputs.map(action => {
   const id = `${action.taskId}-${action.round}-${action.agentId}` + (action.generation ? `-rev-${action.generation}` : '');
   const prompt = agentPrompt(action);
   const promptPath = resolve(dir, `${id}.prompt.md`);
   writeFileSync(promptPath, prompt);
   manifest.actions[action.agentId] = {
    title: `Unity kepler loop ${action.role} [${id}]`, available_on: 'Tasks',
    role: action.role, prompt, prompt_path: promptPath, report_path: action.reportPath,
    ...(action.handoff ? { handoff: action.handoff } : {}),
    workspace: action.workspace, lock: lockModeFor(action.role), lock_owner: action.lockOwner ?? 'agent',
   };
   return { id, status: 'prepared' as const, prompt };
  });
  const temp = manifestPath + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(manifest, null, 2));
  renameSync(temp, manifestPath);
  return sessions;
 }
 async sendPrompt(){ throw new Error('Send the prompt from the Kepler session.'); }
 async getSession(id: string){ return {id,status:'prepared' as const}; }
 async stopSession(){ throw new Error('Stop the session in Kepler.'); }
 async resumeSession(){ throw new Error('Resume the session in Kepler.'); }
 async restartSession(){ throw new Error('Restart the session in Kepler.'); }
}
export class FilesystemKeplerAdapter extends ManualKeplerAdapter {}

export function makeAdapter(name: string, resourcesDir = 'resources'): KeplerAdapter {
 if (name === 'mock') return new MockKeplerAdapter();
 if (name === 'manual') return new ManualKeplerAdapter(resourcesDir);
 if (name === 'kepler') {
  throw new Error('Live Kepler tools are available inside a Kepler session. Run the controller bootstrap command, then start the generated prompt in Kepler.');
 }
 throw new Error(`Unknown adapter: ${name}. Use --adapter mock|manual|kepler.`);
}
