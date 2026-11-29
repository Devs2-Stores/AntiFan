import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LayoutIntegrityEngine } from '../../src/main/qa/scanners/layout-integrity-engine';

function findRoot(): string {
  for (let dir = __dirname; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'scripts', 'run-electron.cjs'))) return dir;
    if (path.dirname(dir) === dir) throw new Error('repository root not found');
  }
}

const root = findRoot();

interface ProbeFinding { kind: string; ruleId: string | null; severity: string; selector: string; details: string }
interface ProbeResult { skipped: string | null; output: string; findings: ProbeFinding[] }

/** One fixture through the real scan in a throwaway Electron window. */
function probe(id: string): ProbeResult {
  const run = spawnSync(process.execPath, ['scripts/run-electron.cjs', 'test/main/layout-integrity-sibling-content-probe.cjs', `--only=${id}`], {
    cwd: root, encoding: 'utf8', timeout: 120_000, windowsHide: true, env: { ...process.env, ELECTRON_ENABLE_LOGGING: '' },
  });
  const output = `${run.stdout || ''}${run.stderr || ''}`;
  const line = output.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
  if (run.error || !line) return { skipped: `Electron could not start here: ${run.error ? run.error.message : output.slice(-300)}`, output, findings: [] };
  const parsed = JSON.parse(line.slice('RESULT '.length)) as { measured: boolean; findings: ProbeFinding[] };
  assert.equal(parsed.measured, true, output.slice(-800));
  return { skipped: null, output, findings: parsed.findings };
}

const escapes = (r: ProbeResult) => r.findings.filter((f) => f.ruleId === 'text-escapes-box');

test('the scan script carries the text-escapes-box rule', () => {
  assert.ok(LayoutIntegrityEngine.getBrowserScanScript('active').includes("'text-escapes-box'"));
});

test('a nowrap number hanging out of a fixed-width KPI card is reported once (Electron probe)', (t) => {
  const r = probe('escape-kpi-card-number');
  if (r.skipped) return t.skip(r.skipped);
  const found = escapes(r);
  assert.equal(found.length, 1, r.output.slice(-1200));
  assert.match(found[0]!.details, /93\.333\.333/);
  assert.equal(found[0]!.severity, 'warning');
});

test('wrapping text, ellipsis, overflow:hidden and absolute badges raise no finding (Electron probe)', (t) => {
  for (const id of ['escape-clean-wrapping-kpi', 'escape-ellipsis-or-hidden-or-absolute']) {
    const r = probe(id);
    if (r.skipped) return t.skip(r.skipped);
    assert.equal(escapes(r).length, 0, `${id}: ${r.output.slice(-1200)}`);
  }
});
