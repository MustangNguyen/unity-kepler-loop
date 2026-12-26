import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { nextAction, type NextAction } from '../../src/orchestration/next.js';
import { openDatabase } from '../../src/state/database.js';
import type { setup } from './full-loop.js';

/** Read the next action twice and prove that it neither changes nor depends on the call itself. */
export function readNext(database: string, taskId: string, resources: string): NextAction {
  const digest = () => createHash('sha256').update(readFileSync(database)).digest('hex');
  const before = digest();
  const db = openDatabase(database, true);
  try {
    const first = nextAction(db, taskId, resources);
    assert.deepEqual(nextAction(db, taskId, resources), first);
    assert.equal(digest(), before);
    return first;
  } finally { db.close(); }
}

type Slot = { agent_id: string; role: string; round: number };
/** Play the Controller: do whatever next returns until the task ends. Work simulates each session. */
export function drive(f: ReturnType<typeof setup>, work: (slot: Slot) => void) {
  const trace: string[] = [];
  for (let step = 0; step < 80; step++) {
    const next = readNext(f.database, 'smoke', f.resources);
    trace.push(next.command?.[0] ?? next.action);
    if (next.action === 'NONE') return trace;
    assert.ok(['RUN', 'START_SESSION'].includes(next.action), JSON.stringify(next));
    if (next.action === 'START_SESSION') {
      for (const slot of next.slots!) assert.ok(readFileSync(slot.prompt_path!, 'utf8').includes(slot.agent_id));
      writeFileSync(next.receipt_path!, JSON.stringify(Object.fromEntries(next.slots!.map(slot => [slot.agent_id, `session-${next.round}-${slot.agent_id}`]))));
    }
    const result = f.fail(...next.command!);
    assert.ok(result.status === 0 || result.status === 2, `${next.command}: ${result.stderr}`);
    if (next.action !== 'START_SESSION') continue;
    assert.equal(readNext(f.database, 'smoke', f.resources).action, 'WAIT');
    for (const slot of next.slots!) {
      const lock = f.exec('agent-lock', 'smoke', '--round', String(next.round), '--agent', slot.agent_id);
      const waiting = readNext(f.database, 'smoke', f.resources);
      assert.deepEqual([waiting.action, waiting.reason.includes(slot.agent_id)], ['WAIT', true]);
      work({ ...slot, round: next.round });
      f.exec('agent-unlock', 'smoke', '--token', lock.token);
    }
  }
  assert.fail(`No end reached: ${trace.join(', ')}`);
}
