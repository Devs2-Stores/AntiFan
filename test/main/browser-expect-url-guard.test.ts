import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import type { BrowserControlPort } from '../../src/main/tools/browser-control-port';
import { CapabilityError, type BrowserTarget, type CapabilityRequestContext, type RuntimeLease } from '../../src/shared/control-plane-contracts';

const projectId = 'proj-guard';
const workspaceId = 'ws-guard';
const lease: RuntimeLease = {
  token: 'lease-tok', expiresAt: Date.now() + 60_000, runtimeId: 'run-1', projectId, workspaceId,
  protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now(),
};
const target: BrowserTarget = { projectId, workspaceId, runtimeId: 'run-1', tabId: 'tab-1', browserEpoch: 1, documentGeneration: 1 };
const context: CapabilityRequestContext = {
  lease, leaseToken: 'lease-tok', projectId, workspaceId, runId: 'run-1', attemptId: 'att-1', browserTarget: target, grant: 'write',
};

interface Live { url: string; title: string; tabs: string[]; errors: string[] }

function surface(live: Live, calls: string[]): CapabilityCatalogue {
  const port = {
    getTab: () => ({ id: 'tab-1', url: live.url, title: live.title }),
    getTabRedirectChain: () => [],
    listTabs: () => live.tabs.map((id) => ({ id })),
    diagnostics: () => ({ console: live.errors.map((message) => ({ message })), failures: [] }),
    jsDialog: async () => ({ tabId: 'tab-1', open: false }),
    agentClick: async () => {
      calls.push('click');
      live.url = 'https://shop.example/cart';
      live.title = 'Cart';
      live.tabs = ['tab-1', 'tab-2'];
      live.errors = ['ReferenceError: z'];
      return { clicked: true };
    },
    evalChecked: async () => {
      calls.push('eval');
      return { value: 1 };
    },
  } as unknown as BrowserControlPort;
  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' }, projectId, workspaceId, runtimeId: 'run-1', hostEpoch: 1,
  } as unknown as ConstructorParameters<typeof CapabilityCatalogue>[0]);
  registerBrowserCapabilities(catalogue, port);
  return catalogue;
}

const fresh = (): Live => ({ url: 'https://shop.example/a', title: 'A', tabs: ['tab-1'], errors: [] });

describe('expectUrl guard and effects on write capabilities', () => {
  it('a matching expectUrl runs the click and returns the old fields plus effects', async () => {
    const calls: string[] = [];
    const out = (await surface(fresh(), calls).get('anti.agent.cursor.click')!.execute({ selector: '#buy', expectUrl: 'https://shop.example/a' }, context)) as Record<string, unknown>;
    assert.deepEqual(calls, ['click']);
    assert.equal(out.clicked, true);
    const effects = out.effects as Record<string, unknown>;
    assert.equal(effects.urlChanged, true);
    assert.equal(effects.committedUrl, 'https://shop.example/cart');
    assert.deepEqual(effects.newTabs, [{ id: 'tab-2' }]);
    assert.deepEqual(effects.consoleErrors, ['ReferenceError: z']);
    assert.ok(Buffer.byteLength(JSON.stringify(effects), 'utf8') <= 4096);
  });

  it('a mismatching expectUrl refuses before the host sees the click', async () => {
    const calls: string[] = [];
    await assert.rejects(
      async () => surface(fresh(), calls).get('anti.agent.cursor.click')!.execute({ selector: '#buy', expectUrl: 'https://shop.example/other' }, context),
      (err: unknown) => err instanceof CapabilityError && err.code === 'URL_PATH_MISMATCH' && err.details?.mayHaveStarted === false,
    );
    assert.deepEqual(calls, []);
  });

  it('includeEffects:false leaves the original result untouched', async () => {
    const out = (await surface(fresh(), []).get('browser.agent-click')!.execute({ selector: '#buy', includeEffects: false }, context)) as Record<string, unknown>;
    assert.deepEqual(out, { clicked: true });
  });

  it('evaluate is guarded too, and without expectUrl runs as before', async () => {
    const calls: string[] = [];
    const catalogue = surface(fresh(), calls);
    await assert.rejects(
      async () => catalogue.get('anti.browser.evaluate')!.execute({ expression: '1', expectUrl: 'https://elsewhere.example/' }, context),
      (err: unknown) => err instanceof CapabilityError && err.code === 'URL_HOST_MISMATCH',
    );
    assert.deepEqual(calls, []);
    await catalogue.get('anti.browser.evaluate')!.execute({ expression: '1' }, context);
    assert.deepEqual(calls, ['eval']);
  });

  it('the schemas advertise the new parameters', () => {
    const catalogue = surface(fresh(), []);
    const props = (name: string) => (catalogue.get(name)!.inputSchema as { properties: Record<string, unknown> }).properties;
    assert.ok('expectUrl' in props('anti.agent.cursor.click') && 'includeEffects' in props('anti.agent.cursor.click'));
    assert.ok('expectUrl' in props('anti.browser.evaluate'));
    assert.ok('includeEffects' in props('anti.browser.navigate'));
  });
});
