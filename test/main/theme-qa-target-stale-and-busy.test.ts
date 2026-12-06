import { afterEach, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { AUTO_RESYNC_GENERATION_CAPABILITIES, CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { AntiFanMcpServer } from '../../src/main/mcp/mcp-server';
import { buildMcpToolList } from '../../src/main/mcp/mcp-tool-list';
import { ThemeQaWorkflow } from '../../src/main/qa/theme-qa-workflow';
import { acquireQaRunLock, acquireQaRunLockWithWait, resetQaRunLocksForTests } from '../../src/main/qa/qa-run-lock';
import { DEADLINES } from '../../src/shared/deadline-chain';
import {
  CapabilityError,
  issueRuntimeLease,
  makeControlPlaneId,
  type BrowserTarget,
  type CapabilityRequestContext,
} from '../../src/shared/control-plane-contracts';

const PROJECT_ID = makeControlPlaneId('project');
const WORKSPACE_ID = makeControlPlaneId('workspace');
const RUNTIME_ID = makeControlPlaneId('binding');

const defaultCatalogueOpts = {
  runtime: { mode: 'standalone' as const, lifecycle: 'active' as const },
  projectId: PROJECT_ID,
  workspaceId: WORKSPACE_ID,
  runtimeId: RUNTIME_ID,
};

const mkThemeRoot = (prefix: string): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(root, 'layout'), { recursive: true });
  fs.writeFileSync(path.join(root, 'layout', 'theme.liquid'), '<html></html>', 'utf8');
  return root;
};

const makeBoundContext = (
  tabId: string,
  opts?: { docGen?: number; url?: string; signal?: AbortSignal; runId?: string }
): CapabilityRequestContext => {
  const target: BrowserTarget = {
    projectId: PROJECT_ID,
    workspaceId: WORKSPACE_ID,
    runtimeId: RUNTIME_ID,
    tabId,
    browserEpoch: 1,
    documentGeneration: opts?.docGen ?? 1,
    ...(opts?.url ? { url: opts.url } : {}),
  };
  return {
    lease: {
      token: 'token-qa-stale',
      runtimeId: RUNTIME_ID,
      expiresAt: Date.now() + 60_000,
      projectId: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      protocolVersion: 1,
      hostEpoch: 1,
      ownerPid: process.pid,
      issuedAt: Date.now(),
    },
    leaseToken: 'token-qa-stale',
    projectId: PROJECT_ID,
    workspaceId: WORKSPACE_ID,
    runId: opts?.runId ?? 'run-qa-test',
    attemptId: 'attempt-qa-test',
    browserTarget: target,
    grant: 'read',
    ...(opts?.signal ? { signal: opts.signal } : {}),
  };
};

const passReportFor = (target: BrowserTarget) => ({
  runId: 'run-qa-test',
  attemptId: 'attempt-qa-test',
  workspaceId: WORKSPACE_ID,
  target,
  summary: { passed: true, verdict: 'PASS', totalIssues: 0, criticalCount: 0 },
  checklist: { layout: true, responsive: true, overflow: true, diagnostics: true, liquidClean: true, assetsValid: true, hsCompliant: true },
  artifacts: [],
  verification: 'PASS',
  execution: 'COMPLETED',
  recovery: { attempted: 0, succeeded: 0 },
  evidenceCoverage: 1,
  profile: 'audit',
  thresholdsSource: 'defaults',
  coverage: { measured: 1, expected: 1 },
  coverageFloor: 0,
  measuredRules: [],
  createdAt: Date.now(),
});

afterEach(() => {
  resetQaRunLocksForTests();
});

describe('theme.qa_validate TARGET_STALE auto-rebind and actionable refusal', () => {
  it('auto-rebinds once with log when documentGeneration drifts on the same alive URL during QA', async () => {
    const root = mkThemeRoot('antifan-qa-stale-same-tab-');
    const infoLogs: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      infoLogs.push(args.map(String).join(' '));
    };
    try {
      let liveGen = 1;
      const host: BrowserHostPort = {
        getTabList: () => [{ id: 'tab-1', url: 'https://shop.example.com/products/demo' }],
        hasTab: (id) => id === 'tab-1',
        getTabUrl: (id) => (id === 'tab-1' ? 'https://shop.example.com/products/demo' : ''),
        getDocumentGeneration: () => liveGen,
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      const seenTargets: BrowserTarget[] = [];
      let callCount = 0;
      const workflow = {
        validate: async (input: { target: BrowserTarget; recovery?: { attempted: number; succeeded: number } }) => {
          callCount += 1;
          seenTargets.push(input.target);
          if (callCount === 1) {
            liveGen = 4;
            throw new CapabilityError('TARGET_STALE', 'Document generation advanced from 1 to 4', {
              cause: 'dom-drift',
              tabId: 'tab-1',
              targetDocumentGeneration: 1,
              liveDocumentGeneration: 4,
              canRebind: true,
              recovery: 'anti.browser.rebind_target',
            });
          }
          return { ...passReportFor(input.target), recovery: { ...(input.recovery ?? { attempted: 0, succeeded: 0 }) } };
        },
      } as unknown as ThemeQaWorkflow;

      const catalogue = new CapabilityCatalogue(defaultCatalogueOpts);
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);

      const report = (await catalogue.dispatch(
        'theme.qa_validate',
        { tabId: 'tab-1', workspaceRoot: root, expectedUrl: 'https://shop.example.com/products/demo', waitIfBusyMs: 0 },
        makeBoundContext('tab-1', { docGen: 1, url: 'https://shop.example.com/products/demo' })
      )) as { summary: { passed: boolean }; target: BrowserTarget; recovery: { attempted: number; succeeded: number } };

      assert.equal(callCount, 2, 'must re-run validate exactly once after same-tab rebind');
      assert.equal(seenTargets[1]!.tabId, 'tab-1');
      assert.equal(seenTargets[1]!.documentGeneration, 4, 'rebound target must carry fresh live documentGeneration');
      assert.equal(report.summary.passed, true);
      assert.deepEqual(report.recovery, { attempted: 1, succeeded: 1 });
      assert.ok(infoLogs.some((line) => line.includes('[theme-qa] Auto-rebound stale target') && line.includes('tab-1')), `expected auto-rebind log, got: ${JSON.stringify(infoLogs)}`);
    } finally {
      console.info = origInfo;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('auto-rebinds once when bound tab is gone and a live same-URL tab exists in the same capsule, and rotates transport binding', async () => {
    const root = mkThemeRoot('antifan-qa-stale-same-url-');
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-stale-data-'));
    try {
      const targetUrl = 'https://shop.example.com/products/shirt?themeid=999';
      let tab1Alive = true;
      const host: BrowserHostPort = {
        getTabList: () => [
          ...(tab1Alive ? [{ id: 'tab-1', url: targetUrl }] : []),
          { id: 'tab-2', url: targetUrl },
        ],
        hasTab: (id) => (id === 'tab-1' ? tab1Alive : id === 'tab-2'),
        getTabUrl: (id) => (id === 'tab-2' || (id === 'tab-1' && tab1Alive) ? targetUrl : ''),
        getDocumentGeneration: (id) => (id === 'tab-2' ? 7 : tab1Alive ? 1 : 0),
        resolveTabAffiliation: (id) => (id === 'tab-1' || id === 'tab-2' ? { projectId: PROJECT_ID, workspaceId: WORKSPACE_ID } : undefined),
        getAutomationTabId: () => 'tab-1',
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      const seenTabs: string[] = [];
      const workflow = {
        validate: async (input: { target: BrowserTarget; recovery?: { attempted: number; succeeded: number } }) => {
          seenTabs.push(input.target.tabId);
          if (input.target.tabId === 'tab-1') {
            tab1Alive = false;
            throw new CapabilityError('TARGET_STALE', 'WebContents destroyed');
          }
          return { ...passReportFor(input.target), recovery: { ...(input.recovery ?? { attempted: 0, succeeded: 0 }) } };
        },
      } as unknown as ThemeQaWorkflow;

      const lease = issueRuntimeLease(PROJECT_ID, WORKSPACE_ID, 60_000, 1);
      lease.runtimeId = RUNTIME_ID;
      const registry = new AttachmentRegistry(
        {
          getDocumentGeneration: (id?: string) => (id === 'tab-2' ? 7 : id === 'tab-1' && tab1Alive ? 1 : 0),
        },
        dataRoot
      );
      const catalogue = new CapabilityCatalogue({
        ...defaultCatalogueOpts,
        hostEpoch: 1,
        getActiveLease: () => lease,
        resolveTabId: (id: string) => ((id === 'tab-1' && tab1Alive) || id === 'tab-2' ? id : undefined),
        getDocumentGeneration: (id?: string) => (id === 'tab-2' ? 7 : id === 'tab-1' && tab1Alive ? 1 : 0),
        listUsableTabs: () => [
          ...(tab1Alive ? [{ id: 'tab-1', url: targetUrl }] : []),
          { id: 'tab-2', url: targetUrl },
        ],
      });
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);

      const transport = new CapabilityTransportAdapter(catalogue, registry);
      const issued = await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), PROJECT_ID, WORKSPACE_ID, {
        backendId: 'cli',
        lease,
        leaseToken: lease.token,
        tabId: 'tab-1',
        documentGeneration: 1,
        browserTarget: {
          projectId: PROJECT_ID,
          workspaceId: WORKSPACE_ID,
          runtimeId: RUNTIME_ID,
          tabId: 'tab-1',
          browserEpoch: 1,
          documentGeneration: 1,
          url: targetUrl,
        },
      });

      const res = await transport.dispatchIntent({
        requestId: makeControlPlaneId('request'),
        idempotencyKey: makeControlPlaneId('idempotency'),
        attachmentId: issued.launch.attachmentId,
        attachmentSecret: issued.launch.secret,
        authorityRevision: issued.launch.authorityRevision,
        name: 'theme.qa_validate',
        params: { workspaceRoot: root, expectedUrl: targetUrl, waitIfBusyMs: 0 },
      });

      assert.equal(res.ok, true, `expected auto-rebind recovery, got error: ${JSON.stringify(res.error)}`);
      assert.deepEqual(seenTabs, ['tab-1', 'tab-2']);
      assert.equal(res.bindingChanged?.oldTabId, 'tab-1');
      assert.equal(res.bindingChanged?.newTabId, 'tab-2');
      assert.ok(res.replacementAuthorityRevision, 'transport must rotate authority revision to rebound tab-2');
      const record = registry.getRecord(issued.launch.attachmentId);
      assert.equal(record?.tabId, 'tab-2');
      registry.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('auto-rebinds pre-flight when bound tab is already dead instead of failing with URL_PATH_MISMATCH', async () => {
    const root = mkThemeRoot('antifan-qa-preflight-dead-');
    try {
      const targetUrl = 'https://shop.example.com/collections/all';
      const host: BrowserHostPort = {
        getTabList: () => [{ id: 'tab-live', url: targetUrl }],
        hasTab: (id) => id === 'tab-live',
        getTabUrl: (id) => (id === 'tab-live' ? targetUrl : ''),
        getDocumentGeneration: (id) => (id === 'tab-live' ? 3 : 0),
        resolveTabAffiliation: (id) => (id === 'tab-live' ? { projectId: PROJECT_ID, workspaceId: WORKSPACE_ID } : undefined),
        getAutomationTabId: () => 'tab-dead',
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      const seenTabs: string[] = [];
      const workflow = {
        validate: async (input: { target: BrowserTarget; recovery?: { attempted: number; succeeded: number } }) => {
          seenTabs.push(input.target.tabId);
          return { ...passReportFor(input.target), recovery: { ...(input.recovery ?? { attempted: 0, succeeded: 0 }) } };
        },
      } as unknown as ThemeQaWorkflow;

      const catalogue = new CapabilityCatalogue(defaultCatalogueOpts);
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);

      const report = (await catalogue.dispatch(
        'theme.qa_validate',
        { workspaceRoot: root, expectedUrl: targetUrl, waitIfBusyMs: 0 },
        makeBoundContext('tab-dead', { docGen: 1, url: targetUrl })
      )) as { target: BrowserTarget; summary: { passed: boolean }; recovery: { attempted: number; succeeded: number } };

      assert.equal(report.summary.passed, true);
      assert.deepEqual(seenTabs, ['tab-live']);
      assert.equal(report.target.tabId, 'tab-live');
      assert.deepEqual(report.recovery, { attempted: 1, succeeded: 1 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('names valid alternative tabIds for anti.browser.rebind_target when auto-rebind cannot safely choose one', async () => {
    const root = mkThemeRoot('antifan-qa-stale-ambiguous-');
    try {
      const host: BrowserHostPort = {
        getTabList: () => [
          { id: 'tab-alt-a', url: 'https://shop.example.com/pages/about' },
          { id: 'tab-alt-b', url: 'https://shop.example.com/pages/contact' },
        ],
        hasTab: (id) => id === 'tab-alt-a' || id === 'tab-alt-b',
        getTabUrl: (id) => (id === 'tab-alt-a' ? 'https://shop.example.com/pages/about' : id === 'tab-alt-b' ? 'https://shop.example.com/pages/contact' : ''),
        getDocumentGeneration: (id) => (id === 'tab-alt-a' || id === 'tab-alt-b' ? 2 : 0),
        resolveTabAffiliation: (id) => (id === 'tab-alt-a' || id === 'tab-alt-b' ? { projectId: PROJECT_ID, workspaceId: WORKSPACE_ID } : undefined),
        getAutomationTabId: () => 'tab-dead',
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      const workflow = { validate: async () => passReportFor(makeBoundContext('tab-dead').browserTarget!) } as unknown as ThemeQaWorkflow;
      const catalogue = new CapabilityCatalogue(defaultCatalogueOpts);
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);

      await assert.rejects(
        () =>
          catalogue.dispatch(
            'theme.qa_validate',
            { workspaceRoot: root, expectedUrl: 'https://shop.example.com/products/missing', waitIfBusyMs: 0 },
            makeBoundContext('tab-dead', { docGen: 1, url: 'https://shop.example.com/products/missing' })
          ),
        (err: unknown) => {
          assert.ok(err instanceof CapabilityError);
          assert.equal(err.code, 'TARGET_STALE');
          assert.match(err.message, /anti\.browser\.rebind_target/);
          assert.match(err.message, /tab-alt-a/);
          assert.deepEqual(err.details?.candidateTabIds, ['tab-alt-a', 'tab-alt-b']);
          assert.equal(err.details?.suggestedTabId, 'tab-alt-a');
          assert.equal(err.details?.canRebind, true);
          return true;
        }
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('auto-rebinds once to the sole live same-capsule tab on the same storefront origin', async () => {
    const root = mkThemeRoot('antifan-qa-stale-capsule-');
    try {
      const host: BrowserHostPort = {
        getTabList: () => [{ id: 'tab-capsule-live', url: 'https://shop.example.com/collections/featured' }],
        hasTab: (id) => id === 'tab-capsule-live',
        getTabUrl: (id) => (id === 'tab-capsule-live' ? 'https://shop.example.com/collections/featured' : ''),
        getDocumentGeneration: (id) => (id === 'tab-capsule-live' ? 5 : 0),
        resolveTabAffiliation: (id) => (id === 'tab-capsule-live' ? { projectId: PROJECT_ID, workspaceId: WORKSPACE_ID } : undefined),
        getAutomationTabId: () => 'tab-dead',
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      const seenTabs: string[] = [];
      const workflow = {
        validate: async (input: { target: BrowserTarget; recovery?: { attempted: number; succeeded: number } }) => {
          seenTabs.push(input.target.tabId);
          return { ...passReportFor(input.target), recovery: { ...(input.recovery ?? { attempted: 0, succeeded: 0 }) } };
        },
      } as unknown as ThemeQaWorkflow;
      const catalogue = new CapabilityCatalogue(defaultCatalogueOpts);
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);

      const report = (await catalogue.dispatch(
        'theme.qa_validate',
        { workspaceRoot: root, waitIfBusyMs: 0 },
        makeBoundContext('tab-dead', { docGen: 1, url: 'https://shop.example.com/' })
      )) as { target: BrowserTarget; summary: { passed: boolean }; recovery: { attempted: number; succeeded: number } };

      assert.equal(report.summary.passed, true);
      assert.deepEqual(seenTabs, ['tab-capsule-live']);
      assert.equal(report.target.tabId, 'tab-capsule-live');
      assert.deepEqual(report.recovery, { attempted: 1, succeeded: 1 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not auto-rebind when caller AbortSignal is aborted', async () => {
    const root = mkThemeRoot('antifan-qa-stale-aborted-');
    try {
      const controller = new AbortController();
      const host: BrowserHostPort = {
        getTabList: () => [{ id: 'tab-1', url: 'https://shop.example.com/' }],
        hasTab: (id) => id === 'tab-1',
        getTabUrl: () => 'https://shop.example.com/',
        getDocumentGeneration: () => 2,
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      let calls = 0;
      const workflow = {
        validate: async () => {
          calls += 1;
          controller.abort();
          throw new CapabilityError('TARGET_STALE', 'Theme QA validation was aborted by document navigation', {
            cause: 'navigated-away',
            tabId: 'tab-1',
          });
        },
      } as unknown as ThemeQaWorkflow;
      const catalogue = new CapabilityCatalogue(defaultCatalogueOpts);
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);

      await assert.rejects(
        () =>
          catalogue.dispatch(
            'theme.qa_validate',
            { tabId: 'tab-1', workspaceRoot: root, waitIfBusyMs: 0 },
            makeBoundContext('tab-1', { signal: controller.signal })
          ),
        (err: unknown) => err instanceof CapabilityError && err.code === 'TARGET_STALE'
      );
      assert.equal(calls, 1, 'aborted call must never auto-rebind or retry');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('QA_BUSY bounded wait and running QA metadata', () => {
  it('waits up to waitIfBusyMs and succeeds immediately when the active QA run finishes', async () => {
    const root = mkThemeRoot('antifan-qa-busy-wait-ok-');
    try {
      const host: BrowserHostPort = {
        getTabList: () => [{ id: 'tab-1', url: 'https://shop.example.com/' }],
        hasTab: (id) => id === 'tab-1',
        getTabUrl: () => 'https://shop.example.com/',
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      const workflow = {
        validate: async (input: { target: BrowserTarget }) => passReportFor(input.target),
      } as unknown as ThemeQaWorkflow;
      const catalogue = new CapabilityCatalogue(defaultCatalogueOpts);
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);

      const held = acquireQaRunLock('tab-1', { runId: 'qa-first-run' });
      const startedAt = Date.now();
      setTimeout(() => held.release(), 80);

      const report = (await catalogue.dispatch(
        'theme.qa_validate',
        { tabId: 'tab-1', workspaceRoot: root, waitIfBusyMs: 2_000 },
        makeBoundContext('tab-1')
      )) as { summary: { passed: boolean } };

      const elapsed = Date.now() - startedAt;
      assert.equal(report.summary.passed, true);
      assert.ok(elapsed < 1_500, `expected immediate wake on release, took ${elapsed}ms`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('throws QA_BUSY with activeRunId and estimatedRemainingMs when busy past waitIfBusyMs', async () => {
    const held = acquireQaRunLock('tab-1', { runId: 'qa-active-42', estimatedDurationMs: 25_000 });
    try {
      await assert.rejects(
        () => acquireQaRunLockWithWait('tab-1', { waitMs: 60 }),
        (err: unknown) => {
          assert.ok(err instanceof CapabilityError);
          assert.equal(err.code, 'QA_BUSY');
          assert.match(err.message, /qa-active-42/);
          assert.match(err.message, /est\. ~\d+s remaining/);
          assert.equal(err.details?.activeRunId, 'qa-active-42');
          assert.equal(err.details?.retryable, true);
          assert.equal(typeof err.details?.estimatedRemainingMs, 'number');
          assert.ok((err.details?.estimatedRemainingMs as number) >= 1_000);
          assert.equal(typeof err.details?.waitedMs, 'number');
          return true;
        }
      );
    } finally {
      held.release();
    }
  });
});

describe('theme.qa_validate and anti.theme.qa_validate alias parity', () => {
  it('registers identical policy timeout and inputSchema for primary and alias, and advertises full schema on anti.theme.qa_validate', () => {
    const catalogue = new CapabilityCatalogue(defaultCatalogueOpts);
    const browser = new BrowserControlPort({
      getTabList: () => [{ id: 'tab-1', url: 'https://shop.example.com/' }],
      navigate: () => true,
      reload: () => true,
      getDom: async () => '<html></html>',
      captureScreenshot: async () => Buffer.from('png').toString('base64'),
      evalJs: async () => null,
    });
    registerBrowserCapabilities(catalogue, browser);

    const primary = catalogue.get('theme.qa_validate')!;
    const legacyAlias = catalogue.get('antifan_theme_qa_validate')!;
    assert.ok(primary && legacyAlias);
    assert.equal(primary.policy?.timeoutMs, DEADLINES.toolPolicyMs);
    assert.equal(legacyAlias.policy?.timeoutMs, DEADLINES.toolPolicyMs, 'antifan_theme_qa_validate must not stay capped at 60s');
    assert.deepEqual(legacyAlias.inputSchema, primary.inputSchema);

    const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-mcp-list-'));
    const registry = new AttachmentRegistry({}, registryDir);
    const transport = new CapabilityTransportAdapter(catalogue, registry);
    const advertised = buildMcpToolList(transport, false);
    const antiAlias = advertised.find((t) => t.name === 'anti.theme.qa_validate');
    const canonical = advertised.find((t) => t.name === 'theme.qa_validate');
    assert.equal(antiAlias, undefined, 'deprecated anti.theme.qa_validate must be hidden from tools/list');
    assert.ok(canonical);
    const props = (canonical.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    assert.ok('expectedUrl' in props && 'profile' in props && 'annotationId' in props && 'waitIfBusyMs' in props);
    registry.dispose();
    fs.rmSync(registryDir, { recursive: true, force: true });
  });

  it('routes anti.theme.qa_validate, anti.theme.qa.validate, and theme.qa_validate identically through AntiFanMcpServer with generation resync', async () => {
    const root = mkThemeRoot('antifan-qa-alias-parity-');
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-qa-alias-data-'));
    try {
      for (const aliasName of ['theme.qa_validate', 'anti.theme.qa_validate', 'anti.theme.qa.validate', 'antifan_theme_qa_validate']) {
        assert.ok(AUTO_RESYNC_GENERATION_CAPABILITIES.has(aliasName), `${aliasName} must be in AUTO_RESYNC_GENERATION_CAPABILITIES`);
      }

      const url = 'https://shop.example.com/products/demo';
      let liveGen = 5;
      const lease = issueRuntimeLease(PROJECT_ID, WORKSPACE_ID, 60_000, 1);
      lease.runtimeId = RUNTIME_ID;

      const host: BrowserHostPort = {
        getTabList: () => [{ id: 'tab-1', url }],
        hasTab: (id) => id === 'tab-1',
        getTabUrl: () => url,
        getDocumentGeneration: () => liveGen,
        navigate: () => true,
        reload: () => true,
        getDom: async () => '<html></html>',
        captureScreenshot: async () => Buffer.from('png').toString('base64'),
        evalJs: async () => null,
      };
      const browser = new BrowserControlPort(host);
      const seenGens: number[] = [];
      const workflow = {
        validate: async (input: { target: BrowserTarget }) => {
          seenGens.push(input.target.documentGeneration);
          liveGen += 1;
          return passReportFor({ ...input.target, documentGeneration: liveGen });
        },
      } as unknown as ThemeQaWorkflow;

      const registry = new AttachmentRegistry({ getDocumentGeneration: () => liveGen }, dataRoot);
      const catalogue = new CapabilityCatalogue({
        ...defaultCatalogueOpts,
        hostEpoch: 1,
        getActiveLease: () => lease,
        resolveTabId: (id: string) => (id === 'tab-1' ? 'tab-1' : undefined),
        getDocumentGeneration: () => liveGen,
        listUsableTabs: () => [{ id: 'tab-1', url }],
      });
      registerBrowserCapabilities(catalogue, browser, workflow, () => root);
      const transport = new CapabilityTransportAdapter(catalogue, registry);

      const issued = await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), PROJECT_ID, WORKSPACE_ID, {
        backendId: 'cli',
        lease,
        leaseToken: lease.token,
        tabId: 'tab-1',
        documentGeneration: 1,
        browserTarget: {
          projectId: PROJECT_ID,
          workspaceId: WORKSPACE_ID,
          runtimeId: RUNTIME_ID,
          tabId: 'tab-1',
          browserEpoch: 1,
          documentGeneration: 1,
          url,
        },
      });

      const mcpServer = new AntiFanMcpServer({} as any, false, transport, {
        attachmentId: issued.launch.attachmentId,
        attachmentSecret: issued.launch.secret,
        authorityRevision: issued.launch.authorityRevision,
      });

      const res1 = await mcpServer.callTool('anti.theme.qa_validate', { workspaceRoot: root, waitIfBusyMs: 0 });
      assert.equal(res1.isError, undefined, `anti.theme.qa_validate failed: ${res1.content[0]?.text}`);

      const res2 = await mcpServer.callTool('theme.qa_validate', { workspaceRoot: root, waitIfBusyMs: 0 });
      assert.equal(res2.isError, undefined, `theme.qa_validate failed: ${res2.content[0]?.text}`);

      assert.deepEqual(seenGens, [5, 6], 'both aliases must auto-resync documentGeneration before and after QA');
      registry.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
