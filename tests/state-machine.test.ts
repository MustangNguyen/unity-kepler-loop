import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/state/database.js';
import { createTask, getTask, isValidTransition, transitionTask } from '../src/state/state-machine.js';
import { listEvents } from '../src/state/events.js';

test('creates task and records transition events', () => {
  const db = openDatabase(':memory:');
  createTask(db, { id: 'task-1', title: 'Example' });
  transitionTask(db, 'task-1', 'INTAKE', 'ticket received', 'controller');
  assert.equal(getTask(db, 'task-1')?.status, 'INTAKE');
  const events = listEvents(db, 'task-1');
  assert.equal(events.length, 2);
  assert.deepEqual(events[1]?.payload, {
    from: 'CREATED', to: 'INTAKE', reason: 'ticket received', actor: 'controller',
    timestamp: events[1]?.payload.timestamp,
  });
  db.close();
});

test('rejects invalid transitions and preserves state', () => {
  const db = openDatabase(':memory:');
  createTask(db, { id: 'task-2', title: 'Example' });
  assert.equal(isValidTransition('CREATED', 'READY'), false);
  assert.throws(() => transitionTask(db, 'task-2', 'READY', 'skip', 'controller'), /Invalid transition/);
  assert.equal(getTask(db, 'task-2')?.status, 'CREATED');
  assert.equal(listEvents(db, 'task-2').length, 1);
  db.close();
});

test('persists state in a file and is idempotent on duplicate create', () => {
  const path = `/tmp/kepler-loop-state-${process.pid}.db`;
  const first = openDatabase(path);
  createTask(first, { id: 'task-3', title: 'Persistent' });
  createTask(first, { id: 'task-3', title: 'Persistent' });
  first.close();
  const second = openDatabase(path);
  assert.equal(getTask(second, 'task-3')?.title, 'Persistent');
  assert.equal(listEvents(second, 'task-3').length, 1);
  second.close();
});
