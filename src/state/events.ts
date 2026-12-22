import type { DatabaseSync } from 'node:sqlite';

export interface StateEvent {
  id: number;
  task_id: string;
  type: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

export function appendEvent(db: DatabaseSync, taskId: string, type: string, payload: Record<string, unknown>): void {
  db.prepare('INSERT INTO events (task_id,event_type,payload,timestamp) VALUES (?,?,?,?)')
    .run(taskId, type, JSON.stringify(payload), new Date().toISOString());
}

export function listEvents(db: DatabaseSync, taskId: string): StateEvent[] {
  const rows = db.prepare(
    'SELECT id, task_id, event_type, payload, timestamp FROM events WHERE task_id = ? ORDER BY id',
  ).all(taskId) as Array<{ id: number; task_id: string; event_type: string; payload: string; timestamp: string }>;
  return rows.map((row) => ({
    id: row.id, task_id: row.task_id, type: row.event_type,
    payload: JSON.parse(row.payload) as Record<string, unknown>, timestamp: row.timestamp,
  }));
}

