/**
 * Theme-root-scoped greenfield baseline isolation:
 *   1. A clean second theme root inside the same project/workspace (while the workspace store holds
 *      legacy origin-less baselines from another/primary root) can run greenfield and reach CERTIFIED,
 *      without touching or overwriting the legacy baseline files.
 *   2. A second theme root that already has a baseline belonging to itself (tagged with its
 *      workspaceRoot or matching its storefront origin) is still refused with GREENFIELD_BASELINE_EXISTS.
 *   3. The primary / bound root carrying legacy origin-less baselines stays blocked with
 *      GREENFIELD_BASELINE_EXISTS.
 *   4. A legacy baseline without an origin can never be used to certify a child theme root via
 *      resolveBaselineViewports.
 */
import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { listPromotedBaselineIds, registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { BaselineAuthority } from '../../src/main/verification/baseline-authority';
import { mintCompareReceipt } from '../../src/main/qa/compare-receipt-store';
import { resolveBaselineViewports } from '../../src/main/qa/baseline-provenance';
import { ThemeQaWorkflow, type ThemeQaReport } from '../../src/main/qa/theme-qa-workflow';
import { CapabilityError, type BrowserTarget, type CapabilityRequestContext } from '../../src/shared/control-plane-contracts';
import { createCleanQaPorts } from '../support/clean-qa-ports';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-greenfield-theme-root-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const PROJECT_ID = 'project-ee7d9f54-75ea-40e4-a978-7e42220026e0';
const WORKSPACE_ID = 'workspace-be26e836-b1dd-4c2e-9dff-f4e2a5e1371e';
const RUNTIME_ID = 'binding-12345678901234567890';
const PURITY_ORIGIN = 'https://f1genz-purity-demo-36rjicda.mysapo.net';
const OTHER_ORIGIN = 'https://other-theme.mysapo.net';

function makeThemeFolder(dir: string): string {
  fs.mkdirSync(path.join(dir, 'layout'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'layout', 'theme.liquid'), '<html></html>', 'utf8');
  return dir;
}

function writeBaselineManifest(storageRoot: string, id: string, extra: Record<string, unknown> = {}): string {
  const dir = path.join(storageRoot, WORKSPACE_ID);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  const payload = {
    id,
    sha256: '0'.repeat(64),
    sourceArtifactId: 'art_legacy',
    captureStateMini: {
      backend: 'cdp',
      dpr: 1,
      zoom: 1,
      cssViewport: { width: 1280, height: 800 },
      rasterSize: { width: 1280, height: 800 },
    },
    promotedAt: 1796802755287,
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    ...extra,
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  return file;
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeQaHarness(opts: { boundRoot: string; storageRoot: string; tabUrl: string }) {
  const { ports } = createCleanQaPorts({ activeWidth: 1440, tabUrl: opts.tabUrl });
  const authority = new BaselineAuthority({ storageRoot: opts.storageRoot });
  const bound = new BrowserControlPort({
    getTabList: () => [{ id: 'tab-1', url: opts.tabUrl }],
    navigate: () => true,
    reload: () => true,
    getDom: async () => '<html></html>',
    captureScreenshot: async () => Buffer.from('png').toString('base64'),
    evalJs: async () => null,
  });
  (bound as unknown as { baselineAuthority: BaselineAuthority }).baselineAuthority = authority;
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId: PROJECT_ID,
    workspaceId: WORKSPACE_ID,
    runtimeId: RUNTIME_ID,
  });
  registerBrowserCapabilities(catalogue, bound, new ThemeQaWorkflow(ports), () => opts.boundRoot);
  const target: BrowserTarget = {
    projectId: PROJECT_ID,
    workspaceId: WORKSPACE_ID,
    runtimeId: RUNTIME_ID,
    tabId: 'tab-1',
    url: opts.tabUrl,
    browserEpoch: 1,
    documentGeneration: 1,
  };
  const ctx: CapabilityRequestContext = {
    lease: {
      token: 'token-1',
      runtimeId: RUNTIME_ID,
      expiresAt: Date.now() + 60_000,
      projectId: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      protocolVersion: 1,
      hostEpoch: 1,
      ownerPid: process.pid,
      issuedAt: Date.now(),
    },
    leaseToken: 'token-1',
    projectId: PROJECT_ID,
    workspaceId: WORKSPACE_ID,
    browserTarget: target,
    grant: 'read',
  };
  return { catalogue, bound, ctx, authority };
}

describe('theme-root-scoped greenfield baselines', () => {
  it('1) clean second theme root succeeds in greenfield and reaches CERTIFIED while legacy origin-less baselines remain untouched', async () => {
    const caseDir = fs.mkdtempSync(path.join(tmpRoot, 'case1-'));
    const boundRoot = makeThemeFolder(path.join(caseDir, 'f1genz'));
    const secondThemeRoot = makeThemeFolder(path.join(boundRoot, 'Purity', 'Sapo-Demo-36rjicda'));
    const storageRoot = path.join(caseDir, 'baselines');
    const legacy1 = writeBaselineManifest(storageRoot, 'vbase_1796802755287_cfe504a414de');
    const legacy2 = writeBaselineManifest(storageRoot, 'vbase_1796802769924_36713e0e42dd');
    const beforeHashes = [sha256File(legacy1), sha256File(legacy2)];

    const { catalogue, ctx } = makeQaHarness({
      boundRoot,
      storageRoot,
      tabUrl: `${PURITY_ORIGIN}/?previewThemeId=1188987`,
    });

    const report = (await catalogue.dispatch(
      'theme.qa_validate',
      {
        tabId: 'tab-1',
        workspaceRoot: secondThemeRoot,
        greenfield: { reason: 'New Purity Sapo Demo theme root, no baseline promoted yet' },
      },
      ctx
    )) as ThemeQaReport;

    assert.strictEqual(report.summary.certification, 'CERTIFIED', (report.summary.certificationReasons ?? []).join(' | '));
    assert.strictEqual(report.summary.certificationBasis, 'greenfield');
    assert.strictEqual(report.summary.matrixVerdict, 'PASS');
    assert.deepStrictEqual([sha256File(legacy1), sha256File(legacy2)], beforeHashes, 'legacy baseline files must never be mutated or overwritten');
  });

  it('2) second theme root that already has a baseline belonging to itself (by workspaceRoot or origin) is still refused with GREENFIELD_BASELINE_EXISTS', async () => {
    const caseDir = fs.mkdtempSync(path.join(tmpRoot, 'case2-'));
    const boundRoot = makeThemeFolder(path.join(caseDir, 'f1genz'));
    const secondThemeRoot = makeThemeFolder(path.join(boundRoot, 'Purity', 'Sapo-Demo-36rjicda'));

    // 2a: baseline explicitly tagged with the second theme root (even without observedUrl)
    const storageByRoot = path.join(caseDir, 'baselines-by-root');
    writeBaselineManifest(storageByRoot, 'vbase_1796802755287_legacy000001');
    writeBaselineManifest(storageByRoot, 'vbase_1799000000001_purityroot01', { workspaceRoot: secondThemeRoot });
    const harnessByRoot = makeQaHarness({
      boundRoot,
      storageRoot: storageByRoot,
      tabUrl: `${PURITY_ORIGIN}/?previewThemeId=1188987`,
    });
    await assert.rejects(
      () =>
        harnessByRoot.catalogue.dispatch(
          'theme.qa_validate',
          {
            tabId: 'tab-1',
            workspaceRoot: secondThemeRoot,
            greenfield: { reason: 'retry greenfield after own baseline exists' },
          },
          harnessByRoot.ctx
        ),
      (err: unknown) =>
        err instanceof CapabilityError &&
        err.code === 'GREENFIELD_BASELINE_EXISTS' &&
        Array.isArray(err.details?.baselineIds) &&
        (err.details.baselineIds as string[]).includes('vbase_1799000000001_purityroot01')
    );

    // 2b: baseline promoted on the same storefront origin (without workspaceRoot tag)
    const storageByOrigin = path.join(caseDir, 'baselines-by-origin');
    writeBaselineManifest(storageByOrigin, 'vbase_1796802755287_legacy000002');
    writeBaselineManifest(storageByOrigin, 'vbase_1799000000002_purityorig01', {
      captureStateMini: {
        backend: 'cdp',
        dpr: 1,
        zoom: 1,
        cssViewport: { width: 1440, height: 900 },
        rasterSize: { width: 1440, height: 900 },
        observedUrl: `${PURITY_ORIGIN}/`,
      },
    });
    const harnessByOrigin = makeQaHarness({
      boundRoot,
      storageRoot: storageByOrigin,
      tabUrl: `${PURITY_ORIGIN}/?previewThemeId=1188987`,
    });
    await assert.rejects(
      () =>
        harnessByOrigin.catalogue.dispatch(
          'theme.qa_validate',
          {
            tabId: 'tab-1',
            workspaceRoot: secondThemeRoot,
            greenfield: { reason: 'retry greenfield after origin baseline exists' },
          },
          harnessByOrigin.ctx
        ),
      (err: unknown) =>
        err instanceof CapabilityError &&
        err.code === 'GREENFIELD_BASELINE_EXISTS' &&
        Array.isArray(err.details?.baselineIds) &&
        (err.details.baselineIds as string[]).includes('vbase_1799000000002_purityorig01')
    );
  });

  it('3) primary / bound project root with legacy origin-less baselines stays blocked with GREENFIELD_BASELINE_EXISTS', async () => {
    const caseDir = fs.mkdtempSync(path.join(tmpRoot, 'case3-'));
    const boundRoot = makeThemeFolder(path.join(caseDir, 'f1genz'));
    const storageRoot = path.join(caseDir, 'baselines');
    writeBaselineManifest(storageRoot, 'vbase_1796802755287_cfe504a414de');

    const { catalogue, ctx } = makeQaHarness({
      boundRoot,
      storageRoot,
      tabUrl: `${PURITY_ORIGIN}/`,
    });

    await assert.rejects(
      () =>
        catalogue.dispatch(
          'theme.qa_validate',
          {
            tabId: 'tab-1',
            workspaceRoot: boundRoot,
            greenfield: { reason: 'primary root must stay blocked' },
          },
          ctx
        ),
      (err: unknown) =>
        err instanceof CapabilityError &&
        err.code === 'GREENFIELD_BASELINE_EXISTS' &&
        Array.isArray(err.details?.baselineIds) &&
        (err.details.baselineIds as string[]).includes('vbase_1796802755287_cfe504a414de')
    );
  });

  it('4) sibling theme root baseline does not leak across roots, and legacy origin-less baseline cannot certify a child theme root', () => {
    const caseDir = fs.mkdtempSync(path.join(tmpRoot, 'case4-'));
    const boundRoot = makeThemeFolder(path.join(caseDir, 'f1genz'));
    const themeA = makeThemeFolder(path.join(boundRoot, 'ThemeA'));
    const themeB = makeThemeFolder(path.join(boundRoot, 'Purity', 'Sapo-Demo-36rjicda'));
    const storageRoot = path.join(caseDir, 'baselines');

    writeBaselineManifest(storageRoot, 'vbase_1796802755287_legacy000003');
    writeBaselineManifest(storageRoot, 'vbase_1799000000003_themea000001', {
      workspaceRoot: themeA,
      captureStateMini: {
        backend: 'cdp',
        dpr: 1,
        zoom: 1,
        cssViewport: { width: 1440, height: 900 },
        rasterSize: { width: 1440, height: 900 },
        observedUrl: `${OTHER_ORIGIN}/`,
      },
    });

    const authority = new BaselineAuthority({ storageRoot });
    const fakePort = { baselineAuthority: authority } as unknown as BrowserControlPort;
    assert.deepStrictEqual(
      listPromotedBaselineIds(fakePort, {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        origin: PURITY_ORIGIN,
        workspaceRoot: themeB,
        boundWorkspaceRoot: boundRoot,
      }),
      []
    );

    // Even if a compare receipt cites the legacy origin-less baseline, resolveBaselineViewports
    // must reject it for the child theme root so it can never be used to certify another root.
    const now = Date.UTC(2026, 11, 14, 16, 0, 0);
    const receipt = mintCompareReceipt(
      {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        origin: PURITY_ORIGIN,
        url: `${PURITY_ORIGIN}/`,
        pathname: '/',
        paneId: 'desktop',
        fullPage: false,
        clipped: false,
        selector: null,
        maskedAreaRatio: 0,
        tolerancePercent: 1,
        comparisonKind: 'baseline',
        baselineRef: 'vbase_1796802755287_legacy000003',
        viewport: { width: 1440, height: 900 },
        mismatchPercentage: 0,
        match: true,
        settleComplete: true,
      },
      { root: storageRoot, now: () => now }
    );

    const resolved = resolveBaselineViewports(
      { desktop: { compareReceiptId: receipt.id } },
      {
        workspaceId: WORKSPACE_ID,
        origin: PURITY_ORIGIN,
        pathname: '/',
        now: now + 60_000,
        root: storageRoot,
        workspaceRoot: themeB,
        boundWorkspaceRoot: boundRoot,
      }
    );
    assert.strictEqual(resolved.viewports, undefined, 'legacy origin-less baseline must not resolve for a child theme root');
    assert.strictEqual(resolved.rejections[0]?.code, 'ORIGIN_UNKNOWN');
  });
});
