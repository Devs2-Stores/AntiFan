// await_cdn_sync hashes a CDN asset against a local file: it must not depend on the tab's DOM
// generation unless it also reloads the tab. A dead bound tab must read as "no longer exists, rebind"
// instead of a generic isolation refusal, and a route sweep that fails must not strand the binding.
import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { BrowserControlPort, BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { BrowserTarget, CapabilityError, issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';

const CSS = 'body{color:red}';

function makeTarget(tabId = 'tab-1', documentGeneration = 1): BrowserTarget {
  const projectId = makeControlPlaneId('project');
  const workspaceId = makeControlPlaneId('workspace');
  const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
  return { tabId, browserEpoch: 1, documentGeneration, runtimeId: lease.runtimeId, projectId, workspaceId };
}

function workspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cdn-sync-gen-'));
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'assets', 'theme.css'), CSS, 'utf8');
  return root;
}

function host(overrides: Partial<BrowserHostPort>): BrowserHostPort {
  return {
    navigate: () => true,
    reload: () => true,
    getDom: async () => '<html></html>',
    captureScreenshot: async () => 'data:image/png;base64,mock',
    getTabList: () => [{ id: 'tab-1' }],
    hasTab: (id: string) => id === 'tab-1',
    getDocumentGeneration: () => 1,
    evalJs: async () => ({ url: 'https://shop.example.com/assets/theme.css', text: CSS }),
    ...overrides,
  } as BrowserHostPort;
}

function code(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : '';
}

function detailsOf(source: unknown): Record<string, unknown> | undefined {
  if (!source || typeof source !== 'object' || !('details' in source)) return undefined;
  const details = source.details;
  return details && typeof details === 'object' ? Object.fromEntries(Object.entries(details)) : undefined;
}

function recovery(err: unknown): unknown {
  return detailsOf(err)?.recovery;
}

function isDigest(value: unknown): value is { names: string[]; digest: string; count: number } {
  return Boolean(
    value && typeof value === 'object'
    && 'names' in value && Array.isArray(value.names)
    && 'digest' in value && typeof value.digest === 'string'
    && 'count' in value && typeof value.count === 'number'
  );
}

describe('await_cdn_sync and the document generation fence', () => {
  it('hashes the asset on a drifted generation when it does not reload', async () => {
    let reloads = 0;
    const port = new BrowserControlPort(host({ getDocumentGeneration: () => 3, reload: () => { reloads += 1; return true; } }));
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), reloadOnMatch: false, timeoutMs: 200, pollIntervalMs: 50 });
    assert.strictEqual(res.synced, true);
    assert.strictEqual(res.reloaded, false);
    assert.strictEqual(res.cdnSha256, crypto.createHash('sha256').update(CSS).digest('hex'));
    assert.strictEqual(reloads, 0);
  });

  it('reloads on the live generation when the tab drifted since it was bound, and says which generations it crossed', async () => {
    let live = 5;
    let reloads = 0;
    const port = new BrowserControlPort(host({ getDocumentGeneration: () => live, reload: () => { reloads += 1; live = 6; return true; } }));
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), reloadOnMatch: true, timeoutMs: 200, pollIntervalMs: 50 });
    assert.strictEqual(res.synced, true);
    assert.strictEqual(res.reloaded, true);
    assert.strictEqual(reloads, 1);
    assert.strictEqual(res.reloadedFromGeneration, 5);
    assert.strictEqual(res.toGeneration, 6);
    assert.deepStrictEqual(res.documentGenerationRebased, { from: 1, to: 5 });
  });

  it('reloads by default on a drifted generation, because the default reloads', async () => {
    let reloads = 0;
    const port = new BrowserControlPort(host({ getDocumentGeneration: () => 3, reload: () => { reloads += 1; return true; } }));
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), timeoutMs: 200, pollIntervalMs: 50 });
    assert.strictEqual(res.reloaded, true);
    assert.strictEqual(reloads, 1);
  });

  it('does not reload a tab the session may not touch, even when the generation drifted', async () => {
    let reloads = 0;
    const port = new BrowserControlPort(host({
      getDocumentGeneration: () => 3,
      reload: () => { reloads += 1; return true; },
      getTabList: () => [{ id: 'tab-1' }, { id: 'tab-user' }],
      hasTab: () => true,
      resolveTargetTabId: (id: string) => id,
      isTabAllowed: (bound: string, candidate: string) => bound === candidate,
    }));
    await assert.rejects(
      port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), tabId: 'tab-user', timeoutMs: 200, pollIntervalMs: 50 }),
      (err: unknown) => code(err) === 'TARGET_MISMATCH'
    );
    assert.strictEqual(reloads, 0);
  });
});

describe('a dead bound tab says it no longer exists and names the rebind tool, but only for the bound tab itself', () => {
  const dead = (overrides: Partial<BrowserHostPort> = {}) => host({
    hasTab: (id: string) => id === 'tab-user',
    getTabList: () => [{ id: 'tab-user' }],
    getAutomationTabId: () => 'tab-1',
    resolveTargetTabId: (id: string) => (id === 'tab-user' ? 'tab-user' : undefined),
    isTabAllowed: () => false,
    ...overrides,
  });

  it('awaitCdnSync on the dead bound tab', async () => {
    const port = new BrowserControlPort(dead());
    await assert.rejects(
      port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), reloadOnMatch: false }),
      (err: unknown) => code(err) === 'TARGET_STALE' && /no longer exists/.test(messageOf(err)) && recovery(err) === 'anti.browser.rebind_target'
    );
  });

  it('awaitCdnSync naming the dead bound tab explicitly', async () => {
    const port = new BrowserControlPort(dead());
    await assert.rejects(
      port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), reloadOnMatch: false, tabId: 'tab-1' }),
      (err: unknown) => code(err) === 'TARGET_STALE' && /no longer exists/.test(messageOf(err)) && recovery(err) === 'anti.browser.rebind_target'
    );
  });

  it('a write naming a live foreign tab while the bound tab is dead stays an isolation refusal', async () => {
    const port = new BrowserControlPort(dead());
    await assert.rejects(
      port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), tabId: 'tab-user' }),
      (err: unknown) => code(err) === 'TARGET_MISMATCH'
    );
  });

  it('setAutomationTarget', () => {
    const port = new BrowserControlPort(dead({ setAutomationTabId: () => undefined }));
    assert.throws(
      () => port.setAutomationTarget('tab-user'),
      (err: unknown) => code(err) === 'TARGET_STALE' && recovery(err) === 'anti.browser.rebind_target'
    );
  });

  it('rebindTarget onto a foreign tab under a dead prior binding stays an isolation refusal and does not offer the dead tab', () => {
    const port = new BrowserControlPort(dead());
    assert.throws(
      () => port.rebindTarget({ tabId: 'tab-user' }, makeTarget('tab-1', 1)),
      (err: unknown) => {
        if (code(err) !== 'TARGET_MISMATCH') return false;
        const e = err as CapabilityError;
        const usable = (e.details as { usableTabs?: Array<{ id: string }> } | undefined)?.usableTabs ?? [];
        return !usable.some((tab) => tab.id === 'tab-1') && !/may use: tab-1/.test(e.message);
      }
    );
  });

  it('closeTab of a foreign tab under a dead bound tab stays an isolation refusal', () => {
    const port = new BrowserControlPort(dead({ closeTab: () => true }));
    assert.throws(
      () => port.closeTab('tab-user', { target: makeTarget('tab-1', 1) }),
      (err: unknown) => code(err) === 'TARGET_MISMATCH'
    );
  });

  it('switchTab to a foreign tab under a dead bound tab stays an isolation refusal', () => {
    const port = new BrowserControlPort(dead({ switchTab: () => true }));
    assert.throws(
      () => port.switchTab('tab-user', { target: makeTarget('tab-1', 1) }),
      (err: unknown) => code(err) === 'TARGET_MISMATCH'
    );
  });

  it('a live bound tab that merely refuses a foreign tab stays an isolation refusal', async () => {
    const port = new BrowserControlPort(host({
      hasTab: (id: string) => id === 'tab-1' || id === 'tab-user',
      getTabList: () => [{ id: 'tab-1' }, { id: 'tab-user' }],
      resolveTargetTabId: (id: string) => id,
      isTabAllowed: () => false,
    }));
    await assert.rejects(
      port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), tabId: 'tab-user' }),
      (err: unknown) => code(err) === 'TARGET_MISMATCH'
    );
  });
});

describe('the transport at the capability boundary', () => {
  async function harness(liveGeneration: { value: number }, opts: { liveTabs?: string[]; browserCapabilities?: boolean } = {}) {
    const liveTabs = new Set(opts.liveTabs ?? ['tab-1']);
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      resolveTabId: (id: string) => (liveTabs.has(id) ? id : undefined),
      isTabAllowed: (bound: string, candidate: string) => bound === candidate,
      getDocumentGeneration: () => liveGeneration.value,
    });
    const mockHost = host({
      hasTab: (id: string) => liveTabs.has(id),
      getTabList: () => Array.from(liveTabs).map((id) => ({ id })),
      getAutomationTabId: () => 'tab-1',
      resolveTargetTabId: (id: string) => (liveTabs.has(id) ? id : undefined),
      isTabAllowed: (bound: string, candidate: string) => bound === candidate,
      getDocumentGeneration: () => liveGeneration.value,
    });
    if (opts.browserCapabilities !== false) registerBrowserCapabilities(catalogue, new BrowserControlPort(mockHost));
    const registry = new AttachmentRegistry({
      getTabUrl: (id: string) => (liveTabs.has(id) ? 'https://shop.example.com/' : undefined),
    });
    const transport = new CapabilityTransportAdapter(catalogue, registry);
    const { launch } = await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), projectId, workspaceId, {
      lease,
      leaseToken: lease.token,
      hostEpoch: 1,
      grant: 'write',
      tabId: 'tab-1',
      backendId: 'codex',
      browserTarget: {
        projectId,
        workspaceId,
        runtimeId: lease.runtimeId,
        tabId: 'tab-1',
        browserEpoch: 1,
        documentGeneration: liveGeneration.value,
        url: 'https://shop.example.com/',
      },
    });
    const intent = (name: string, params: Record<string, unknown>, authorityRevision = launch.authorityRevision) => ({
      requestId: makeControlPlaneId('request'),
      idempotencyKey: makeControlPlaneId('idempotency'),
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision,
      name,
      params,
    });
    return { catalogue, registry, transport, launch, intent, liveTabs };
  }

  it('await_cdn_sync dispatched through the attachment reloads a tab that drifted after the attach, with no second fence in the transport', async () => {
    const live = { value: 1 };
    const { transport, intent } = await harness(live);
    live.value = 3;
    const res = await transport.dispatchIntent(intent('anti.theme.await_cdn_sync', { assetPath: 'assets/theme.css.liquid', expectContains: ['color:red'], allowNonTheme: true, timeoutMs: 200, pollIntervalMs: 50 }));
    assert.strictEqual(res.ok, true, JSON.stringify(res.error));
    const data = res.data as Record<string, unknown>;
    assert.strictEqual(data.synced, true);
    assert.strictEqual(data.reloaded, true);
    assert.strictEqual(data.reloadedFromGeneration, 3);
  });

  it('a catalogue miss is typed so the proxy can tell it from a host gap', async () => {
    const { transport, intent } = await harness({ value: 1 });
    const res = await transport.dispatchIntent(intent('anti.theme.not_registered', {}));
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error?.code, 'CAPABILITY_NOT_FOUND');
    assert.match(res.error?.message ?? '', /not found in catalogue/);
    assert.deepStrictEqual(res.error?.details, { catalogueMiss: true, capability: 'anti.theme.not_registered' });
  });

  it('answers the registered-name digest the proxy compares on its first catalogue miss', async () => {
    const { catalogue, transport, intent } = await harness({ value: 1 });
    const res = await transport.dispatchIntent(intent('catalogue.digest', {}));
    assert.strictEqual(res.ok, true);
    const data = res.data;
    assert.ok(isDigest(data), 'the digest answer has names, digest and count');
    const expected = catalogue.listAll().map((d) => d.name).sort();
    assert.deepStrictEqual(data.names, expected);
    assert.strictEqual(data.count, expected.length);
    assert.strictEqual(data.digest, crypto.createHash('sha256').update(expected.join('\n')).digest('hex'));
    assert.ok(data.names.includes('anti.theme.await_cdn_sync'));
  });

  it('refuses the digest to a caller that does not hold the attachment secret', async () => {
    const { transport, intent } = await harness({ value: 1 });
    const res = await transport.dispatchIntent({ ...intent('catalogue.digest', {}), attachmentSecret: 'wrong' });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error?.code, 'AUTHENTICATION_DENIED');
  });

  it('rebinding from a dead bound tab onto a foreign live tab stays an isolation refusal', async () => {
    const live = { value: 1 };
    const { transport, intent, liveTabs } = await harness(live, { liveTabs: ['tab-1', 'tab-user'] });
    liveTabs.delete('tab-1');
    const res = await transport.dispatchIntent(intent('browser.rebind-target', { tabId: 'tab-user' }));
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error?.code, 'TARGET_MISMATCH');
  });

  it('rebinding to an id that names no tab is reported gone, not as a tab of another project', async () => {
    const { transport, intent } = await harness({ value: 1 });
    const res = await transport.dispatchIntent(intent('browser.rebind-target', { tabId: 'tab-vanished' }));
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error?.code, 'TARGET_STALE');
    assert.strictEqual((res.error?.details as Record<string, unknown>).cause, 'tab-gone');
    assert.doesNotMatch(res.error?.message ?? '', /another project, session or window/);
  });

  it('a live bound tab refusing a foreign tab stays TARGET_MISMATCH', async () => {
    const { transport, intent } = await harness({ value: 1 }, { liveTabs: ['tab-1', 'tab-other'] });
    const res = await transport.dispatchIntent(intent('browser.rebind-target', { tabId: 'tab-other' }));
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error?.code, 'TARGET_MISMATCH');
  });

  it('a refused foreign retarget explains the foreign tab and keeps the rebind recovery', async () => {
    const { transport, intent } = await harness({ value: 1 }, { liveTabs: ['tab-1', 'tab-other'] });
    const res = await transport.dispatchIntent(intent('browser.rebind-target', { tabId: 'tab-other' }));
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error?.code, 'TARGET_MISMATCH');
    assert.match(res.error?.message ?? '', /another project, session or window/);
    assert.strictEqual(recovery(res.error), 'anti.browser.rebind_target');
  });

  it("rebind 'auto' is not read as a foreign tab id: the port decides, so a missing candidate is TARGET_REQUIRED", async () => {
    const { transport, intent } = await harness({ value: 1 });
    const res = await transport.dispatchIntent(intent('browser.rebind-target', { tabId: 'auto' }));
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error?.code, 'TARGET_REQUIRED');
  });

  it('a route sweep that fails after moving the tab leaves the binding on the settled generation', async () => {
    const live = { value: 24 };
    const { catalogue, registry, transport, launch, intent } = await harness(live, { browserCapabilities: false });
    catalogue.register({
      name: 'anti.qa.batch_matrix',
      description: 'sweep stand-in that moves the document and then fails',
      risk: 'write',
      requiresBrowserTarget: true,
      policy: {
        effect: 'idempotent-write',
        risk: 'write',
        requiresBrowserTarget: true,
        schedulerLane: 'unbounded',
        duplicateMode: 'reject-concurrent',
        recordedVisibility: 'tenant-scoped',
        receiptReadPermission: 'write',
        timeoutMs: 30000,
        retentionPolicy: 'run-durable',
        ownerCancellationBehavior: 'abort-immediate',
        subscriberDisconnectBehavior: 'abort-when-unobserved',
        cancellationAckTimeoutMs: 5000,
        policyVersion: 1,
      },
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        live.value = 41;
        throw new Error('route 9 failed');
      },
    });
    const res = await transport.dispatchIntent(intent('anti.qa.batch_matrix', {}));
    assert.strictEqual(res.ok, false);
    assert.ok(res.replacementAuthorityRevision, 'the failure response carries the rotated authority revision');
    const { authority } = registry.authenticateLineage(launch.attachmentId, launch.secret, { authorityRevision: res.replacementAuthorityRevision });
    assert.strictEqual(authority.browserTarget?.documentGeneration, 41);
    assert.strictEqual(authority.browserTarget?.tabId, 'tab-1');
  });
});

describe('batch_matrix stops sweeping when the invocation is aborted', () => {
  it('does not navigate to a route once the signal fired, and returns the tab to where it started', async () => {
    const navigations: string[] = [];
    let currentUrl = 'https://shop.example.com/start';
    const port = new BrowserControlPort(host({
      getTabUrl: () => currentUrl,
      navigate: (url: string) => { navigations.push(url); currentUrl = url; return true; },
    }));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      port.runBatchMatrix(makeTarget('tab-1', 1), { routes: ['/collections/all', '/pages/lien-he'] }, { signal: controller.signal }),
      (err: unknown) => code(err) === 'ABORTED'
    );
    assert.deepStrictEqual(navigations, []);
    assert.strictEqual(currentUrl, 'https://shop.example.com/start');
  });
});

describe('await_cdn_sync on a Liquid source', () => {
  const COMPILED = 'body{color:red}.promo{display:none}';
  const poll = { reloadOnMatch: false, timeoutMs: 200, pollIntervalMs: 50 };

  function liquidHost(overrides: Partial<BrowserHostPort> = {}, probes: string[] = []): BrowserHostPort {
    return host({
      evalJs: async (expression: string) => {
        probes.push(expression);
        return { url: 'https://shop.example.com/assets/theme.css?v=7', text: COMPILED };
      },
      ...overrides,
    });
  }

  it('refuses a .liquid asset without expectations and points at sync:wait, without touching the page', async () => {
    const probes: string[] = [];
    const port = new BrowserControlPort(liquidHost({}, probes));
    await assert.rejects(
      port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', ...poll }),
      (err: unknown) => code(err) === 'INVALID_ARGUMENT' && /expectContains/.test(messageOf(err)) && /sync:wait/.test(messageOf(err))
    );
    assert.strictEqual(probes.length, 0);
  });

  it('polls the compiled asset (same name without .liquid) and syncs once every expectation holds', async () => {
    const probes: string[] = [];
    const port = new BrowserControlPort(liquidHost({}, probes));
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), {
      assetPath: 'assets/theme.css.liquid',
      expectContains: ['color:red'],
      expectNotContains: ['.legacy-banner'],
      ...poll,
    });
    assert.strictEqual(res.synced, true);
    assert.strictEqual(res.compiledAsset, 'theme.css');
    assert.strictEqual(res.localSha256, undefined, 'a Liquid source has no comparable local bytes');
    assert.strictEqual(res.cdnSha256, crypto.createHash('sha256').update(COMPILED).digest('hex'));
    assert.ok(probes[0]!.includes(JSON.stringify('theme.css')), 'the probe looks for the compiled file name');
    assert.ok(!probes[0]!.includes('theme.css.liquid'));
  });

  it('needs no workspace: nothing is read from disk for a Liquid source', async () => {
    const port = new BrowserControlPort(liquidHost({ resolveTabWorkspace: () => '' }));
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', expectContains: ['color:red'], ...poll });
    assert.strictEqual(res.synced, true);
  });

  it('reports the missing string while the compiled asset is still the old one', async () => {
    const port = new BrowserControlPort(liquidHost());
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', expectContains: ['.new-header'], ...poll });
    assert.strictEqual(res.synced, false);
    assert.deepStrictEqual(res.unmetExpectations, { missing: ['.new-header'], forbidden: [] });
  });

  it('reports a forbidden string that is still present', async () => {
    const port = new BrowserControlPort(liquidHost());
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', expectNotContains: ['.promo'], ...poll });
    assert.strictEqual(res.synced, false);
    assert.deepStrictEqual(res.unmetExpectations, { missing: [], forbidden: ['.promo'] });
  });

  it('keeps polling until the asset catches up', async () => {
    let calls = 0;
    const port = new BrowserControlPort(liquidHost({
      evalJs: async () => {
        calls += 1;
        return { url: 'https://shop.example.com/assets/theme.css', text: calls < 3 ? COMPILED : `${COMPILED}.new-header{top:0}` };
      },
    }));
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', expectContains: ['.new-header'], reloadOnMatch: false, timeoutMs: 1000, pollIntervalMs: 50 });
    assert.strictEqual(res.synced, true);
    assert.strictEqual(res.attempts, 3);
  });

  it('adds the expectations to the hash check on a plain asset', async () => {
    const port = new BrowserControlPort(liquidHost());
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'theme.css', workspaceRoot: workspace(), expectContains: ['.never-there'], ...poll });
    assert.strictEqual(res.synced, false, 'the bytes match but the expectation does not');
    assert.deepStrictEqual(res.unmetExpectations, { missing: ['.never-there'], forbidden: [] });
  });

  it('reloads a Liquid-source wait on the live generation of a drifted tab', async () => {
    let reloads = 0;
    const port = new BrowserControlPort(liquidHost({ getDocumentGeneration: () => 3, reload: () => { reloads += 1; return true; } }));
    const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', expectContains: ['color:red'], timeoutMs: 200, pollIntervalMs: 50 });
    assert.strictEqual(res.synced, true);
    assert.strictEqual(res.reloaded, true);
    assert.strictEqual(reloads, 1);
  });

  it('refuses malformed expectations', async () => {
    const port = new BrowserControlPort(liquidHost());
    for (const expectContains of ['color:red', [''], [1], Array.from({ length: 21 }, (_, i) => `s${i}`)]) {
      await assert.rejects(
        // Deliberately off-contract input: the boundary must refuse it, not coerce it.
        port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', expectContains: expectContains as never, ...poll }),
        (err: unknown) => code(err) === 'INVALID_ARGUMENT'
      );
    }
  });
});

describe('await_cdn_sync assetPath normalization and actionable errors', () => {
  const poll = { reloadOnMatch: false, timeoutMs: 200, pollIntervalMs: 50 };

  function makeThemeDir(files: Record<string, string> = { 'assets/theme.css': CSS }): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cdn-sync-args-'));
    fs.mkdirSync(path.join(root, 'layout'), { recursive: true });
    fs.writeFileSync(path.join(root, 'layout', 'theme.liquid'), '{{ content_for_layout }}', 'utf8');
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    }
    return root;
  }

  it('normalizes relative, bare, leading-slash, dot-slash, query-suffixed, absolute, file:// and CDN URL inputs to theme-relative assetPath', async () => {
    const root = makeThemeDir({
      'assets/theme.css': CSS,
      'assets/css/sub.css': 'a{color:blue}',
    });
    try {
      const themeCases = [
        'assets/theme.css',
        'theme.css',
        './assets/theme.css',
        '/assets/theme.css',
        'assets\\theme.css',
        'assets/theme.css?v=741#top',
        path.join(root, 'assets', 'theme.css'),
        path.join(root, 'assets', 'theme.css').replace(/\\/g, '/'),
        pathToFileURL(path.join(root, 'assets', 'theme.css')).href,
        'https://cdn.hstatic.net/themes/200001131105/1001525362/14/theme.css?v=740',
        'https://shop.myshopify.com/cdn/shop/t/1/assets/theme.css?v=99',
        '//theme.hstatic.net/2000001/1000002/14/theme.css?v=5#hash',
      ];
      for (const assetPath of themeCases) {
        const port = new BrowserControlPort(host({
          evalJs: async () => ({ url: 'https://cdn.hstatic.net/themes/1/2/14/theme.css?v=741', text: CSS }),
        }));
        const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath, workspaceRoot: root, ...poll });
        assert.strictEqual(res.synced, true, `expected synced for ${assetPath}`);
        assert.strictEqual(res.assetPath, 'assets/theme.css', `expected normalized assetPath for ${assetPath}`);
      }

      const nestedCases = [
        path.join(root, 'assets', 'css', 'sub.css'),
        'https://shop.example.com/assets/css/sub.css?v=2',
      ];
      for (const assetPath of nestedCases) {
        const port = new BrowserControlPort(host({
          evalJs: async () => ({ url: 'https://shop.example.com/assets/css/sub.css?v=2', text: 'a{color:blue}' }),
        }));
        const res = await port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath, workspaceRoot: root, ...poll });
        assert.strictEqual(res.synced, true, `expected synced for ${assetPath}`);
        assert.strictEqual(res.assetPath, 'assets/css/sub.css', `expected normalized nested assetPath for ${assetPath}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles absolute paths to .liquid assets inside the workspace and falls back to .liquid when compiled asset has expectations', async () => {
    const root = makeThemeDir({ 'assets/theme.css.liquid': 'body{color:{{ settings.c }}}' });
    try {
      const port = new BrowserControlPort(host({
        evalJs: async () => ({ url: 'https://cdn.hstatic.net/themes/1/2/14/theme.css?v=9', text: CSS }),
      }));
      const absLiquid = await port.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: path.join(root, 'assets', 'theme.css.liquid'),
        workspaceRoot: root,
        expectContains: ['color:red'],
        ...poll,
      });
      assert.strictEqual(absLiquid.synced, true);
      assert.strictEqual(absLiquid.assetPath, 'assets/theme.css.liquid');
      assert.strictEqual(absLiquid.compiledAsset, 'theme.css');

      const compiledUrlWithExpect = await port.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: 'https://cdn.hstatic.net/themes/1/2/14/theme.css?v=9',
        workspaceRoot: root,
        expectContains: ['color:red'],
        ...poll,
      });
      assert.strictEqual(compiledUrlWithExpect.synced, true);
      assert.strictEqual(compiledUrlWithExpect.assetPath, 'assets/theme.css.liquid');
      assert.strictEqual(compiledUrlWithExpect.compiledAsset, 'theme.css');

      await assert.rejects(
        port.awaitCdnSync(makeTarget('tab-1', 1), {
          assetPath: 'https://cdn.hstatic.net/themes/1/2/14/theme.css?v=9',
          workspaceRoot: root,
          ...poll,
        }),
        (err: unknown) =>
          code(err) === 'INVALID_ARGUMENT'
          && /assets\/theme\.css\.liquid/.test(messageOf(err))
          && /expectContains/.test(messageOf(err))
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses invalid URLs, template/section files, outside absolute paths and string expectations with concrete examples', async () => {
    const root = makeThemeDir({ 'assets/theme.css': CSS });
    const other = makeThemeDir({ 'assets/theme.css': CSS });
    try {
      const port = new BrowserControlPort(host({}));
      await assert.rejects(
        port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: '', workspaceRoot: root, ...poll }),
        (err: unknown) => code(err) === 'INVALID_ARGUMENT' && /assets\/theme\.css/.test(messageOf(err))
      );
      await assert.rejects(
        port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'https://cdn.hstatic.net/', workspaceRoot: root, ...poll }),
        (err: unknown) => code(err) === 'INVALID_ARGUMENT' && /assets\/theme\.css/.test(messageOf(err))
      );
      for (const nonAsset of ['sections/header.liquid', 'layout/theme.liquid', 'templates/index.liquid', 'snippets/card.liquid']) {
        await assert.rejects(
          port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: nonAsset, workspaceRoot: root, expectContains: ['x'], ...poll }),
          (err: unknown) => code(err) === 'INVALID_ARGUMENT' && /assets\//.test(messageOf(err))
        );
      }
      await assert.rejects(
        port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: path.join(other, 'assets', 'theme.css'), workspaceRoot: root, ...poll }),
        (err: unknown) =>
          code(err) === 'INVALID_ARGUMENT'
          && /outside the bound workspace/.test(messageOf(err))
          && /assets\/theme\.css/.test(messageOf(err))
          && !messageOf(err).includes(root)
      );
      await assert.rejects(
        port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/theme.css.liquid', workspaceRoot: root, expectContains: 'color:red' as never, ...poll }),
        (err: unknown) => code(err) === 'INVALID_ARGUMENT' && /\["color:red"\]/.test(messageOf(err))
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('anti.theme.await_cdn_sync workspace resolution (themeRoot/cwd, inference and clear refusals)', () => {
  function makeCapabilityHarness(boundWorkspaceRoot: string) {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      resolveTabId: (id: string) => (id === 'tab-1' ? id : undefined),
      isTabAllowed: (bound: string, candidate: string) => bound === candidate,
      getDocumentGeneration: () => 1,
    });
    registerBrowserCapabilities(catalogue, new BrowserControlPort(host({})), undefined, () => boundWorkspaceRoot);
    const context = {
      lease,
      leaseToken: lease.token,
      projectId,
      workspaceId,
      grant: 'write' as const,
      browserTarget: { projectId, workspaceId, runtimeId: lease.runtimeId, tabId: 'tab-1', browserEpoch: 1, documentGeneration: 1 },
    };
    return { catalogue, context };
  }

  function makeParentWithTheme() {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cdn-sync-ws-'));
    const theme = path.join(parent, 'shop-alpha');
    fs.mkdirSync(path.join(theme, 'layout'), { recursive: true });
    fs.mkdirSync(path.join(theme, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(theme, 'layout', 'theme.liquid'), '{{ content_for_layout }}', 'utf8');
    fs.writeFileSync(path.join(theme, 'assets', 'theme.css'), CSS, 'utf8');
    return { parent, theme };
  }

  it('accepts explicit themeRoot and cwd inside the bound workspace (or when unbound)', async () => {
    const { parent, theme } = makeParentWithTheme();
    try {
      const bound = makeCapabilityHarness(parent);
      const viaThemeRoot = (await bound.catalogue.dispatch('anti.theme.await_cdn_sync', {
        assetPath: 'assets/theme.css',
        themeRoot: theme,
        reloadOnMatch: false,
        timeoutMs: 200,
        pollIntervalMs: 50,
      }, bound.context)) as Record<string, unknown>;
      assert.strictEqual(viaThemeRoot.synced, true);
      assert.strictEqual(viaThemeRoot.assetPath, 'assets/theme.css');

      const viaCwd = (await bound.catalogue.dispatch('anti.theme.await_cdn_sync', {
        asset: 'theme.css',
        cwd: theme,
        reloadOnMatch: false,
        timeoutMs: 200,
        pollIntervalMs: 50,
      }, bound.context)) as Record<string, unknown>;
      assert.strictEqual(viaCwd.synced, true);
      assert.strictEqual(viaCwd.assetPath, 'assets/theme.css');

      const unbound = makeCapabilityHarness('');
      const viaUnboundThemeRoot = (await unbound.catalogue.dispatch('anti.theme.await_cdn_sync', {
        assetPath: 'assets/theme.css',
        themeRoot: theme,
        reloadOnMatch: false,
        timeoutMs: 200,
        pollIntervalMs: 50,
      }, unbound.context)) as Record<string, unknown>;
      assert.strictEqual(viaUnboundThemeRoot.synced, true);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('infers a nested theme folder inside the bound workspace from an absolute assetPath', async () => {
    const { parent, theme } = makeParentWithTheme();
    try {
      const { catalogue, context } = makeCapabilityHarness(parent);
      const res = (await catalogue.dispatch('anti.theme.await_cdn_sync', {
        assetPath: path.join(theme, 'assets', 'theme.css'),
        reloadOnMatch: false,
        timeoutMs: 200,
        pollIntervalMs: 50,
      }, context)) as Record<string, unknown>;
      assert.strictEqual(res.synced, true);
      assert.strictEqual(res.assetPath, 'assets/theme.css');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('refuses conflicting workspaceRoot / themeRoot / cwd values with INVALID_ARGUMENT', async () => {
    const { parent, theme } = makeParentWithTheme();
    try {
      const { catalogue, context } = makeCapabilityHarness(parent);
      await assert.rejects(
        () => catalogue.dispatch('anti.theme.await_cdn_sync', {
          assetPath: 'assets/theme.css',
          workspaceRoot: parent,
          themeRoot: theme,
          reloadOnMatch: false,
        }, context),
        (err: unknown) => code(err) === 'INVALID_ARGUMENT' && /workspaceRoot.*themeRoot.*cwd/i.test(messageOf(err))
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  it('explains the bound workspace and how to point at a theme folder on WORKSPACE_MISMATCH and WORKSPACE_NOT_THEME', async () => {
    const { parent, theme } = makeParentWithTheme();
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cdn-sync-foreign-'));
    try {
      const { catalogue, context } = makeCapabilityHarness(parent);
      await assert.rejects(
        () => catalogue.dispatch('anti.theme.await_cdn_sync', {
          assetPath: 'assets/theme.css',
          themeRoot: foreign,
          reloadOnMatch: false,
        }, context),
        (err: unknown) =>
          code(err) === 'WORKSPACE_MISMATCH'
          && messageOf(err).includes(parent)
          && messageOf(err).includes(foreign)
          && /themeRoot|workspaceRoot/.test(messageOf(err))
          && detailsOf(err)?.bound === parent
          && detailsOf(err)?.requested === foreign
      );

      await assert.rejects(
        () => catalogue.dispatch('anti.theme.await_cdn_sync', {
          assetPath: 'assets/theme.css',
          reloadOnMatch: false,
        }, context),
        (err: unknown) => {
          if (code(err) !== 'WORKSPACE_NOT_THEME') return false;
          const msg = messageOf(err);
          const details = detailsOf(err);
          return (
            msg.includes(parent)
            && /themeRoot|workspaceRoot/.test(msg)
            && msg.includes('shop-alpha')
            && details?.boundWorkspace === parent
            && Array.isArray(details?.themeCandidates)
            && (details?.themeCandidates as string[]).includes(theme)
          );
        }
      );
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
      fs.rmSync(foreign, { recursive: true, force: true });
    }
  });

  it('allows .liquid sync without allowNonTheme when bound to a non-theme folder because .liquid reads no local files', async () => {
    const { parent } = makeParentWithTheme();
    try {
      const { catalogue, context } = makeCapabilityHarness(parent);
      const res = (await catalogue.dispatch('anti.theme.await_cdn_sync', {
        assetPath: 'assets/theme.css.liquid',
        expectContains: ['color:red'],
        reloadOnMatch: false,
        timeoutMs: 200,
        pollIntervalMs: 50,
      }, context)) as Record<string, unknown>;
      assert.strictEqual(res.synced, true);
      assert.strictEqual(res.compiledAsset, 'theme.css');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('await_cdn_sync on Sapo .scss assets (maps .scss -> .scss.css and checks expectContains without SHA compare)', () => {
  const poll = { reloadOnMatch: false, timeoutMs: 200, pollIntervalMs: 50 };
  const SCSS_SOURCE = '$brand: #111;\n.hero-btn { color: $brand; }\n';
  const COMPILED_CSS = '.hero-btn{color:#111}';

  function makeSapoThemeDir(files: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-sapo-scss-'));
    fs.mkdirSync(path.join(root, 'layouts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'configs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'layouts', 'theme.bwt'), '<html>{{ content_for_layout }}</html>', 'utf8');
    fs.writeFileSync(path.join(root, 'configs', 'settings_schema.json'), '[]', 'utf8');
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    return root;
  }

  it('maps assets/*.scss, *.scss.liquid, and *.scss.bwt to *.scss.css on a Sapo workspace and skips SHA-256 matching', async () => {
    const root = makeSapoThemeDir({
      'assets/main.scss': SCSS_SOURCE,
      'assets/header.scss.liquid': SCSS_SOURCE,
      'assets/footer.scss.bwt': SCSS_SOURCE,
    });
    const polledNames: string[] = [];
    const port = new BrowserControlPort(host({
      evalJs: async (expr: string) => {
        const match = expr.match(/const name = ("[^"]+");/);
        const name = match ? (JSON.parse(match[1]!) as string) : '';
        polledNames.push(name);
        return {
          url: `https://bizweb.dktcdn.net/100/123/456/themes/789/assets/${name}?1700000`,
          text: COMPILED_CSS,
        };
      },
    }));

    try {
      const plainScss = await port.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: 'assets/main.scss',
        workspaceRoot: root,
        expectContains: ['.hero-btn{color:#111}'],
        ...poll,
      });
      assert.strictEqual(plainScss.synced, true);
      assert.strictEqual(plainScss.assetPath, 'assets/main.scss');
      assert.strictEqual(plainScss.compiledAsset, 'main.scss.css');
      assert.strictEqual(plainScss.localSha256, undefined, 'compiled Sapo .scss must skip raw SHA-256 comparison');
      assert.strictEqual(polledNames[0], 'main.scss.css');

      const liquidScss = await port.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: 'assets/header.scss.liquid',
        workspaceRoot: root,
        expectContains: ['.hero-btn{color:#111}'],
        ...poll,
      });
      assert.strictEqual(liquidScss.synced, true);
      assert.strictEqual(liquidScss.compiledAsset, 'header.scss.css');
      assert.strictEqual(polledNames[1], 'header.scss.css');

      const bwtScss = await port.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: 'assets/footer.scss.bwt',
        workspaceRoot: root,
        expectContains: ['.hero-btn{color:#111}'],
        ...poll,
      });
      assert.strictEqual(bwtScss.synced, true);
      assert.strictEqual(bwtScss.compiledAsset, 'footer.scss.css');
      assert.strictEqual(polledNames[2], 'footer.scss.css');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses Sapo .scss without expectContains/expectNotContains and supports .scss.css URL/path fallback to local .scss', async () => {
    const root = makeSapoThemeDir({ 'assets/main.scss': SCSS_SOURCE });
    const port = new BrowserControlPort(host({
      evalJs: async () => ({
        url: 'https://bizweb.dktcdn.net/100/123/456/themes/789/assets/main.scss.css?1700000',
        text: COMPILED_CSS,
      }),
    }));

    try {
      await assert.rejects(
        port.awaitCdnSync(makeTarget('tab-1', 1), { assetPath: 'assets/main.scss', workspaceRoot: root, ...poll }),
        (err: unknown) =>
          code(err) === 'INVALID_ARGUMENT'
          && /main\.scss\.css/.test(messageOf(err))
          && /expectContains/.test(messageOf(err)),
      );

      // Caller passes compiled CDN URL .../main.scss.css while workspace only holds assets/main.scss
      const fromUrl = await port.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: 'https://bizweb.dktcdn.net/100/123/456/themes/789/assets/main.scss.css?v=9',
        workspaceRoot: root,
        expectContains: ['.hero-btn{color:#111}'],
        ...poll,
      });
      assert.strictEqual(fromUrl.synced, true);
      assert.strictEqual(fromUrl.assetPath, 'assets/main.scss');
      assert.strictEqual(fromUrl.compiledAsset, 'main.scss.css');
      assert.strictEqual(fromUrl.localSha256, undefined);

      // Without expectations, compiled .scss.css fallback explains how to pass expectContains
      await assert.rejects(
        port.awaitCdnSync(makeTarget('tab-1', 1), {
          assetPath: 'assets/main.scss.css',
          workspaceRoot: root,
          ...poll,
        }),
        (err: unknown) =>
          code(err) === 'INVALID_ARGUMENT'
          && /assets\/main\.scss/.test(messageOf(err))
          && /expectContains/.test(messageOf(err)),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('runtime Sapo page probe falls back from main.scss to main.scss.css when workspace lacks Sapo markers and skips SHA check', async () => {
    const plainRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-nonmarker-scss-'));
    fs.mkdirSync(path.join(plainRoot, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(plainRoot, 'assets', 'main.scss'), SCSS_SOURCE, 'utf8');

    const runProbeOnMockPage = async (expr: string, opts: { isSapo: boolean; href: string }) => {
      const mockLink = { getAttribute: (attr: string) => (attr === 'href' ? opts.href : null) };
      const mockDocument = { querySelectorAll: () => [mockLink] };
      const mockWindow = opts.isSapo ? { Bizweb: { theme: { id: 789 } } } : {};
      const mockLocation = { href: opts.isSapo ? 'https://demo.mysapo.net/' : 'https://shop.example.com/', hostname: opts.isSapo ? 'demo.mysapo.net' : 'shop.example.com' };
      const mockFetch = async () => ({ ok: true, status: 200, text: async () => COMPILED_CSS });
      const fn = new Function('document', 'window', 'location', 'fetch', `return (${expr});`);
      return await fn(mockDocument, mockWindow, mockLocation, mockFetch);
    };

    try {
      const sapoPort = new BrowserControlPort(host({
        evalJs: async (expr: string) =>
          runProbeOnMockPage(expr, {
            isSapo: true,
            href: 'https://bizweb.dktcdn.net/100/123/themes/789/assets/main.scss.css?123',
          }),
      }));

      const okRes = await sapoPort.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: 'assets/main.scss',
        workspaceRoot: plainRoot,
        expectContains: ['.hero-btn{color:#111}'],
        ...poll,
      });
      assert.strictEqual(okRes.synced, true);
      assert.strictEqual(okRes.compiledAsset, 'main.scss.css');
      assert.strictEqual(okRes.localSha256, undefined);

      // Without expectContains/expectNotContains, runtime Sapo detection refuses instead of false-failing SHA
      await assert.rejects(
        sapoPort.awaitCdnSync(makeTarget('tab-1', 1), {
          assetPath: 'assets/main.scss',
          workspaceRoot: plainRoot,
          ...poll,
        }),
        (err: unknown) => code(err) === 'INVALID_ARGUMENT' && /main\.scss\.css/.test(messageOf(err)) && /expectContains/.test(messageOf(err)),
      );

      // Non-Sapo storefront still reports ASSET_NOT_REFERENCED for an unreferenced .scss file
      const nonSapoPort = new BrowserControlPort(host({
        evalJs: async (expr: string) =>
          runProbeOnMockPage(expr, {
            isSapo: false,
            href: 'https://cdn.example.com/assets/main.scss.css',
          }),
      }));
      const missRes = await nonSapoPort.awaitCdnSync(makeTarget('tab-1', 1), {
        assetPath: 'assets/main.scss',
        workspaceRoot: plainRoot,
        expectContains: ['.hero-btn{color:#111}'],
        ...poll,
      });
      assert.strictEqual(missRes.synced, false);
      assert.match(String(missRes.lastError ?? ''), /ASSET_NOT_REFERENCED/);
    } finally {
      fs.rmSync(plainRoot, { recursive: true, force: true });
    }
  });
});
