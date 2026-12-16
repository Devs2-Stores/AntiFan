import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LayoutIntegrityEngine } from '../../src/main/qa/scanners/layout-integrity-engine';

function findRoot(): string {
  for (let dir = __dirname; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'scripts', 'run-electron.cjs'))) return dir;
    if (path.dirname(dir) === dir) return process.cwd();
  }
}

const root = findRoot();

interface ProbeRow {
  id: string;
  dims: { vw: number; vh: number; docH: number };
  measured: boolean;
  restored: boolean;
  wallMs: number;
  stats: {
    elements: number;
    textRuns: number;
    controls: number;
    sweepSteps: number;
    truncated: boolean;
    truncatedReasons: string[];
    failedDetectors: string[];
    durationMs: number;
    phaseMs?: Record<string, number>;
  };
  findings: Array<{ kind: string; ruleId: string | null; severity: string; selector: string; details: string }>;
}

function runProbe(only?: string): { skipped: string | null; rows: Map<string, ProbeRow>; output: string } {
  const args = ['scripts/run-electron.cjs', 'test/main/layout-integrity-long-page-sweep-probe.cjs'];
  if (only) args.push(`--only=${only}`);
  const run = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
  });
  const output = `${run.stdout || ''}${run.stderr || ''}`;
  if (run.error && (run.error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') {
    return { skipped: `Electron could not start here: ${run.error.message}`, rows: new Map(), output };
  }
  if (/\[run-electron\] (spawn failed|refusing to start)/.test(output)) {
    return { skipped: `Electron could not start here: ${output.slice(-300)}`, rows: new Map(), output };
  }
  assert.strictEqual(run.status, 0, `probe exited ${run.status}; output:\n${output.slice(-2000)}`);
  assert.match(output, /\bDONE\b/, `probe did not finish cleanly; output:\n${output.slice(-1500)}`);

  const rows = new Map<string, ProbeRow>();
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('RESULT ')) continue;
    const parsed = JSON.parse(line.slice(7)) as ProbeRow;
    rows.set(parsed.id, parsed);
  }
  return { skipped: null, rows, output };
}

test('layout integrity script keeps continuous 0.8*vh stride and raises SWEEP_CAP with fail-closed time and layout guards', () => {
  const script = LayoutIntegrityEngine.getBrowserScanScript('sweep', { skipLayoutShift: true });
  assert.match(script, /const SWEEP_CAP = 200;/);
  assert.match(script, /const SWEEP_TIME_BUDGET_MS = 2000;/);
  assert.match(script, /const SWEEP_LAYOUT_DRIFT_PX = 2;/);
  assert.match(script, /const stride = Math\.max\(1, Math\.floor\(vh \* 0\.8\)\);/);
  assert.ok(script.includes('page height changed during sweep'), 'must guard against layout height drift');
  assert.ok(script.includes('sweep time budget exceeded'), 'must guard against sweep timeout');
});

test('long-page sweep offline fixtures in real Chromium: 44123px@375x667, 47337px@320x568, mid/end defects, controls, short, over-cap & layout-drift', (t) => {
  const probe = runProbe();
  if (probe.skipped) {
    t.skip(probe.skipped);
    return;
  }

  // 1. 44123px @ 375x667 negative control
  const clean375 = probe.rows.get('long-375-clean');
  assert.ok(clean375, 'missing long-375-clean');
  assert.strictEqual(clean375.dims.docH, 44123);
  assert.strictEqual(clean375.measured, true);
  assert.strictEqual(clean375.restored, true);
  assert.strictEqual(clean375.stats.truncated, false, `unexpected truncation: ${clean375.stats.truncatedReasons.join('; ')}`);
  assert.strictEqual(clean375.stats.sweepSteps, 83);
  assert.strictEqual(clean375.findings.filter((f) => f.severity === 'critical').length, 0);
  assert.ok(clean375.wallMs < 3000, `long-375-clean wallMs=${clean375.wallMs} exceeded 3000ms budget`);

  // 2. 44123px @ 375x667 mid-page and end-page defects
  const defects375 = probe.rows.get('long-375-defects');
  assert.ok(defects375, 'missing long-375-defects');
  assert.strictEqual(defects375.dims.docH, 44123);
  assert.strictEqual(defects375.stats.truncated, false);
  assert.strictEqual(defects375.stats.sweepSteps, 83);
  assert.strictEqual(defects375.restored, true);
  const crit375 = defects375.findings.filter((f) => f.severity === 'critical' && f.kind === 'occlusion');
  assert.ok(crit375.some((f) => f.selector === 'button#mid-covered-btn'), `missed mid-page defect at 375: ${JSON.stringify(crit375)}`);
  assert.ok(crit375.some((f) => f.selector === 'button#end-covered-btn'), `missed end-page defect at 375: ${JSON.stringify(crit375)}`);

  // 3. 47337px @ 320x568 negative control
  const clean320 = probe.rows.get('long-320-clean');
  assert.ok(clean320, 'missing long-320-clean');
  assert.strictEqual(clean320.dims.docH, 47337);
  assert.strictEqual(clean320.measured, true);
  assert.strictEqual(clean320.restored, true);
  assert.strictEqual(clean320.stats.truncated, false, `unexpected truncation: ${clean320.stats.truncatedReasons.join('; ')}`);
  assert.strictEqual(clean320.stats.sweepSteps, 105);
  assert.strictEqual(clean320.findings.filter((f) => f.severity === 'critical').length, 0);
  assert.ok(clean320.wallMs < 3000, `long-320-clean wallMs=${clean320.wallMs} exceeded 3000ms budget`);

  // 4. 47337px @ 320x568 mid-page, overlap boundary, and end-page bottom-bar obstruction
  const defects320 = probe.rows.get('long-320-defects');
  assert.ok(defects320, 'missing long-320-defects');
  assert.strictEqual(defects320.dims.docH, 47337);
  assert.strictEqual(defects320.stats.truncated, false);
  assert.strictEqual(defects320.stats.sweepSteps, 105);
  assert.strictEqual(defects320.restored, true);
  const crit320 = defects320.findings.filter((f) => f.severity === 'critical');
  assert.ok(crit320.some((f) => f.kind === 'occlusion' && f.selector === 'button#mid-covered-btn'), `missed mid-page defect at 320: ${JSON.stringify(crit320)}`);
  assert.ok(crit320.some((f) => f.kind === 'occlusion' && f.selector === 'button#boundary-covered-btn'), `missed overlap-boundary defect at 320: ${JSON.stringify(crit320)}`);
  assert.ok(
    crit320.some((f) => f.kind === 'sticky-obstruction' && f.selector === 'button#footer-bottom-cta' && f.details.includes('at the end of the page')),
    `missed end-page bottom-bar obstruction at 320: ${JSON.stringify(crit320)}`
  );

  // 5. Short page control
  const short375 = probe.rows.get('short-375-clean');
  assert.ok(short375, 'missing short-375-clean');
  assert.strictEqual(short375.stats.truncated, false);
  assert.strictEqual(short375.stats.sweepSteps, 3);
  assert.strictEqual(short375.findings.filter((f) => f.severity === 'critical').length, 0);
  assert.strictEqual(short375.restored, true);

  // 6. Over-cap fail-closed (100000px @ 320x568 => 221 steps > 200)
  const overCap = probe.rows.get('over-cap-320');
  assert.ok(overCap, 'missing over-cap-320');
  assert.strictEqual(overCap.dims.docH, 100000);
  assert.strictEqual(overCap.stats.truncated, true, 'over-cap page must fail closed');
  assert.strictEqual(overCap.stats.sweepSteps, 200);
  assert.ok(overCap.stats.truncatedReasons.some((r) => /sweep steps 221 > 200/.test(r)));
  assert.strictEqual(overCap.restored, true);

  // 7. Layout drift mid-sweep fail-closed (dynamic infinite-scroll height growth)
  const drift = probe.rows.get('layout-change-mid-sweep-320');
  assert.ok(drift, 'missing layout-change-mid-sweep-320');
  assert.strictEqual(drift.dims.vw, 320);
  assert.strictEqual(drift.dims.vh, 568);
  assert.strictEqual(drift.stats.truncated, true, 'mid-sweep layout expansion must fail closed');
  assert.ok(
    drift.stats.truncatedReasons.some((r) => r.includes('page height changed during sweep')),
    `expected page height drift reason, got: ${JSON.stringify(drift.stats.truncatedReasons)}`
  );
  assert.strictEqual(drift.restored, true);

  // 8. Timeout mid-sweep fail-closed (exceeds SWEEP_TIME_BUDGET_MS)
  const timeout = probe.rows.get('timeout-mid-sweep-320');
  assert.ok(timeout, 'missing timeout-mid-sweep-320');
  assert.strictEqual(timeout.dims.vw, 320);
  assert.strictEqual(timeout.dims.vh, 568);
  assert.strictEqual(timeout.stats.truncated, true, 'mid-sweep time budget overrun must fail closed');
  assert.ok(
    timeout.stats.truncatedReasons.some((r) => r.includes('sweep time budget exceeded')),
    `expected timeout reason, got: ${JSON.stringify(timeout.stats.truncatedReasons)}`
  );
  assert.ok(timeout.stats.sweepSteps < 105, 'timeout must abort sweep early');
  assert.strictEqual(timeout.restored, true);
});
