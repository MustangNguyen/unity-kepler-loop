import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runVisualQaCompare, visualQaGate, type VisualQaCase } from '../src/visual-qa.js';

function fixture(t: TestContext) {
  const state = mkdtempSync(join(tmpdir(), 'kepler-visual-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const task = 'visual-test';
  const root = join(state, 'resources', 'tasks', task);
  const intake = join(root, 'intake');
  mkdirSync(intake, { recursive: true });
  const image = (path: string, dynamic: string, staticColor: string) =>
    execFileSync('python3', ['-c', `
from PIL import Image, ImageDraw
import sys
image = Image.new("RGB", (40, 40), sys.argv[3])
ImageDraw.Draw(image).rectangle((0, 0, 19, 19), fill=sys.argv[2])
image.save(sys.argv[1])
`, join(root, path), dynamic, staticColor]);
  image('reference.png', 'red', 'white');
  image('capture.png', 'blue', 'white');
  const sha = createHash('sha256').update(readFileSync(join(root, 'reference.png'))).digest('hex');
  const item: VisualQaCase = {
    case_id: 'panel', figma_file_key: 'file', figma_revision: 'rev', figma_node_id: '1:2',
    reference_image: 'reference.png', implementation_image: 'capture.png',
    viewport: { width: 40, height: 40, scale: 1 }, thresholds: { max_difference: 0, min_similarity: 1 },
    required: true, regions: { reference_sha256: sha, whole_image_required: false,
      static: [{ id: 'frame', bbox: [0, 0, 40, 40], masks: [[0, 0, 20, 20]], min_similarity: 1 }],
      dynamic: [{ id: 'card', bbox: [0, 0, 20, 20], strategy: 'report_only', reason: 'Player data' }] },
  };
  writeFileSync(join(intake, 'figma-resource-manifest.json'), JSON.stringify({ status: 'RESOLVED' }));
  const approve = () => writeFileSync(join(intake, 'task-contract.json'), JSON.stringify({
    task_id: task, title: 'Panel', objective: 'Compare', readiness: 'READY', priority: 'medium', deadline: null,
    repository: { path: root, base_branch: 'main', target_paths: ['Assets'] },
    figma: { url: 'https://www.figma.com/design/test', frames: [] },
    design_reference: { required: true, figma_hints: {
      file_url: null, file_name: null, frame_names: [], node_names: [], descriptions: [], reference_images: [],
    } },
    visual_qa: { cases: [item] }, scope: [], out_of_scope: [], assumptions: [], blocking_questions: [],
    acceptance_criteria: [], validation_commands: [], required_evidence: [],
  }));
  approve();
  return { root, state, task, item, approve, image, compare: () => runVisualQaCompare(state, task, item.case_id) };
}

test('partitioned visual QA records dynamic diffs and scores unmasked static UI independently', t => {
  const f = fixture(t);
  const result = f.compare();
  assert.equal(result.status, 'PASS');
  assert.equal(result.whole_image?.status, 'FAIL');
  assert.equal(result.static_regions?.[0].effective_pixels, 1200);
  assert.equal(result.static_regions?.[0].similarity, 1);
  assert.equal(result.dynamic_regions?.[0].status, 'REPORT_ONLY');
  assert.equal(result.dynamic_regions?.[0].similarity, 0);
  assert.ok(result.output_sha256?.[result.static_regions?.[0].mask_image ?? '']);
  assert.ok(result.output_sha256?.[result.dynamic_regions?.[0].diff_image ?? '']);
  assert.deepEqual(visualQaGate(f.state, f.task, f.root, 1).counts, { total: 1, passed: 1, dynamic_regions: 1 });

  f.image('capture.png', 'blue', 'gray');
  assert.equal(visualQaGate(f.state, f.task, f.root, 1).status, 'BLOCKED');
  const changed = f.compare();
  assert.equal(changed.static_regions?.[0].status, 'FAIL');
  assert.equal(changed.status, 'FAIL');
});

test('partitioned visual QA blocks invalid masks, unverified fixtures and stale criteria', t => {
  const f = fixture(t);
  assert.equal(f.compare().status, 'PASS');
  f.item.regions!.static[0].min_similarity = 0.99;
  f.approve();
  assert.equal(visualQaGate(f.state, f.task, f.root, 1).status, 'BLOCKED');
  f.item.regions!.static[0].masks = [[0, 0, 40, 40]];
  f.approve();
  assert.match(f.compare().blocking_reason ?? '', /no unmasked pixels/);
  f.item.regions!.static[0].masks = [[0, 0, 20, 20]];
  f.item.regions!.dynamic[0] = { id: 'card', bbox: [0, 0, 20, 20], strategy: 'fixture',
    fixture: 'starter-card', state: 'loaded', min_similarity: 0 };
  f.approve();
  assert.equal(f.compare().dynamic_regions?.[0].status, 'BLOCKED');
});

test('passing asset-region pixels do not satisfy the binding criterion', t => {
  const f = fixture(t);
  f.item.asset_regions = [{ figma_node_id: '2:3', bbox: [20, 20, 20, 20], required_asset_id: 'card',
    min_similarity: 1, usage_id: 'card-1' }];
  f.approve();
  const result = f.compare();
  assert.equal(result.asset_regions?.[0].status, 'PASS');
  assert.equal(result.asset_regions?.[0].binding_status, 'BLOCKED');
  assert.equal(result.status, 'BLOCKED');
});

test('an evidence registration error is reported beside the verdict and releases the database', t => {
  const f = fixture(t);
  // This state has no task row, so the evidence table rejects the insert.
  const failed = f.compare();
  assert.equal(failed.status, 'PASS');
  assert.equal(failed.evidence_registered, false);
  assert.match(String(failed.evidence_error), /FOREIGN KEY/);
  rmSync(join(f.state, 'state'), { recursive: true });
});
