import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BrowserControlPort, type BrowserHostPort } from '../../../src/main/tools/browser-control-port';
import { CapabilityError, type BrowserTarget } from '../../../src/shared/control-plane-contracts';

const target: BrowserTarget = {
  projectId: 'proj',
  workspaceId: 'ws',
  runtimeId: 'rt',
  tabId: 'tab-pool',
  browserEpoch: 1,
  documentGeneration: 1,
};

/** A host where `tab-created` lives outside the pool of the tab the host currently has bound. */
function makePort() {
  const bound: string[] = [];
  const host = {
    hasTab: () => true,
    getTabList: () => [{ id: 'tab-pool' }, { id: 'tab-created' }, { id: 'tab-user' }],
    getAutomationTabId: () => 'tab-pool',
    setAutomationTabId: (id: string) => { bound.push(id); },
    resolveTargetTabId: (id: string) => id,
    getManagedTabIds: () => new Set(['tab-pool']),
    isTabAllowed: (primary: string, requested: string) => primary === requested,
    getDocumentGeneration: () => 1,
  } as unknown as BrowserHostPort;
  return { port: new BrowserControlPort(host), bound };
}

describe('BrowserControlPort rebind and retarget to a live tab outside the pool', () => {
  it('rebinds to any live tab by tabId alone, creatorTabId notwithstanding', () => {
    const { port } = makePort();
    for (const [tabId, opts] of [
      ['tab-created', undefined],
      ['tab-created', { creatorTabId: 'tab-user' }],
      ['tab-user', { creatorTabId: 'tab-created' }],
    ] as const) {
      const res = port.rebindTarget({ tabId }, target, opts);
      assert.equal(res.success, true);
      assert.equal(res.tabId, tabId);
    }
  });

  it('retargets the automation tab to any live tab by tabId alone', () => {
    const { port, bound } = makePort();
    assert.equal(port.setAutomationTarget('tab-created').success, true);
    assert.equal(port.setAutomationTarget('tab-user', { creatorTabId: 'tab-created' }).success, true);
    assert.deepEqual(bound, ['tab-created', 'tab-user']);
  });

  it('refuses a tab that is not live with TARGET_STALE and binds nothing', () => {
    const bound: string[] = [];
    const host = {
      hasTab: (id: string) => id === 'tab-pool',
      getTabList: () => [{ id: 'tab-pool' }],
      getAutomationTabId: () => 'tab-pool',
      setAutomationTabId: (id: string) => { bound.push(id); },
      resolveTargetTabId: (id: string) => (id === 'tab-pool' ? id : undefined),
      getManagedTabIds: () => new Set(['tab-pool']),
      getDocumentGeneration: () => 1,
    } as unknown as BrowserHostPort;
    const port = new BrowserControlPort(host);
    const stale = (err: unknown) => err instanceof CapabilityError && err.code === 'TARGET_STALE';
    assert.throws(() => port.rebindTarget({ tabId: 'tab-gone' }, target), stale);
    assert.throws(() => port.setAutomationTarget('tab-gone'), stale);
    assert.deepEqual(bound, []);
  });
});
