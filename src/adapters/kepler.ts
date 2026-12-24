import { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Workspace } from '../workspace/discovery.js';
import { lockModeFor } from '../workspace/locks.js';

export interface CreateTaskInput { title: string; objective: string; repositoryPath: string; }
export interface ResourceInput { path: string; kind: string; }
export interface StartActionInput { taskId: string; round: number; agentId: string; role: string; prompt: string; workspace?: Workspace; controllerCommand?: string; resourcesDir?: string; reportPath?: string; manifestStage?: string; lockOwner?: 'agent' | 'controller'; }
export interface KeplerTask { id: string; title: string; status: 'created'; }
export interface KeplerSession { id: string; status: 'prepared'|'running'|'stopped'|'failed'|'completed'; prompt?: string; }
export interface KeplerAdapter { createTask(input: CreateTaskInput): Promise<KeplerTask>; attachResource(taskId: string, resource: ResourceInput): Promise<void>; startAction(input: StartActionInput): Promise<KeplerSession>; sendPrompt(sessionId: string, prompt: string): Promise<void>; getSession(sessionId: string): Promise<KeplerSession>; stopSession(sessionId: string): Promise<void>; resumeSession(sessionId: string): Promise<void>; restartSession(sessionId: string): Promise<void>; }

const reportSchemaPath = fileURLToPath(new URL('../../schemas/agent-report.json', import.meta.url));

export function agentPrompt(input: StartActionInput): string {
 const { taskId, round, agentId, role, workspace } = input;
 const resources = resolve(input.resourcesDir ?? 'resources');
 const command = input.controllerCommand ?? 'npm run dev --';
 const suffix = `${taskId} --round ${round} --agent ${agentId}`;
 const managed = input.lockOwner === 'controller';
 return [
  `Role: ${role} | Task: ${taskId} | Round: ${round} | Agent: ${agentId}`,
  `Workspace: ${workspace?.path ?? '(mock)'} | Branch: ${workspace?.branch ?? '(mock)'}`,
  ...(managed ? [
    "Before any work, run git rev-parse --show-toplevel and git branch --show-current in your actual working directory. Do not cd to make a check pass.",
    `End your first turn with a LEASE_READY report to the Controller containing task ${taskId}, round ${round}, agent ${agentId}, a freshly generated request UUID, the observed checkout and branch, and whether you need Unity. If checkout or branch differs from the assignment, report WORKSPACE_CHANGED and stop.`,
    'Start work only after a LEASE_GRANTED prompt from the Controller matching this slot and your newest request UUID. Recheck the checkout and branch and use a Unity grant before opening Unity or using Unity MCP. Treat a repeated grant with an already used token as a duplicate. Leave controller SQLite access to the Controller.',
  ] : [
    `From this session run ${command} storage-check ${taskId}. On CONTROLLER_STORAGE_READONLY, report BLOCKED with the command output and stop.`,
    `Preflight: from your actual Kepler session working directory run ${command} agent-lock ${suffix}. Do not cd to make this check pass.`,
    ...(input.manifestStage ? [
      'If HANDOFF_WAITING, wait for the Controller to record your native session ID before retrying the lock.',
      ...(role === 'implementer' ? ['If this work uses Unity or Unity MCP, add --unity to that initial agent-lock command.'] : []),
    ] : []),
    'Do no task work until you hold the returned lock token. If LOCK_BUSY, wait for the Controller; if WORKSPACE_CHANGED, stop.',
  ]),
  `Read: ${resolve(resources, 'intake/task-contract.json')}, ${resolve(resources, 'intake/requirement-contract.json')}, and the repository README.`,
  `Scope: ${role === 'implementer' || role === 'integrator' ? 'edit only approved target paths in this checkout' : 'repository read-only; write only reports and evidence'}`,
  ...(role === 'ba' || role === 'planner' || role === 'reviewer'
    ? ['Hard role boundary: do not open Unity, call Unity MCP, or create/change/delete any scene, prefab, asset, script, or other checkout file.']
    : []),
  'Never create, change or remove a worktree or branch, edit controller state or other agents’ reports, or claim PASS without evidence.',
  ...(role === 'implementer' || role === 'integrator' ? ['Figma asset gate: before any asset download/import, run kepler-loop asset-resolve for the node. Reuse MATCH only. NOT_FOUND may import once, then index and record provenance. AMBIGUOUS or ERROR is BLOCKED. Never call an importer directly to bypass this gate.'] : []),
  ...(role === 'ba' ? [
    'BA gate: own clarification-log.json and requirement-contract.json. Close scope from the ticket, images and links. Preserve current behavior and data sources for existing popup merges unless the ticket says otherwise.',
    'Ask only questions whose answers can change scope or acceptance criteria. If clarification is needed, write concrete questions to clarification-log.json, wait for user answers, record each answer with source: "user", then update the log before returning READY. Never return NEEDS_CLARIFICATION with questions: [].',
    'Never invent Figma URLs, frame IDs, node IDs, or asset choices. Resource Resolver owns Figma lookup after the requirement is READY.',
  ] : []),
  `Report: ${input.reportPath ?? resolve(resources, 'reports', 'round-' + String(round).padStart(3, '0'), agentId + '.json')}`,
  `Evidence: write under ${resolve(resources, 'evidence')} and use paths relative to ${resources} in your report.`,
  `Schema: ${reportSchemaPath}`,
  managed
    ? 'When work ends, including failure, write the report and evidence, stop editing, release Unity if used, and end the turn with a LEASE_DONE report containing the grant token. Wait for a fresh grant before rework.'
    : `When work ends (including failure), stop editing or close/release Unity, then run ${command} agent-unlock ${taskId} --token <returned-token> from the same directory.`,
  `Instructions: ${input.prompt}`,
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
  const id = `${input.taskId}-${input.round}-${input.agentId}`;
  const dir = resolve(this.root, 'manual', input.taskId, `round-${input.round}`);
  mkdirSync(dir, { recursive: true });
  const prompt = agentPrompt(input);
  const manifestPath = resolve(dir, input.manifestStage ? `kepler-dispatch-${input.manifestStage}.json` : 'kepler-dispatch.json');
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {
   task_id: input.taskId, round: input.round, status: 'prepared', actions: {},
  };
  const promptPath = resolve(dir, `${id}.prompt.md`);
  writeFileSync(promptPath, prompt);
  manifest.actions[input.agentId] = {
   title: `Unity kepler loop ${input.role} [${id}]`, available_on: 'Tasks',
   role: input.role, prompt, prompt_path: promptPath, report_path: input.reportPath,
   workspace: input.workspace, lock: lockModeFor(input.role), lock_owner: input.lockOwner ?? 'agent',
  };
  const temp = manifestPath + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(manifest, null, 2));
  renameSync(temp, manifestPath);
  return { id, status: 'prepared', prompt };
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
