import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { buildQaEvalBatchScript, ThemeQaWorkflow } from '../../src/main/qa/theme-qa-workflow';
import { LiquidErrorScanner } from '../../src/main/qa/scanners/liquid-error-scanner';
import { LayoutOverflowEngine } from '../../src/main/qa/scanners/layout-overflow-engine';
import { LayoutIntegrityEngine } from '../../src/main/qa/scanners/layout-integrity-engine';
import { BrokenAssetScanner } from '../../src/main/qa/scanners/broken-asset-scanner';
import { DoubleEscapeScanner } from '../../src/main/qa/scanners/double-escape-scanner';
import { HsGateRules } from '../../src/main/qa/rules/hs-gate-rules';
import { ServerCrashScanner } from '../../src/main/qa/scanners/server-crash-scanner';
import { DomSemanticsScanner } from '../../src/main/qa/scanners/dom-semantics-scanner';
import { ImageFrameScanner } from '../../src/main/qa/scanners/image-frame-scanner';
import { VisualQualityScanner } from '../../src/main/qa/scanners/visual-quality-scanner';
import { createCleanQaPorts, makeCleanTarget } from '../support/clean-qa-ports';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-eval-batch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

describe('ThemeQaWorkflow eval batching, early lock release, and adaptive dense sweep', () => {
  it('compiles real scanner scripts into valid JS and isolates per-entry errors', async () => {
    const batch1 = buildQaEvalBatchScript([
      { key: 'liquid', script: LiquidErrorScanner.getBrowserScanScript() },
      { key: 'overflow', script: LayoutOverflowEngine.getBrowserScanScript('active') },
      { key: 'integrity', script: LayoutIntegrityEngine.getBrowserScanScript('active') },
    ]);
    assert.doesNotThrow(() => new vm.Script(batch1), 'Batch 1 combined script must be syntactically valid JS');

    const batch2 = buildQaEvalBatchScript([
      { key: 'assets', script: BrokenAssetScanner.getBrowserScanScript() },
      { key: 'hs', script: HsGateRules.getBrowserEvaluationScript('haravan') },
      { key: 'serverCrash', script: ServerCrashScanner.getBrowserScanScript() },
      { key: 'domSemantics', script: DomSemanticsScanner.getBrowserScanScript() },
      { key: 'imageFrame', script: ImageFrameScanner.getBrowserScanScript() },
      { key: 'visualQuality', script: VisualQualityScanner.getBrowserScanScript(), isAsync: true },
    ]);
    assert.doesNotThrow(() => new vm.Script(batch2), 'Batch 2 combined script must be syntactically valid JS');

    const isolated = buildQaEvalBatchScript([
      { key: 'syncOk', script: '(() => ({ count: 3, url: "https://x.y; // z" }))(); // trailing comment' },
      { key: 'regexOk', script: '(() => ({ matched: /a\\/b";/.test("a/b\\";") }))(); /* end */' },
      { key: 'throws', script: '(() => { throw new Error("boom"); })()' },
      { key: 'asyncOk', script: '(async () => ({ delayed: true }))()', isAsync: true },
    ]);
    const out = JSON.parse(JSON.stringify(await vm.runInNewContext(isolated, {}))) as {
      __antifanQaBatch: number;
      results: Record<string, { ok: boolean; value?: unknown; error?: string }>;
    };
    assert.equal(out.__antifanQaBatch, 1);
    assert.deepEqual(out.results.syncOk, { ok: true, value: { count: 3, url: 'https://x.y; // z' } });
    assert.deepEqual(out.results.regexOk, { ok: true, value: { matched: true } });
    assert.equal(out.results.throws?.ok, false);
    assert.match(out.results.throws?.error ?? '', /boom/);
    assert.deepEqual(out.results.asyncOk, { ok: true, value: { delayed: true } });
  });

  it('batches DOM audits into 2 eval calls and holds viewport lock until after stateMatrix and freezeMedia unfreeze', async () => {
    const record = createCleanQaPorts({ activeWidth: 375 });
    const browser = record.ports.browser as unknown as Record<string, unknown>;
    const baseEval = browser.eval as (target: unknown, script: string) => Promise<unknown>;
    const baseStateMatrix = browser.stateMatrix as (target: unknown, params: unknown) => Promise<unknown>;
    const events: string[] = [];
    const evalScriptsSeen: string[] = [];
    const denseWidthsSeen: number[][] = [];

    const liquidScript = LiquidErrorScanner.getBrowserScanScript();
    const overflowScript = LayoutOverflowEngine.getBrowserScanScript('active');
    const integrityScript = LayoutIntegrityEngine.getBrowserScanScript('active');
    const doubleEscapeScript = DoubleEscapeScanner.getBrowserScanScript();
    const assetsScript = BrokenAssetScanner.getBrowserScanScript();
    const hsScript = HsGateRules.getBrowserEvaluationScript('unknown');
    const crashScript = ServerCrashScanner.getBrowserScanScript();
    const domScript = DomSemanticsScanner.getBrowserScanScript();
    const imageFrameScript = ImageFrameScanner.getBrowserScanScript();
    const vqScript = VisualQualityScanner.getBrowserScanScript({ thresholds: { minTextPx: 12, minTapHitPx: 24 } });

    const runSubScript = async (target: unknown, key: string): Promise<{ ok: boolean; value?: unknown; error?: string }> => {
      switch (key) {
        case 'liquid': return { ok: true, value: await baseEval(target, liquidScript) };
        case 'overflow': return { ok: true, value: await baseEval(target, overflowScript) };
        case 'doubleEscape': return { ok: true, value: await baseEval(target, doubleEscapeScript) };
        case 'integrity': return { ok: true, value: await baseEval(target, integrityScript) };
        case 'assets': return { ok: true, value: await baseEval(target, assetsScript) };
        case 'hs': return { ok: true, value: await baseEval(target, hsScript) };
        case 'serverCrash': return { ok: true, value: await baseEval(target, crashScript) };
        case 'domSemantics': return { ok: true, value: await baseEval(target, domScript) };
        case 'imageFrame': return { ok: true, value: await baseEval(target, imageFrameScript) };
        case 'visualQuality': return { ok: true, value: await baseEval(target, vqScript) };
        case 'storefrontTheme': return { ok: true, value: { id: 'theme-99', role: 'unpublished' } };
        default: return { ok: false, error: `Unknown batch key: ${key}` };
      }
    };

    browser.eval = async (target: unknown, script: string) => {
      evalScriptsSeen.push(script);
      if (script.includes('__antifanQaBatch')) {
        const keyMatches = [...script.matchAll(/results\["([^"]+)"\]\s*=/g)].map((m) => m[1]!);
        const batchLabel = keyMatches.includes('liquid') ? 'eval:batch1' : 'eval:batch2';
        events.push(batchLabel);
        const results: Record<string, unknown> = {};
        for (const key of keyMatches) {
          results[key] = await runSubScript(target, key);
        }
        return { __antifanQaBatch: 1, results };
      }
      events.push('eval:single');
      return baseEval(target, script);
    };

    const baseSweep = browser.responsiveCheck as (params: { customBreakpoints?: Array<{ width: number }> }) => Promise<Record<string, unknown>>;
    browser.responsiveCheck = async (params: { customBreakpoints?: Array<{ width: number }> }) => {
      if (Array.isArray(params?.customBreakpoints)) {
        denseWidthsSeen.push(params.customBreakpoints.map((b) => b.width));
        events.push('sweep:dense');
      } else {
        events.push('sweep:standard');
      }
      return baseSweep(params);
    };

    browser.stateMatrix = async (target: unknown, params: unknown) => {
      events.push('stateMatrix');
      return baseStateMatrix(target, params);
    };
    browser.freezeMedia = async (_target: unknown, opts: { freeze?: boolean }) => {
      events.push(opts?.freeze ? 'freezeMedia:freeze' : 'freezeMedia:unfreeze');
    };

    const report = await new ThemeQaWorkflow(record.ports).validate({
      runId: 'run-batch',
      attemptId: 'att-batch',
      workspaceRoot: root,
      target: makeCleanTarget(),
      releaseViewportLock: () => {
        events.push('releaseViewportLock');
      },
    });

    assert.equal(report.summary.verdict, 'PASS');
    assert.equal(report.storefrontTheme?.id, 'theme-99');
    assert.equal(evalScriptsSeen.filter((s) => s.includes('__antifanQaBatch')).length, 2, 'must execute exactly 2 batch evals');
    assert.equal(evalScriptsSeen.filter((s) => !s.includes('__antifanQaBatch') && !s.includes('__antifanPausedSliders')).length, 0, 'no unbatched individual audit evals when batching succeeds');
    assert.deepEqual(denseWidthsSeen, [[900, 1200]], 'clean build-strict page runs the 2-width dense probe');

    const releaseCalls = events.filter((e) => e === 'releaseViewportLock');
    assert.equal(releaseCalls.length, 1, 'viewport lock must be released exactly once');
    const releaseIdx = events.indexOf('releaseViewportLock');
    assert.ok(releaseIdx > events.indexOf('sweep:dense'), 'viewport lock must release after resize sweeps');
    assert.ok(releaseIdx > events.indexOf('eval:batch2'), 'viewport lock must remain held through post-sweep Batch 2 DOM audits');
    assert.ok(releaseIdx > events.indexOf('stateMatrix'), 'viewport lock must remain held through stateMatrix');
    assert.ok(releaseIdx > events.indexOf('freezeMedia:unfreeze'), 'viewport lock must release only after freezeMedia({ freeze: false })');
  });

  it('releases viewport lock when validate throws early on aborted signal or ownership check', async () => {
    const record = createCleanQaPorts({ activeWidth: 1440 });
    let abortReleaseCount = 0;
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        new ThemeQaWorkflow(record.ports).validate({
          runId: 'run-abort',
          attemptId: 'att-abort',
          workspaceRoot: root,
          target: makeCleanTarget(),
          signal: ac.signal,
          releaseViewportLock: () => {
            abortReleaseCount += 1;
          },
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'TARGET_STALE')
    );
    assert.equal(abortReleaseCount, 1, 'aborted validate must still release viewport lock');

    let ownershipReleaseCount = 0;
    await assert.rejects(
      () =>
        new ThemeQaWorkflow(record.ports).validate({
          runId: 'run-owner',
          attemptId: 'att-owner',
          workspaceRoot: root,
          target: { ...makeCleanTarget(), tabId: '' },
          releaseViewportLock: () => {
            ownershipReleaseCount += 1;
          },
        }),
      (err: unknown) => Boolean(err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'TARGET_REQUIRED')
    );
    assert.equal(ownershipReleaseCount, 1, 'ownership failure at entry must still release viewport lock');
  });

  it('expands dense header sweep to all 5 HEADER_DENSE_BREAKPOINTS when standard widths show header risk', async () => {
    const record = createCleanQaPorts({ activeWidth: 1440 });
    const browser = record.ports.browser as unknown as Record<string, unknown>;
    const denseWidthsSeen: number[][] = [];
    const baseSweep = browser.responsiveCheck as (params: { customBreakpoints?: Array<{ width: number }> }) => Promise<{ ok: boolean; breakpoints: Record<string, Record<string, unknown>> }>;

    browser.responsiveCheck = async (params: { customBreakpoints?: Array<{ width: number }> }) => {
      if (Array.isArray(params?.customBreakpoints)) {
        denseWidthsSeen.push(params.customBreakpoints.map((b) => b.width));
        return baseSweep(params);
      }
      const res = await baseSweep(params);
      const bp1024 = res.breakpoints.w1024 as { integrity: { findings: unknown[] } };
      bp1024.integrity.findings.push({
        kind: 'spacing',
        ruleId: 'wrapped-label',
        severity: 'warning',
        selector: 'header nav a',
        details: 'Header nav link wrapped onto two lines',
      });
      return res;
    };

    await new ThemeQaWorkflow(record.ports).validate({
      runId: 'run-risk',
      attemptId: 'att-risk',
      workspaceRoot: root,
      target: makeCleanTarget(),
    });

    assert.deepEqual(denseWidthsSeen, [[700, 900, 1100, 1200, 1300]]);
  });

  it('passes skipQuiescence: true to evidence screenshot only when settleCapture completed', async () => {
    const captureCase = async (settleComplete: boolean) => {
      const record = createCleanQaPorts({ activeWidth: 1440 });
      const browser = record.ports.browser as unknown as Record<string, unknown>;
      const seenOptions: unknown[] = [];
      browser.screenshot = async (_t: unknown, _r: unknown, _a: unknown, _tab?: unknown, _pane?: unknown, opts?: unknown) => {
        seenOptions.push(opts);
        return { artifactRef: { id: 'art-screenshot', kind: 'screenshot' }, envelope: {} };
      };
      browser.settleCapture = async () => ({
        settleComplete,
        gates: { network: settleComplete, fonts: true, images: true, dom: true },
        timingsMs: { network: 1, fonts: 1, images: 1, dom: 1, total: 4 },
        brokenImages: [],
      });
      await new ThemeQaWorkflow(record.ports).validate({
        runId: `run-${settleComplete}`,
        attemptId: 'att-1',
        workspaceRoot: root,
        target: makeCleanTarget(),
      });
      return seenOptions[0];
    };

    assert.deepEqual(await captureCase(true), { skipQuiescence: true });
    assert.equal(await captureCase(false), undefined);
  });
});
