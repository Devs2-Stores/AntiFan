import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ThemeQaWorkflow,
  type ThemeQaReport,
} from '../../src/main/qa/theme-qa-workflow';
import {
  TRANSIENT_ASSET_5XX_CODE,
  extractTransientThemeAssetFailures,
} from '../../src/main/qa/diagnostics-filter';
import {
  BrowserControlPort,
  type BrowserHostPort,
} from '../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import {
  type BrowserTarget,
  type CapabilityRequestContext,
  issueRuntimeLease,
  makeControlPlaneId,
} from '../../src/shared/control-plane-contracts';
import { createCleanQaPorts, makeCleanTarget } from '../support/clean-qa-ports';

const SAPO_REGISTER_URL = 'https://f1genz-purity-demo-36rjicda.mysapo.net/account/register';
const SAPO_CSS_URL = 'https://bizweb.dktcdn.net/100/731/516/themes/1188987/assets/customer.scss.css?1797389630128';
const SAPO_CSS_CLEAN = 'https://bizweb.dktcdn.net/100/731/516/themes/1188987/assets/customer.scss.css';
const SAPO_JS_URL = 'https://bizweb.dktcdn.net/100/731/516/themes/1188987/assets/main.js?1797389630128';

const tempRoots: string[] = [];
after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeThemeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-transient-'));
  tempRoots.push(dir);
  fs.mkdirSync(path.join(dir, 'layout'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'layout', 'theme.liquid'), '<html></html>', 'utf8');
  return dir;
}

function readLatestReceipt(root: string): Record<string, unknown> {
  const dir = path.join(root, '.antifan', 'qa-receipts');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  assert.ok(files.length > 0, 'expected a QA receipt file');
  return JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]!), 'utf8')) as Record<string, unknown>;
}

interface AttemptNetworkSpec {
  entries: Array<{
    url: string;
    resourceType: string;
    status?: number;
    failed?: boolean;
    errorText?: string;
    canceled?: boolean;
  }>;
}

function runQaWithReceipt(options: {
  attempts: AttemptNetworkSpec[];
  viaDiagnostics?: boolean;
  backoffMs?: number[];
  maxRetries?: number;
}) {
  const root = makeThemeRoot();
  const clean = createCleanQaPorts({ activeWidth: 768, tabUrl: SAPO_REGISTER_URL });
  let reloadCalls = 0;
  let seqCounter = 0;
  const logEntries: Array<Record<string, unknown>> = [];

  const browser = clean.ports.browser as unknown as Record<string, unknown>;
  let currentGen = 1;
  browser.getDocumentGeneration = () => currentGen;
  browser.diagnostics = () => {
    if (!options.viaDiagnostics) return { console: [], failures: [] };
    const idx = Math.max(0, Math.min(reloadCalls - 1, options.attempts.length - 1));
    const spec = options.attempts[idx];
    return {
      console: [],
      failures: (spec?.entries ?? []).map((e) => ({
        validatedURL: e.url,
        status: e.status,
        errorCode: e.status ?? -7,
        errorDescription: e.errorText ?? (e.status ? `HTTP ${e.status}` : 'ERR_TIMED_OUT'),
        isMainFrame: false,
      })),
    };
  };
  browser.inspectNetwork = async (args: { sinceSeq?: number; status?: string }) => {
    if (options.viaDiagnostics) {
      return { entries: [], totalMatched: 0, returned: 0, highestSeq: seqCounter, nextSeq: args.sinceSeq ?? 0, evictedCount: 0, bufferCapacity: 500 };
    }
    const sinceSeq = args.sinceSeq ?? 0;
    const filtered = logEntries.filter((e) => {
      if ((e.seq as number) <= sinceSeq) return false;
      if (args.status === 'error') {
        const st = typeof e.status === 'number' ? e.status : 0;
        return st >= 400 || e.failed === true;
      }
      return true;
    });
    return {
      entries: filtered,
      totalMatched: filtered.length,
      returned: filtered.length,
      highestSeq: seqCounter,
      nextSeq: filtered.length > 0 ? (filtered[filtered.length - 1]!.seq as number) : sinceSeq,
      evictedCount: 0,
      bufferCapacity: 500,
    };
  };

  clean.ports.reload = async (target: BrowserTarget) => {
    const attemptIdx = reloadCalls;
    reloadCalls += 1;
    currentGen += 1;
    const spec = options.attempts[Math.min(attemptIdx, options.attempts.length - 1)];
    for (const entry of spec?.entries ?? []) {
      seqCounter += 1;
      logEntries.push({
        seq: seqCounter,
        requestId: `req-${seqCounter}`,
        method: 'GET',
        startedAt: Date.now(),
        ...entry,
      });
    }
    return { reloaded: true, target: { ...target, documentGeneration: currentGen } };
  };
  clean.ports.transientAssetRetryBackoffMs = options.backoffMs ?? [0, 0];
  if (options.maxRetries !== undefined) clean.ports.transientAssetMaxRetries = options.maxRetries;

  const workflow = new ThemeQaWorkflow(clean.ports);
  const target = makeCleanTarget();
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId: target.projectId,
    workspaceId: target.workspaceId,
    runtimeId: target.runtimeId,
  });
  const capabilityBrowser = new BrowserControlPort({
    getTabList: () => [{ id: target.tabId, url: SAPO_REGISTER_URL }],
    navigate: () => true,
    reload: () => true,
    getDom: async () => '<html></html>',
    captureScreenshot: async () => Buffer.from('png').toString('base64'),
    evalJs: async () => null,
    hasTab: (id: string) => id === target.tabId,
    getTabUrl: () => SAPO_REGISTER_URL,
  });
  registerBrowserCapabilities(catalogue, capabilityBrowser, workflow, () => root);
  const ctx: CapabilityRequestContext = {
    lease: {
      token: 'tok-transient',
      runtimeId: target.runtimeId,
      expiresAt: Date.now() + 60_000,
      projectId: target.projectId,
      workspaceId: target.workspaceId,
      protocolVersion: 1,
      hostEpoch: 1,
      ownerPid: process.pid,
      issuedAt: Date.now(),
    },
    leaseToken: 'tok-transient',
    projectId: target.projectId,
    workspaceId: target.workspaceId,
    browserTarget: target,
    grant: 'read',
  };

  return {
    root,
    getReloadCalls: () => reloadCalls,
    execute: () =>
      catalogue.dispatch(
        'theme.qa_validate',
        {
          tabId: target.tabId,
          workspaceRoot: root,
          expectedUrl: SAPO_REGISTER_URL,
          greenfield: { reason: 'Purity Sapo Demo greenfield fixture' },
        },
        ctx
      ) as Promise<ThemeQaReport>,
  };
}

describe('extractTransientThemeAssetFailures classifier', () => {
  it('classifies theme CDN 5xx and timeouts as transient, while rejecting 404 and third-party 502', () => {
    const out = extractTransientThemeAssetFailures(
      [
        { url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502 },
        { url: SAPO_JS_URL, resourceType: 'script', errorCode: -7, errorText: 'net::ERR_TIMED_OUT', failed: true },
        { url: 'https://bizweb.dktcdn.net/100/731/516/themes/1188987/assets/missing.css', resourceType: 'stylesheet', status: 404 },
        { url: 'https://cdn.thirdparty-analytics.example/widget.js', resourceType: 'script', status: 502 },
        { url: SAPO_REGISTER_URL, resourceType: 'document', status: 502, isMainFrame: true },
      ],
      SAPO_REGISTER_URL
    );
    assert.equal(out.length, 2);
    assert.deepEqual(
      out.map((e) => ({ url: e.url, resourceType: e.resourceType, kind: e.kind, status: e.status })),
      [
        { url: SAPO_CSS_CLEAN, resourceType: 'stylesheet', kind: 'http_5xx', status: 502 },
        { url: 'https://bizweb.dktcdn.net/100/731/516/themes/1188987/assets/main.js', resourceType: 'script', kind: 'timeout', status: undefined },
      ]
    );
  });
});

describe('theme.qa_validate transient CDN asset 5xx/timeout retry', () => {
  it('retries when Sapo CDN returns 502 on attempt 1 then 200 on attempt 2, yielding CERTIFIED with retry metadata in receipt', async () => {
    const fx = runQaWithReceipt({
      attempts: [
        { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502, errorText: 'Bad Gateway' }] },
        { entries: [] },
      ],
    });
    const report = await fx.execute();
    const receipt = readLatestReceipt(fx.root);

    assert.equal(fx.getReloadCalls(), 2, 'must retry once after initial 502');
    assert.equal(report.summary.certification, 'CERTIFIED');
    assert.equal(report.summary.verdict, 'PASS');
    assert.equal(receipt.certification, 'CERTIFIED');
    assert.equal(receipt.verdict, 'QA_PASSED');
    assert.equal(receipt.errorCode, null);

    const retry = receipt.transientAssetRetry as Record<string, unknown>;
    assert.ok(retry, 'receipt must record transientAssetRetry');
    assert.equal(retry.retried, true);
    assert.equal(retry.attempts, 1);
    assert.equal(retry.maxRetries, 2);
    assert.equal(retry.recovered, true);
    assert.equal(retry.reasonCode, undefined);
    const initialErrors = retry.initialErrors as Array<Record<string, unknown>>;
    assert.equal(initialErrors.length, 1);
    assert.equal(initialErrors[0]!.url, SAPO_CSS_CLEAN);
    assert.equal(initialErrors[0]!.status, 502);
    assert.deepEqual(retry.finalErrors, []);
  });

  it('keeps STRUCTURAL with explicit TRANSIENT_ASSET_5XX reason when 502 persists across all bounded retries', async () => {
    const fx = runQaWithReceipt({
      attempts: [
        { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502, errorText: 'Bad Gateway' }] },
        { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502, errorText: 'Bad Gateway' }] },
        { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502, errorText: 'Bad Gateway' }] },
      ],
      backoffMs: [0, 0],
    });
    const report = await fx.execute();
    const receipt = readLatestReceipt(fx.root);

    assert.equal(fx.getReloadCalls(), 3, 'initial load + 2 bounded retries = 3 total loads');
    assert.equal(report.summary.certification, 'STRUCTURAL');
    assert.equal(report.summary.verdict, 'FAIL');
    assert.equal(receipt.certification, 'STRUCTURAL');
    assert.equal(receipt.verdict, 'QA_FAILED');
    assert.equal(receipt.errorCode, TRANSIENT_ASSET_5XX_CODE);
    assert.equal(receipt.errorReason, TRANSIENT_ASSET_5XX_CODE);
    assert.ok(
      (receipt.certificationReasons as string[]).some((r) => r.includes(TRANSIENT_ASSET_5XX_CODE) && r.includes('customer.scss.css')),
      `expected TRANSIENT_ASSET_5XX in certificationReasons, got ${JSON.stringify(receipt.certificationReasons)}`
    );

    const retry = receipt.transientAssetRetry as Record<string, unknown>;
    assert.equal(retry.retried, true);
    assert.equal(retry.attempts, 2);
    assert.equal(retry.recovered, false);
    assert.equal(retry.reasonCode, TRANSIENT_ASSET_5XX_CODE);
    assert.equal((retry.finalErrors as unknown[]).length, 1);
  });

  it('retries and certifies when a theme JS asset hits a transient timeout then recovers', async () => {
    const fx = runQaWithReceipt({
      viaDiagnostics: true,
      attempts: [
        { entries: [{ url: SAPO_JS_URL, resourceType: 'script', errorText: 'net::ERR_TIMED_OUT', failed: true }] },
        { entries: [] },
      ],
    });
    const report = await fx.execute();
    const receipt = readLatestReceipt(fx.root);

    assert.equal(fx.getReloadCalls(), 2);
    assert.equal(report.summary.certification, 'CERTIFIED');
    assert.equal(receipt.certification, 'CERTIFIED');
    const retry = receipt.transientAssetRetry as Record<string, unknown>;
    assert.equal(retry.recovered, true);
    assert.equal((retry.initialErrors as Array<Record<string, unknown>>)[0]!.kind, 'timeout');
  });

  it('does NOT retry on HTTP 404 missing theme asset and keeps the real QA_FAILED failure', async () => {
    const fx = runQaWithReceipt({
      attempts: [
        { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 404, errorText: 'Not Found' }] },
        { entries: [] },
      ],
    });
    const report = await fx.execute();
    const receipt = readLatestReceipt(fx.root);

    assert.equal(fx.getReloadCalls(), 1, 'HTTP 404 must never trigger transient retry');
    assert.equal(report.summary.passed, false);
    assert.equal(report.summary.verdict, 'FAIL');
    assert.equal(report.summary.certification, 'STRUCTURAL');
    assert.equal(receipt.verdict, 'QA_FAILED');
    assert.equal(receipt.transientAssetRetry, undefined);
    assert.notEqual(receipt.errorCode, TRANSIENT_ASSET_5XX_CODE);
  });
});

describe('anti.qa.batch_matrix transient CDN asset retry', () => {
  function makeBatchRig(attemptEntries: AttemptNetworkSpec[]) {
    let current = 'https://f1genz-purity-demo-36rjicda.mysapo.net/';
    let seq = 0;
    let routeLoadCount = 0;
    const netLog: Array<Record<string, unknown>> = [];
    const recordAttempt = () => {
      const spec = attemptEntries[Math.min(routeLoadCount, attemptEntries.length - 1)];
      routeLoadCount += 1;
      for (const e of spec?.entries ?? []) {
        seq += 1;
        netLog.push({ seq, requestId: `r-${seq}`, method: 'GET', startedAt: Date.now(), ...e });
      }
    };
    const host = {
      navigate: () => true,
      reload: () => true,
      getDom: async () => '',
      captureScreenshot: async () => '',
      evalJs: async () => undefined,
      getTabList: () => [{ id: 'tab-1', url: current }],
      getTabUrl: () => current,
      hasTab: (id: string) => id === 'tab-1',
      getDocumentGeneration: () => 1,
      navigateAndWait: async (_tabId: string, url: string) => {
        current = url;
        if (url.endsWith('/account/register')) recordAttempt();
        return true;
      },
      reloadAndWait: async () => {
        recordAttempt();
        return true;
      },
      getNetworkLog: async (_tabId: string, filters?: { sinceSeq?: number; status?: string }) => {
        const since = filters?.sinceSeq ?? 0;
        const entries = netLog.filter((e) => {
          if ((e.seq as number) <= since) return false;
          if (filters?.status === 'error') {
            return (typeof e.status === 'number' && e.status >= 400) || e.failed === true;
          }
          return true;
        });
        return {
          entries,
          totalMatched: entries.length,
          returned: entries.length,
          highestSeq: seq,
          nextSeq: entries.length > 0 ? (entries[entries.length - 1]!.seq as number) : since,
          evictedCount: 0,
          bufferCapacity: 500,
        };
      },
      runResponsiveCheck: async (params: { customBreakpoints?: Array<{ id: string }> }) => {
        const breakpoints: Record<string, Record<string, unknown>> = {};
        for (const bp of params.customBreakpoints ?? []) {
          breakpoints[bp.id] = { emulationApplied: true, hasHorizontalOverflow: false, integrity: { measured: true, findings: [] } };
        }
        return { breakpoints };
      },
    } as unknown as BrowserHostPort;

    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const target: BrowserTarget = { tabId: 'tab-1', browserEpoch: 1, documentGeneration: 1, runtimeId: lease.runtimeId, projectId, workspaceId };
    return { port: new BrowserControlPort(host), target, getLoads: () => routeLoadCount };
  }

  it('recovers a route when 502 clears on retry and records transientAssetRetry', async () => {
    const rig = makeBatchRig([
      { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502 }] },
      { entries: [] },
    ]);
    const res = await rig.port.runBatchMatrix(
      rig.target,
      { routes: ['/account/register'], breakpoints: [768] },
      { transientAssetRetryBackoffMs: [0, 0] }
    );
    const [route] = res.routes as Array<Record<string, unknown>>;
    assert.equal(rig.getLoads(), 2);
    assert.equal(res.passed, true);
    assert.equal(route!.passed, true);
    assert.equal((route!.transientAssetRetry as Record<string, unknown>).recovered, true);
    assert.equal((route!.transientAssetRetry as Record<string, unknown>).attempts, 1);
  });

  it('marks route failed with TRANSIENT_ASSET_5XX when 502 persists across bounded retries', async () => {
    const rig = makeBatchRig([
      { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502 }] },
      { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502 }] },
      { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 502 }] },
    ]);
    const res = await rig.port.runBatchMatrix(
      rig.target,
      { routes: ['/account/register'], breakpoints: [768] },
      { transientAssetRetryBackoffMs: [0, 0] }
    );
    const [route] = res.routes as Array<Record<string, unknown>>;
    assert.equal(rig.getLoads(), 3);
    assert.equal(res.passed, false);
    assert.equal(route!.passed, false);
    assert.equal(route!.reasonCode, TRANSIENT_ASSET_5XX_CODE);
    assert.equal((route!.transientAssetRetry as Record<string, unknown>).recovered, false);
  });

  it('does not retry on 404 and fails the route honestly', async () => {
    const rig = makeBatchRig([
      { entries: [{ url: SAPO_CSS_URL, resourceType: 'stylesheet', status: 404 }] },
      { entries: [] },
    ]);
    const res = await rig.port.runBatchMatrix(
      rig.target,
      { routes: ['/account/register'], breakpoints: [768] },
      { transientAssetRetryBackoffMs: [0, 0] }
    );
    const [route] = res.routes as Array<Record<string, unknown>>;
    assert.equal(rig.getLoads(), 1);
    assert.equal(res.passed, false);
    assert.equal(route!.passed, false);
    assert.equal(route!.transientAssetRetry, undefined);
    assert.ok(Array.isArray(route!.assetFailures) && (route!.assetFailures as unknown[]).length === 1);
  });
});
