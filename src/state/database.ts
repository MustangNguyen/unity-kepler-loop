import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function checkDatabaseWrite(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    // A real write exercises SQLite's journal creation in the database directory.
    db.exec('CREATE TABLE main.kepler_storage_probe (probe INTEGER)');
  } finally {
    db.exec('ROLLBACK');
  }
}

export function explainDatabaseError(error: unknown, path: string) {
  if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
      (error.errcode & 0xff) === 8) {
    return new Error(`CONTROLLER_STORAGE_READONLY: ${error.message} (SQLite ${error.errcode}). ${path} and its journal directory must be writable from this session. Run storage-check from the affected session after restoring access.`, { cause: error });
  }
  return error;
}

/** Open the controller database and create the durable state schema. */
export function openDatabase(path = 'state/loop.db', readOnly = false): DatabaseSync {
  if (readOnly) {
    const db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
      current_round INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rounds (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      number INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      finished_at TEXT, UNIQUE(task_id, number)
    );
    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      round_id TEXT REFERENCES rounds(id) ON DELETE SET NULL, agent_id TEXT NOT NULL,
      role TEXT NOT NULL, status TEXT NOT NULL, session_id TEXT,
      lock_owner TEXT NOT NULL DEFAULT 'agent',
      report_path TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(round_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS findings (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      round_id TEXT, run_id TEXT, severity TEXT NOT NULL, category TEXT NOT NULL,
      file TEXT, line INTEGER, message TEXT NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS evidence (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      round_id TEXT, type TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT,
      description TEXT NOT NULL, timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL, payload TEXT NOT NULL, timestamp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_workspaces (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      path TEXT NOT NULL, branch TEXT NOT NULL, mode TEXT NOT NULL,
      managed_by TEXT NOT NULL, status_short TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_locks (
      token TEXT PRIMARY KEY, path TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      round INTEGER NOT NULL, agent_id TEXT NOT NULL, mode TEXT NOT NULL, acquired_at TEXT NOT NULL, head_before TEXT,
      UNIQUE(task_id, round, agent_id)
    );
    CREATE INDEX IF NOT EXISTS workspace_locks_path ON workspace_locks(path);
  `);
  const lockColumns = db.prepare('PRAGMA table_info(workspace_locks)').all() as Array<{ name: string }>;
  if (!lockColumns.some(column => column.name === 'status_before')) {
    db.exec("ALTER TABLE workspace_locks ADD COLUMN status_before TEXT NOT NULL DEFAULT ''");
  }
  const hasContentBefore = () => db.prepare("SELECT 1 FROM pragma_table_info('workspace_locks') WHERE name='content_before'").get();
  const hasLockOwner = () => db.prepare("SELECT 1 FROM pragma_table_info('agent_runs') WHERE name='lock_owner'").get();
  if (!hasLockOwner() || !hasContentBefore()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!hasLockOwner()) db.exec("ALTER TABLE agent_runs ADD COLUMN lock_owner TEXT NOT NULL DEFAULT 'agent'");
      if (!hasContentBefore()) db.exec('ALTER TABLE workspace_locks ADD COLUMN content_before TEXT');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }
  return db;
}

