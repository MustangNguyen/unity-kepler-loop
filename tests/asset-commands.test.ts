import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectIdFor, resolveProject } from '../src/assets-resolver.js';
import { openDatabase } from '../src/state/database.js';
import { setup } from './helpers/full-loop.js';

test('projects resolve from native paths, slash paths and registered IDs without stray files', t => {
  const f = setup(t);
  mkdirSync(join(f.checkout, 'Assets'));
  writeFileSync(join(f.checkout, 'Assets/icon.txt'), 'icon');
  const id = projectIdFor(f.checkout);
  const index = join(f.controller, 'state/projects', id, 'asset-index.json');
  assert.match(f.fail('asset-index', 'status', '--project', id).stderr, /Unknown project ID/);
  for (const project of [f.checkout, f.checkout.replaceAll('\\', '/')]) {
    const built = f.exec('asset-index', 'build', '--project', project);
    assert.deepEqual([built.project_id, built.path], [id, index]);
  }
  assert.equal(f.exec('asset-index', 'status', '--project', id).assets, 1);
  assert.equal(resolveProject(id, f.controller).root, f.checkout);
  assert.deepEqual(readdirSync(f.checkout).sort(), ['.git', 'Assets']);
  const audit = f.at(dirname(f.checkout), 'asset-audit', '--project', id);
  assert.equal(audit.status, 0, audit.stderr);
  writeFileSync(join(f.checkout, 'asset-index.json'), '{}');
  assert.match(f.at(f.checkout, 'asset-index', 'status', '--project', id).stderr, /written into the project by an older version/);
  assert.ok(existsSync(join(f.checkout, 'asset-index.json')));
});

test('asset-import needs a writing lease on the checkout, or an idle checkout outside a task', t => {
  const f = setup(t);
  mkdirSync(join(f.checkout, 'Assets'));
  const source = join(dirname(f.checkout), 'icon.txt');
  writeFileSync(source, 'icon');
  f.exec('asset-index', 'build', '--project', f.checkout);
  const imports = (...args: string[]) => ['asset-import', '--file', source, '--project', f.checkout, ...args];
  const imported = join(f.checkout, 'Assets/Figma/icon.txt');
  const denied = (pattern: RegExp, ...args: string[]) => {
    const result = f.fail(...imports(...args));
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.equal(existsSync(join(f.checkout, 'Assets/Figma')), false);
  };
  const lock = (mode: string, path = f.checkout) => {
    const db = openDatabase(f.database);
    db.prepare('DELETE FROM workspace_locks').run();
    db.prepare("INSERT INTO workspace_locks(token,path,task_id,round,agent_id,mode,acquired_at) VALUES ('token',?,'smoke',1,'agent-002',?,'now')").run(path, mode);
    db.close();
  };
  denied(/requires --task and --token/);
  denied(/LEASE_REQUIRED/, '--task', 'smoke', '--token', 'unknown');
  lock('read');
  denied(/LEASE_REQUIRED/, '--task', 'smoke', '--token', 'token');
  denied(/LOCK_BUSY/, '--standalone');
  lock('write', join(dirname(f.checkout), 'elsewhere'));
  denied(/LEASE_REQUIRED/, '--task', 'smoke', '--token', 'token');
  denied(/Use --standalone for work outside/, '--standalone', '--task', 'smoke');
  lock('unity');
  assert.equal(f.exec(...imports('--task', 'smoke', '--token', 'token')).status, 'MATCH');
  assert.equal(readFileSync(imported, 'utf8'), 'icon');
  assert.equal(existsSync(join(f.controller, 'state/projects', projectIdFor(f.checkout), 'state')), false);
  const db = openDatabase(f.database);
  db.prepare('DELETE FROM workspace_locks').run();
  db.close();
  writeFileSync(source, 'another icon');
  assert.equal(f.exec(...imports('--standalone')).imported_path, 'Assets/Figma/icon_2.txt');
});
