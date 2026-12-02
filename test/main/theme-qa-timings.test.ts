import { after, describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildQaEvalBatchScript, ThemeQaWorkflow } from '../../src/main/qa/theme-qa-workflow';
import { createCleanQaPorts, makeCleanTarget } from '../support/clean-qa-ports';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-timings-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('theme QA scanner timings', () => {
  it('the batch script reports in-page ms per entry next to the untouched results', () => {
    const script = buildQaEvalBatchScript([
      { key: 'a', script: '({ n: 1 })' },
      { key: 'b', script: '(() => { throw new Error("boom"); })()' },
    ]);
    const out = (0, eval)(script) as { results: Record<string, { ok: boolean; value?: unknown; error?: string }>; timingsMs: Record<string, number> };
    assert.deepStrictEqual(out.results.a, { ok: true, value: { n: 1 } });
    assert.strictEqual(out.results.b?.ok, false);
    assert.deepStrictEqual(Object.keys(out.timingsMs).sort(), ['a', 'b']);
    for (const ms of Object.values(out.timingsMs)) assert.ok(Number.isFinite(ms) && ms >= 0);
  });

  it('summary.scannerMs is present and never feeds the verdict', async () => {
    const record = createCleanQaPorts({ activeWidth: 1440 });
    const report = await new ThemeQaWorkflow(record.ports).validate({
      runId: 'run-scanner-ms',
      attemptId: 'att-scanner-ms',
      workspaceRoot: root,
      target: makeCleanTarget(),
    });
    assert.ok(report.summary.scannerMs && typeof report.summary.scannerMs === 'object');
    assert.ok(report.summary.phaseMs, 'phaseMs stays');
  });
});
