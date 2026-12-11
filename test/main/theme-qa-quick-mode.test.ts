import { after, describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { parseQaValidateOptions, registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { ThemeQaWorkflow, type ThemeQaReport, type ThemeQaValidateInput } from '../../src/main/qa/theme-qa-workflow';
import { boundQaReportResponse } from '../../src/main/qa/qa-response-bounds';
import { LayoutIntegrityEngine } from '../../src/main/qa/scanners/layout-integrity-engine';
import { LayoutOverflowEngine } from '../../src/main/qa/scanners/layout-overflow-engine';
import { LiquidErrorScanner } from '../../src/main/qa/scanners/liquid-error-scanner';
import { BrokenAssetScanner } from '../../src/main/qa/scanners/broken-asset-scanner';
import type { BrowserTarget, CapabilityRequestContext } from '../../src/shared/control-plane-contracts';
import { CapabilityError } from '../../src/shared/control-plane-contracts';
import {
  buildDomQuietScript,
  CaptureSettleGate,
  createBrowserSettlePredicates,
  type VisualSettleReceipt,
} from '../../src/main/verification/capture-settle';
import { createCleanQaPorts, makeCleanTarget } from '../support/clean-qa-ports';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-quick-mode-'));
fs.mkdirSync(path.join(root, 'layout'), { recursive: true });
fs.writeFileSync(path.join(root, 'layout', 'theme.liquid'), '<html></html>', 'utf8');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const defaultOptions = {
  runtime: { mode: 'standalone' as const, lifecycle: 'active' as const },
  projectId: 'project-12345678901234567890',
  workspaceId: 'workspace-12345678901234567890',
  runtimeId: 'binding-12345678901234567890',
};

const boundContext = (): CapabilityRequestContext => {
  const target: BrowserTarget = {
    projectId: defaultOptions.projectId,
    workspaceId: defaultOptions.workspaceId,
    runtimeId: defaultOptions.runtimeId,
    tabId: 'tab-1',
    browserEpoch: 1,
    documentGeneration: 1,
  };
  return {
    lease: {
      token: 'token-1',
      runtimeId: target.runtimeId,
      expiresAt: Date.now() + 60000,
      projectId: target.projectId,
      workspaceId: target.workspaceId,
      protocolVersion: 1,
      hostEpoch: 1,
      ownerPid: process.pid,
      issuedAt: Date.now(),
    },
    leaseToken: 'token-1',
    projectId: target.projectId,
    workspaceId: target.workspaceId,
    browserTarget: target,
    grant: 'read',
  };
};

const RAW_PASS = {
  desktop: { mismatchPercent: 0.2, passed: true },
  tablet: { mismatchPercent: 0.3, passed: true },
  mobile: { mismatchPercent: 0.4, passed: true },
};

const ALL_RECEIPTS = {
  desktop: 'compare-receipt',
  tablet: 'compare-receipt',
  mobile: 'compare-receipt',
} as const;

describe('theme.qa_validate Quick QA lane (mode: quick | certified)', () => {
  it('defaults to full certified mode when mode is omitted (100% backward-compatible)', async () => {
    const record = createCleanQaPorts({ activeWidth: 1440 });
    let screenshotCalls = 0;
    const browser = record.ports.browser as unknown as Record<string, unknown>;
    const baseShot = browser.screenshot as (...args: unknown[]) => Promise<unknown>;
    browser.screenshot = async (...args: unknown[]) => {
      screenshotCalls++;
      return baseShot(...args);
    };

    const report = await new ThemeQaWorkflow(record.ports).validate({
      runId: 'run-default-cert',
      attemptId: 'att-default-cert',
      workspaceRoot: root,
      target: makeCleanTarget(),
      greenfield: { reason: 'new theme, no baseline promoted yet' },
    });

    assert.strictEqual(report.qaMode, 'certified');
    assert.strictEqual(report.summary.qaMode, 'certified');
    assert.strictEqual(report.summary.verdict, 'PASS');
    assert.strictEqual(report.summary.certification, 'CERTIFIED');
    assert.strictEqual(report.summary.certificationTier, 'CERTIFIED');
    assert.ok(record.sweepScripts.length > 0, 'certified mode must run the 7-width responsive sweep');
    assert.strictEqual(record.stateMatrixCalls.length, 1, 'certified build-strict mode must run stateMatrix');
    assert.strictEqual(screenshotCalls, 1, 'certified mode must capture diagnostic screenshot');
    assert.ok((report.viewportsTested?.length ?? 0) >= 7, 'certified mode must record all 7 sweep widths');
    assert.ok((report.summary.readAs ?? '').startsWith('Certified for the whole page'));
  });

  it('mode="quick" scans only 1 active viewport, skips heavy sweeps/visual-quality/state-matrix, and labels STRUCTURAL_QUICK', async () => {
    const record = createCleanQaPorts({ activeWidth: 1440 });
    let screenshotCalls = 0;
    const settleCalls: Array<Record<string, unknown>> = [];
    const browser = record.ports.browser as unknown as Record<string, unknown>;
    browser.screenshot = async () => {
      screenshotCalls++;
      return { artifactRef: { id: 'art-screenshot', kind: 'screenshot' }, envelope: {} };
    };
    browser.settleCapture = async (_target: unknown, _pane: unknown, _clip: unknown, options: Record<string, unknown>) => {
      settleCalls.push(options);
      return {
        settleComplete: true,
        gates: { network: true, fonts: true, images: true, dom: true },
        timingsMs: { network: 1, fonts: 1, images: 1, dom: 1, total: 4 },
        brokenImages: [],
      } as VisualSettleReceipt;
    };

    const report = await new ThemeQaWorkflow(record.ports).validate({
      runId: 'run-quick-clean',
      attemptId: 'att-quick-clean',
      workspaceRoot: root,
      target: makeCleanTarget(),
      mode: 'quick',
    });

    assert.strictEqual(report.qaMode, 'quick');
    assert.strictEqual(report.summary.qaMode, 'quick');
    assert.strictEqual(report.summary.verdict, 'PASS');
    assert.strictEqual(report.summary.passed, true);
    assert.strictEqual(report.summary.certification, 'STRUCTURAL');
    assert.strictEqual(report.summary.certificationTier, 'STRUCTURAL_QUICK');
    assert.strictEqual(report.summary.certificationBasis, undefined);
    assert.notStrictEqual(report.summary.certification, 'CERTIFIED');
    assert.deepStrictEqual(report.findings?.evidenceGaps ?? [], []);
    assert.strictEqual(record.sweepScripts.length, 0, 'quick mode must not run 7-width responsiveCheck');
    assert.strictEqual(record.denseSweepScripts.length, 0, 'quick mode must not run dense header sweep');
    assert.strictEqual(record.stateMatrixCalls.length, 0, 'quick mode must not run stateMatrix');
    assert.strictEqual(screenshotCalls, 0, 'quick mode skips diagnostic screenshot capture');
    assert.ok(
      !record.evalScripts.some((s) => s.includes('floating-widget-overlap') || s.includes('image-low-res')),
      'quick mode must skip visual-quality and image-frame scanners',
    );
    assert.deepStrictEqual(report.viewportsTested, [{ name: 'desktop', width: 1440, source: 'active' }]);
    assert.strictEqual(report.checklist.responsive, 'UNMEASURED');
    assert.strictEqual(report.coverage.measured, report.coverage.expected);
    assert.strictEqual(settleCalls.length, 1);
    assert.strictEqual(settleCalls[0]?.totalTimeoutMs, 1200);
    assert.strictEqual(settleCalls[0]?.networkTimeoutMs, 500);
    assert.strictEqual(settleCalls[0]?.quick, true);
    assert.ok((report.summary.readAs ?? '').startsWith('STRUCTURAL_QUICK (mode="quick"): NOT a 7-width CERTIFIED approval'));
    assert.ok((report.summary.certificationReasons ?? []).some((r) => r.includes('mode="quick"')));
  });

  it('mode="quick" still catches critical Liquid, layout integrity, overflow, broken asset, and console/network errors', async () => {
    const runQuickWithFault = async (
      fault: 'liquid' | 'integrity' | 'overflow' | 'asset' | 'console',
    ): Promise<ThemeQaReport> => {
      const record = createCleanQaPorts({ activeWidth: 375 });
      const browser = record.ports.browser as unknown as Record<string, unknown>;
      const baseEval = browser.eval as (target: unknown, script: string) => Promise<unknown>;
      const liquidScript = LiquidErrorScanner.getBrowserScanScript();
      const integrityScript = LayoutIntegrityEngine.getBrowserScanScript('active');
      const overflowScript = LayoutOverflowEngine.getBrowserScanScript('active');
      const assetScript = BrokenAssetScanner.getBrowserScanScript();

      browser.eval = async (target: unknown, script: string) => {
        if (fault === 'liquid' && script === liquidScript) {
          return {
            hasErrors: true,
            errors: [{ type: 'runtime_error', message: 'Liquid error: undefined variable', selector: 'main.hero' }],
            scannedElementsCount: 15,
          };
        }
        if (fault === 'integrity' && script === integrityScript) {
          return {
            measured: true,
            viewport: { name: 'active', width: 375, height: 812 },
            findings: [{ kind: 'overlap', severity: 'critical', selector: 'header .nav', details: 'Nav overlaps CTA button' }],
            stats: { elements: 20, textRuns: 6, controls: 4, sweepSteps: 1, truncated: false, truncatedReasons: [], failedDetectors: [], durationMs: 2, cls: 0 },
          };
        }
        if (fault === 'overflow' && script === overflowScript) {
          return {
            measured: true,
            viewport: { name: 'mobile', width: 375, height: 812 },
            hasOverflow: true,
            deltaX: 48,
            scrollWidth: 423,
            clientWidth: 375,
            culprits: [{ selector: '.wide-banner', deltaX: 48, boundingBox: { x: 0, y: 0, width: 423, height: 200 } }],
          };
        }
        if (fault === 'asset' && script === assetScript) {
          return {
            hasBrokenAssets: true,
            brokenAssets: [{ type: 'image', url: 'https://store.example.com/missing.jpg', reason: 'naturalWidth=0', elementSelector: 'img.hero' }],
            totalImagesScanned: 5,
            totalStylesheetsScanned: 1,
          };
        }
        return baseEval(target, script);
      };

      if (fault === 'console') {
        browser.diagnostics = () => ({
          console: [{ level: 3, message: 'TypeError: Cannot read properties of null', sourceId: 'https://store.example.com/assets/theme.js', isFirstParty: true }],
          failures: [],
        });
      }

      const report = await new ThemeQaWorkflow(record.ports).validate({
        runId: `run-quick-${fault}`,
        attemptId: `att-quick-${fault}`,
        workspaceRoot: root,
        target: makeCleanTarget(),
        mode: 'quick',
      });
      assert.strictEqual(record.sweepScripts.length, 0);
      assert.deepStrictEqual(report.viewportsTested, [{ name: 'mobile', width: 375, source: 'active' }]);
      return report;
    };

    for (const fault of ['liquid', 'integrity', 'overflow', 'asset', 'console'] as const) {
      const report = await runQuickWithFault(fault);
      assert.strictEqual(report.summary.verdict, 'FAIL', `quick mode must fail on ${fault}`);
      assert.strictEqual(report.summary.passed, false);
      assert.ok(report.summary.criticalCount >= 1, `quick mode must count critical finding for ${fault}`);
      assert.strictEqual(report.qaMode, 'quick');
      assert.strictEqual(report.summary.certification, 'STRUCTURAL');
      assert.strictEqual(report.summary.certificationTier, 'STRUCTURAL_QUICK');
      assert.ok((report.summary.readAs ?? '').startsWith('Failed (STRUCTURAL_QUICK, mode="quick"):'));
    }
  });

  it('mode="quick" NEVER returns CERTIFIED or CERTIFIED_SCOPED even with receipt-backed baselines, greenfield, or scope', async () => {
    const cases: Array<{ label: string; input: Partial<ThemeQaValidateInput> }> = [
      { label: 'receipt-backed baselines', input: { viewports: RAW_PASS, viewportProvenance: { ...ALL_RECEIPTS } } },
      { label: 'greenfield declaration', input: { greenfield: { reason: 'new theme, no baseline promoted yet' } } },
      { label: 'declared scope', input: { viewports: RAW_PASS, viewportProvenance: { ...ALL_RECEIPTS }, scope: { selectors: ['main.product-main'], files: ['sections/product.liquid'] } } },
    ];

    for (const testCase of cases) {
      const record = createCleanQaPorts({ activeWidth: 1440 });
      const report = await new ThemeQaWorkflow(record.ports).validate({
        runId: 'run-quick-honest',
        attemptId: 'att-quick-honest',
        workspaceRoot: root,
        target: makeCleanTarget(),
        mode: 'quick',
        ...testCase.input,
      });

      assert.strictEqual(record.sweepScripts.length, 0, `${testCase.label}: quick mode must not sweep`);
      assert.strictEqual(report.qaMode, 'quick');
      assert.strictEqual(report.summary.qaMode, 'quick');
      assert.strictEqual(report.summary.certification, 'STRUCTURAL', `${testCase.label}: must never certify`);
      assert.strictEqual(report.summary.certificationTier, 'STRUCTURAL_QUICK');
      assert.strictEqual(report.summary.certificationBasis, undefined);
      assert.strictEqual(report.qaMatrix?.passed, false, `${testCase.label}: qaMatrix must never claim certified pass`);
    }
  });

  it('validates mode option, exposes schema parity, persists honest quick receipt, and survives response bounding', async () => {
    assert.strictEqual(parseQaValidateOptions({ mode: 'quick' }).mode, 'quick');
    assert.strictEqual(parseQaValidateOptions({ mode: 'certified' }).mode, 'certified');
    assert.strictEqual(parseQaValidateOptions({}).mode, undefined);
    assert.throws(
      () => parseQaValidateOptions({ mode: 'fast' }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT',
    );

    const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-quick-cap-'));
    fs.mkdirSync(path.join(wsRoot, 'layout'), { recursive: true });
    fs.writeFileSync(path.join(wsRoot, 'layout', 'theme.liquid'), '<html></html>', 'utf8');
    try {
      const record = createCleanQaPorts({ activeWidth: 1440, tabUrl: 'https://store.example.com/' });
      const bound = new BrowserControlPort({
        getTabList: () => [{ id: 'tab-1', url: 'https://store.example.com/' }],
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      });
      const catalogue = new CapabilityCatalogue(defaultOptions);
      registerBrowserCapabilities(catalogue, bound, new ThemeQaWorkflow(record.ports), () => wsRoot);

      const schemaProps = (catalogue.get('theme.qa_validate')?.inputSchema as { properties?: Record<string, unknown> })?.properties;
      assert.deepStrictEqual(
        { type: (schemaProps?.mode as { type?: unknown })?.type, enum: (schemaProps?.mode as { enum?: unknown })?.enum },
        { type: 'string', enum: ['quick', 'certified'] },
      );

      const report = (await catalogue.dispatch(
        'theme.qa_validate',
        { tabId: 'tab-1', workspaceRoot: wsRoot, mode: 'quick' },
        boundContext(),
      )) as ThemeQaReport;

      assert.strictEqual(report.qaMode, 'quick');
      assert.strictEqual(report.summary.certification, 'STRUCTURAL');
      assert.strictEqual(report.summary.certificationTier, 'STRUCTURAL_QUICK');
      assert.strictEqual(record.sweepScripts.length, 0);

      const receiptDir = path.join(wsRoot, '.antifan', 'qa-receipts');
      const files = fs.readdirSync(receiptDir).filter((name) => name.endsWith('.json'));
      assert.strictEqual(files.length, 1);
      const receipt = JSON.parse(fs.readFileSync(path.join(receiptDir, files[0]!), 'utf8')) as Record<string, unknown>;
      assert.strictEqual(receipt.qaMode, 'quick');
      assert.strictEqual(receipt.certification, 'STRUCTURAL');
      assert.strictEqual(receipt.certificationTier, 'STRUCTURAL_QUICK');
      assert.strictEqual(receipt.scope, 'quick');
      assert.strictEqual(receipt.verdict, 'QA_PASSED');

      const heavy = {
        ...report,
        filler: Array.from({ length: 4000 }, (_, i) => ({ i, text: 'x'.repeat(60) })),
      };
      const bounded = boundQaReportResponse(heavy, 4096) as Record<string, unknown>;
      assert.strictEqual(bounded.qaMode, 'quick');
      assert.strictEqual((bounded.summary as Record<string, unknown>).certificationTier, 'STRUCTURAL_QUICK');
    } finally {
      fs.rmSync(wsRoot, { recursive: true, force: true });
    }
  });

  it('mode="quick" never stalls on background tabs with suspended rAF or throttled reload/settle (<2s)', async () => {
    // 1. Verify quick DOM-quiet script never touches rAF and resolves in one micro-tick even when rAF hangs forever.
    let rafCalls = 0;
    const hungRafSandbox = vm.createContext({
      document: { readyState: 'complete', visibilityState: 'hidden', hidden: true },
      requestAnimationFrame: () => {
        rafCalls++;
        return 1; // intentionally never fires (simulates Chromium background-tab rAF suspension)
      },
      setInterval: () => {
        throw new Error('quick domQuiet must not use setInterval polling');
      },
      setTimeout,
      clearTimeout,
    });
    const tScript0 = Date.now();
    const domQuietScript = buildDomQuietScript(150, { quick: true });
    const domQuietOk = await vm.runInContext(domQuietScript, hungRafSandbox);
    assert.strictEqual(domQuietOk, true);
    assert.strictEqual(rafCalls, 0, 'quick domQuiet must skip requestAnimationFrame completely');
    assert.ok(Date.now() - tScript0 < 100, `quick domQuiet took ${Date.now() - tScript0}ms`);

    // 2. Verify CaptureSettleGate.evaluate with quick:true bounds hung predicates concurrently via Promise.race.
    const predicates = createBrowserSettlePredicates(
      {
        evalJs: async (script: string) => {
          if (script.includes('document.fonts')) return true;
          if (script.includes('document.images')) return { settled: true, brokenImages: [] };
          return await vm.runInContext(script, hungRafSandbox);
        },
      },
      'tab-bg',
      'desktop',
      { requireNetworkTracker: false },
    );
    const tGate0 = Date.now();
    const gateReceipt = await CaptureSettleGate.evaluate(predicates, {
      networkTimeoutMs: 500,
      fontsTimeoutMs: 300,
      imagesTimeoutMs: 500,
      domTimeoutMs: 150,
      totalTimeoutMs: 1200,
      quick: true,
    });
    assert.strictEqual(gateReceipt.settleComplete, true);
    assert.strictEqual(rafCalls, 0);
    assert.ok(Date.now() - tGate0 < 250, `quick CaptureSettleGate took ${Date.now() - tGate0}ms`);

    // 3. Verify ThemeQaWorkflow mode="quick" skips trackerIsolation/freezeMedia, bounds reload, and caps a hung rAF settle <2s while keeping 100% critical detectors.
    const record = createCleanQaPorts({ activeWidth: 1440 });
    const reloadOptionsSeen: Array<Record<string, unknown> | undefined> = [];
    let trackerIsolationCalls = 0;
    let freezeMediaCalls = 0;
    record.ports.trackerIsolation = async () => {
      trackerIsolationCalls++;
      return { active: true };
    };
    const browser = record.ports.browser as unknown as Record<string, unknown>;
    browser.freezeMedia = async () => {
      freezeMediaCalls++;
      return { frozen: true };
    };
    const liquidScript = LiquidErrorScanner.getBrowserScanScript();
    const baseEval = browser.eval as (target: unknown, script: string) => Promise<unknown>;
    browser.eval = async (target: unknown, script: string) => {
      if (script === liquidScript) {
        return {
          hasErrors: true,
          errors: [{ type: 'runtime_error', message: 'Liquid error: bg-tab fault', selector: 'main' }],
          scannedElementsCount: 10,
        };
      }
      return baseEval(target, script);
    };
    // Case A: hung settleCapture (simulating rAF hang on background tab) + fast reload
    record.ports.reload = async (target, options) => {
      reloadOptionsSeen.push(options as Record<string, unknown> | undefined);
      return { reloaded: true, target: { ...target, documentGeneration: (target.documentGeneration ?? 1) + 1 } };
    };
    browser.settleCapture = () =>
      new Promise<VisualSettleReceipt>((resolve) => {
        const t = setTimeout(
          () => resolve({ settleComplete: true, gates: { network: true, fonts: true, images: true, dom: true }, timingsMs: { network: 0, fonts: 0, images: 0, dom: 10000, total: 10000 }, brokenImages: [] }),
          10_000,
        );
        t.unref();
      });

    const tHungSettle0 = Date.now();
    const reportA = await new ThemeQaWorkflow(record.ports).validate({
      runId: 'run-quick-bg-settle',
      attemptId: 'att-quick-bg-settle',
      workspaceRoot: root,
      target: makeCleanTarget(),
      mode: 'quick',
    });
    const elapsedA = Date.now() - tHungSettle0;
    assert.ok(elapsedA < 2000, `mode="quick" stalled ${elapsedA}ms on hung background settle (must be <2000ms)`);
    assert.strictEqual(trackerIsolationCalls, 0, 'quick mode must skip trackerIsolation CDP overhead');
    assert.strictEqual(freezeMediaCalls, 0, 'quick mode must skip freezeMedia/render-surface overhead');
    assert.strictEqual(reloadOptionsSeen[0]?.timeoutMs, 1000);
    assert.strictEqual(reloadOptionsSeen[0]?.softTimeout, true);
    assert.strictEqual(reportA.summary.verdict, 'FAIL', 'critical Liquid detector must still fail even after bounded settle');
    assert.strictEqual(reportA.summary.certificationTier, 'STRUCTURAL_QUICK');

    // Case B: hung reload (simulating 25-33s background-tab reload stall) + quick settle
    record.ports.reload = () =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ reloaded: true, target: makeCleanTarget() }), 10_000);
        t.unref();
      });
    browser.settleCapture = async () =>
      ({ settleComplete: true, gates: { network: true, fonts: true, images: true, dom: true }, timingsMs: { network: 1, fonts: 1, images: 1, dom: 1, total: 4 }, brokenImages: [] }) as VisualSettleReceipt;

    const tHungReload0 = Date.now();
    const reportB = await new ThemeQaWorkflow(record.ports).validate({
      runId: 'run-quick-bg-reload',
      attemptId: 'att-quick-bg-reload',
      workspaceRoot: root,
      target: makeCleanTarget(),
      mode: 'quick',
    });
    const elapsedB = Date.now() - tHungReload0;
    assert.ok(elapsedB < 2000, `mode="quick" stalled ${elapsedB}ms on hung background reload (must be <2000ms)`);
    assert.strictEqual(reportB.summary.verdict, 'FAIL', 'critical Liquid detector must still catch faults after bounded reload');
    assert.strictEqual(reportB.summary.certificationTier, 'STRUCTURAL_QUICK');
  });
});
