export const TASK_STATES = [
  'CREATED', 'INTAKE', 'BA_ANALYZING', 'BLOCKED', 'READY', 'DISPATCHING',
  'EXECUTING', 'COLLECTING', 'REVIEWING', 'REPAIRING', 'INTEGRATING',
  'VERIFYING', 'DONE', 'FAILED', 'CANCELLED', 'BA_CLARIFICATION',
  'NEEDS_CLARIFICATION', 'REQUIREMENTS_READY', 'RESOURCE_RESOLUTION',
  'RESOURCE_READY', 'RESOURCE_BLOCKED', 'AMBIGUOUS', 'DISPATCHED',
] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set(['DONE', 'FAILED', 'CANCELLED']);
export const AGENT_ROLES = ['ba', 'planner', 'implementer', 'tester', 'reviewer', 'integrator'] as const;
export const REPORT_STATUSES = ['PASS', 'FAIL', 'BLOCKED'] as const;
export const FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export const FINDING_CATEGORIES = ['code', 'test', 'visual', 'scope', 'environment', 'input'] as const;
export const EVIDENCE_TYPES = ['log', 'screenshot', 'diff', 'commit', 'build', 'test'] as const;
export const NEXT_ACTIONS = ['DONE', 'REPAIR', 'BLOCKED', 'INTEGRATE'] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export type Readiness = 'READY' | 'BLOCKED';

