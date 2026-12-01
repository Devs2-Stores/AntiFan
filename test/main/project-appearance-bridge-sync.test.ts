import { describe, it, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { ProjectPreferences } from '../../src/main/project/project-preferences';
import { ProjectRegistry } from '../../src/main/project/project-registry';
import { BridgeServer } from '../../src/main/bridge/bridge-server';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { makeControlPlaneId } from '../../src/shared/control-plane-contracts';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';

const P1 = 'project-00000000-0000-4000-8000-000000000101';
const P2 = 'project-00000000-0000-4000-8000-000000000102';

function createStubTabHost(): NativeTabHost {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    getTabList: () => [],
    getActiveTabId: () => undefined,
    getStatus: () => ({ running: true }),
    getTerminalAgentAffinity: () => undefined,
    isValidCapsulePartition: () => false,
  }) as unknown as NativeTabHost;
}

async function callWsRpc(
  ws: WebSocket,
  id: string,
  method: string,
  params?: unknown
): Promise<{ id: string; success: boolean; data?: Record<string, unknown>; error?: string }> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`Timed out waiting for RPC ${method}`));
    }, 5000);
    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          id?: string;
          success?: boolean;
          data?: Record<string, unknown>;
          error?: string;
        };
        if (msg.id === id) {
          clearTimeout(timer);
          ws.off('message', onMessage);
          resolve({
            id: msg.id,
            success: Boolean(msg.success),
            data: msg.data,
            error: msg.error,
          });
        }
      } catch {}
    };
    ws.on('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

describe('ProjectPreferences live sync & Bridge setAppearance RPC', () => {
  let dir: string;
  let prefsFile: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-proj-sync-'));
    prefsFile = path.join(dir, 'project-preferences.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('syncFromDiskIfNewer reloads external writes on get/list/set and survives corrupt files safely', () => {
    const prefs = new ProjectPreferences(prefsFile);
    assert.deepEqual(prefs.set(P1, { color: '#112233' }), { color: '#112233' });

    const externalPayload = {
      version: 1,
      projects: {
        [P1]: { color: '#112233', orcaTarget: 'orca_session_id:external-1' },
        [P2]: { starred: true, orcaTarget: 'orca_session_id:external-2' },
      },
    };
    fs.writeFileSync(prefsFile, JSON.stringify(externalPayload), 'utf8');
    const bumpedTime = new Date(Date.now() + 5_000);
    fs.utimesSync(prefsFile, bumpedTime, bumpedTime);

    assert.deepEqual(prefs.get(P1), { color: '#112233', orcaTarget: 'orca_session_id:external-1' });
    assert.deepEqual(prefs.list(), {
      [P1]: { color: '#112233', orcaTarget: 'orca_session_id:external-1' },
      [P2]: { starred: true, orcaTarget: 'orca_session_id:external-2' },
    });

    // Updating another field in RAM must preserve external orcaTarget on disk.
    assert.deepEqual(prefs.set(P1, { starred: true }), {
      color: '#112233',
      starred: true,
      orcaTarget: 'orca_session_id:external-1',
    });
    const onDisk = JSON.parse(fs.readFileSync(prefsFile, 'utf8')) as {
      projects: Record<string, { color?: string; starred?: boolean; orcaTarget?: string }>;
    };
    assert.equal(onDisk.projects[P1]?.orcaTarget, 'orca_session_id:external-1');
    assert.equal(onDisk.projects[P2]?.orcaTarget, 'orca_session_id:external-2');

    // Corrupt external write must not crash or wipe existing valid RAM state.
    fs.writeFileSync(prefsFile, '{corrupt json', 'utf8');
    const bumpedAgain = new Date(Date.now() + 10_000);
    fs.utimesSync(prefsFile, bumpedAgain, bumpedAgain);
    assert.deepEqual(prefs.get(P1), {
      color: '#112233',
      starred: true,
      orcaTarget: 'orca_session_id:external-1',
    });
  });

  it('ProjectRegistry.getProject and listProjects reflect external disk updates via attached store', () => {
    const prefs = new ProjectPreferences(prefsFile);
    const registry = new ProjectRegistry();
    registry.attachAppearanceStore(prefs);
    const project = registry.createProject('SyncProject', dir);

    fs.writeFileSync(
      prefsFile,
      JSON.stringify({ version: 1, projects: { [project.id]: { orcaTarget: 'orca_session_id:disk-sync' } } }),
      'utf8'
    );
    const bumpedTime = new Date(Date.now() + 5_000);
    fs.utimesSync(prefsFile, bumpedTime, bumpedTime);

    assert.equal(registry.getProject(project.id).orcaTarget, 'orca_session_id:disk-sync');
    assert.equal(registry.listProjects().find((p) => p.id === project.id)?.orcaTarget, 'orca_session_id:disk-sync');
  });

  it('BridgeServer exposes authenticated antifan.project.setAppearance RPC and enforces auth and errors', async () => {
    const prefs = new ProjectPreferences(prefsFile);
    const registry = new ProjectRegistry();
    registry.attachAppearanceStore(prefs);
    const project = registry.createProject('RpcProject', dir);
    const runtime = new ControlPlaneRuntime({
      projectId: project.id,
      workspaceId: makeControlPlaneId('workspace'),
      dataRoot: dir,
      projects: registry,
    });

    const server = new BridgeServer(createStubTabHost(), 0, false, undefined, undefined, runtime.runs.attachments, '127.0.0.1', runtime);
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${server.getToken()}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    try {
      // 1. Unconfigured setter fails with CAPABILITY_NOT_FOUND.
      const unconfigured = await callWsRpc(ws, 'rpc-unconf', 'antifan.project.setAppearance', {
        projectId: project.id,
        orcaTarget: 'orca_session_id:1',
      });
      assert.equal(unconfigured.success, false);
      assert.equal(unconfigured.data?.code, 'CAPABILITY_NOT_FOUND');

      // Wire setter backed by registry + prefs.
      server.setProjectAppearanceSetter((payload) => {
        const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
        const targetProjectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
        const known = registry.listProjects().some((p) => p.id === targetProjectId);
        if (!known) return { status: 'UNKNOWN_PROJECT', projectId: targetProjectId };
        const updated = registry.setProjectAppearance(targetProjectId, {
          ...(body.color !== undefined ? { color: body.color as string | null } : {}),
          ...(body.starred !== undefined ? { starred: body.starred as boolean } : {}),
          ...(body.orcaTarget !== undefined ? { orcaTarget: body.orcaTarget as string | null } : {}),
        });
        if (!updated) return { status: 'FAILED', projectId: targetProjectId, reason: 'APPEARANCE_REFUSED' };
        return {
          status: 'UPDATED',
          projectId: targetProjectId,
          ...(updated.color ? { color: updated.color } : {}),
          ...(updated.starred ? { starred: true } : {}),
          ...(updated.orcaTarget ? { orcaTarget: updated.orcaTarget } : {}),
        };
      });

      // 2. Valid update succeeds and persists to RAM + disk.
      const saved = await callWsRpc(ws, 'rpc-save', 'antifan.project.setAppearance', {
        projectId: project.id,
        orcaTarget: 'orca_session_id:bridge-live',
      });
      assert.equal(saved.success, true);
      assert.equal(saved.data?.status, 'UPDATED');
      assert.equal(saved.data?.orcaTarget, 'orca_session_id:bridge-live');
      assert.equal(registry.getProject(project.id).orcaTarget, 'orca_session_id:bridge-live');
      assert.equal(new ProjectPreferences(prefsFile).get(project.id).orcaTarget, 'orca_session_id:bridge-live');

      // 3. Alias project.setAppearance clears orcaTarget cleanly.
      const cleared = await callWsRpc(ws, 'rpc-clear', 'project.setAppearance', {
        projectId: project.id,
        orcaTarget: null,
      });
      assert.equal(cleared.success, true);
      assert.equal(registry.getProject(project.id).orcaTarget, undefined);

      // 4. Invalid payload and unknown project return structured errors.
      const badPayload = await callWsRpc(ws, 'rpc-bad', 'antifan.project.setAppearance', 'not-an-object');
      assert.equal(badPayload.success, false);
      assert.equal(badPayload.data?.code, 'INVALID_ARGUMENT');

      const unknownProj = await callWsRpc(ws, 'rpc-unknown', 'antifan.project.setAppearance', {
        projectId: P2,
        orcaTarget: 'orca_session_id:nope',
      });
      assert.equal(unknownProj.success, false);
      assert.equal(unknownProj.data?.code, 'UNKNOWN_PROJECT');

      // 5. Attachment-authenticated WS cannot invoke project.setAppearance.
      const session = await runtime.createCliSession({ ownerPid: process.pid, ttlMs: 30_000 });
      const attWs = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: {
          Authorization: `Bearer ${session.launch.secret}`,
          'x-antifan-attachment-secret': session.launch.secret,
        },
      });
      await new Promise<void>((resolve, reject) => {
        attWs.once('open', () => resolve());
        attWs.once('error', reject);
      });
      try {
        const forbidden = await callWsRpc(attWs, 'rpc-att-forbidden', 'antifan.project.setAppearance', {
          projectId: project.id,
          orcaTarget: 'orca_session_id:hijack',
        });
        assert.equal(forbidden.success, false);
        assert.match(forbidden.error ?? '', /^Forbidden:/);
      } finally {
        attWs.close();
      }
    } finally {
      ws.close();
      server.dispose();
    }
  });

  it('BridgeServer captures live tab URL at pairing exchange and updates browserTarget.url on antifan.navigate', async () => {
    const prefs = new ProjectPreferences(prefsFile);
    const registry = new ProjectRegistry();
    registry.attachAppearanceStore(prefs);
    const project = registry.createProject('NavUrlProject', dir);
    const runtime = new ControlPlaneRuntime({
      projectId: project.id,
      workspaceId: makeControlPlaneId('workspace'),
      dataRoot: dir,
      projects: registry,
    });

    const tabs = [{ id: 'tab-live-1', url: 'https://initial-shop.test/home', title: 'Shop', isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1 }];
    let docGen = 1;
    const emitter = new EventEmitter();
    const tabHost = Object.assign(emitter, {
      getTabList: () => tabs,
      getActiveTabId: () => 'tab-live-1',
      getAutomationTabId: () => 'tab-live-1',
      getTabUrl: (tabId: string) => tabs.find((t) => t.id === tabId)?.url,
      getDocumentGeneration: () => docGen,
      hasTab: (tabId: string) => tabs.some((t) => t.id === tabId),
      resolveTargetTabId: (tabId: string) => (tabs.some((t) => t.id === tabId) ? tabId : undefined),
      navigate: (tabId: string, url: string) => {
        const t = tabs.find((entry) => entry.id === tabId);
        if (!t) return false;
        t.url = url;
        docGen += 1;
        return true;
      },
      getStatus: () => ({ running: true }),
      getTerminalAgentAffinity: () => undefined,
      isValidCapsulePartition: () => false,
    }) as unknown as NativeTabHost;

    const server = new BridgeServer(tabHost, 0, false, runtime.transport, undefined, runtime.runs.attachments, '127.0.0.1', runtime);
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${server.getToken()}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    try {
      const { code } = server.issuePairingCode({ clientClass: 'mcp', clientId: 'mcp-url-test' });
      const exchangeRes = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          clientClass: 'mcp',
          clientId: 'mcp-url-test',
          tabId: 'tab-live-1',
        }),
      });
      assert.equal(exchangeRes.status, 200);
      const exchanged = (await exchangeRes.json()) as { attachmentId: string };
      assert.equal(
        runtime.runs.attachments.getRecord(exchanged.attachmentId)?.browserTarget?.url,
        'https://initial-shop.test/home'
      );

      const navResp = await callWsRpc(ws, 'rpc-nav-url', 'antifan.navigate', {
        attachmentId: exchanged.attachmentId,
        tabId: 'tab-live-1',
        url: 'https://navigated-shop.test/cart',
      });
      assert.equal(navResp.success, true);
      assert.equal(navResp.data?.navigated, true);
      assert.ok(navResp.data?.authorityRevision);
      const updated = runtime.runs.attachments.getRecord(exchanged.attachmentId);
      assert.equal(updated?.browserTarget?.url, 'https://navigated-shop.test/cart');
      assert.equal(updated?.documentGeneration, 2);
    } finally {
      ws.close();
      server.dispose();
    }
  });
});
