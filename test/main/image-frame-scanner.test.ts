import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { IMAGE_FRAME_LIMITS, IMAGE_FRAME_RULE_IDS, ImageFrameScanner } from '../../src/main/qa/scanners/image-frame-scanner';

function findRoot(): string {
  for (let dir = __dirname; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'scripts', 'run-electron.cjs'))) return dir;
    if (path.dirname(dir) === dir) return process.cwd();
  }
}

const root = findRoot();

test('image-crop, image-low-res and image-distorted are the rules and their limits are the documented ones', () => {
  assert.deepEqual([...IMAGE_FRAME_RULE_IDS], ['image-crop', 'image-low-res', 'image-distorted']);
  assert.equal(IMAGE_FRAME_LIMITS.maxCropShare, 0.08);
  assert.equal(IMAGE_FRAME_LIMITS.maxAspectDistortion, 0.06);
  assert.equal(IMAGE_FRAME_LIMITS.lowResWarnUpscale, 1.33);
  assert.equal(IMAGE_FRAME_LIMITS.lowResCriticalUpscale, 1.75);
  assert.equal(IMAGE_FRAME_LIMITS.lowResMaxDpr, 2);
  assert.equal(IMAGE_FRAME_LIMITS.lowResMinBoxPx, 120);
});

test('the scan script embeds its limits and the scope selector', () => {
  const plain = ImageFrameScanner.getBrowserScanScript();
  assert.ok(plain.includes('"maxCropShare":0.08'));
  assert.ok(plain.includes('"lowResCriticalUpscale":1.75'));
  assert.ok(plain.startsWith('(() =>'), 'without awaitImagesMs the scan stays synchronous');
  const scoped = ImageFrameScanner.getBrowserScanScript({ scopeSelector: '.product-card' });
  assert.ok(scoped.includes('"scopeSelector":".product-card"'));
  const waiting = ImageFrameScanner.getBrowserScanScript({ scopeSelector: '.drawer', awaitImagesMs: 99_999 });
  assert.ok(waiting.startsWith('(async () =>'));
  assert.ok(waiting.includes('setTimeout(resolve, 5000)'), 'the image wait is capped at 5 s');
});

test('normalize turns anything that is not a measured result into an unmeasured one that names every rule', () => {
  for (const raw of [null, undefined, 'x', 3]) {
    const res = ImageFrameScanner.normalize(raw);
    assert.equal(res.measured, false);
    assert.equal(res.error, 'SCAN_RETURNED_NO_OBJECT');
    assert.deepEqual(res.stats.unmeasuredRules, [...IMAGE_FRAME_RULE_IDS]);
    assert.deepEqual(res.findings, []);
  }
  const shape = ImageFrameScanner.normalize({ measured: true, findings: 'nope' });
  assert.equal(shape.measured, false);
  assert.equal(shape.error, 'SCAN_SHAPE_INVALID');
  const failed = ImageFrameScanner.normalize({ measured: false, error: 'IMAGE_FRAME_EVAL_FAILED: boom' });
  assert.equal(failed.measured, false);
  assert.equal(failed.error, 'IMAGE_FRAME_EVAL_FAILED: boom');
});

test('normalize keeps a measured result and fills the missing rule lists', () => {
  const res = ImageFrameScanner.normalize({
    measured: true,
    viewport: { width: 375, height: 667 },
    findings: [{ ruleId: 'image-crop', severity: 'warning', selector: 'img.hero', details: 'crops 30%', rect: { x: 0, y: 0, w: 10, h: 10 } }],
    stats: { imagesChecked: 1, imagesPending: 0, durationMs: 1, truncated: false, truncatedReasons: [] },
  });
  assert.equal(res.measured, true);
  assert.equal(res.findings.length, 1);
  assert.deepEqual(res.stats.measuredRules, []);
  assert.deepEqual(res.stats.unmeasuredRules, []);
});

test('image frame: crop, distortion and DPR-aware upscale are flagged, sharp, srcset-dense and lazy images are not (Electron probe)', (t) => {
  const run = spawnSync(process.execPath, ['scripts/run-electron.cjs', 'test/e2e/visual-quality-fixtures-probe.cjs', '--only=image-'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
  });
  const output = `${run.stdout || ''}${run.stderr || ''}`;
  if (run.error || !/SUMMARY fixtures=/.test(output)) {
    t.skip(`Electron could not start here: ${run.error ? run.error.message : output.slice(-300)}`);
    return;
  }
  assert.equal(run.status, 0, output.slice(-1500));
  assert.match(output, /SUMMARY fixtures=11 pass=11 fail=0/);
});
