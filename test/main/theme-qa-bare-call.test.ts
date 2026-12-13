import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { ThemeQaWorkflow, type ThemeQaReport } from '../../src/main/qa/theme-qa-workflow';
import type { BrowserTarget, CapabilityRequestContext } from '../../src/shared/control-plane-contracts';
import { createCleanQaPorts, makeCleanTarget, type CleanPortsOptions } from '../support/clean-qa-ports';

const defaultOptions = {
  runtime: { mode: 'standalone' as const, lifecycle: 'active' as const },
  projectId: 'project-12345678901234567890',
  workspaceId: 'workspace-12345678901234567890',
  runtimeId: 'binding-12345678901234567890',
};

const withThemeRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-bare-call-'));
  fs.mkdirSync(path.join(root, 'layout'), { recursive: true });
  fs.writeFileSync(path.join(root, 'layout', 'theme.liquid'), '<html></html>');
  try {
    return await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

/** Neither a profile nor thresholds: exactly what a tool call that names neither sends. */
const bareValidate = (options: CleanPortsOptions, root: string) => {
  const record = createCleanQaPorts(options);
  const workflow = new ThemeQaWorkflow(record.ports);
  return workflow
    .validate({ runId: 'run-bare', attemptId: 'att-bare', workspaceRoot: root, target: makeCleanTarget() })
    .then((report) => ({ report, record }));
};

const boundContext = (): CapabilityRequestContext => {
  const target: BrowserTarget = { projectId: defaultOptions.projectId, workspaceId: defaultOptions.workspaceId, runtimeId: defaultOptions.runtimeId, tabId: 'tab-1', browserEpoch: 1, documentGeneration: 1 };
  return { lease: { token: 'token-1', runtimeId: target.runtimeId, expiresAt: Date.now() + 60000, projectId: target.projectId, workspaceId: target.workspaceId, protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now() }, leaseToken: 'token-1', projectId: target.projectId, workspaceId: target.workspaceId, browserTarget: target, grant: 'read' };
};

describe('bare theme QA call', () => {
  it('grades a clean page PASS under build-strict with the built-in thresholds and no unmeasured-rules gap', async () => {
    await withThemeRoot(async (root) => {
      const { report } = await bareValidate({ activeWidth: 375 }, root);
      const gaps = report.findings?.evidenceGaps ?? [];
      assert.strictEqual(report.profile, 'build-strict');
      assert.strictEqual(report.thresholdsSource, 'default');
      assert.strictEqual(report.summary.thresholdsSource, 'default');
      assert.deepStrictEqual(gaps, [], `a clean page must carry no evidence gap, got: ${gaps.join(' | ')}`);
      assert.strictEqual(report.summary.verdict, 'PASS');
      assert.strictEqual(report.summary.passed, true);
      assert.ok(!gaps.some((gap) => /Registry rules unmeasured/i.test(gap)));
      assert.ok(report.measuredRules.includes('font-below-min'), 'registry rules must have been measured');
      assert.ok(report.measuredRules.includes('title-scale') && report.measuredRules.includes('input-height-band'));
      assert.ok(report.measuredRules.includes('image-crop'));
    });
  });

  it('reaches QA_PASSED on the receipt when the tool is called with no profile and no thresholds', async () => {
    await withThemeRoot(async (root) => {
      const { ports } = createCleanQaPorts({ activeWidth: 375, tabUrl: 'https://store.example.com/' });
      const bound = new BrowserControlPort({
        getTabList: () => [{ id: 'tab-1', url: 'https://store.example.com/' }],
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      });
      const catalogue = new CapabilityCatalogue(defaultOptions);
      registerBrowserCapabilities(catalogue, bound, new ThemeQaWorkflow(ports), () => root);
      const report = (await catalogue.dispatch('theme.qa_validate', { tabId: 'tab-1', workspaceRoot: root }, boundContext())) as ThemeQaReport;
      const receiptDir = path.join(root, '.antifan', 'qa-receipts');
      const files = fs.existsSync(receiptDir) ? fs.readdirSync(receiptDir).filter((name) => name.endsWith('.json')) : [];
      assert.strictEqual(files.length, 1, 'the call must leave exactly one receipt');
      const receipt = JSON.parse(fs.readFileSync(path.join(receiptDir, files[0]!), 'utf8')) as Record<string, unknown>;
      assert.strictEqual(receipt.profile, 'build-strict');
      assert.strictEqual(receipt.thresholdsSource, 'default');
      assert.strictEqual(receipt.verdict, 'QA_PASSED', `report gaps: ${(report.findings?.evidenceGaps ?? []).join(' | ')}`);
    });
  });

  it('does not report tap targets as ungraded when the tab is desktop-wide but the sweep measured 375', async () => {
    await withThemeRoot(async (root) => {
      const { report, record } = await bareValidate({ activeWidth: 1440 }, root);
      const gaps = report.findings?.evidenceGaps ?? [];
      assert.ok(!gaps.some((gap) => /Tap targets not graded/i.test(gap)), `unexpected gap: ${gaps.join(' | ')}`);
      assert.ok(record.sweepScripts.length > 0, 'the sweep must have run');
      assert.ok(record.sweepScripts.every((script) => script.includes('font-below-min')), 'every sweep reading must carry the visual-quality scan under build-strict');
      assert.strictEqual(report.summary.verdict, 'PASS');
    });
  });

  it('keeps a 320px-only failure, groups repeated contact across widths and names the affected widths', async () => {
    await withThemeRoot(async (root) => {
      const record = createCleanQaPorts({ activeWidth: 375 });
      const browser = record.ports.browser as unknown as Record<string, unknown>;
      const sweep = browser.responsiveCheck as (args: unknown) => Promise<{ breakpoints: Record<string, { integrity: { visualQuality: { findings: unknown[] } } }> }>;
      browser.responsiveCheck = async (args: unknown) => {
        const result = await sweep(args);
        for (const w of [320, 768, 1440]) {
          const vq = result.breakpoints[`w${w}`]?.integrity.visualQuality;
          if (!vq) continue;
          vq.findings.push(w === 320
            ? { ruleId: 'contrast-low', selector: 'label', details: 'contrast 2:1', severity: 'warning' }
            : { ruleId: 'control-label-gap', selector: '.mode', details: 'touching labels', severity: 'warning', measured: { gapPx: 0 } });
        }
        return result;
      };
      const report = await new ThemeQaWorkflow(record.ports).validate({ runId: 'run-widths', attemptId: 'a', workspaceRoot: root, target: makeCleanTarget() });
      assert.strictEqual(report.summary.verdict, 'FAIL');
      assert.strictEqual(report.summary.criticalCount, 2);
      assert.deepStrictEqual(report.findings?.visualQuality?.findings.map((f) => [f.ruleId, f.measured?.viewportWidths]), [
        ['contrast-low', [320]], ['control-label-gap', [768, 1440]],
      ]);
    });
  });

  it('does not let a clean sweep mask a failed active scanner or accept a mis-sized tablet', async () => {
    await withThemeRoot(async (root) => {
      const record = createCleanQaPorts({ activeWidth: 1440 });
      const browser = record.ports.browser as unknown as Record<string, unknown>;
      const baseEval = browser.eval as (target: BrowserTarget, script: string) => Promise<unknown>;
      browser.eval = (target: BrowserTarget, script: string) => script.includes('floating-widget-overlap')
        ? { measured: false, error: 'surface lost' } : baseEval(target, script);
      const sweep = browser.responsiveCheck as (args: unknown) => Promise<{ breakpoints: Record<string, { integrity: { visualQuality?: { viewport: { width: number } } } }> }>;
      browser.responsiveCheck = async (args: unknown) => {
        const result = await sweep(args);
        const tablet = result.breakpoints.w768?.integrity.visualQuality;
        if (tablet) tablet.viewport.width = 1440;
        return result;
      };
      const report = await new ThemeQaWorkflow(record.ports).validate({ runId: 'run-lost', attemptId: 'a', workspaceRoot: root, target: makeCleanTarget() });
      assert.strictEqual(report.summary.verdict, 'INCONCLUSIVE');
      assert.strictEqual(report.summary.certification, 'STRUCTURAL');
      assert.match(report.findings?.evidenceGaps?.join(' ') ?? '', /surface lost/);
      assert.match(report.findings?.evidenceGaps?.join(' ') ?? '', /768/);
    });
  });

  it('applies visual verdicts and waivers to open panels, not just the initial page', async () => {
    await withThemeRoot(async (root) => {
      const record = createCleanQaPorts();
      const browser = record.ports.browser as unknown as Record<string, unknown>;
      const matrix = browser.stateMatrix as () => Promise<object>;
      const panel = { trigger: '#open', failures: [], status: 'PASS', open: { opened: true } };
      const validate = (waive = false) => new ThemeQaWorkflow(record.ports).validate({
        runId: 'run-panel', attemptId: 'a', workspaceRoot: root, target: makeCleanTarget(),
        waivers: waive ? [{ rule: 'control-label-inset', reason: 'accepted edge treatment' }] : [],
      });
      browser.stateMatrix = async () => ({ ...await matrix(), triggers: [{ ...panel, visualQuality: [
        { ruleId: 'control-label-inset', selector: '.chip', details: 'text touches fill', severity: 'warning', measured: { minInsetPx: 0 } },
      ] }] });
      const failed = await validate();
      assert.strictEqual(failed.summary.verdict, 'FAIL');
      assert.match(failed.findings?.strictFailures?.[0]?.message ?? '', /#open/);
      assert.strictEqual((await validate(true)).summary.verdict, 'PASS');
      browser.stateMatrix = async () => ({ ...await matrix(), triggers: [panel] });
      assert.strictEqual((await validate()).summary.verdict, 'INCONCLUSIVE');
    });
  });

  it('completes a single 768px build-strict check without claiming mobile evidence', async () => {
    await withThemeRoot(async (root) => {
      const record = createCleanQaPorts({ activeWidth: 768, requestedWidth: 768, observedWidth: 768 });
      const report = await new ThemeQaWorkflow(record.ports).validate({
        runId: 'run-tablet', attemptId: 'att-tablet', workspaceRoot: root, target: makeCleanTarget(),
        multiBreakpoint: false,
      });
      assert.strictEqual(report.execution, 'COMPLETED', report.findings?.evidenceGaps?.join(' | '));
      assert.strictEqual(report.summary.verdict, 'PASS');
      assert.strictEqual(report.summary.responsive, 'UNMEASURED');
      assert.strictEqual(report.summary.certification, 'STRUCTURAL');
      assert.strictEqual(record.sweepScripts.length, 0);
    });
  });

  it('still reports the tap-target gap when the sweep carried no touch-width visual-quality reading', async () => {
    await withThemeRoot(async (root) => {
      const { report } = await bareValidate({ activeWidth: 1440, sweepVisualQuality: false }, root);
      const gaps = report.findings?.evidenceGaps ?? [];
      assert.ok(gaps.some((gap) => /Tap targets not graded/i.test(gap)), 'a desktop-only reading cannot vouch for tap targets');
      assert.notStrictEqual(report.summary.verdict, 'PASS');
    });
  });

  it('runs the state matrix with the product opt-in on a product page and without it elsewhere', async () => {
    await withThemeRoot(async (root) => {
      const product = await bareValidate({ activeWidth: 375, tabUrl: 'https://store.example.com/products/demo' }, root);
      assert.deepStrictEqual(product.record.stateMatrixCalls, [{ maxTriggers: 6, reuseCached: true, autoPopulate: 'pdp' }]);
      const home = await bareValidate({ activeWidth: 375, tabUrl: 'https://store.example.com/' }, root);
      assert.deepStrictEqual(home.record.stateMatrixCalls, [{ maxTriggers: 6, reuseCached: true }]);
    });
  });

  it('stops the state matrix as soon as the page navigates instead of after every overlay', async () => {
    await withThemeRoot(async (root) => {
      const record = createCleanQaPorts({ activeWidth: 375 });
      const browser = record.ports.browser as unknown as Record<string, unknown>;
      const baseGeneration = browser.getDocumentGeneration as (tabId: string) => number;
      let navigated = false;
      browser.getDocumentGeneration = (tabId: string) => baseGeneration(tabId) + (navigated ? 1 : 0);
      let abortReason: unknown = 'never aborted';
      browser.stateMatrix = async (_target: BrowserTarget, _params: unknown, signal?: AbortSignal) => {
        navigated = true;
        const { promise, resolve } = Promise.withResolvers<void>();
        signal?.addEventListener('abort', () => { abortReason = signal.reason; resolve(); }, { once: true });
        // Safety net only: without the watchdog the run would never end. Never waited on when it passes.
        setTimeout(resolve, 5000).unref();
        await promise;
        throw abortReason;
      };
      const started = Date.now();
      await assert.rejects(
        new ThemeQaWorkflow(record.ports).validate({ runId: 'run-nav', attemptId: 'att-nav', workspaceRoot: root, target: makeCleanTarget() }),
        (err: { code?: string }) => err.code === 'TARGET_STALE',
      );
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
      assert.match(String(abortReason instanceof Error ? abortReason.message : abortReason), /Document generation advanced/);
    });
  });

  it('names a missing state matrix capability as an evidence gap under build-strict', async () => {
    await withThemeRoot(async (root) => {
      const { report } = await bareValidate({ activeWidth: 375, stateMatrix: false }, root);
      const gaps = report.findings?.evidenceGaps ?? [];
      assert.ok(gaps.some((gap) => /State matrix unsupported under build-strict/.test(gap)));
      assert.notStrictEqual(report.summary.verdict, 'PASS');
    });
  });

  it('keeps the audit profile available and leaves the state matrix out of it', async () => {
    await withThemeRoot(async (root) => {
      const record = createCleanQaPorts({ activeWidth: 375 });
      const report = await new ThemeQaWorkflow(record.ports).validate({ runId: 'run-audit', attemptId: 'att-audit', workspaceRoot: root, target: makeCleanTarget(), profile: 'audit' });
      assert.strictEqual(report.profile, 'audit');
      assert.deepStrictEqual(record.stateMatrixCalls, []);
    });
  });
});
