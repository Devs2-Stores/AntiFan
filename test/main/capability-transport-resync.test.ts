import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import { makeBrowserPolicy } from '../../src/main/tools/browser-capabilities';
import {
  CapabilityError,
  issueRuntimeLease,
  makeControlPlaneId,
  type BrowserTarget,
  type CapabilityRequestContext,
} from '../../src/shared/control-plane-contracts';

interface HarnessTabState {
  tabId: string;
  url: string;
  docGen: number;
  exists: boolean;
}

function createResyncHarness(initialState: Partial<HarnessTabState> = {}) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-transport-resync-'));
  const tabState: HarnessTabState = {
    tabId: initialState.tabId ?? 'tab-1',
    url: initialState.url ?? 'https://shop-a.test/collections/all',
    docGen: initialState.docGen ?? 11,
    exists: initialState.exists ?? true,
  };
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const runId = makeControlPlaneId('run');
  const attemptId = makeControlPlaneId('attempt');
  const runtimeId = 'rt-resync';
  let reloadCount = 0;

  const assertLiveTargetDocGen = (context: CapabilityRequestContext, toolName: string): number => {
    const expectedGen = context.browserTarget?.documentGeneration;
    if (expectedGen !== tabState.docGen) {
      throw new CapabilityError(
        'TARGET_STALE',
        `${toolName} target generation mismatch (bound ${expectedGen} vs live ${tabState.docGen})`,
        { tabId: tabState.tabId, boundGeneration: expectedGen, liveGeneration: tabState.docGen }
      );
    }
    return expectedGen;
  };

  const registry = new AttachmentRegistry(
    {
      getDocumentGeneration: (tabId?: string) => (tabId === tabState.tabId && tabState.exists ? tabState.docGen : 0),
    },
    dataRoot
  );

  const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
  lease.runtimeId = runtimeId;

  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId,
    workspaceId,
    runtimeId,
    hostEpoch: 1,
    getActiveLease: () => lease,
    resolveTabId: (id: string) => (id === tabState.tabId && tabState.exists ? tabState.tabId : undefined),
    getDocumentGeneration: (tabId?: string) => (tabId === tabState.tabId && tabState.exists ? tabState.docGen : 0),
    listUsableTabs: () => (tabState.exists ? [{ id: tabState.tabId, url: tabState.url }] : []),
  });

  let stateMatrixPostBumpGen: number | undefined;
  let qaValidatePostBumpGen: number | undefined;
  let qaValidateShouldThrowAfterBump = false;

  catalogue.register({
    name: 'anti.qa.state_matrix',
    description: 'Test state matrix handler',
    risk: 'write',
    requiresBrowserTarget: true,
    inputSchema: { type: 'object', additionalProperties: true },
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true }),
    execute: (params: Record<string, unknown>, context: CapabilityRequestContext) => {
      const checkedGen = assertLiveTargetDocGen(context, 'anti.qa.state_matrix');
      if (stateMatrixPostBumpGen !== undefined) {
        tabState.docGen = stateMatrixPostBumpGen;
      }
      return { ok: true, checkedGen, liveGen: tabState.docGen, params };
    },
  });

  catalogue.register({
    name: 'anti.qa.batch_matrix',
    description: 'Test batch matrix handler',
    risk: 'write',
    requiresBrowserTarget: true,
    inputSchema: { type: 'object', additionalProperties: true },
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true }),
    execute: (_params: Record<string, unknown>, context: CapabilityRequestContext) => {
      const checkedGen = assertLiveTargetDocGen(context, 'anti.qa.batch_matrix');
      return { ok: true, checkedGen, tabId: tabState.tabId, documentGeneration: tabState.docGen };
    },
  });

  const registerQaValidate = (name: 'theme.qa_validate' | 'anti.theme.qa_validate') => {
    catalogue.register({
      name,
      description: 'Test QA validate handler',
      risk: 'read',
      requiresBrowserTarget: true,
      inputSchema: { type: 'object', additionalProperties: true },
      policy: makeBrowserPolicy({ effect: 'read', risk: 'read', requiresBrowserTarget: true }),
      execute: (_params: Record<string, unknown>, context: CapabilityRequestContext) => {
        const checkedGen = assertLiveTargetDocGen(context, name);
        if (qaValidatePostBumpGen !== undefined) {
          tabState.docGen = qaValidatePostBumpGen;
        }
        if (qaValidateShouldThrowAfterBump) {
          throw new Error('Simulated failure after live generation changed');
        }
        return { verdict: 'PASS', checkedGen, liveGen: tabState.docGen };
      },
    });
  };
  registerQaValidate('theme.qa_validate');
  registerQaValidate('anti.theme.qa_validate');

  catalogue.register({
    name: 'browser.reload_zero_network',
    description: 'Lifecycle fenced reload probe',
    risk: 'write',
    requiresBrowserTarget: true,
    inputSchema: { type: 'object', additionalProperties: true },
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true }),
    execute: (_params: Record<string, unknown>, context: CapabilityRequestContext) => {
      assertLiveTargetDocGen(context, 'browser.reload_zero_network');
      reloadCount += 1;
      tabState.docGen += 1;
      return { reloaded: true, documentGeneration: tabState.docGen };
    },
  });

  const transport = new CapabilityTransportAdapter(catalogue, registry);

  const mintAttachment = async (boundGen: number, boundUrl?: string) => {
    const browserTarget: BrowserTarget = {
      projectId,
      workspaceId,
      runtimeId,
      tabId: tabState.tabId,
      browserEpoch: 1,
      documentGeneration: boundGen,
      ...(boundUrl !== undefined ? { url: boundUrl } : {}),
    };
    const issued = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'cli',
      lease,
      leaseToken: lease.token,
      tabId: tabState.tabId,
      browserEpoch: 1,
      documentGeneration: boundGen,
      browserTarget,
      grant: 'write',
    });
    return issued.launch;
  };

  return {
    dataRoot,
    tabState,
    registry,
    transport,
    mintAttachment,
    getReloadCount: () => reloadCount,
    setStateMatrixPostBump: (gen: number | undefined) => {
      stateMatrixPostBumpGen = gen;
    },
    setQaValidateBehavior: (postBumpGen: number | undefined, shouldThrow = false) => {
      qaValidatePostBumpGen = postBumpGen;
      qaValidateShouldThrowAfterBump = shouldThrow;
    },
    cleanup: () => {
      registry.dispose();
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

test('anti.qa.state_matrix and anti.qa.batch_matrix auto-resync docGen 11->17 on same origin/URL without refs', async () => {
  const harness = createResyncHarness({ docGen: 11, url: 'https://shop-a.test/collections/all' });
  try {
    const launch = await harness.mintAttachment(11, 'https://shop-a.test/collections/all');
    // Live tab advanced to 17 on the same URL (e.g. DOM/nav drift inside same document)
    harness.tabState.docGen = 17;

    const stateRes = await harness.transport.dispatchIntent({
      requestId: 'req-sm-1',
      idempotencyKey: 'key-sm-1',
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
      name: 'anti.qa.state_matrix',
      params: { maxTriggers: 4 },
    });
    assert.equal(stateRes.ok, true, `expected state_matrix ok, got ${JSON.stringify(stateRes.error)}`);
    assert.ok(stateRes.replacementAuthorityRevision, 'must return replacementAuthorityRevision after resync');
    assert.equal(harness.registry.getRecord(launch.attachmentId)?.documentGeneration, 17);

    // Cold batch_matrix starting behind at docGen 11 vs live 17 also auto-resyncs cleanly with 0 TARGET_STALE.
    const launchBatch = await harness.mintAttachment(11, 'https://shop-a.test/collections/all');
    const batchRes = await harness.transport.dispatchIntent({
      requestId: 'req-bm-1',
      idempotencyKey: 'key-bm-1',
      attachmentId: launchBatch.attachmentId,
      attachmentSecret: launchBatch.secret,
      authorityRevision: launchBatch.authorityRevision,
      name: 'anti.qa.batch_matrix',
      params: { routes: ['/'] },
    });
    assert.equal(batchRes.ok, true, `expected batch_matrix ok, got ${JSON.stringify(batchRes.error)}`);
    assert.ok(batchRes.replacementAuthorityRevision);
    assert.equal(harness.registry.getRecord(launchBatch.attachmentId)?.documentGeneration, 17);
  } finally {
    harness.cleanup();
  }
});

test('theme.qa_validate post-reload generation advancement 11->17 updates attachment and returns replacementAuthorityRevision', async () => {
  const harness = createResyncHarness({ docGen: 11, url: 'https://shop-a.test/products/hoodie' });
  try {
    const launch = await harness.mintAttachment(11, 'https://shop-a.test/products/hoodie');
    harness.setQaValidateBehavior(17, false);

    const qaRes = await harness.transport.dispatchIntent({
      requestId: 'req-qa-1',
      idempotencyKey: 'key-qa-1',
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
      name: 'theme.qa_validate',
      params: {},
    });
    assert.equal(qaRes.ok, true);
    assert.ok(qaRes.replacementAuthorityRevision);
    assert.equal(harness.registry.getRecord(launch.attachmentId)?.documentGeneration, 17);

    // Also verify anti.theme.qa_validate failure path resyncs when generation bumped before failure.
    const launch2 = await harness.mintAttachment(17, 'https://shop-a.test/products/hoodie');
    harness.setQaValidateBehavior(21, true);
    const errRes = await harness.transport.dispatchIntent({
      requestId: 'req-qa-err',
      idempotencyKey: 'key-qa-err',
      attachmentId: launch2.attachmentId,
      attachmentSecret: launch2.secret,
      authorityRevision: launch2.authorityRevision,
      name: 'anti.theme.qa_validate',
      params: {},
    });
    assert.equal(errRes.ok, false);
    assert.ok(errRes.replacementAuthorityRevision, 'failed QA validate after reload must still resync revision');
    assert.equal(harness.registry.getRecord(launch2.attachmentId)?.documentGeneration, 21);
  } finally {
    harness.cleanup();
  }
});

test('browser.reload_zero_network preserves strict TARGET_STALE invariant and never reloads on stale docGen', async () => {
  const harness = createResyncHarness({ docGen: 1, url: 'https://shop-a.test/' });
  try {
    const launch = await harness.mintAttachment(1, 'https://shop-a.test/');
    harness.tabState.docGen = 5;

    const res = await harness.transport.dispatchIntent({
      requestId: 'req-znet-1',
      idempotencyKey: 'key-znet-1',
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
      name: 'browser.reload_zero_network',
      params: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'TARGET_STALE');
    assert.equal(harness.getReloadCount(), 0, 'stale generation must fail closed before executing reload');
    assert.equal(harness.registry.getRecord(launch.attachmentId)?.documentGeneration, 1);
  } finally {
    harness.cleanup();
  }
});

test('actions carrying ref/refId/@e1 refuse auto-resync and fail closed with TARGET_STALE', async () => {
  const harness = createResyncHarness({ docGen: 11, url: 'https://shop-a.test/' });
  try {
    harness.tabState.docGen = 17;

    const refPayloads: Array<Record<string, unknown>> = [
      { ref: '@e1' },
      { refId: 'snap-ref-99' },
      { triggers: ['@e1'] },
      { triggers: [{ selector: '@e2' }] },
    ];
    for (let i = 0; i < refPayloads.length; i++) {
      const launch = await harness.mintAttachment(11, 'https://shop-a.test/');
      const res = await harness.transport.dispatchIntent({
        requestId: `req-ref-${i}`,
        idempotencyKey: `key-ref-${i}`,
        attachmentId: launch.attachmentId,
        attachmentSecret: launch.secret,
        authorityRevision: launch.authorityRevision,
        name: 'anti.qa.state_matrix',
        params: refPayloads[i],
      });
      assert.equal(res.ok, false, `ref payload ${JSON.stringify(refPayloads[i])} must fail on stale docGen`);
      assert.equal(res.error?.code, 'TARGET_STALE');
      assert.equal(harness.registry.getRecord(launch.attachmentId)?.documentGeneration, 11);
    }
  } finally {
    harness.cleanup();
  }
});

test('cross-origin or URL path mismatch refuses auto-resync with TARGET_STALE', async () => {
  const harness = createResyncHarness({ docGen: 17, url: 'https://shop-b.test/collections/all' });
  try {
    // 1. Different origin (shop-a vs shop-b)
    const launchOrigin = await harness.mintAttachment(11, 'https://shop-a.test/collections/all');
    const originRes = await harness.transport.dispatchIntent({
      requestId: 'req-origin-1',
      idempotencyKey: 'key-origin-1',
      attachmentId: launchOrigin.attachmentId,
      attachmentSecret: launchOrigin.secret,
      authorityRevision: launchOrigin.authorityRevision,
      name: 'anti.qa.state_matrix',
      params: { maxTriggers: 4 },
    });
    assert.equal(originRes.ok, false);
    assert.equal(originRes.error?.code, 'TARGET_STALE');
    assert.equal(harness.registry.getRecord(launchOrigin.attachmentId)?.documentGeneration, 11);

    // 2. Same origin, different pathname (/collections/all -> /cart)
    harness.tabState.url = 'https://shop-a.test/cart';
    const launchPath = await harness.mintAttachment(11, 'https://shop-a.test/collections/all');
    const pathRes = await harness.transport.dispatchIntent({
      requestId: 'req-path-1',
      idempotencyKey: 'key-path-1',
      attachmentId: launchPath.attachmentId,
      attachmentSecret: launchPath.secret,
      authorityRevision: launchPath.authorityRevision,
      name: 'anti.qa.state_matrix',
      params: { maxTriggers: 4 },
    });
    assert.equal(pathRes.ok, false);
    assert.equal(pathRes.error?.code, 'TARGET_STALE');
    assert.equal(harness.registry.getRecord(launchPath.attachmentId)?.documentGeneration, 11);
  } finally {
    harness.cleanup();
  }
});

test('browserTarget.url === undefined fails closed with TARGET_STALE on auto-resync', async () => {
  const harness = createResyncHarness({ docGen: 17, url: 'https://shop-a.test/collections/all' });
  try {
    const launch = await harness.mintAttachment(11, undefined);
    assert.equal(harness.registry.getRecord(launch.attachmentId)?.browserTarget?.url, undefined);

    const res = await harness.transport.dispatchIntent({
      requestId: 'req-missing-url-1',
      idempotencyKey: 'key-missing-url-1',
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
      name: 'anti.qa.state_matrix',
      params: { maxTriggers: 4 },
    });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'TARGET_STALE');
    assert.equal(harness.registry.getRecord(launch.attachmentId)?.documentGeneration, 11);
  } finally {
    harness.cleanup();
  }
});

test('anti.browser.navigate updates browserTarget.url for subsequent auto-resync and blocks redirect away from new URL', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-transport-nav-url-'));
  const tabState = {
    tabId: 'tab-1',
    url: 'https://shop-a.test/',
    docGen: 1,
  };
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const runId = makeControlPlaneId('run');
  const attemptId = makeControlPlaneId('attempt');
  const runtimeId = 'rt-nav-url';
  const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
  lease.runtimeId = runtimeId;

  const registry = new AttachmentRegistry(
    {
      getDocumentGeneration: (tabId?: string) => (tabId === tabState.tabId ? tabState.docGen : 0),
      getTabUrl: (tabId: string) => (tabId === tabState.tabId ? tabState.url : undefined),
    },
    dataRoot
  );
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId,
    workspaceId,
    runtimeId,
    hostEpoch: 1,
    getActiveLease: () => lease,
    resolveTabId: (id: string) => (id === tabState.tabId ? tabState.tabId : undefined),
    getDocumentGeneration: (tabId?: string) => (tabId === tabState.tabId ? tabState.docGen : 0),
    listUsableTabs: () => [{ id: tabState.tabId, url: tabState.url }],
  });

  catalogue.register({
    name: 'anti.browser.navigate',
    description: 'Navigate test handler',
    risk: 'write',
    requiresBrowserTarget: true,
    inputSchema: { type: 'object', additionalProperties: true },
    policy: makeBrowserPolicy({ effect: 'idempotent-write', risk: 'write', requiresBrowserTarget: true }),
    execute: (params: Record<string, unknown>) => {
      tabState.url = String(params.url);
      tabState.docGen += 1;
      return {
        navigated: true,
        target: { tabId: tabState.tabId, documentGeneration: tabState.docGen, url: tabState.url },
      };
    },
  });

  catalogue.register({
    name: 'anti.qa.state_matrix',
    description: 'State matrix handler',
    risk: 'write',
    requiresBrowserTarget: true,
    inputSchema: { type: 'object', additionalProperties: true },
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true }),
    execute: (_params: Record<string, unknown>, context: CapabilityRequestContext) => {
      if (context.browserTarget?.documentGeneration !== tabState.docGen) {
        throw new CapabilityError('TARGET_STALE', 'docGen mismatch');
      }
      return { ok: true, url: context.browserTarget?.url, docGen: context.browserTarget?.documentGeneration };
    },
  });

  const transport = new CapabilityTransportAdapter(catalogue, registry);
  try {
    const { launch } = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'cli',
      lease,
      leaseToken: lease.token,
      tabId: tabState.tabId,
      browserEpoch: 1,
      documentGeneration: 1,
      grant: 'write',
    });
    assert.equal(registry.getRecord(launch.attachmentId)?.browserTarget?.url, 'https://shop-a.test/');

    const navRes = await transport.dispatchIntent({
      requestId: 'req-nav-1',
      idempotencyKey: 'key-nav-1',
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
      name: 'anti.browser.navigate',
      params: { url: 'https://shop-b.test/products/tee' },
    });
    assert.equal(navRes.ok, true);
    assert.ok(navRes.replacementAuthorityRevision);
    assert.equal(registry.getRecord(launch.attachmentId)?.browserTarget?.url, 'https://shop-b.test/products/tee');
    assert.equal(registry.getRecord(launch.attachmentId)?.documentGeneration, 2);

    // Drift docGen on the NEW URL (shop-b.test/products/tee): must auto-resync cleanly.
    tabState.docGen = 5;
    const smRes = await transport.dispatchIntent({
      requestId: 'req-sm-after-nav',
      idempotencyKey: 'key-sm-after-nav',
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: navRes.replacementAuthorityRevision!,
      name: 'anti.qa.state_matrix',
      params: {},
    });
    assert.equal(smRes.ok, true, `expected auto-resync on navigated URL, got ${JSON.stringify(smRes.error)}`);
    assert.ok(smRes.replacementAuthorityRevision);
    assert.equal(registry.getRecord(launch.attachmentId)?.documentGeneration, 5);

    // Redirecting to yet another URL while docGen advances must fail closed with TARGET_STALE.
    tabState.url = 'https://shop-c.test/login';
    tabState.docGen = 8;
    const crossRes = await transport.dispatchIntent({
      requestId: 'req-sm-cross-after-nav',
      idempotencyKey: 'key-sm-cross-after-nav',
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: smRes.replacementAuthorityRevision!,
      name: 'anti.qa.state_matrix',
      params: {},
    });
    assert.equal(crossRes.ok, false);
    assert.equal(crossRes.error?.code, 'TARGET_STALE');
    assert.equal(registry.getRecord(launch.attachmentId)?.browserTarget?.url, 'https://shop-b.test/products/tee');

    // Moving to a different tab without a URL clears the old URL instead of carrying it over.
    const movedRev = await registry.updateAttachmentTab(launch.attachmentId, 'tab-no-url', 1);
    assert.ok(movedRev);
    assert.equal(registry.getRecord(launch.attachmentId)?.browserTarget?.url, undefined);
  } finally {
    registry.dispose();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('anti.qa.batch_matrix refuses cross-origin redirect resync on post-dispatch and error paths', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-batch-cross-origin-'));
  const tabState = {
    tabId: 'tab-1',
    url: 'https://shop-a.test/collections/all',
    docGen: 10,
  };
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const runId = makeControlPlaneId('run');
  const attemptId = makeControlPlaneId('attempt');
  const runtimeId = 'rt-batch-origin';
  const lease = issueRuntimeLease(projectId, workspaceId, 60_000, 1);
  lease.runtimeId = runtimeId;

  const registry = new AttachmentRegistry(
    {
      getDocumentGeneration: () => tabState.docGen,
      getTabUrl: () => tabState.url,
    },
    dataRoot
  );
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId,
    workspaceId,
    runtimeId,
    hostEpoch: 1,
    getActiveLease: () => lease,
    resolveTabId: (id: string) => (id === tabState.tabId ? tabState.tabId : undefined),
    getDocumentGeneration: () => tabState.docGen,
    listUsableTabs: () => [{ id: tabState.tabId, url: tabState.url }],
  });

  let shouldThrow = false;
  let nextRedirectUrl = 'https://evil-login.test/oauth';
  let nextDocGen = 15;
  catalogue.register({
    name: 'anti.qa.batch_matrix',
    description: 'Batch matrix cross-origin test handler',
    risk: 'write',
    requiresBrowserTarget: true,
    inputSchema: { type: 'object', additionalProperties: true },
    policy: makeBrowserPolicy({ effect: 'interactive-effect', risk: 'write', requiresBrowserTarget: true }),
    execute: () => {
      tabState.url = nextRedirectUrl;
      tabState.docGen = nextDocGen;
      if (shouldThrow) {
        throw new Error('Sweep aborted after navigation');
      }
      return { ok: true, tabId: tabState.tabId, documentGeneration: tabState.docGen };
    },
  });

  const transport = new CapabilityTransportAdapter(catalogue, registry);
  try {
    // 1. Post-dispatch path must NOT rotate to cross-origin URL/docGen.
    const issued1 = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'cli',
      lease,
      leaseToken: lease.token,
      tabId: tabState.tabId,
      browserEpoch: 1,
      documentGeneration: 10,
      grant: 'write',
    });
    const postCrossRes = await transport.dispatchIntent({
      requestId: 'req-bm-cross-post',
      idempotencyKey: 'key-bm-cross-post',
      attachmentId: issued1.launch.attachmentId,
      attachmentSecret: issued1.launch.secret,
      authorityRevision: issued1.launch.authorityRevision,
      name: 'anti.qa.batch_matrix',
      params: { routes: ['/'] },
    });
    assert.equal(postCrossRes.ok, true);
    assert.equal(postCrossRes.replacementAuthorityRevision, undefined, 'cross-origin sweep must not rotate authority revision');
    assert.equal(registry.getRecord(issued1.launch.attachmentId)?.documentGeneration, 10);
    assert.equal(registry.getRecord(issued1.launch.attachmentId)?.browserTarget?.url, 'https://shop-a.test/collections/all');

    // 2. Error path must NOT resync to cross-origin URL/docGen.
    tabState.url = 'https://shop-a.test/collections/all';
    tabState.docGen = 20;
    nextRedirectUrl = 'https://evil-login.test/oauth';
    nextDocGen = 25;
    shouldThrow = true;
    const issued2 = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'cli',
      lease,
      leaseToken: lease.token,
      tabId: tabState.tabId,
      browserEpoch: 1,
      documentGeneration: 20,
      grant: 'write',
    });
    const errCrossRes = await transport.dispatchIntent({
      requestId: 'req-bm-cross-err',
      idempotencyKey: 'key-bm-cross-err',
      attachmentId: issued2.launch.attachmentId,
      attachmentSecret: issued2.launch.secret,
      authorityRevision: issued2.launch.authorityRevision,
      name: 'anti.qa.batch_matrix',
      params: { routes: ['/'] },
    });
    assert.equal(errCrossRes.ok, false);
    assert.equal(errCrossRes.replacementAuthorityRevision, undefined, 'cross-origin error path must not resync authority');
    assert.equal(registry.getRecord(issued2.launch.attachmentId)?.documentGeneration, 20);

    // 3. Missing liveUrl also fails closed on batch_matrix post/error resync.
    tabState.url = 'https://shop-a.test/collections/all';
    tabState.docGen = 28;
    nextRedirectUrl = '';
    nextDocGen = 29;
    shouldThrow = true;
    const issuedMissing = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'cli',
      lease,
      leaseToken: lease.token,
      tabId: tabState.tabId,
      browserEpoch: 1,
      documentGeneration: 28,
      grant: 'write',
    });
    const missingUrlErrRes = await transport.dispatchIntent({
      requestId: 'req-bm-missing-err',
      idempotencyKey: 'key-bm-missing-err',
      attachmentId: issuedMissing.launch.attachmentId,
      attachmentSecret: issuedMissing.launch.secret,
      authorityRevision: issuedMissing.launch.authorityRevision,
      name: 'anti.qa.batch_matrix',
      params: { routes: ['/'] },
    });
    assert.equal(missingUrlErrRes.ok, false);
    assert.equal(missingUrlErrRes.replacementAuthorityRevision, undefined, 'missing liveUrl must fail closed');
    assert.equal(registry.getRecord(issuedMissing.launch.attachmentId)?.documentGeneration, 28);

    // 4. Same-origin error path (different pathname) DOES resync cleanly.
    tabState.url = 'https://shop-a.test/collections/all';
    tabState.docGen = 30;
    nextRedirectUrl = 'https://shop-a.test/products/hoodie';
    nextDocGen = 33;
    shouldThrow = true;
    const issued3 = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'cli',
      lease,
      leaseToken: lease.token,
      tabId: tabState.tabId,
      browserEpoch: 1,
      documentGeneration: 30,
      grant: 'write',
    });
    const sameOriginErrRes = await transport.dispatchIntent({
      requestId: 'req-bm-same-err',
      idempotencyKey: 'key-bm-same-err',
      attachmentId: issued3.launch.attachmentId,
      attachmentSecret: issued3.launch.secret,
      authorityRevision: issued3.launch.authorityRevision,
      name: 'anti.qa.batch_matrix',
      params: { routes: ['/products/hoodie'] },
    });
    assert.equal(sameOriginErrRes.ok, false);
    assert.ok(sameOriginErrRes.replacementAuthorityRevision, 'same-origin error path must resync authority');
    assert.equal(registry.getRecord(issued3.launch.attachmentId)?.documentGeneration, 33);
    assert.equal(registry.getRecord(issued3.launch.attachmentId)?.browserTarget?.url, 'https://shop-a.test/products/hoodie');
  } finally {
    registry.dispose();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
