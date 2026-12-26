import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/state/database.js';
import { appendEvent } from '../src/state/events.js';
import { readNext } from './helpers/next.js';
import { setup } from './helpers/full-loop.js';

test('every state outside a running round maps to one action', t => {
  const f = setup(t);
  const expected: Array<[string, string | undefined, string, string[] | undefined]> = [
    ['DONE', undefined, 'NONE', undefined], ['FAILED', undefined, 'NONE', undefined], ['CANCELLED', 'Dropped', 'NONE', undefined],
    ['BLOCKED', 'WORKSPACE_CHANGED', 'ASK_USER', ['workspace-resume', 'smoke']],
    ['BLOCKED', 'AGENT_BLOCKED', 'ASK_USER', ['retry-blocked', 'smoke']],
    ['BLOCKED', 'ROLE_VIOLATION', 'ASK_USER', undefined],
    ['AMBIGUOUS', 'AMBIGUOUS', 'ASK_USER', ['validate-task', 'smoke']],
    ['INTAKE', undefined, 'RUN_INTAKE', ['validate-task', 'smoke']], ['BA_ANALYZING', undefined, 'RUN_INTAKE', ['validate-task', 'smoke']],
    ['READY', undefined, 'RUN', ['dispatch', 'smoke', '--round', '1']],
    ['REPAIRING', undefined, 'RUN', ['repair', 'smoke', '--round', '0']],
    ['DISPATCHING', undefined, 'RUN', ['handoff-check', 'smoke', '--round', '0']],
    ['INTEGRATING', undefined, 'RUN', ['integrate', 'smoke']],
  ];
  const db = openDatabase(f.database);
  for (const [status, reason, action, command] of expected) {
    db.prepare('UPDATE tasks SET status=?').run(status);
    appendEvent(db, 'smoke', 'STATE_TRANSITION', { to: status, reason: reason ?? 'test' });
    const next = readNext(f.database, 'smoke', f.resources);
    assert.deepEqual([next.action, next.command], [action, command], status);
  }
  db.prepare("UPDATE tasks SET status='REPAIRING'").run();
  appendEvent(db, 'smoke', 'REPAIR_PLANNED', { round: 1, roles: ['implementer'], instruction: 'x' });
  assert.deepEqual(readNext(f.database, 'smoke', f.resources).command, ['handoff-check', 'smoke', '--round', '1']);
  const contract = join(f.resources, 'intake/task-contract.json');
  writeFileSync(contract, readFileSync(contract, 'utf8').replace('Document sample', 'Something else'));
  db.prepare("UPDATE tasks SET status='REVIEWING'").run();
  db.close();
  assert.match(readNext(f.database, 'smoke', f.resources).reason, /unchanged, approved contract/);
  assert.match(f.fail('next', 'unknown').stderr, /Task not found/);
});

test('refresh-controller upgrades prompts that list the commands themselves', t => {
  const f = setup(t);
  const path = join(f.resources, 'controller.md');
  const current = readFileSync(path, 'utf8');
  const start = current.search(/^\d+\. Ask the CLI for the next step/m);
  assert.ok(start > 0);
  assert.match(current, /session_start/);
  const old = (first: string) => `${current.slice(0, start)}5. Start the ${first}execution round with \`dispatch\`.\n6. For each slot start a session.\n10. On restart run \`recover\`.\nUser note\n`;
  for (const first of ['first ', '']) {
    writeFileSync(path, old(first));
    assert.equal(f.exec('refresh-controller', 'smoke').updated, true);
    assert.equal(readFileSync(path, 'utf8'), current + 'User note\n');
    assert.equal(f.exec('refresh-controller', 'smoke').updated, false);
  }
});
