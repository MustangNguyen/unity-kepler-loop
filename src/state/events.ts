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

/** Tasks created before policies were recorded keep the original gates. */
export function policyVersion(db: DatabaseSync, taskId: string): number {
  const row = db.prepare(`SELECT json_extract(payload,'$.version') AS version FROM events
    WHERE task_id=? AND event_type='TASK_POLICY' ORDER BY id DESC LIMIT 1`).get(taskId);
  return Number(row?.version ?? 1);
}

/** Latest event of a type, optionally restricted to one round. */
export function latestEvent(db: DatabaseSync, taskId: string, type: string, round?: number) {
  const row = db.prepare(`SELECT id,payload FROM events WHERE task_id=? AND event_type=?
    AND (? IS NULL OR json_extract(payload,'$.round')=?) ORDER BY id DESC LIMIT 1`).get(taskId, type, round ?? null, round ?? null);
  return row && { id: Number(row.id), payload: JSON.parse(String(row.payload)) };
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

