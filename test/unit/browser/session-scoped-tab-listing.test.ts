import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { CapabilityCatalogue } from '../../../src/main/tools/capability-catalogue';
import { BrowserControlPort, type BrowserHostPort } from '../../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../../src/main/tools/browser-capabilities';
import { issueRuntimeLease, makeControlPlaneId } from '../../../src/shared/control-plane-contracts';
import type { BrowserTarget } from '../../../src/shared/control-plane-contracts';

const AGENT_TAB = { id: 'tab-agent', url: 'about:blank', title: 'Agent' };
const USER_STRIP = [
  { id: 'tab-user-a', url: 'https://user-a.test', title: 'User A' },
  { id: 'tab-user-b', url: 'https://user-b.test', title: 'User B' },
];

// The production host adapter (src/main/index.ts) answers a scoped listing from
// NativeTabHost.getSessionTabRecords, whose records include the agent-plane
// tabs the user's tab strip never renders. These cases pin both halves of the
// contract: a session sees the tabs it owns during a scoped call, and the window
// listing stays an explicit request.
function makeHost(options: {
  strip: unknown[];
  owned: string[];
  sessionRecords?: unknown[];
  affiliation?: (id: string) => { projectId: string; workspaceId: string } | undefined;
}): BrowserHostPort {
  const host: Record<string, unknown> = {
    getTabList: () => options.strip,
    getManagedTabIds: () => new Set(options.owned),
  };
  if (options.sessionRecords) {
    host.getSessionTabList = () => options.sessionRecords;
  }
  if (options.affiliation) {
    host.resolveTabAffiliation = options.affiliation;
  }
  return host as unknown as BrowserHostPort;
}

describe('Tab listing for an attached agent session', () => {
  it('projects the live document state and project label without widening scope', () => {
    const tab = { ...AGENT_TAB, projectId: 'project-id', readyState: 'interactive' };
    const host = makeHost({ strip: [tab, ...USER_STRIP], owned: [tab.id] });
    host.getProjectName = id => id === tab.projectId ? 'Shop' : undefined;
    const port = new BrowserControlPort(host);
    const target: BrowserTarget = { tabId: tab.id, projectId: tab.projectId, workspaceId: 'ws', runtimeId: 'rt', browserEpoch: 1, documentGeneration: 1 };
    assert.deepEqual(port.listTabs({ target, fields: ['readyState', 'projectName'] }),
      [{ id: tab.id, readyState: 'interactive', projectName: 'Shop' }]);
  });

  it('answers session-only rows from owned records even if the window strip is unavailable', () => {
    const host = makeHost({ strip: [], owned: [AGENT_TAB.id], sessionRecords: [AGENT_TAB] });
    host.getTabList = () => { throw new Error('no window'); };
    host.getProjectStorefrontOrigin = () => { throw new Error('no capsule'); };
    const target = { ...AGENT_TAB, tabId: AGENT_TAB.id, projectId: 'p', workspaceId: 'w', runtimeId: 'r', browserEpoch: 1, documentGeneration: 1 };
    assert.deepEqual(new BrowserControlPort(host).listTabs({ target, scope: 'session', fields: ['url'] }),
      [{ id: AGENT_TAB.id, url: AGENT_TAB.url }]);
  });

  it('warns only on a shared, live cookie partition held by a different worker on the same site', () => {
    const current = { ...AGENT_TAB, url: 'https://studio.youtube.com/', partition: 'persist:shared' };
    const peer = { ...USER_STRIP[0], url: 'https://www.youtube.com/', partition: current.partition, hibernated: false };
    const port = new BrowserControlPort(makeHost({ strip: [current, peer], owned: [current.id] }));
    const otherWorker = (id: string) => id === peer.id;
    assert.equal(port.sharedProfileDomain(current.id, otherWorker), 'youtube.com');
    assert.equal(port.sharedProfileDomain(current.id, () => false), undefined);
    peer.hibernated = true;
    assert.equal(port.sharedProfileDomain(current.id, otherWorker), undefined);
    peer.hibernated = false;
    peer.partition = 'persist:other';
    assert.equal(port.sharedProfileDomain(current.id, otherWorker), undefined);
    peer.partition = current.partition;
    peer.url = 'https://youtube.com.example.org/';
    assert.equal(port.sharedProfileDomain(current.id, otherWorker), undefined);
  });

  it('lists the agent tab the session owns instead of an unexplained empty list', () => {
    const port = new BrowserControlPort(makeHost({
      strip: [USER_STRIP[0]],
      owned: [AGENT_TAB.id],
      sessionRecords: [AGENT_TAB],
    }));
    const target: BrowserTarget = {
      tabId: AGENT_TAB.id,
      documentGeneration: 1,
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      runtimeId: 'rt-1',
      browserEpoch: 1,
    };

    assert.deepStrictEqual(port.listTabs({ target, scope: 'session' }), [
      { ...AGENT_TAB, affiliated: true, isBoundTab: true, isPrimaryTab: true },
    ]);
  });

  it('lists every tab of the window for anti.browser.tabs.list, and the session scope only when asked', async () => {
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(projectId, workspaceId, 30_000, 1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      isTabAllowed: (bound: string, requested: string) => bound === requested,
      resolveTabId: (id: string) => id,
      getDocumentGeneration: () => 1,
    });
    const port = new BrowserControlPort(makeHost({
      strip: USER_STRIP,
      owned: [AGENT_TAB.id],
      sessionRecords: [AGENT_TAB],
      affiliation: () => ({ projectId, workspaceId }),
    }));
    registerBrowserCapabilities(catalogue, port);

    const target: BrowserTarget = {
      tabId: AGENT_TAB.id,
      documentGeneration: 1,
      projectId,
      workspaceId,
      runtimeId: lease.runtimeId,
      browserEpoch: 1,
    };
    const context = { lease, leaseToken: lease.token, projectId, workspaceId, browserTarget: target };

    // The tool the agent calls: no flags means "show me this window" — the whole
    // strip annotated with the bound identity, never a silently empty list.
    assert.deepStrictEqual(await catalogue.dispatch('anti.browser.tabs.list', { tabId: AGENT_TAB.id }, context), [
      { ...USER_STRIP[0], affiliated: true, isBoundTab: false, isPrimaryTab: false },
      { ...USER_STRIP[1], affiliated: true, isBoundTab: false, isPrimaryTab: false },
      { ...AGENT_TAB, affiliated: true, isBoundTab: true, isPrimaryTab: true },
    ]);
    // `all: false` still names project scope — the capability only widens on
    // `all: true`; the session-only view is the port-level 'session' scope.
    assert.deepStrictEqual(
      await catalogue.dispatch('anti.browser.tabs.list', { tabId: AGENT_TAB.id, all: false }, context),
      [
        { ...USER_STRIP[0], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...USER_STRIP[1], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...AGENT_TAB, affiliated: true, isBoundTab: true, isPrimaryTab: true },
      ]
    );

    // The canonical capability follows the same scope contract.
    assert.deepStrictEqual(
      await catalogue.dispatch('browser.list-tabs', { tabId: AGENT_TAB.id }, context),
      [
        { ...USER_STRIP[0], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...USER_STRIP[1], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...AGENT_TAB, affiliated: true, isBoundTab: true, isPrimaryTab: true },
      ]
    );
    assert.deepStrictEqual(
      await catalogue.dispatch('browser.list-tabs', { tabId: AGENT_TAB.id, all: true }, context),
      [
        { ...USER_STRIP[0], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...USER_STRIP[1], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...AGENT_TAB, affiliated: true, isBoundTab: true, isPrimaryTab: true },
      ]
    );
  });

  it('lists every session-owned agent tab, not only the bound one', () => {
    const NEW_TAB = { id: 'tab-new-agent', url: 'https://new.test/', title: 'New' };
    const port = new BrowserControlPort(makeHost({
      // The strip omits every agent-plane tab — getTabList drops
      // them by design, so they can only surface from the session record store.
      strip: USER_STRIP,
      owned: [AGENT_TAB.id, NEW_TAB.id],
      sessionRecords: [AGENT_TAB, NEW_TAB],
      affiliation: () => ({ projectId: 'proj-1', workspaceId: 'ws-1' }),
    }));
    const target: BrowserTarget = {
      tabId: AGENT_TAB.id,
      documentGeneration: 1,
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      runtimeId: 'rt-1',
      browserEpoch: 1,
    };

    // Project scope and the explicit global listing alike must surface the just
    // created session tab immediately — rebind is not the sync point.
    for (const scope of [undefined, 'global'] as const) {
      assert.deepStrictEqual(port.listTabs({ target, scope }), [
        { ...USER_STRIP[0], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...USER_STRIP[1], affiliated: true, isBoundTab: false, isPrimaryTab: false },
        { ...AGENT_TAB, affiliated: true, isBoundTab: true, isPrimaryTab: true },
        { ...NEW_TAB, affiliated: true, isBoundTab: false, isPrimaryTab: false },
      ]);
    }
  });
});
