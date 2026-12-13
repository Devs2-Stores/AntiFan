import { CapabilityError } from '../../../src/shared/control-plane-contracts';
import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import { BridgeServer, type BridgeMintTargetRequest, type BridgeMintTargetResolution } from '../../../src/main/bridge/bridge-server';
import { NativeTabHost } from '../../../src/main/browser/native-tab-host';
import { TerminalManager, DEFAULT_TERMINAL_CAPSULE_ID } from '../../../src/main/browser/terminal-manager';
import { ControlPlaneRuntime } from '../../../src/main/control-plane/control-plane-runtime';

describe('BridgeServer Terminal Affinity Resolution Live RPC Contract Tests', () => {
  let server: BridgeServer;
  let port: number;
  let ws: WebSocket;
  let recordedAutomationTabId: string | null = null;
  let lastSessionCreatedOpts: any = null;
  let mockHost: MockTabHost;
  let resolverStub: ((opts: BridgeMintTargetRequest) => BridgeMintTargetResolution | undefined | Promise<BridgeMintTargetResolution | undefined>) | undefined;

  class MockTabHost extends EventEmitter {
    // A real host tracks the tabs it creates; the session-start validation reads
    // that back, so the mock must too.
    createdTabs = new Set<string>();
    // The options a mint carries (plane/capsuleId) are the contract the
    // capsule-pinning cases assert on.
    createTabCalls: Array<{ url?: string; activate?: boolean; options?: Record<string, unknown> }> = [];
    boundAffinity: Array<{ terminalId: string; generation?: string | number; tabId: string }> = [];
    closedTabs: Array<{ tabId: string; reason?: string }> = [];
    tombstonedAffinity: string[] = [];
    releasedTabPools: string[] = [];
    closeTab(id: string, reason?: string) {
      this.closedTabs.push({ tabId: id, reason });
      this.createdTabs.delete(id);
      return true;
    }
    tombstoneTerminalAgentAffinity(tabId: string) {
      this.tombstonedAffinity.push(tabId);
    }
    releaseSessionTabPool(terminalId: string) {
      this.releasedTabPools.push(terminalId);
    }
    hasTab(id?: string | null) { return typeof id === 'string' && (this.createdTabs.has(id) || id === 'tab-alive' || id === 'tab-auto' || id === 'tab-active'); }
    getAutomationTabId() { return 'tab-auto'; }
    getActiveTabId() { return 'tab-active'; }
    setAutomationTabId(id: string) { recordedAutomationTabId = id; }
    getActiveTab() { return { id: 'tab-active' }; }
    getTabList() { return [{ id: 'tab-alive' }, { id: 'tab-auto' }]; }
    getTabCapsuleId(id?: string | null) { return id === 'tab-active' ? 'capsule-active' : undefined; }
    resolveTargetTabId(id?: string | null) {
      if (id === '#1' || id === '1' || id === 'tab-1') return 'tab-alive';
      return typeof id === 'string' && this.hasTab(id) ? id : undefined;
    }
    createTab(url?: string, activate?: boolean, options?: Record<string, unknown>) {
      this.createTabCalls.push({ url, activate, options });
      this.createdTabs.add('tab-created');
      return 'tab-created';
    }
    bindTerminalAgentAffinity(terminalId: string, generation: string | number | undefined, tabId: string) {
      this.boundAffinity.push({ terminalId, generation, tabId });
    }
    getTerminalAgentAffinity(termId: string, gen?: string | number) {
      if (termId === 'term-alive' && (gen === undefined || String(gen) === '1')) {
        return { tabId: 'tab-alive', status: 'alive' as const, lastUrl: 'https://alive.test' };
      }
      if (termId === 'term-closed') {
        return { tabId: 'tab-closed', status: 'closed' as const, lastUrl: 'https://closed.test' };
      }
      return undefined;
    }
  }

  // Terminal adoption seam: every startSession for a terminal asks the runtime to give an
  // unclaimed terminal its project first. A case that exercises adoption swaps `adopt`.
  const adoptedTerminals: string[] = [];
  let adopt: (terminalSessionId: string) => Promise<void> = async () => {};
  const mockControlPlane = {
    ensureTerminalProject: async (terminalSessionId: string) => {
      adoptedTerminals.push(terminalSessionId);
      await adopt(terminalSessionId);
    },
    createCliSession: async (opts: { projectId?: string; workspaceId?: string; tabId?: string }) => {
      lastSessionCreatedOpts = opts;
      return {
        run: { id: 'run-test-123456789012' },
        attempt: { id: 'attempt-test-123456789012' },
        launch: {
          attachmentId: 'binding-test-123456789012',
          secret: 'secret-test-123456789012',
          authorityRevision: 'rev-test-123456789012',
          projectId: opts?.projectId || 'project-local',
          workspaceId: opts?.workspaceId || 'workspace-local',
          expiresAt: Date.now() + 3600000,
        },
      };
    },
  };

  before(async () => {
    mockHost = new MockTabHost();
    server = new BridgeServer(mockHost as unknown as NativeTabHost, 0);
    server.setControlPlane(mockControlPlane as unknown as ControlPlaneRuntime);
    server.setMintHostResolver(async (opts) => resolverStub?.(opts));
    port = await server.start();
    const token = server.getToken();
    ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    const { promise, resolve, reject } = Promise.withResolvers<void>();
    ws.once('open', () => resolve());
    ws.once('error', reject);
    await promise;
  });

  after(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
    if (server) {
      server.dispose();
    }
  });

  function rpcCall(method: string, params: any, timeoutMs = 5000): Promise<any> {
    const id = `rpc-${Math.random().toString(36).slice(2)}`;
    const { promise, resolve, reject } = Promise.withResolvers<any>();
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`RPC timed out for method ${method}`));
    }, timeoutMs);

    const onMessage = (data: any) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (parsed.id === id) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve(parsed);
        }
      } catch {}
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  it('1. Successfully resolves alive terminal affinity and sets session target tab', async () => {
    lastSessionCreatedOpts = null;
    const resp = await rpcCall('antifan.cli.startSession', {
      terminalSessionId: 'term-alive',
      terminalGeneration: 1,
    });

    assert.strictEqual(resp.success, true);
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-alive');
    assert.strictEqual(resp.data?.tabId, 'tab-alive');
  });

  it('2. Auto-provisions a fresh agent tab when the bound tab was closed', async () => {
    lastSessionCreatedOpts = null;
    const resp = await rpcCall('antifan.cli.startSession', {
      terminalSessionId: 'term-closed',
    });

    // A dead affinity must not deadlock the session: the bridge falls through to
    // auto-provisioning a dedicated ephemeral agent tab instead of throwing
    // TERMINAL_TAB_CLOSED at a caller that cannot yet rebind.
    assert.strictEqual(resp.success, true);
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created');
    assert.strictEqual(resp.data?.tabId, 'tab-created');
  });

  it('3. Auto-provisions a dedicated agent tab for an unbound terminal, never adopting the user active tab', async () => {
    lastSessionCreatedOpts = null;
    const resp = await rpcCall('antifan.cli.startSession', {
      terminalSessionId: 'term-unbound',
    });

    assert.strictEqual(resp.success, true);
    assert.ok(lastSessionCreatedOpts?.tabId, 'must auto-provision and bind a dedicated agent tab for an unbound terminal');
    // The dual-plane MockTabHost.createTab returns a fresh 'tab-created' id; the
    // user's active tab is 'tab-active'. An unbound terminal must never adopt it.
    assert.notStrictEqual(lastSessionCreatedOpts?.tabId, 'tab-active', 'must never adopt the user active tab for an unbound terminal');
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created', 'must bind the dedicated auto-provisioned agent tab');
    assert.strictEqual(resp.data?.tabId, 'tab-created');
  });

  it('4. Validates explicit tabId and rejects non-existent tabId up front with TAB_NOT_FOUND', async () => {
    const resp = await rpcCall('antifan.cli.startSession', {
      tabId: 'tab-does-not-exist',
    });

    assert.strictEqual(resp.success, false);
    assert.ok(resp.error.includes('TAB_NOT_FOUND'));
  });

  it('5. Accepts valid explicit tabId and sets session target tab', async () => {
    lastSessionCreatedOpts = null;
    const resp = await rpcCall('antifan.cli.startSession', {
      tabId: 'tab-alive',
    });

    assert.strictEqual(resp.success, true);
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-alive');
    assert.strictEqual(resp.data?.tabId, 'tab-alive');
  });

  it('6. Dedicated agent tab auto-provisioned when terminalSessionId and tabId are omitted (Phase 2 isolation)', async () => {
    lastSessionCreatedOpts = null;
    const resp = await rpcCall('antifan.cli.startSession', {});

    assert.strictEqual(resp.success, true);
    // Phase 2: never fall back to global automation target; provision dedicated background agent tab
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created');
    assert.strictEqual(resp.data?.tabId, 'tab-created');
  });

  it('7. Canonicalizes positional tab references when starting CLI session', async () => {
    lastSessionCreatedOpts = null;
    const resp1 = await rpcCall('antifan.cli.startSession', {
      tabId: '#1',
    });
    assert.strictEqual(resp1.success, true);
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-alive');
    assert.strictEqual(resp1.data?.tabId, 'tab-alive');

    lastSessionCreatedOpts = null;
    const resp2 = await rpcCall('antifan.cli.startSession', {
      tabId: '1',
    });
    assert.strictEqual(resp2.success, true);
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-alive');
    assert.strictEqual(resp2.data?.tabId, 'tab-alive');

    lastSessionCreatedOpts = null;
    const resp3 = await rpcCall('antifan.cli.startSession', {
      tabId: 'tab-1',
    });
    assert.strictEqual(resp3.success, true);
    assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-alive');
    assert.strictEqual(resp3.data?.tabId, 'tab-alive');
  });

  // Capsule pinning at mint: the TerminalManager singleton is swapped for a stub that
  // answers sessionCapsuleId/sessionOwnerKey per case; the resolver stub plays the
  // index.ts routing seam (host + verified capsule).
  const terminalFacts = {
    capsuleById: {} as Record<string, string | undefined>,
    ownerById: {} as Record<string, string | undefined>,
  };
  const terminalStub = {
    on() { return terminalStub; },
    off() { return terminalStub; },
    removeListener() { return terminalStub; },
    listSessions: () => [],
    getActiveSessionId: () => undefined,
    getSession: () => undefined,
    sessionCapsuleId: (id: string) => terminalFacts.capsuleById[id],
    sessionOwnerKey: (id: string) => terminalFacts.ownerById[id],
  };
  let realTerminal: unknown;

  function installTerminalStub(capsuleById: Record<string, string | undefined>, ownerById: Record<string, string | undefined>) {
    terminalFacts.capsuleById = capsuleById;
    terminalFacts.ownerById = ownerById;
    realTerminal = TerminalManager.getInstance();
    TerminalManager.setInstance(terminalStub);
  }

  function restoreTerminalManager() {
    TerminalManager.setInstance(realTerminal);
    resolverStub = undefined;
  }

  function lastCreateTabCall() {
    return mockHost.createTabCalls[mockHost.createTabCalls.length - 1];
  }

  it('8. Mints the anchor on the resolved owning host stamped with the terminal capsule', async () => {
    installTerminalStub(
      { 'term-project': 'capsule-proj' },
      { 'term-project': 'project:proj-a' },
    );
    const altHost = new MockTabHost();
    resolverStub = () => ({ host: altHost as unknown as NativeTabHost, capsuleId: 'capsule-proj' });
    const mintsBefore = mockHost.createTabCalls.length;
    const bindsBefore = mockHost.boundAffinity.length;
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-project', terminalGeneration: 5 });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created');
      // Mint + affinity bind ran on the OWNING host, not the construction host.
      assert.strictEqual(altHost.createTabCalls.length, 1, 'anchor must mint on the resolved host');
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore, 'construction host must not mint the anchor');
      assert.strictEqual(altHost.boundAffinity.length, 1, 'affinity must bind on the resolved host');
      assert.strictEqual(mockHost.boundAffinity.length, bindsBefore);
      assert.strictEqual(altHost.createTabCalls[0]?.options?.capsuleId, 'capsule-proj');
      assert.strictEqual(altHost.createTabCalls[0]?.options?.plane, 'agent');
    } finally {
      restoreTerminalManager();
    }
  });

  it('8b. Stamps the anchor with the resolved terminal project instead of leaving it to the host default', async () => {
    installTerminalStub(
      { 'term-project': 'capsule-united' },
      { 'term-project': 'project:proj-united' },
    );
    const hubHost = new MockTabHost();
    resolverStub = () => ({ host: hubHost as unknown as NativeTabHost, capsuleId: 'capsule-united', projectId: 'proj-united' });
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-project', terminalGeneration: 6 });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(hubHost.createTabCalls.length, 1);
      assert.strictEqual(hubHost.createTabCalls[0]?.options?.capsuleId, 'capsule-united');
      assert.strictEqual(
        hubHost.createTabCalls[0]?.options?.projectId,
        'proj-united',
        'a hub stamps an unspecified project with the one it is presenting, filing the anchor under the wrong project',
      );
    } finally {
      restoreTerminalManager();
    }
  });

  it('8c. Forwards no project stamp when the resolver proves none', async () => {
    installTerminalStub({ 'term-project': 'capsule-x' }, { 'term-project': 'web' });
    const hubHost = new MockTabHost();
    resolverStub = () => ({ host: hubHost as unknown as NativeTabHost, capsuleId: 'capsule-x' });
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-project', terminalGeneration: 7 });
      assert.strictEqual(resp.success, true);
      assert.strictEqual('projectId' in (hubHost.createTabCalls[0]?.options ?? {}), false);
    } finally {
      restoreTerminalManager();
    }
  });

  it('9. Filters the default sentinel capsule before minting', async () => {
    installTerminalStub(
      { 'term-default': DEFAULT_TERMINAL_CAPSULE_ID },
      { 'term-default': 'unassigned' },
    );
    resolverStub = (opts) => ({ host: mockHost as unknown as NativeTabHost });
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-default' });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created');
      assert.strictEqual(lastCreateTabCall()?.options?.capsuleId, undefined, 'the sentinel never becomes a tab stamp');
    } finally {
      restoreTerminalManager();
    }
  });

  it('10. Fails closed on a project-claimed terminal with no resolvable capsule', async () => {
    installTerminalStub({}, { 'term-claimed': 'project:proj-orphan' });
    // The resolver found the owning window but no verified capsule for the claim.
    resolverStub = () => ({ host: mockHost as unknown as NativeTabHost });
    const before = mockHost.createTabCalls.length;
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-claimed' });
      assert.strictEqual(resp.success, false);
      assert.ok(String(resp.error).includes('TERMINAL_SCOPE_UNRESOLVED'));
      assert.strictEqual(mockHost.createTabCalls.length, before, 'no anchor may mint under an unproven scope');
    } finally {
      restoreTerminalManager();
    }
  });

  it('10b. Adopts an unclaimed terminal before reading its owner, and refuses with no mint when no project can be chosen', async () => {
    installTerminalStub({}, { 'term-adopt': 'unassigned' });
    let mintsBefore = mockHost.createTabCalls.length;
    // Adoption stamps the project the terminal's folder belongs to: the mint must read it.
    adopt = async (id) => {
      terminalFacts.ownerById[id] = 'project:proj-adopted';
      terminalFacts.capsuleById[id] = 'capsule-adopted';
    };
    // The owner the bridge reads, and the resolver's answer, both depend on adoption having
    // run first: read before it, the terminal is still 'unassigned' and resolves to no capsule.
    const readOwner = terminalStub.sessionOwnerKey;
    const ownersRead: Array<string | undefined> = [];
    terminalStub.sessionOwnerKey = (id) => {
      const owner = readOwner(id);
      if (id === 'term-adopt') ownersRead.push(owner);
      return owner;
    };
    resolverStub = (opts) => (opts.terminalSessionId === 'term-adopt' && terminalFacts.ownerById['term-adopt'] === 'project:proj-adopted'
      ? { host: mockHost as unknown as NativeTabHost, capsuleId: 'capsule-adopted', projectId: 'proj-adopted' }
      : undefined);
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-adopt' });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(adoptedTerminals.at(-1), 'term-adopt');
      assert.ok(ownersRead.length > 0 && ownersRead.every((owner) => owner === 'project:proj-adopted'), `owner read before adoption: ${JSON.stringify(ownersRead)}`);
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore + 1);
      assert.strictEqual(lastCreateTabCall()?.options?.capsuleId, 'capsule-adopted', 'the mint reads the owner adoption stamped');
      assert.strictEqual(lastCreateTabCall()?.options?.projectId, 'proj-adopted');

      // The shape the real adopter throws: the code leads the message the caller is shown.
      adopt = async (id) => {
        throw new CapabilityError('TERMINAL_SCOPE_UNRESOLVED', `TERMINAL_SCOPE_UNRESOLVED: Terminal '${id}' belongs to no project. E:\\Work is a grouping folder.`);
      };
      terminalFacts.ownerById['term-adopt'] = 'unassigned';
      mintsBefore = mockHost.createTabCalls.length;
      const refused = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-adopt' });
      assert.strictEqual(refused.success, false);
      assert.ok(String(refused.error).includes('TERMINAL_SCOPE_UNRESOLVED'));
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore, 'a refused adoption mints nothing');
    } finally {
      adopt = async () => {};
      terminalStub.sessionOwnerKey = readOwner;
      restoreTerminalManager();
    }
  });

  it('11. Mints an unpinned anchor for an unattributed terminal', async () => {
    installTerminalStub({}, { 'term-daemon': 'unassigned' });
    const bindsBefore = mockHost.boundAffinity.length;
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-daemon' });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created');
      assert.strictEqual(lastCreateTabCall()?.options?.capsuleId, undefined);
      assert.strictEqual(mockHost.boundAffinity.length, bindsBefore + 1, 'daemon-owned sessions still bind affinity');
    } finally {
      restoreTerminalManager();
    }
  });

  it('12. Pins a fresh provision to the caller project capsule on a validated claim', async () => {
    resolverStub = (opts) => opts.projectId === 'proj-x'
      ? { host: mockHost as unknown as NativeTabHost, capsuleId: 'capsule-proj-x' }
      : { host: mockHost as unknown as NativeTabHost };
    try {
      const resp = await rpcCall('antifan.cli.startSession', { projectId: 'proj-x' });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created');
      assert.strictEqual(lastCreateTabCall()?.options?.capsuleId, 'capsule-proj-x');
    } finally {
      restoreTerminalManager();
    }
  });

  it('13. openTab mints on the attributed tab\'s host with that tab\'s capsule', async () => {
    const altHost = new MockTabHost();
    resolverStub = (opts) => opts.boundTabId
      ? { host: altHost as unknown as NativeTabHost, capsuleId: 'capsule-active' }
      : { host: mockHost as unknown as NativeTabHost };
    try {
      const resp = await rpcCall('antifan.openTab', { url: 'https://example.test', activate: false });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(resp.data?.tabId, 'tab-created');
      assert.strictEqual(altHost.createTabCalls.length, 1);
      assert.strictEqual(altHost.createTabCalls[0]?.options?.capsuleId, 'capsule-active');
    } finally {
      restoreTerminalManager();
    }
  });

  it('13b. Awaits a resolver that has to reopen the hub before the mint can land', async () => {
    // A hub closed while sibling windows keep the process running is reopened by the
    // resolver, which is asynchronous. The mint must wait for the host it answers with,
    // never fall back to the construction host the closed hub disposed.
    installTerminalStub({}, { 'term-reopen': 'unassigned' });
    const reopened = new MockTabHost();
    let resolverEntered = false;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    resolverStub = async () => {
      resolverEntered = true;
      entered.resolve();
      await gate.promise;
      return { host: reopened as unknown as NativeTabHost };
    };
    const mintsBefore = mockHost.createTabCalls.length;
    try {
      const pending = rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-reopen' });
      await Promise.race([
        entered.promise,
        pending.then((earlyResp) => {
          if (!resolverEntered) {
            throw new Error(`startSession settled before resolver ran: ${JSON.stringify(earlyResp)}`);
          }
        }),
      ]);
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore, 'the construction host minted while the resolver was still answering');
      gate.resolve();
      const resp = await pending;
      assert.strictEqual(resp.success, true, String(resp.error));
      assert.strictEqual(reopened.createTabCalls.length, 1, 'the mint did not land on the reopened hub');
      assert.strictEqual(reopened.boundAffinity.length, 1, 'affinity must bind on the reopened hub');
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore, 'the construction host minted the anchor');
    } finally {
      restoreTerminalManager();
    }
  });

  it('13c. A re-pointed construction host answers unrouted mints and relays events; the old one is let go', async () => {
    const reopened = new MockTabHost();
    assert.strictEqual(reopened.listenerCount('tabs-changed'), 0);
    server.setTabHost(reopened as unknown as NativeTabHost);
    try {
      assert.strictEqual(reopened.listenerCount('tabs-changed'), 1, 'the new host\'s events are not relayed');
      assert.strictEqual(reopened.listenerCount('element-picked'), 1);
      assert.strictEqual(reopened.listenerCount('inspect-toggled'), 1);
      assert.strictEqual(mockHost.listenerCount('tabs-changed'), 0, 'the replaced host is still relayed');
      const mintsBefore = mockHost.createTabCalls.length;
      const resp = await rpcCall('antifan.cli.startSession', {});
      assert.strictEqual(resp.success, true, String(resp.error));
      assert.strictEqual(reopened.createTabCalls.length, 1, 'an unrouted mint did not land on the re-pointed host');
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore, 'the replaced host minted');
    } finally {
      server.setTabHost(mockHost as unknown as NativeTabHost);
    }
    assert.strictEqual(reopened.listenerCount('tabs-changed'), 0);
    assert.strictEqual(mockHost.listenerCount('tabs-changed'), 1);
  });

  // Project isolation of the terminal-origin session mint: a tab affinity that
  // measures in another project must never be reused, and the policy-denied
  // recovery must only fire for the exact tab this call inferred.
  function withControlPlane(overrides: Record<string, unknown>) {
    server.setControlPlane({ ...mockControlPlane, ...overrides } as unknown as ControlPlaneRuntime);
    return () => server.setControlPlane(mockControlPlane as unknown as ControlPlaneRuntime);
  }

  it('14. Discards an agent-tab affinity that measures in another project and mints a fresh tab', async () => {
    const restoreCp = withControlPlane({
      resolveTerminalScope: () => ({ kind: 'measured', projectId: 'proj-b' }),
      resolveTabAffiliation: (tabId: string) => (tabId === 'tab-alive' ? { projectId: 'proj-a' } : undefined),
    });
    const mintsBefore = mockHost.createTabCalls.length;
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-alive', terminalGeneration: 1 });
      assert.strictEqual(resp.success, true);
      assert.strictEqual(lastSessionCreatedOpts?.tabId, 'tab-created', 'the cross-project affinity tab must not be bound');
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore + 1, 'a fresh tab is minted in the terminal project');
    } finally {
      restoreCp();
    }
  });

  it('15. Recovers from a project-policy refusal of the inferred tab by minting a fresh tab', async () => {
    const seenTabIds: Array<string | undefined> = [];
    const restoreCp = withControlPlane({
      createCliSession: async (opts: { tabId?: string }) => {
        seenTabIds.push(opts.tabId);
        if (opts.tabId === 'tab-alive') {
          throw new CapabilityError('POLICY_DENIED', "Refusing to mint terminal-origin session: bound tab 'tab-alive' measures in project 'proj-a'", {
            tabId: 'tab-alive',
            measuredProjectId: 'proj-a',
            terminalProjectId: 'proj-b',
          });
        }
        return mockControlPlane.createCliSession(opts);
      },
    });
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-alive', terminalGeneration: 1 });
      assert.strictEqual(resp.success, true);
      assert.deepStrictEqual(seenTabIds, ['tab-alive', 'tab-created'], 'exactly one retry, on the freshly minted tab');
      assert.strictEqual(resp.data?.tabId, 'tab-created');
    } finally {
      restoreCp();
    }
  });

  it('16. Rethrows a POLICY_DENIED that names a different tab than the one this call inferred', async () => {
    const mintsBefore = mockHost.createTabCalls.length;
    let calls = 0;
    const restoreCp = withControlPlane({
      createCliSession: async () => {
        calls += 1;
        throw new CapabilityError('POLICY_DENIED', 'unrelated refusal', { tabId: 'tab-other', measuredProjectId: 'proj-a' });
      },
    });
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-alive', terminalGeneration: 1 });
      assert.strictEqual(resp.success, false);
      assert.ok(String(resp.error).includes('unrelated refusal'));
      assert.strictEqual(calls, 1, 'no retry for a refusal about another tab');
      assert.strictEqual(mockHost.createTabCalls.length, mintsBefore, 'no tab minted');
    } finally {
      restoreCp();
    }
  });

  it('17. Rethrows a POLICY_DENIED that carries no structured details', async () => {
    let calls = 0;
    const restoreCp = withControlPlane({
      createCliSession: async () => {
        calls += 1;
        throw new CapabilityError('POLICY_DENIED', 'Refusing to mint terminal-origin session: bound tab (reworded message)');
      },
    });
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-alive', terminalGeneration: 1 });
      assert.strictEqual(resp.success, false);
      assert.strictEqual(calls, 1, 'message text alone never triggers the recovery');
    } finally {
      restoreCp();
    }
  });

  it('18. Rolls back minted tab and releases pool if controlPlaneRuntime.createCliSession rejects', async () => {
    mockHost.closedTabs = [];
    mockHost.tombstonedAffinity = [];
    mockHost.releasedTabPools = [];
    const restoreCp = withControlPlane({
      createCliSession: async () => {
        throw new Error('createCliSession failed');
      },
    });
    try {
      const resp = await rpcCall('antifan.cli.startSession', { terminalSessionId: 'term-unbound' });
      assert.strictEqual(resp.success, false);
      assert.match(String(resp.error), /createCliSession failed/);
      assert.ok(
        mockHost.closedTabs.some((c) => c.tabId === 'tab-created' && c.reason === 'agent-mint-rollback'),
        'minted tab must be closed with agent-mint-rollback reason'
      );
      assert.ok(mockHost.tombstonedAffinity.includes('tab-created'), 'affinity must be tombstoned');
      assert.ok(mockHost.releasedTabPools.includes('term-unbound'), 'tab pool must be released');
    } finally {
      restoreCp();
    }
  });
});
