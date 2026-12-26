import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup, type Batch } from './helpers/full-loop.js';
import { readNext } from './helpers/next.js';

test('a failing validation command cannot reach DONE, whatever the reports claim', t => {
  const f = setup(t, 'node gate.cjs');
  writeFileSync(join(f.checkout, 'gate.cjs'), 'const fs=require("fs");if(fs.existsSync("off")||fs.readFileSync("README.md","utf8")==="broken"){console.error("gate says no");process.exit(1)}');
  const readme = join(f.checkout, 'README.md');
  const next = () => { const { action, command } = readNext(f.database, 'smoke', f.resources); return [action, command?.[0]]; };
  const write = (content: string) => (run: { role: string }) => {
    if (run.role === 'implementer') writeFileSync(readme, content);
    return {};
  };
  f.execute(f.exec('dispatch', 'smoke'), write('broken'));
  assert.equal(f.exec('collect', 'smoke').verdict.status, 'PASS');
  assert.deepEqual(next(), ['RUN', 'run-checks']);
  assert.match(f.fail('integrate', 'smoke').stderr, /CHECKS_REQUIRED: workspace/);
  assert.match(f.fail('repair', 'smoke').stderr, /requires a failed review/);
  const failed = f.fail('run-checks', 'smoke');
  assert.equal(failed.status, 2);
  assert.equal(JSON.parse(failed.stdout).checks[0].exit_code, 1);
  assert.match(f.fail('integrate', 'smoke').stderr, /CHECK_FAILED: workspace/);

  assert.deepEqual(next(), ['RUN', 'repair']);
  const repair = f.exec('repair', 'smoke');
  assert.deepEqual((repair as Batch).runs.map(run => run.role), ['implementer', 'tester', 'reviewer']);
  const prompt = JSON.parse(readFileSync(repair.manifest, 'utf8')).actions['agent-001'].prompt;
  assert.match(prompt, /Validation command workspace \(node gate\.cjs\) failed: exit code 1/);
  assert.match(prompt, /gate says no/);
  f.execute(repair, write('fixed'));
  f.exec('collect', 'smoke');
  assert.equal(f.exec('run-checks', 'smoke').status, 'PASS');
  assert.equal(f.exec('integrate', 'smoke').runs.length, 1);
});
