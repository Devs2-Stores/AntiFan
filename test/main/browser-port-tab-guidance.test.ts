// A refusal about which tab the session may drive must let the caller correct itself in one call:
// it names the tabs the session may use and the call that opens one of its own.
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { SESSION_TAB_LIMIT } from '../../src/shared/tab-sharing';
import { CapabilityError, type BrowserTarget } from '../../src/shared/control-plane-contracts';

const TARGET: BrowserTarget = {
  projectId: 'proj-1',
  workspaceId: 'ws-1',
  runtimeId: 'run-1',
  tabId: 'tab-bound',
  browserEpoch: 1,
  documentGeneration: 1,
};

const URLS: Record<string, string> = {
  'tab-bound': 'https://shop.example/',
  'tab-2': 'https://shop.example/products/a',
  'tab-user': 'https://mail.example/',
};

function buildHost(overrides: Partial<BrowserHostPort> = {}): BrowserHostPort {
  const ids = Object.keys(URLS);
  return {
    getTabList: () => ids.map((id) => ({ id, url: URLS[id] })),
    hasTab: (id?: string) => ids.includes(id ?? ''),
    getTabUrl: (id: string) => URLS[id],
    getDocumentGeneration: () => 1,
    isTabAllowed: (_bound: string, candidate: string) => candidate !== 'tab-user',
    getManagedTabIds: () => new Set(['tab-bound', 'tab-2']),
    getAutomationTabId: () => 'tab-bound',
    closeTab: () => true,
    createTab: () => 'tab-new',
    ...overrides,
  } as unknown as BrowserHostPort;
}

describe('the session tab limit names which tabs this session owns', () => {
  it('lists every counted tab with its URL and whether it may be closed', () => {
    const owned = ['tab-bound', ...Array.from({ length: SESSION_TAB_LIMIT - 1 }, (_, i) => `tab-o${i}`)];
    const port = new BrowserControlPort(buildHost({
      getManagedTabIds: () => new Set(owned),
      getTabUrl: (id: string) => `https://shop.example/${id}`,
      getTabList: () => owned.map((id) => ({ id, url: `https://shop.example/${id}` })),
      isTabAllowed: () => true,
    }));
    assert.throws(
      () => port.openTab({ url: 'https://shop.example/new' }, { target: TARGET }),
      (err: unknown) => {
        assert.ok(err instanceof CapabilityError);
        assert.equal(err.code, 'POLICY_DENIED');
        const rows = err.details?.ownedByThisAgent as Array<{ id: string; url?: string; closable: boolean }>;
        assert.equal(rows.length, SESSION_TAB_LIMIT);
        assert.deepEqual(rows[0], { id: 'tab-bound', url: 'https://shop.example/tab-bound', closable: false });
        assert.deepEqual(rows[1], { id: 'tab-o0', url: 'https://shop.example/tab-o0', closable: true });
        assert.match(err.message, /tab-o0 \(https:\/\/shop\.example\/tab-o0\)/);
        return true;
      }
    );
  });
});
