import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { BrowserControlPort, type BrowserHostPort } from '../../src/main/tools/browser-control-port';
import { registerBrowserCapabilities } from '../../src/main/tools/browser-capabilities';
import { CapabilityTransportAdapter } from '../../src/main/tools/capability-transport';
import { AntiFanMcpServer } from '../../src/main/mcp/mcp-server';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';

function setupEnv() {
  const projectA = makeControlPlaneId('project');
  const workspaceA = makeControlPlaneId('workspace');
  const projectB = makeControlPlaneId('project');
  const workspaceB = makeControlPlaneId('workspace');
  const lease = issueRuntimeLease(projectA, workspaceA, 60_000, 1);

  const liveTabs: Array<{ id: string; url: string; title: string }> = [
    { id: 'tab-a1', url: 'https://a.example/', title: 'A1' },
    { id: 'tab-b1', url: 'https://b.example/', title: 'B1' },
    { id: 'tab-user', url: 'https://user.example/', title: 'User' },
  ];
  const affiliations: Record<string, { projectId?: string; workspaceId?: string } | undefined> = {
    'tab-a1': { projectId: projectA, workspaceId: workspaceA },
    'tab-b1': { projectId: projectB, workspaceId: workspaceB },
    'tab-user': undefined,
  };
  let activeTabId = 'tab-a1';
  let automationTabId: string | null = 'tab-a1';
  const navLog: Array<{ tabId: string; url: string }> = [];
  const evalLog: Array<{ tabId?: string; expr: string }> = [];

  const host: BrowserHostPort = {
    getTabList: () => liveTabs,
    getActiveTabId: () => activeTabId,
    getAutomationTabId: () => automationTabId,
    setAutomationTabId: (id?: string) => { automationTabId = id ?? null; },
    hasTab: (id?: string | null) => Boolean(id && liveTabs.some((t) => t.id === id)),
    resolveTargetTabId: (id?: string | null) => (id && liveTabs.some((t) => t.id === id) ? id : undefined),
    resolveTabAffiliation: (id: string) => affiliations[id],
    getDocumentGeneration: (id?: string) => (id && liveTabs.some((t) => t.id === id) ? 2 : 0),
    isCurrentTarget: (t) => Boolean(t.tabId && liveTabs.some((tab) => tab.id === t.tabId)),
    createTab: (url = 'about:blank') => {
      const id = `tab-new-${liveTabs.length + 1}`;
      liveTabs.push({ id, url, title: 'New' });
      return id;
    },
    closeTab: (id: string) => {
      const idx = liveTabs.findIndex((t) => t.id === id);
      if (idx < 0) return false;
      liveTabs.splice(idx, 1);
      return true;
    },
    trySwitchTab: (id: string) => {
      if (!liveTabs.some((t) => t.id === id)) return { ok: false, tabId: id, reason: 'TARGET_MISSING' as const };
      activeTabId = id;
      return { ok: true, tabId: id };
    },
    navigate: async (tabId: string, url: string) => {
      navLog.push({ tabId, url });
      const row = liveTabs.find((t) => t.id === tabId);
      if (row) row.url = url;
      return true;
    },
    reload: async () => true,
    getDom: async (_sel?: string, tabId?: string) => `<html data-tab="${tabId ?? ''}"></html>`,
    captureScreenshot: async () => Buffer.from('png').toString('base64'),
    evalJs: async (expr: string, tabId?: string) => {
      evalLog.push({ tabId, expr });
      return { tabId, ok: true };
    },
  };

  const catalogue = new CapabilityCatalogue({
    runtime: { mode: 'standalone', lifecycle: 'active' },
    projectId: projectA,
    workspaceId: workspaceA,
    runtimeId: lease.runtimeId,
    hostEpoch: 1,
    allowEval: true,
    resolveTabId: (id) => host.resolveTargetTabId?.(id),
    resolveTabAffiliation: (id) => host.resolveTabAffiliation?.(id),
    getDocumentGeneration: (id) => host.getDocumentGeneration?.(id) ?? 1,
  });
  registerBrowserCapabilities(catalogue, new BrowserControlPort(host));
  const attachments = new AttachmentRegistry();
  const transport = new CapabilityTransportAdapter(catalogue, attachments);

  return { projectA, workspaceA, lease, host, liveTabs, navLog, evalLog, catalogue, attachments, transport };
}

describe('tabId-only MCP authority', () => {
  it('allows an unbound MCP caller to drive any live tab by explicit tabId (read, write, eval) and fails with TARGET_REQUIRED when tabId is omitted', async () => {
    const env = setupEnv();
    const { launch } = await env.attachments.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), env.projectA, env.workspaceA, {
      backendId: 'mcp',
      lease: env.lease,
      leaseToken: env.lease.token,
      grant: 'eval',
    });
    const mcp = new AntiFanMcpServer(env.host as unknown as NativeTabHost, true, env.transport, {
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
    });

    const missing = await mcp.callTool('anti.inspect.dom', {});
    assert.strictEqual(missing.isError, true);
    assert.match(missing.content[0]?.text || '', /TARGET_REQUIRED/);

    const domUser = await mcp.callTool('anti.inspect.dom', { tabId: 'tab-user' });
    assert.notStrictEqual(domUser.isError, true, domUser.content[0]?.text);
    assert.match(domUser.content[0]?.text || '', /data-tab=\\"tab-user\\"/);

    const navForeign = await mcp.callTool('anti.browser.navigate', { tabId: 'tab-b1', url: 'https://b.example/next' });
    assert.notStrictEqual(navForeign.isError, true, navForeign.content[0]?.text);
    assert.deepStrictEqual(env.navLog, [{ tabId: 'tab-b1', url: 'https://b.example/next' }]);

    const evalUser = await mcp.callTool('anti.browser.evaluate', { tabId: 'tab-user', expression: '1+1' });
    assert.notStrictEqual(evalUser.isError, true, evalUser.content[0]?.text);
    assert.strictEqual(env.evalLog[0]?.tabId, 'tab-user');
  });

  it('keeps default last-bound tab when tabId is omitted, drives any other live tab when tabId is passed, and returns TARGET_STALE on unknown tabId', async () => {
    const env = setupEnv();
    const { launch } = await env.attachments.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), env.projectA, env.workspaceA, {
      backendId: 'mcp',
      lease: env.lease,
      leaseToken: env.lease.token,
      grant: 'eval',
      tabId: 'tab-a1',
    });
    const mcp = new AntiFanMcpServer(env.host as unknown as NativeTabHost, true, env.transport, {
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      authorityRevision: launch.authorityRevision,
    });

    const defaultDom = await mcp.callTool('anti.inspect.dom', {});
    assert.notStrictEqual(defaultDom.isError, true, defaultDom.content[0]?.text);
    assert.match(defaultDom.content[0]?.text || '', /data-tab=\\"tab-a1\\"/);

    const crossTabEval = await mcp.callTool('anti.browser.evaluate', { tabId: 'tab-b1', expression: 'location.href' });
    assert.notStrictEqual(crossTabEval.isError, true, crossTabEval.content[0]?.text);
    assert.strictEqual(env.evalLog.at(-1)?.tabId, 'tab-b1');

    const unknown = await mcp.callTool('anti.inspect.dom', { tabId: 'tab-does-not-exist' });
    assert.strictEqual(unknown.isError, true);
    assert.match(unknown.content[0]?.text || '', /TARGET_STALE/);
    assert.match(unknown.content[0]?.text || '', /TAB_NOT_FOUND/);

    const listed = await mcp.callTool('anti.browser.tabs.list', {});
    assert.notStrictEqual(listed.isError, true, listed.content[0]?.text);
    const listText = listed.content[0]?.text || '';
    assert.match(listText, /tab-a1/);
    assert.match(listText, /tab-b1/);
    assert.match(listText, /tab-user/);

    const got = await mcp.callTool('anti.browser.tabs.get', { tabId: 'tab-user' });
    assert.notStrictEqual(got.isError, true, got.content[0]?.text);

    const rebind = await mcp.callTool('anti.browser.rebind_target', { tabId: 'tab-user' });
    assert.notStrictEqual(rebind.isError, true, rebind.content[0]?.text);

    const activated = await mcp.callTool('anti.browser.tabs.activate', { tabId: 'tab-b1' });
    assert.notStrictEqual(activated.isError, true, activated.content[0]?.text);

    const setTarget = await mcp.callTool('anti.browser.set_automation_target', { tabId: 'tab-a1' });
    assert.notStrictEqual(setTarget.isError, true, setTarget.content[0]?.text);

    const created = await mcp.callTool('anti.browser.tabs.create', { url: 'https://created.example/' });
    assert.notStrictEqual(created.isError, true, created.content[0]?.text);
    const createdId = (JSON.parse(created.content[0]?.text || '{}') as { data?: { tabId?: string } }).data?.tabId;
    assert.ok(createdId);

    const closed = await mcp.callTool('anti.browser.tabs.close', { tabId: createdId });
    assert.notStrictEqual(closed.isError, true, closed.content[0]?.text);
  });
});
