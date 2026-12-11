import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import { EventEmitter } from 'node:events';
import * as net from 'node:net';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { BridgeServer, getLocalLanIps, WS_MAX_MESSAGE_BYTES, WS_MAX_PAYLOAD_BYTES, type MobileSessionGrant } from '../../src/main/bridge/bridge-server';
import { TerminalManager } from '../../src/main/browser/terminal-manager';
import { StorageLocations } from '../../src/main/config/storage-locations';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { AttachmentRegistry, type PageCloseAdmission } from '../../src/main/run/attachment-registry';
import { BRIDGE_FAILURE_RECENCY_MS, subscribeBridgeHealth } from '../../src/main/bridge/bridge-health';
import { CONTROL_PLANE_DEFAULT_PROJECT_ID, CONTROL_PLANE_DEFAULT_WORKSPACE_ID, issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';
import { hasProtectedFileDacl, resolveCurrentUserSid } from '../../src/main/security/windows-acl';
// Mock NativeTabHost for pure isolated bridge test
class MockTabHost extends EventEmitter {
  private tabs: any[] = [{ id: 'tab-1', url: 'https://google.com', title: 'Google', isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1.0 }];
  private activeTabId = 'tab-1';

  getTabList() {
    return this.tabs;
  }
  getActiveTabId() {
    return this.activeTabId;
  }
  // Mirrors NativeTabHost.createTab, where activation defaults to true.
  createTab(url = 'https://google.com', activate = true, options?: { ephemeral?: boolean; plane?: 'agent' | 'user'; capsuleId?: string }) {
    this.lastCreateTab = { url, activate, options };
    const id = `tab-${Date.now()}`;
    this.tabs.push({ id, url, title: 'New Tab', isLoading: false, canGoBack: false, canGoForward: false, zoomFactor: 1.0 });
    this.activeTabId = id;
    return id;
  }
  switchTab(tabId: string) {
    this.activeTabId = tabId;
    return true;
  }
  closeTab(tabId: string) {
    this.tabs = this.tabs.filter(t => t.id !== tabId);
    return true;
  }
  navigate(tabId: string, url: string) {
    const t = this.tabs.find(x => x.id === tabId);
    if (t) t.url = url;
    return true;
  }
  reload(tabId: string) {
    const t = this.tabs.find(x => x.id === tabId);
    return Boolean(t);
  }
  async evalJs(expression: string, _tabId?: string, _paneId?: unknown) {
    return { evaluated: expression };
  }
  toggleInspect() {
    return true;
  }
  toggleSidebar() {
    return true;
  }
  async getDom() {
    return '<html><body><h1>AntiFan</h1></body></html>';
  }
  async captureScreenshot() {
    return 'base64-mock-png';
  }
  public reloadWindowCalls = 0;
  public lastCreateTab: { url?: string; activate?: boolean; options?: { ephemeral?: boolean; plane?: 'agent' | 'user'; capsuleId?: string } } | null = null;
  reloadWindow() {
    this.reloadWindowCalls++;
  }
}

interface TerminalDataFrame {
  event: 'antifan:terminal:data';
  sessionId: string;
  data: string;
}

function parseTerminalDataFrame(text: string): TerminalDataFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (!('event' in parsed) || parsed.event !== 'antifan:terminal:data') return null;
  if (!('data' in parsed) || !parsed.data || typeof parsed.data !== 'object') return null;
  const body = parsed.data;
  if (!('sessionId' in body) || typeof body.sessionId !== 'string') return null;
  if (!('data' in body) || typeof body.data !== 'string') return null;
  return { event: 'antifan:terminal:data', sessionId: body.sessionId, data: body.data };
}

describe('AntiFan Bridge Server', () => {
  it('exposes the authenticated OMP runtime binding over RPC', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const lease = { runtimeId: 'binding-runtime', projectId: 'project-local', workspaceId: 'workspace-local', token: 'lease-token', protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now(), expiresAt: Date.now() + 30_000 };
    const server = new BridgeServer(mockHost, 0, false, undefined, () => ({ lease, projectId: 'project-local', workspaceId: 'workspace-local', browserTarget: { projectId: 'project-local', workspaceId: 'workspace-local', runtimeId: lease.runtimeId, tabId: 'tab-1', browserEpoch: 1, documentGeneration: 1 } }));
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${server.getToken()}` },
    });
    await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    const response = new Promise<any>((resolve) => ws.on('message', (data) => { const parsed = JSON.parse(data.toString()); if (parsed.id === 'runtime-1') resolve(parsed); }));
    ws.send(JSON.stringify({ id: 'runtime-1', method: 'antifan.getRuntimeBinding' }));
    const result = await response;
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.data.lease.runtimeId, 'binding-runtime');
    assert.strictEqual(result.data.browserTarget.tabId, 'tab-1');
    ws.close();
    server.dispose();
  });

  it('opens an activated tab on the visible plane for an agent caller, and keeps inactive ones as background tabs', async () => {
    const mockHost = new MockTabHost();
    const server = new BridgeServer(mockHost as unknown as NativeTabHost, 0, false);
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${server.getToken()}` },
    });
    await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    const send = async (id: string, params: Record<string, unknown>) => {
      // Wire payload from the bridge; the id/success/data shape is asserted below.
      type OpenTabResult = { id: string; success: boolean; data: { tabId: string } };
      const response = new Promise<OpenTabResult>((resolve) => ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString()) as OpenTabResult;
        if (parsed.id === id) resolve(parsed);
      }));
      ws.send(JSON.stringify({ id, method: 'antifan.openTab', params }));
      return response;
    };
    try {
      const activated = await send('open-visible-1', { url: 'https://example.com', activate: true, attachmentId: 'attachment-1' });
      assert.strictEqual(activated.success, true);
      assert.strictEqual(mockHost.lastCreateTab?.activate, true);
      assert.deepStrictEqual(
        mockHost.lastCreateTab?.options,
        { ephemeral: false, plane: 'agent' },
        'a tab the caller asked to activate must exist on the agent plane'
      );

      const inactive = await send('open-hidden-1', { url: 'https://example.com/2', ephemeral: true, attachmentId: 'attachment-1' });
      assert.strictEqual(inactive.success, true);
      assert.strictEqual(mockHost.lastCreateTab?.activate, false);
      assert.deepStrictEqual(
        mockHost.lastCreateTab?.options,
        { ephemeral: true, plane: 'agent' },
        'without activation an agent tab stays an ephemeral background tab'
      );
    } finally {
      ws.close();
      server.dispose();
    }
  });

  it('starts on local port and responds to getStatus and RPC methods with valid token', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0); // ephemeral port
    const port = await server.start();
    assert.ok(port > 0);

    const token = server.getToken();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });

    // Test getStatus
    const statusPromise = new Promise<any>((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.id === 'req-1') resolve(parsed);
      });
    });

    ws.send(JSON.stringify({ id: 'req-1', method: 'getStatus' }));
    const statusResp = await statusPromise;
    assert.strictEqual(statusResp.success, true);
    assert.strictEqual(statusResp.data.active, true);

    // Test toggleSidebar
    const sidebarPromise = new Promise<any>((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.id === 'req-3') resolve(parsed);
      });
    });
    ws.send(JSON.stringify({ id: 'req-3', method: 'toggleSidebar' }));
    const sidebarResp = await sidebarPromise;
    assert.strictEqual(sidebarResp.success, true);

    // Test getTerminalSessions
    const termPromise = new Promise<any>((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.id === 'req-term') resolve(parsed);
      });
    });
    ws.send(JSON.stringify({ id: 'req-term', method: 'antifan.getTerminalSessions' }));
    const termResp = await termPromise;
    assert.strictEqual(termResp.success, true);
    assert.ok(Array.isArray(termResp.data.sessions));

    // Test terminalSendKey (ctrl_c)
    const keyPromise = new Promise<any>((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.id === 'req-key') resolve(parsed);
      });
    });
    ws.send(JSON.stringify({ id: 'req-key', method: 'antifan.terminalSendKey', params: { key: 'ctrl_c' } }));
    const keyResp = await keyPromise;
    assert.strictEqual(keyResp.success, true);
    // No terminal session exists in this test, so no shell took the key: the reply must say so.
    assert.strictEqual(keyResp.data.key, 'ctrl_c');
    assert.strictEqual(keyResp.data.sent, false);
    ws.close();
    server.dispose();
  });

  it('rejects connection when token is missing', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const port = await server.start();

    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const closeCode = await new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
    });

    assert.strictEqual(closeCode, 4001);
    server.dispose();
  });

  it('rejects connection when token is invalid', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const port = await server.start();

    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: 'Bearer wrong-forged-token' },
    });
    const closeCode = await new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
    });

    assert.strictEqual(closeCode, 4001);
    server.dispose();
  });

  it('rejects connection when browser Origin header is present', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const port = await server.start();
    const token = server.getToken();

    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'http://malicious-website.com',
      },
    });

    const closeCode = await new Promise<number>((resolve) => {
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
    });

    assert.strictEqual(closeCode, 4003);
    server.dispose();
  });

  it('refuses a Host header that does not name the loopback listener', async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const statusWithHost = (hostHeader: string) => new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/status', method: 'GET', headers: { Host: hostHeader } }, (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        });
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual(await statusWithHost('evil.example'), 421);
      assert.strictEqual(await statusWithHost(`evil.example:${port}`), 421);
      assert.notStrictEqual(await statusWithHost(`localhost:${port}`), 421);
      assert.notStrictEqual(await statusWithHost(`127.0.0.1:${port}`), 421);
      assert.notStrictEqual(await statusWithHost(`[::1]:${port}`), 421);
    } finally {
      server.dispose();
    }
  });

  it('refuses a request with no Host header, and lets any Host through after LAN opt-in', async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    // HTTP/1.0 is the only request form Node's parser accepts without a Host header.
    const rawStatus = (target: number, request: string) => new Promise<number>((resolve, reject) => {
      const socket = net.connect(target, '127.0.0.1', () => socket.end(request));
      let head = '';
      socket.on('data', (chunk) => { head += chunk.toString('latin1'); });
      socket.on('end', () => resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0)));
      socket.on('error', reject);
    });
    try {
      assert.strictEqual(await rawStatus(port, 'GET /status HTTP/1.0\r\n\r\n'), 421);

      await server.setLanOptIn(true);
      const lanPort = server.getPort();
      assert.notStrictEqual(await rawStatus(lanPort, `GET /status HTTP/1.0\r\nHost: 192.168.1.5:${lanPort}\r\n\r\n`), 421);
      assert.notStrictEqual(await rawStatus(lanPort, 'GET /status HTTP/1.0\r\n\r\n'), 421);
    } finally {
      server.dispose();
    }
  });

  it('pairing challenge is POST-only and refuses a browser origin', async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const call = (method: string, headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/api/pairing/challenge', method, headers }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode || 0, body }));
        });
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual((await call('POST', { Origin: 'http://localhost:3000' })).status, 403);
      const viaGet = await call('GET', {});
      assert.strictEqual(viaGet.status, 404, 'GET is not a route for the challenge');
      assert.ok(!viaGet.body.includes('"code"'), 'a GET never hands out a challenge');
      const viaPost = await call('POST', {});
      assert.strictEqual(viaPost.status, 200, 'a loopback POST without an Origin still claims a challenge');
      const claimed: unknown = JSON.parse(viaPost.body);
      assert.ok(claimed && typeof claimed === 'object' && 'code' in claimed && typeof claimed.code === 'string', viaPost.body);
    } finally {
      server.dispose();
    }
  });

  it('websocket with a foreign Host is closed 4003', { timeout: 8000 }, async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: { Host: 'evil.example', Authorization: `Bearer ${server.getToken()}` },
      });
      const closeCode = await new Promise<number>((resolve) => {
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => {});
      });
      assert.strictEqual(closeCode, 4003);
    } finally {
      server.dispose();
    }
  });

  it('websocket from a LAN-IP origin is refused while LAN opt-in is off', { timeout: 8000 }, async (t) => {
    const lanIp = getLocalLanIps()[0];
    if (!lanIp) {
      t.skip('no LAN address on this host');
      return;
    }
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: { Authorization: `Bearer ${server.getToken()}`, Origin: `http://${lanIp}:${port}` },
      });
      const closeCode = await new Promise<number>((resolve) => {
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => {});
      });
      assert.strictEqual(closeCode, 4003);
    } finally {
      server.dispose();
    }
  });

  it('a malformed percent-escape in the mobile token cookie is answered, not left hanging', { timeout: 10000 }, async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, path: '/status', method: 'GET',
          headers: { Cookie: 'antifan_mobile_token=%E0%A4%A' },
          timeout: 3000,
        }, (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        });
        req.on('timeout', () => { req.destroy(new Error('request hung without an answer')); });
        req.on('error', reject);
        req.end();
      });
      assert.strictEqual(status, 401);
    } finally {
      server.dispose();
    }
  });

  it('bridge token comparison accepts only the exact token', { timeout: 10000 }, async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const token = server.getToken();
      const statusWith = (presented: string) => new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, path: '/status', method: 'GET',
          headers: { Authorization: `Bearer ${presented}` },
          timeout: 3000,
        }, (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        });
        req.on('timeout', () => { req.destroy(new Error('request hung without an answer')); });
        req.on('error', reject);
        req.end();
      });
      const flipped = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
      assert.strictEqual(await statusWith(token), 200);
      assert.strictEqual(await statusWith(flipped), 401);
      assert.strictEqual(await statusWith(token.slice(0, -1)), 401);
      assert.strictEqual(await statusWith(`${token}extra`), 401);
      assert.strictEqual(await statusWith('x'.repeat(4096)), 401);
    } finally {
      server.dispose();
    }
  });

  it('a websocket frame above the payload ceiling closes the socket with 1009', { timeout: 20000 }, async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Authorization: `Bearer ${server.getToken()}` } });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      const closed = new Promise<number>((resolve) => {
        ws.on('close', (code) => resolve(code));
        setTimeout(() => resolve(-1), 8000).unref();
      });
      ws.send(Buffer.alloc(WS_MAX_PAYLOAD_BYTES + 1), { binary: true });
      const code = await closed;
      ws.terminate();
      assert.strictEqual(code, 1009);
    } finally {
      server.dispose();
    }
  });

  it('websocket frames: just above the message limit get an error reply, well above it close with 1009', { timeout: 20000 }, async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    const open = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Authorization: `Bearer ${server.getToken()}` } });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      return ws;
    };
    try {
      const near = await open();
      const reply = new Promise<string>((resolve) => {
        near.on('message', (data) => {
          const text = data.toString();
          if (text.includes('exceeds')) resolve(text);
        });
        near.on('close', () => resolve('closed'));
        setTimeout(() => resolve('timeout'), 8000).unref();
      });
      near.send(Buffer.alloc(WS_MAX_MESSAGE_BYTES + 1024, 0x20));
      assert.match(await reply, /exceeds 5MB limit/);
      near.terminate();

      // 16 MiB: far above any message the handler can process, so the frame is refused unread.
      const far = await open();
      const closed = new Promise<number>((resolve) => {
        far.on('close', (code) => resolve(code));
        setTimeout(() => resolve(-1), 8000).unref();
      });
      far.send(Buffer.alloc(16 * 1024 * 1024), { binary: true });
      const code = await closed;
      far.terminate();
      assert.strictEqual(code, 1009);
    } finally {
      server.dispose();
    }
  });

  it('a multibyte character split across two TCP chunks arrives intact', { timeout: 10000 }, async () => {
    const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0);
    const port = await server.start();
    try {
      const clientId = 'device-\u20ac-1';
      const { code } = server.issuePairingCode({ clientClass: 'mobile', clientId });
      const payload = Buffer.from(JSON.stringify({ code, clientClass: 'mobile', clientId }), 'utf8');
      const euro = payload.indexOf(Buffer.from('\u20ac', 'utf8'));
      assert.ok(euro > 0, 'the payload carries the multibyte character');
      const cut = euro + 1; // between the first and second byte of the character
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, path: '/api/pairing/exchange', method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }, (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode || 0, body: raw }));
        });
        req.on('error', reject);
        req.write(payload.subarray(0, cut));
        // The two halves must reach the server as separate socket reads; that needs a real gap.
        setTimeout(() => {
          req.write(payload.subarray(cut));
          req.end();
        }, 40);
      });
      assert.ok(!result.body.includes('PAIRING_CLIENT_ID_MISMATCH'), `split character must not corrupt the client id: ${result.status} ${result.body}`);
      assert.strictEqual(result.status, 200, result.body);
    } finally {
      server.dispose();
    }
  });

  it('handles antifan.cli.startSession and antifan.cli.renewSession RPC over WebSocket', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const lease = { runtimeId: 'binding-runtime', projectId: 'project-local', workspaceId: 'workspace-local', token: 'lease-token', protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now(), expiresAt: Date.now() + 30_000 };
    let renewedAttachmentId = '';
    const mockControlPlane = {
      createCliSession: () => ({
        run: { id: 'run-test-123456789012' },
        attempt: { id: 'attempt-test-123456789012' },
        launch: {
          attachmentId: 'binding-test-123456789012',
          secret: 'secret-123456',
          projectId: 'project-local',
          workspaceId: 'workspace-local',
          authorityRevision: 'rev-test-123456789012',
          expiresAt: Date.now() + 60_000,
        },
      }),
      renewCliSession: (attachmentId: string, secret: string, options?: { extensionMs?: number; ownerPid?: number }) => {
        renewedAttachmentId = attachmentId;
        if (options?.ownerPid !== process.pid) {
          throw new Error('PROCESS_MISMATCH');
        }
        return { expiresAt: Date.now() + 3600_000 };
      },
      runs: {
        attachments: {
          getRecord: () => ({ runId: 'run-test-123456789012', attemptId: 'attempt-test-123456789012' }),
          verifyAttachmentSecret: () => true,
          // Closing the socket releases the attachment's connection-scoped renewal through this
          // member; a double without it throws asynchronously and fails the whole file.
          revokeForConnection: async () => {},
        },
      },
      endCliSession: () => ({ ok: true }),
    };
    const server = new BridgeServer(mockHost, 0, false, undefined, () => ({ lease, projectId: 'project-local', workspaceId: 'workspace-local' }));
    server.setControlPlane(mockControlPlane as unknown as ControlPlaneRuntime);
    const port = await server.start();
    const token = server.getToken();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });

    // 1. Start CLI session
    const startPromise = new Promise<any>((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.id === 'cli-start-1') resolve(parsed);
      });
    });
    ws.send(JSON.stringify({ id: 'cli-start-1', method: 'antifan.cli.startSession', params: { backendId: 'cli', ownerPid: process.pid } }));
    const startResp = await startPromise;
    assert.strictEqual(startResp.success, true);
    assert.strictEqual(startResp.data.attachmentId, 'binding-test-123456789012');
    assert.strictEqual(startResp.data.authorityRevision, 'rev-test-123456789012');
    // 2. Renew CLI session
    const renewPromise = new Promise<any>((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.id === 'cli-renew-1') resolve(parsed);
      });
    });
    ws.send(JSON.stringify({ id: 'cli-renew-1', method: 'antifan.cli.renewSession', params: { attachmentId: 'binding-test-123456789012', secret: 'secret-123456', ownerPid: process.pid, extensionMs: 3600_000 } }));
    const renewResp = await renewPromise;
    assert.strictEqual(renewResp.success, true);
    assert.strictEqual(renewedAttachmentId, 'binding-test-123456789012');
    assert.ok(renewResp.data.expiresAt > Date.now());

    ws.close();
    server.dispose();
  });

  it('broadcasts terminal data as non-empty JSON frames over a live socket', { timeout: 35000 }, async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${server.getToken()}` },
    });
    const open = new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    await open;

    const dataFrames: TerminalDataFrame[] = [];
    let sawInspect = false;
    const allDelivered = new Promise<void>((resolve) => {
      ws.on('message', (data) => {
        const text = String(data);
        assert.ok(text.length > 0, 'broadcast frames must never be empty strings');
        if (text.includes('"event":"antifan:inspectStateChanged"')) sawInspect = true;
        const frame = parseTerminalDataFrame(text);
        if (frame) dataFrames.push(frame);
        if (dataFrames.length >= 2 && sawInspect) resolve();
      });
    });

    server.broadcastEvent('antifan:inspectStateChanged', { active: true });
    server.broadcastEvent('antifan:terminal:data', { sessionId: 'bench-pty', data: 'line-1\r\n' });
    server.broadcastEvent('antifan:terminal:data', { sessionId: 'bench-pty', data: 'line-2\r\n' });
    await allDelivered;

    const first = dataFrames[0];
    const second = dataFrames[1];
    assert.ok(first && second, 'expected two terminal data frames');
    assert.strictEqual(first.event, 'antifan:terminal:data');
    assert.strictEqual(first.sessionId, 'bench-pty');
    assert.strictEqual(first.data, 'line-1\r\n');
    assert.strictEqual(second.data, 'line-2\r\n');

    ws.close();
    server.dispose();
  });

  it('sheds whole frames for a stalled client and terminates only when no frame can be shed', { timeout: 30000 }, async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    let socket: net.Socket | undefined;
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: unknown) => { warns.push(String(msg)); };
    try {
      const port = await server.start();
      const token = server.getToken();
      const handshakeKey = crypto.randomBytes(16).toString('base64');
      socket = net.connect(port, '127.0.0.1');
      socket.write(
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${handshakeKey}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${token}\r\n\r\n`,
      );
      // Wait for the 101 handshake, then stop draining: the TCP window closes and the server backlog grows.
      await new Promise<void>((resolve, reject) => {
        socket!.once('data', () => resolve());
        socket!.once('error', reject);
      });
      socket.pause();
      socket.on('error', () => {});
      const chunk = 'x'.repeat(512 * 1024);
      for (let i = 0; i < 128; i++) {
        server.broadcastEvent('antifan:terminal:data', { sessionId: 'stall-1', data: chunk });
      }
      // 64 MB of transcript to a client that stopped draining: the queue sheds whole oldest frames once
      // it crosses the hard cap, so the backlog stays bounded without killing a client that can recover.
      assert.ok(
        !warns.some((w) => w.includes('terminated slow client')),
        'whole-frame shedding must bound the queue without terminating the client',
      );

      // Escalation still applies where shedding cannot help: a single frame larger than the cap.
      let terminated = false;
      const stalledClient = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 9 * 1024 * 1024,
        send: () => {},
        terminate: () => { terminated = true; },
      } as unknown as WebSocket;
      const oversizedChunk = 'y'.repeat(33 * 1024 * 1024);
      server.sendEventFrame(stalledClient, 'antifan:terminal:data', { sessionId: 'stall-2', data: oversizedChunk, seq: 1 }, 'stall-2');
      assert.ok(terminated, 'an unsheddable frame must escalate to termination');
      assert.strictEqual(
        server.getCongestionState(stalledClient).droppedFrames,
        0,
        'a terminated client leaves no congestion state behind',
      );
    } finally {
      console.warn = origWarn;
      socket?.destroy();
      server.dispose();
    }
  });

  it('coalesces consecutive terminal data frames for the same session and preserves highest seq', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const sentMessages: Array<string | Buffer> = [];
    const fakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 9 * 1024 * 1024, // Exceeds BRIDGE_SOFT_HIGH_WATER (8 MiB) to force congestion queueing
      send: (msg: string | Buffer) => { sentMessages.push(msg); },
    };
    const wsHandle = fakeWs as unknown as WebSocket;

    const serverAny = server as unknown as {
      sendEventFrame: (ws: WebSocket, event: string, data: unknown, terminalSessionId?: string) => void;
      getCongestionState: (ws: WebSocket) => { queue: Array<{ data?: string; seq?: number; bytes: number }>; queuedBytes: number };
      flushCongestedClient: (ws: WebSocket) => void;
    };

    serverAny.sendEventFrame(wsHandle, 'antifan:terminal:data', { sessionId: 'coalesce-pty', data: 'chunk-1;', seq: 101 }, 'coalesce-pty');
    serverAny.sendEventFrame(wsHandle, 'antifan:terminal:data', { sessionId: 'coalesce-pty', data: 'chunk-2;', seq: 102 }, 'coalesce-pty');
    serverAny.sendEventFrame(wsHandle, 'antifan:terminal:data', { sessionId: 'coalesce-pty', data: 'chunk-3;', seq: 103 }, 'coalesce-pty');

    const state = serverAny.getCongestionState(wsHandle);
    assert.strictEqual(state.queue.length, 1, 'consecutive frames for the same session must coalesce into exactly 1 queue entry');
    assert.strictEqual(state.queue[0]?.data, 'chunk-1;chunk-2;chunk-3;');
    assert.strictEqual(state.queue[0]?.seq, 103, 'coalesced frame must carry the latest seq');

    const expectedPayload = JSON.stringify({
      event: 'antifan:terminal:data',
      data: {
        sessionId: 'coalesce-pty',
        data: 'chunk-1;chunk-2;chunk-3;',
        seq: 103,
      },
    });
    const expectedBytes = Buffer.byteLength(expectedPayload, 'utf8');
    assert.strictEqual(state.queue[0]?.bytes, expectedBytes, 'frame bytes must match exact merged JSON payload');
    assert.strictEqual(state.queuedBytes, expectedBytes, 'queuedBytes must match exact merged byte size without envelope accumulation');

    // Simulate socket drain
    fakeWs.bufferedAmount = 0;
    serverAny.flushCongestedClient(wsHandle);

    assert.strictEqual(state.queue.length, 0, 'queue must be empty after flush');
    assert.strictEqual(state.queuedBytes, 0, 'queuedBytes must be 0 after flush');
    assert.strictEqual(sentMessages.length, 1, 'exactly 1 coalesced frame must be sent over the wire');
    const wireFrame = sentMessages[0];
    assert.ok(Buffer.isBuffer(wireFrame), 'the drain must write the pre-built frame Buffer, not a re-serialized string');
    assert.strictEqual(wireFrame.byteLength, expectedBytes);
    assert.strictEqual(wireFrame.toString('utf8'), expectedPayload);

    server.dispose();
  });

  it('enforces SEC-01: forbids attachment tokens from accessing administrative mobile HTML', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const registry = new AttachmentRegistry();
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runtimeId = makeControlPlaneId('binding');
    const lease = { runtimeId, projectId, workspaceId, token: 'tok-1', protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now(), expiresAt: Date.now() + 30_000 };
    const { launch } = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'omp',
      lease,
      leaseToken: lease.token,
      grant: 'write',
      tabId: 'tab-1',
    });
    const server = new BridgeServer(mockHost, 0, false, undefined, undefined, registry);
    const port = await server.start();

    // 1. Request with attachment secret should return 403 Forbidden
    const forbiddenRes = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/mobile`, {
        headers: { 'x-antifan-attachment-secret': launch.secret },
      }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: data }));
      });
      req.on('error', reject);
    });
    assert.strictEqual(forbiddenRes.statusCode, 403, 'Attachment token must receive 403 Forbidden on mobile admin route');
    assert.ok(!forbiddenRes.body.includes(server.getToken()), 'Forbidden response must not leak master bridge token');

    // 2. Request with unauthenticated token should reach the pairing modal (200) but never leak the master token
    const unauthorizedRes = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/mobile`, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: data }));
      });
      req.on('error', reject);
    });
    assert.strictEqual(unauthorizedRes.statusCode, 200, 'Unauthenticated request must reach the pairing modal');
    assert.ok(unauthorizedRes.body.includes('pairingCodeInput'), 'Pairing modal must be present for unauthenticated client');
    assert.ok(!unauthorizedRes.body.includes(server.getToken()), 'Pairing modal must not embed the master bridge token');

    // 3. Request with master bridge token should return 200 OK
    const successRes = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/mobile`, {
        headers: { Authorization: `Bearer ${server.getToken()}` },
      }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: data }));
      });
      req.on('error', reject);
    });
    assert.strictEqual(successRes.statusCode, 200, 'Master token must receive 200 OK');
    assert.ok(!successRes.body.includes(server.getToken()), 'Authorized mobile HTML must not embed the master bridge token');

    server.dispose();
  });

  it('enforces SEC-02: rejects attacker domains from CORS origin reflection', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const port = await server.start();

    // 1. Malicious origin http://localhost.evil.com on preflight
    const maliciousOptions = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/status`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost.evil.com' },
      }, (res) => {
        resolve({ statusCode: res.statusCode || 0, headers: res.headers });
      });
      req.on('error', reject);
      req.end();
    });
    assert.strictEqual(maliciousOptions.headers['access-control-allow-origin'], undefined, 'Malicious origin must not be reflected in preflight');

    // 2. Legitimate localhost origin on preflight
    const legitimateOptions = await new Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/status`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:3000' },
      }, (res) => {
        resolve({ statusCode: res.statusCode || 0, headers: res.headers });
      });
      req.on('error', reject);
      req.end();
    });
    assert.strictEqual(legitimateOptions.headers['access-control-allow-origin'], 'http://localhost:3000', 'Legitimate localhost origin must be reflected');

    server.dispose();
  });

  it('enforces soft-reload RPC security: dev-only, rejects attachment sockets, handles unknown scripts, and clears overrides', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;

    // 1. Production rejection: when isDev is false, reloadScripts must fail with FORBIDDEN
    const prodServer = new BridgeServer(mockHost, 0, false);
    let prodWs: WebSocket | null = null;
    try {
      const prodPort = await prodServer.start();
      prodWs = new WebSocket(`ws://127.0.0.1:${prodPort}`, {
      headers: { Authorization: `Bearer ${prodServer.getToken()}` },
    });
      await new Promise((res) => prodWs!.on('open', res));

      const prodResp = await new Promise<{ success: boolean; error?: string }>((resolve) => {
        prodWs!.on('message', (raw) => resolve(JSON.parse(raw.toString())));
        prodWs!.send(JSON.stringify({ id: 'req-prod', method: 'antifan.system.reloadScripts', params: {} }));
      });
      assert.strictEqual(prodResp.success, false);
      assert.match(prodResp.error || '', /FORBIDDEN/i);
    } finally {
      try { prodWs?.close(); } catch {}
      try { prodServer.dispose(); } catch {}
    }

    // 2. Dev server: test attachment rejection, unknown script ID, and successful cache invalidation
    const registry = new AttachmentRegistry();
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runtimeId = makeControlPlaneId('binding');
    const lease = { runtimeId, projectId, workspaceId, token: 'tok-reload-test', protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now(), expiresAt: Date.now() + 30_000 };
    const { launch } = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'omp',
      lease,
      leaseToken: lease.token,
      grant: 'write',
      tabId: 'tab-1',
    });
    const devServer = new BridgeServer(mockHost, 0, true, undefined, undefined, registry);
    let wsAttachment: WebSocket | null = null;
    let wsMaster: WebSocket | null = null;
    try {
      const devPort = await devServer.start();

      // 2a. Attachment-authenticated socket rejection
      wsAttachment = new WebSocket(`ws://127.0.0.1:${devPort}`, {
      headers: { 'x-antifan-attachment-secret': launch.secret },
    });
      await new Promise((res) => wsAttachment!.on('open', res));

      const attachResp = await new Promise<{ success: boolean; error?: string }>((resolve) => {
        wsAttachment!.on('message', (raw) => resolve(JSON.parse(raw.toString())));
        wsAttachment!.send(JSON.stringify({ id: 'req-attach', method: 'antifan.system.reloadScripts', params: {} }));
      });
      assert.strictEqual(attachResp.success, false);
      assert.match(attachResp.error || '', /Forbidden/i);

      // 2b. Master-authenticated socket: unknown script ID cleanly succeeds/no-ops
      wsMaster = new WebSocket(`ws://127.0.0.1:${devPort}`, {
      headers: { Authorization: `Bearer ${devServer.getToken()}` },
    });
      await new Promise((res) => wsMaster!.on('open', res));

      const unknownResp = await new Promise<{ success: boolean; data?: { reloaded: boolean; scriptCount: number } }>((resolve) => {
        wsMaster!.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.id === 'req-unknown') resolve(msg);
        });
        wsMaster!.send(JSON.stringify({
          id: 'req-unknown',
          method: 'antifan.system.reloadScripts',
          params: { scriptId: 'non.existent.script.id' },
        }));
      });
      assert.strictEqual(unknownResp.success, true);
      assert.strictEqual(unknownResp.data?.reloaded, true);

      // 2c. Master-authenticated socket: full reload clears overrides and returns list
      const fullResp = await new Promise<{ success: boolean; data?: { reloaded: boolean; scriptCount: number; scripts: Array<{ id: string } | string> } }>((resolve) => {
        wsMaster!.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.id === 'req-full') resolve(msg);
        });
        wsMaster!.send(JSON.stringify({
          id: 'req-full',
          method: 'antifan.system.reloadScripts',
          params: {},
        }));
      });
      assert.strictEqual(fullResp.success, true);
      assert.strictEqual(fullResp.data?.reloaded, true);
      assert.ok(typeof fullResp.data?.scriptCount === 'number' && fullResp.data.scriptCount > 0);
      assert.ok(Array.isArray(fullResp.data?.scripts));
      assert.ok(fullResp.data?.scripts.some((s) => (typeof s === 'string' ? s === 'media.freeze' : s.id === 'media.freeze')));
    } finally {
      try { wsAttachment?.close(); } catch {}
      try { wsMaster?.close(); } catch {}
      try { devServer.dispose(); } catch {}
    }
  });

  it('enforces UI reload RPC security: dev-only, rejects attachment sockets, and reloads UI surfaces on master token', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;

    // 1. Production rejection: when isDev is false, reloadUi must fail with FORBIDDEN
    const prodServer = new BridgeServer(mockHost, 0, false);
    let prodWs: WebSocket | null = null;
    try {
      const prodPort = await prodServer.start();
      prodWs = new WebSocket(`ws://127.0.0.1:${prodPort}`, {
      headers: { Authorization: `Bearer ${prodServer.getToken()}` },
    });
      await new Promise((res) => prodWs!.on('open', res));

      const prodResp = await new Promise<{ success: boolean; error?: string }>((resolve) => {
        prodWs!.on('message', (raw) => resolve(JSON.parse(raw.toString())));
        prodWs!.send(JSON.stringify({ id: 'req-ui-prod', method: 'antifan.system.reloadUi', params: {} }));
      });
      assert.strictEqual(prodResp.success, false);
      assert.match(prodResp.error || '', /FORBIDDEN/i);
    } finally {
      try { prodWs?.close(); } catch {}
      try { prodServer.dispose(); } catch {}
    }

    // 2. Dev server: attachment sockets must be rejected; master token reloads UI surfaces
    const registry = new AttachmentRegistry();
    const runId = makeControlPlaneId('run');
    const attemptId = makeControlPlaneId('attempt');
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const runtimeId = makeControlPlaneId('binding');
    const lease = { runtimeId, projectId, workspaceId, token: 'tok-reload-ui', protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now(), expiresAt: Date.now() + 30_000 };
    const { launch } = await registry.issueAttachment(runId, attemptId, projectId, workspaceId, {
      backendId: 'omp',
      lease,
      leaseToken: lease.token,
      grant: 'write',
      tabId: 'tab-1',
    });
    const devServer = new BridgeServer(mockHost, 0, true, undefined, undefined, registry);
    let wsAttachment: WebSocket | null = null;
    let wsMaster: WebSocket | null = null;
    try {
      const devPort = await devServer.start();

      // 2a. Attachment-authenticated socket rejection
      wsAttachment = new WebSocket(`ws://127.0.0.1:${devPort}`, {
      headers: { 'x-antifan-attachment-secret': launch.secret },
    });
      await new Promise((res) => wsAttachment!.on('open', res));

      const attachResp = await new Promise<{ success: boolean; error?: string }>((resolve) => {
        wsAttachment!.on('message', (raw) => resolve(JSON.parse(raw.toString())));
        wsAttachment!.send(JSON.stringify({ id: 'req-ui-attach', method: 'antifan.system.reloadUi', params: {} }));
      });
      assert.strictEqual(attachResp.success, false);
      assert.match(attachResp.error || '', /Forbidden/i);
      assert.strictEqual((mockHost as unknown as MockTabHost).reloadWindowCalls, 0, 'Attachment socket must never trigger a UI reload');

      // 2b. Master-authenticated socket: reloadUi succeeds and invokes reloadWindow
      wsMaster = new WebSocket(`ws://127.0.0.1:${devPort}`, {
      headers: { Authorization: `Bearer ${devServer.getToken()}` },
    });
      await new Promise((res) => wsMaster!.on('open', res));

      const reloadResp = await new Promise<{ success: boolean; data?: { reloaded: boolean; surfaces: string[] } }>((resolve) => {
        wsMaster!.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.id === 'req-ui-master') resolve(msg);
        });
        wsMaster!.send(JSON.stringify({ id: 'req-ui-master', method: 'antifan.system.reloadUi', params: {} }));
      });
      assert.strictEqual(reloadResp.success, true);
      assert.strictEqual(reloadResp.data?.reloaded, true);
      assert.ok(Array.isArray(reloadResp.data?.surfaces));
      assert.ok(reloadResp.data!.surfaces.includes('terminal-windows'));
      assert.strictEqual((mockHost as unknown as MockTabHost).reloadWindowCalls, 1, 'Master token must trigger exactly one reloadWindow invocation');
    } finally {
      try { wsAttachment?.close(); } catch {}
      try { wsMaster?.close(); } catch {}
      try { devServer.dispose(); } catch {}
    }
  });
});

describe('Phase 4: Grant Revocation, Rotation Invalidation & LAN Binding', () => {
  it('revokeMobileGrant marks a grant revoked and getMobileGrant rejects it', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const port = await server.start();

    const grantToken = `mob-${crypto.randomBytes(16).toString('hex')}`;
    const record: MobileSessionGrant = {
      grantToken,
      sessionId: 'session-revoke-1',
      clientClass: 'mobile',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 8 * 3600_000,
      revoked: false,
      allowedScopes: ['terminal.sync'],
    };
    (server as unknown as { mobileGrants: Map<string, MobileSessionGrant> }).mobileGrants.set(grantToken, record);

    assert.ok(server.getMobileGrant(grantToken), 'grant must be valid before revocation');
    assert.strictEqual(server.revokeMobileGrant(grantToken), true, 'revoke must acknowledge an existing grant token');
    assert.strictEqual(server.getMobileGrant(grantToken), null, 'revoked grant must be rejected');
    assert.strictEqual(server.revokeMobileGrant('nonexistent-token'), false, 'revoke of unknown token returns false');
    server.dispose();
    void port;
  });

  it('rotateToken invalidates previously issued mobile grants', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    await server.start();

    const grantToken = `mob-${crypto.randomBytes(16).toString('hex')}`;
    const record: MobileSessionGrant = {
      grantToken,
      sessionId: 'session-rotate-mob',
      clientClass: 'mobile',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 8 * 3600_000,
      revoked: false,
      allowedScopes: ['terminal.sync'],
    };
    (server as unknown as { mobileGrants: Map<string, MobileSessionGrant> }).mobileGrants.set(grantToken, record);
    assert.ok(server.getMobileGrant(grantToken), 'precondition: grant valid');

    await server.rotateToken();
    assert.strictEqual(server.getMobileGrant(grantToken), null, 'rotation must revoke all derived mobile grants');
    server.dispose();
  });

  it('rotateToken invalidates issued extension grants', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    await server.start();

    const grant = server.issueExtensionGrant('partition-cookies', ['example.com']);
    assert.ok(server.getExtensionGrant(grant.grantToken), 'precondition: extension grant valid');
    assert.strictEqual(server.revokeExtensionGrant(grant.grantToken), true, 'explicit revocation acknowledges token');
    assert.strictEqual(server.getExtensionGrant(grant.grantToken), null, 'revoked extension grant rejected');

    const grant2 = server.issueExtensionGrant('partition-cookies-2', ['example.com']);
    assert.ok(server.getExtensionGrant(grant2.grantToken), 'precondition: second grant valid');
    await server.rotateToken();
    assert.strictEqual(server.getExtensionGrant(grant2.grantToken), null, 'rotation must revoke extension grants');
    server.dispose();
  });

  it('honors an injected master token only in benchmark mode', () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const injected = 'benchmark-injected-master-token-0001';
    const previousBenchmark = process.env.ANTIFAN_BENCHMARK;
    const previousToken = process.env.ANTIFAN_BRIDGE_TOKEN;
    try {
      process.env.ANTIFAN_BENCHMARK = '1';
      process.env.ANTIFAN_BRIDGE_TOKEN = injected;
      const benchmarkServer = new BridgeServer(mockHost, 0, false);
      assert.strictEqual(benchmarkServer.getToken(), injected, 'a harness-owned benchmark instance must serve the injected token');
      benchmarkServer.dispose();

      delete process.env.ANTIFAN_BENCHMARK;
      const productionServer = new BridgeServer(mockHost, 0, false);
      assert.notStrictEqual(productionServer.getToken(), injected, 'a production instance must never accept an injected token');
      productionServer.dispose();
    } finally {
      if (previousBenchmark === undefined) delete process.env.ANTIFAN_BENCHMARK;
      else process.env.ANTIFAN_BENCHMARK = previousBenchmark;
      if (previousToken === undefined) delete process.env.ANTIFAN_BRIDGE_TOKEN;
      else process.env.ANTIFAN_BRIDGE_TOKEN = previousToken;
    }
  });

  it('LAN access is forbidden by default and permitted after opt-in rebind', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0);
    const port = await server.start();

    // Default: loopback-only bind host (no LAN exposure).
    assert.strictEqual(server.isLanOptIn(), false, 'LAN opt-in must default to false');

    await server.setLanOptIn(true);
    assert.strictEqual(server.isLanOptIn(), true, 'opt-in must be readable');
    server.dispose();
  });

  it('answers an empty screenshot capture with a non-2xx TARGET_STALE failure instead of a 0-byte 200', async () => {
    const mockHost = new MockTabHost();
    const server = new BridgeServer(mockHost as unknown as NativeTabHost, 0, false);
    const port = await server.start();
    const authHeaders = { Authorization: `Bearer ${server.getToken()}` };
    try {
      const pngBytes = Buffer.from('antifan-screenshot-bytes', 'utf8');
      mockHost.captureScreenshot = async () => pngBytes.toString('base64');
      const okRes = await fetch(`http://127.0.0.1:${port}/api/screenshot`, { headers: authHeaders });
      assert.strictEqual(okRes.status, 200, 'a non-empty capture must still succeed');
      assert.strictEqual(okRes.headers.get('content-type'), 'image/png');
      assert.deepStrictEqual(
        Buffer.from(await okRes.arrayBuffer()),
        pngBytes,
        'the captured image must pass through byte-for-byte'
      );

      mockHost.captureScreenshot = async () => '';
      const emptyRes = await fetch(`http://127.0.0.1:${port}/api/screenshot`, { headers: authHeaders });
      assert.ok(emptyRes.status >= 400, 'a 0-byte capture must not be reported as a successful capture');
      assert.strictEqual(emptyRes.status, 503);
      const payload = (await emptyRes.json()) as { error?: string; message?: string };
      assert.strictEqual(payload.error, 'TARGET_STALE');
      assert.ok(payload.message && payload.message.length > 0, 'the failure must carry a human-readable message');
    } finally {
      server.dispose();
    }
  });

  it('reports an empty screenshot capture over RPC as a typed TARGET_STALE failure', async () => {
    const mockHost = new MockTabHost();
    const server = new BridgeServer(mockHost as unknown as NativeTabHost, 0, false);
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${server.getToken()}` },
    });
    type ScreenshotReply = {
      id?: string;
      success?: boolean;
      data?: { imageBase64?: string; code?: string; message?: string };
      error?: string;
    };
    try {
      await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
      const pending = new Map<string, (reply: ScreenshotReply) => void>();
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString()) as ScreenshotReply;
        if (typeof parsed.id !== 'string') return;
        const resolvePending = pending.get(parsed.id);
        if (!resolvePending) return;
        pending.delete(parsed.id);
        resolvePending(parsed);
      });
      const call = (id: string) => new Promise<ScreenshotReply>((resolve) => {
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method: 'antifan.captureScreenshot' }));
      });

      const pngBase64 = Buffer.from('antifan-rpc-screenshot', 'utf8').toString('base64');
      mockHost.captureScreenshot = async () => pngBase64;
      const okReply = await call('shot-ok');
      assert.strictEqual(okReply.success, true, 'a non-empty capture must still succeed');
      assert.strictEqual(okReply.data?.imageBase64, pngBase64, 'the captured image must pass through unchanged');

      mockHost.captureScreenshot = async () => '';
      const emptyReply = await call('shot-empty');
      assert.strictEqual(emptyReply.success, false, 'a 0-byte capture must not be reported as a successful capture');
      assert.strictEqual(emptyReply.data?.code, 'TARGET_STALE');
      assert.ok(emptyReply.error?.startsWith('TARGET_STALE:'), `expected a TARGET_STALE error, got ${String(emptyReply.error)}`);
    } finally {
      ws.close();
      server.dispose();
    }
  });
});

describe('Bridge discovery & pairing queue isolation from the live data root', () => {
  const withIsolatedRoots = async (
    fn: (dirs: { configDir: string; dataRoot: string }) => Promise<void> | void
  ): Promise<void> => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-config-'));
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-root-'));
    const prevConfig = process.env.ANTIFAN_CONFIG_DIR;
    const prevRoot = process.env.ANTIFAN_DATA_ROOT;
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    process.env.ANTIFAN_DATA_ROOT = dataRoot;
    StorageLocations.resetCache();
    try {
      await fn({ configDir, dataRoot });
    } finally {
      if (prevConfig === undefined) delete process.env.ANTIFAN_CONFIG_DIR;
      else process.env.ANTIFAN_CONFIG_DIR = prevConfig;
      if (prevRoot === undefined) delete process.env.ANTIFAN_DATA_ROOT;
      else process.env.ANTIFAN_DATA_ROOT = prevRoot;
      StorageLocations.resetCache();
      try { fs.rmSync(configDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch {}
    }
  };

  it('recovers a dead anchor only with measured unchanged terminal scope', async () => {
    await withIsolatedRoots(async ({ dataRoot }) => {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const runtime = new ControlPlaneRuntime({
        projectId, workspaceId, dataRoot,
        resolveTerminalProjectScope: id => id === 'terminal-live' ? { projectId, workspaceId } : undefined,
      });
      await runtime.initialize();
      const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0, true,
        undefined, () => ({ lease: runtime.getLease(), projectId, workspaceId }), runtime.runs.attachments, '127.0.0.1', runtime);
      try {
        const port = await server.start();
        const challenge = await server.claimPairingChallenge('mcp');
        const response = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: challenge?.code, clientClass: 'mcp', tabId: 'tab-before-restart',
            terminalSessionId: 'terminal-live', projectId, workspaceId, requestedGrant: 'read' }),
        });
        const body = await response.json() as { success?: boolean; recoveredStaleAnchor?: boolean; attachmentId: string; projectId: string; workspaceId: string };
        assert.strictEqual(response.status, 200);
        assert.strictEqual(body.recoveredStaleAnchor, true);
        assert.strictEqual(body.projectId, projectId);
        assert.strictEqual(body.workspaceId, workspaceId);
        assert.strictEqual(runtime.runs.attachments.getAttachment(body.attachmentId)?.tabId, undefined);
      } finally {
        server.dispose();
      }
    });
  });
  it('stamps the pairing terminal as the attachment origin only when that terminal measures in the minted project', async () => {
    await withIsolatedRoots(async ({ dataRoot }) => {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const runtime = new ControlPlaneRuntime({
        projectId, workspaceId, dataRoot,
        resolveTerminalProjectScope: id => id === 'terminal-live' ? { projectId, workspaceId } : undefined,
      });
      await runtime.initialize();
      const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0, true,
        undefined, () => ({ lease: runtime.getLease(), projectId, workspaceId }), runtime.runs.attachments, '127.0.0.1', runtime);
      const pair = async (terminalSessionId: string) => {
        const challenge = await server.claimPairingChallenge('mcp');
        const response = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: challenge?.code, clientClass: 'mcp', terminalSessionId, requestedGrant: 'read' }),
        });
        assert.strictEqual(response.status, 200);
        const body = await response.json() as { attachmentId: string };
        return runtime.runs.attachments.getRecord(body.attachmentId);
      };
      let port = 0;
      try {
        port = await server.start();
        assert.strictEqual((await pair('terminal-live'))?.originTerminalSessionId, 'terminal-live');
        // A terminal no project claims names nothing a later scope check could re-measure.
        assert.strictEqual((await pair('terminal-unknown'))?.originTerminalSessionId, undefined);
      } finally {
        server.dispose();
      }
    });
  });
  it('ephemeral instances serve pairing without publishing discovery or touching the shared queue', async () => {
    await withIsolatedRoots(async ({ configDir, dataRoot }) => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, 0, true);
      try {
        await server.start();
        assert.strictEqual(
          fs.existsSync(path.join(configDir, 'bridge-dev.json')),
          false,
          'an ephemeral-port instance must not publish discovery metadata into the shared config dir'
        );
        const sharedQueue = path.join(dataRoot, 'runtime', 'pairing-queue');
        assert.deepStrictEqual(
          fs.existsSync(sharedQueue) ? fs.readdirSync(sharedQueue) : [],
          [],
          'an ephemeral-port instance must not populate the shared pairing queue'
        );
        const challenge = await server.claimPairingChallenge('mcp');
        assert.ok(challenge?.code, 'ephemeral instances must still serve pairing challenges from their private queue');
      } finally {
        server.dispose();
      }
    });
  });

  it('refills a depleted pairing queue synchronously for the observing caller', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, 0, true);
      try {
        const port = await server.start();
        const queueDir = (server as unknown as { pairingQueueDir: string }).pairingQueueDir;
        for (const file of fs.readdirSync(queueDir)) {
          fs.unlinkSync(path.join(queueDir, file));
        }
        assert.deepStrictEqual(fs.readdirSync(queueDir), [], 'precondition: queue is empty');

        const response = await fetch(`http://127.0.0.1:${port}/api/pairing/challenge`, { method: 'POST' });
        assert.strictEqual(response.status, 200, 'the caller that observed the empty queue must still receive a challenge');
        const payload = (await response.json()) as { success?: boolean; code?: string };
        assert.strictEqual(payload.success, true);
        assert.ok(payload.code, 'refilled queue must yield a pairing code');
      } finally {
        server.dispose();
      }
    });
  });

  it('replenish keeps one live challenge, purges expired and corrupt files, and tops up to 16', async () => {
    await withIsolatedRoots(async () => {
      const server = new BridgeServer(new MockTabHost() as unknown as NativeTabHost, 0, true);
      try {
        await server.start();
        const queueDir = (server as unknown as { pairingQueueDir: string }).pairingQueueDir;
        for (const file of fs.readdirSync(queueDir)) fs.unlinkSync(path.join(queueDir, file));
        const seed = (name: string, content: string) => fs.writeFileSync(path.join(queueDir, name), content);
        seed('challenge-live.json', JSON.stringify({ challengeId: 'live', code: 'live-code', expiresAt: Date.now() + 600_000 }));
        seed('challenge-expired.json', JSON.stringify({ challengeId: 'expired', code: 'old-code', expiresAt: Date.now() - 1000 }));
        seed('challenge-corrupt.json', 'not-json');
        seed('challenge-incomplete.json', JSON.stringify({ challengeId: 'incomplete' }));

        await (server as unknown as { replenishPairingQueue(): Promise<void> }).replenishPairingQueue();

        const files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.json'));
        assert.strictEqual(files.length, 16, 'the queue is topped up to exactly 16 live files');
        assert.ok(files.includes('challenge-live.json'), 'the live challenge survives');
        for (const gone of ['challenge-expired.json', 'challenge-corrupt.json', 'challenge-incomplete.json']) {
          assert.ok(!files.includes(gone), `${gone} must be purged`);
        }
        for (const file of files) {
          const parsed = JSON.parse(fs.readFileSync(path.join(queueDir, file), 'utf8')) as { code?: string; expiresAt?: number };
          assert.ok(parsed.code && parsed.expiresAt && parsed.expiresAt > Date.now(), `${file} must hold a live challenge`);
        }
      } finally {
        server.dispose();
      }
    });
  });

  it('honors a challenge file that outlived the instance that minted it', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const registry = new AttachmentRegistry();
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      const lease = {
        runtimeId: makeControlPlaneId('runtime'),
        projectId,
        workspaceId,
        token: 'lease-token',
        protocolVersion: 1,
        hostEpoch: 1,
        ownerPid: process.pid,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      };
      const server = new BridgeServer(mockHost, 0, true, undefined, () => ({ lease, projectId, workspaceId }), registry);
      try {
        const port = await server.start();
        const queueDir = (server as unknown as { pairingQueueDir: string }).pairingQueueDir;
        for (const file of fs.readdirSync(queueDir)) {
          fs.unlinkSync(path.join(queueDir, file));
        }
        // Simulate the queue file a previous, now-dead instance left behind: the file
        // is valid and unexpired, but its code is absent from this instance's store.
        const orphanCode = crypto.randomBytes(16).toString('hex');
        const challengeId = 'challenge-orphaned-instance';
        fs.writeFileSync(
          path.join(queueDir, `${challengeId}.json`),
          JSON.stringify({
            challengeId,
            code: orphanCode,
            clientClass: 'mcp',
            expiresAt: Date.now() + 600_000,
            port,
            host: '127.0.0.1',
          })
        );

        const claim = await fetch(`http://127.0.0.1:${port}/api/pairing/challenge`, { method: 'POST' });
        const claimBody = (await claim.json()) as { code?: string };
        assert.strictEqual(claimBody.code, orphanCode, 'the orphaned file code must be handed out');

        const exchange = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: orphanCode, clientClass: 'mcp' }),
        });
        const exchangeBodyText = await exchange.text();
        assert.strictEqual(exchange.status, 200, `an orphaned but unexpired code must still exchange: ${exchangeBodyText}`);
        const exchangeBody = JSON.parse(exchangeBodyText) as { success?: boolean; attachmentId?: string };
        assert.strictEqual(exchangeBody.success, true);
        assert.ok(exchangeBody.attachmentId, 'exchange must mint an attachment for the adopted code');
      } finally {
        server.dispose();
      }
    });
  });

  it('dispose removes only discovery metadata owned by the current process', async () => {
    await withIsolatedRoots(async ({ configDir }) => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const discoveryPath = path.join(configDir, 'bridge.json');
      fs.writeFileSync(
        discoveryPath,
        JSON.stringify({ port: 20129, pid: process.pid + 1, host: '127.0.0.1' }),
        'utf8'
      );
      new BridgeServer(mockHost, 20129, false).dispose();
      assert.strictEqual(
        fs.existsSync(discoveryPath),
        true,
        'must not delete discovery metadata written by another process'
      );

      fs.writeFileSync(
        discoveryPath,
        JSON.stringify({ port: 20129, pid: process.pid, host: '127.0.0.1' }),
        'utf8'
      );
      new BridgeServer(mockHost, 20129, false).dispose();
      assert.strictEqual(
        fs.existsSync(discoveryPath),
        false,
        'must delete its own discovery metadata'
      );
    });
  });

  it('never overwrites a legacy home mirror held by another live instance', async () => {
    const readMirrorPid = (file: string): unknown => {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && 'pid' in parsed ? parsed.pid : undefined;
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-home-'));
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    const mirrorPath = path.join(home, '.gemini', 'antifan_bridge_dev.json');
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await withIsolatedRoots(async () => {
        const mockHost = new MockTabHost() as unknown as NativeTabHost;
        fs.writeFileSync(mirrorPath, JSON.stringify({ port: 20129, pid: holder.pid, host: '127.0.0.1' }), 'utf8');

        // Port 20190 is never bound: start() is not called, so this is inert
        // discovery metadata, and a non-zero port keeps discovery publishing on.
        const server = new BridgeServer(mockHost, 20190, true);
        await server.rotateToken();
        assert.strictEqual(readMirrorPid(mirrorPath), holder.pid, 'a mirror held by a live instance keeps its entry');

        holder.kill();
        await new Promise<void>((resolve) => holder.once('exit', () => resolve()));

        await server.rotateToken();
        assert.strictEqual(readMirrorPid(mirrorPath), process.pid, 'a mirror whose holder is dead is replaced');
        server.dispose();
      });
    } finally {
      try { holder.kill(); } catch {}
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
      try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    }
  });
});

describe('Bridge failure ledger, derived health, and record publish', () => {
  const withIsolatedRoots = async (
    fn: (dirs: { configDir: string; dataRoot: string }) => Promise<void> | void
  ): Promise<void> => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-config-'));
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-root-'));
    const prevConfig = process.env.ANTIFAN_CONFIG_DIR;
    const prevRoot = process.env.ANTIFAN_DATA_ROOT;
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    process.env.ANTIFAN_DATA_ROOT = dataRoot;
    StorageLocations.resetCache();
    try {
      await fn({ configDir, dataRoot });
    } finally {
      if (prevConfig === undefined) delete process.env.ANTIFAN_CONFIG_DIR;
      else process.env.ANTIFAN_CONFIG_DIR = prevConfig;
      if (prevRoot === undefined) delete process.env.ANTIFAN_DATA_ROOT;
      else process.env.ANTIFAN_DATA_ROOT = prevRoot;
      StorageLocations.resetCache();
      try { fs.rmSync(configDir, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch {}
    }
  };

  interface TestBridgeSurface {
    lastFailure: { code: string; message: string; at: number } | null;
    listening: boolean;
    healthTimer: NodeJS.Timeout | null;
    startedAt: number;
    clients: Set<WebSocket>;
    pairingStore: Map<string, { revoked: boolean; consumed: boolean; expiresAt: number; failedAttempts: number; attemptBudget: number; clientClass: string; clientId?: string; requestedGrantCeiling?: string }>;
    replenishPairingQueue: () => Promise<void>;
    persistBridgeInfo: () => Promise<void>;
    unlinkDiscoveryIfOwned: (filePath: string) => void;
  }

  const surface = (server: BridgeServer): TestBridgeSurface => server as unknown as TestBridgeSurface;

  const bindEphemeralPort = async (server: net.Server): Promise<number> => {
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : 0);
    });
    return promise;
  };

  // Windows hands out ports still cooling in TIME_WAIT, so an ephemeral bind
  // can land on an unusable socket — retry a few times before giving up.
  const bindWithRetries = async (attempts = 5): Promise<{ server: net.Server; port: number }> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const server = net.createServer();
      try {
        const port = await bindEphemeralPort(server);
        return { server, port };
      } catch (err) {
        lastError = err;
        try { server.close(); } catch {}
      }
    }
    throw lastError instanceof Error ? lastError : new Error('ephemeral port bind failed');
  };

  const freePort = async (): Promise<number> => {
    const { server, port } = await bindWithRetries();
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
    return port;
  };

  const readRecord = (file: string): Record<string, unknown> | null => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const waitFor = async (check: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    }
    assert.fail(`timed out waiting for ${label}`);
  };

  const openRefusedSocket = async (port: number, options: { query?: string; headers?: Record<string, string>; origin?: string }): Promise<{ code: number; reason: string }> => {
    const { promise, resolve, reject } = Promise.withResolvers<{ code: number; reason: string }>();
    const ws = new WebSocket(`ws://127.0.0.1:${port}${options.query ?? ''}`, {
      headers: options.headers,
      origin: options.origin,
    });
    ws.on('unexpected-response', (_req, res) => {
      resolve({ code: res.statusCode ?? 0, reason: String(res.statusMessage ?? '') });
    });
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    ws.on('error', () => {});
    setTimeout(() => reject(new Error('socket neither refused nor closed')), 5000);
    return promise;
  };

  const exchangePairing = async (port: number, body: Record<string, unknown>): Promise<{ status: number }> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    await res.text();
    return { status: res.status };

  };

  it('derives listening/degraded/down and backdates across the recency boundary', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, 0, true);
      try {
        assert.strictEqual(server.getStatus().health, 'down', 'unbound listener reads down before start resolves');
        await server.start();
        assert.strictEqual(server.getStatus().health, 'listening');
        assert.strictEqual(server.getStatus().lastFailure, undefined);

        server.recordBridgeFailure('PAIRING_REFUSED', 'pairing code already used');
        assert.strictEqual(server.getStatus().health, 'degraded');
        assert.strictEqual(server.getStatus().lastFailure?.code, 'PAIRING_REFUSED');
        assert.strictEqual(server.getStatus().lastFailure?.message, 'pairing code already used');

        const ledger = surface(server);
        ledger.lastFailure!.at = Date.now() - BRIDGE_FAILURE_RECENCY_MS - 1;
        assert.strictEqual(server.getStatus().health, 'listening', 'a failure outside the recency window decays back to listening');

        server.recordBridgeFailure('PAIRING_REFUSED', 'pairing code expired');
        ledger.lastFailure!.at = Date.now() - BRIDGE_FAILURE_RECENCY_MS + 500;
        assert.strictEqual(server.getStatus().health, 'degraded', 'a failure still inside the window stays degraded');

        server.dispose();
        assert.strictEqual(server.getStatus().health, 'down');
      } finally {
        server.dispose();
      }
    });
  });

  it('records every pairing-exchange availability refusal with a server-composed phrase', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const registry = new AttachmentRegistry();
      const server = new BridgeServer(mockHost, 0, true, undefined, undefined, registry);
      try {
        const port = await server.start();
        const ledger = surface(server);

        const notFound = await exchangePairing(port, { code: 'deadbeef'.repeat(8), clientClass: 'mcp' });
        assert.strictEqual(notFound.status, 401);
        assert.strictEqual(ledger.lastFailure?.code, 'PAIRING_REFUSED');
        assert.strictEqual(ledger.lastFailure?.message, 'pairing code not found or invalid');

        const live = server.issuePairingCode({ clientClass: 'mcp', attemptBudget: 3 });
        const liveRecord = ledger.pairingStore.get(live.codeHash);
        assert.ok(liveRecord, 'issued code must land in the pairing store');

        const classMismatch = await exchangePairing(port, { code: live.code, clientClass: 'mobile' });
        assert.strictEqual(classMismatch.status, 403);
        assert.strictEqual(ledger.lastFailure?.message, 'pairing client class mismatch');

        liveRecord.clientId = 'bound-client';
        const idMismatch = await exchangePairing(port, { code: live.code, clientClass: 'mcp', clientId: 'other-client' });
        assert.strictEqual(idMismatch.status, 403);
        assert.strictEqual(ledger.lastFailure?.message, 'pairing client id mismatch');

        const grantUnknown = await exchangePairing(port, { code: live.code, clientClass: 'mcp', clientId: 'bound-client', requestedGrant: 'root' });
        assert.strictEqual(grantUnknown.status, 400);
        assert.strictEqual(ledger.lastFailure?.message, 'requested grant unknown');

        // The refusal sequence above exhausted the attempt budget exactly; reset
        // so the remaining refusal branches stay reachable in order.
        liveRecord.failedAttempts = 0;
        liveRecord.requestedGrantCeiling = 'read';
        const ceiling = await exchangePairing(port, { code: live.code, clientClass: 'mcp', clientId: 'bound-client', requestedGrant: 'execute' });
        assert.strictEqual(ceiling.status, 403);
        assert.strictEqual(ledger.lastFailure?.message, 'requested grant exceeds ceiling');

        liveRecord.expiresAt = Date.now() - 1;
        const expired = await exchangePairing(port, { code: live.code, clientClass: 'mcp', clientId: 'bound-client' });
        assert.strictEqual(expired.status, 410);
        assert.strictEqual(ledger.lastFailure?.message, 'pairing code expired');

        liveRecord.expiresAt = Date.now() + 60_000;
        liveRecord.revoked = true;
        const revoked = await exchangePairing(port, { code: live.code, clientClass: 'mcp', clientId: 'bound-client' });
        assert.strictEqual(revoked.status, 403);
        assert.strictEqual(ledger.lastFailure?.message, 'pairing code revoked');

        liveRecord.revoked = false;
        liveRecord.consumed = true;
        const consumed = await exchangePairing(port, { code: live.code, clientClass: 'mcp', clientId: 'bound-client' });
        assert.strictEqual(consumed.status, 409);
        assert.strictEqual(ledger.lastFailure?.message, 'pairing code already used');

        liveRecord.consumed = false;
        liveRecord.failedAttempts = liveRecord.attemptBudget;
        const attempts = await exchangePairing(port, { code: live.code, clientClass: 'mcp', clientId: 'bound-client' });
        assert.strictEqual(attempts.status, 429);
        assert.strictEqual(ledger.lastFailure?.message, 'pairing attempt budget exhausted');
        assert.ok(ledger.pairingStore.get(live.codeHash)?.revoked, 'budget exhaustion still revokes the code');
      } finally {
        server.dispose();
      }
    });
  });

  it('records the challenge-queue depletion and the expired extension grant', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, 0, true);
      try {
        const port = await server.start();
        const ledger = surface(server);

        ledger.replenishPairingQueue = () => Promise.resolve();
        const queueDir = (server as unknown as { pairingQueueDir: string }).pairingQueueDir;
        for (const file of fs.readdirSync(queueDir)) fs.unlinkSync(path.join(queueDir, file));
        const challenge = await fetch(`http://127.0.0.1:${port}/api/pairing/challenge`, { method: 'POST' });
        assert.strictEqual(challenge.status, 404);
        assert.strictEqual(ledger.lastFailure?.code, 'PAIRING_REFUSED');
        assert.strictEqual(ledger.lastFailure?.message, 'pairing challenge queue depleted');

        const grant = server.issueExtensionGrant('partition-x', undefined, -1);
        const status = await fetch(`http://127.0.0.1:${port}/status`, {
          headers: { Authorization: `Bearer ${grant.grantToken}` },
        });
        assert.strictEqual(status.status, 401);
        assert.strictEqual(ledger.lastFailure?.message, 'extension session grant expired');
      } finally {
        server.dispose();
      }
    });
  });

  it('records the attachment-verify 401s and never the request-shape 400s', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const registry = new AttachmentRegistry();
      const server = new BridgeServer(mockHost, 0, true, undefined, undefined, registry);
      try {
        const port = await server.start();
        const ledger = surface(server);

        const artifacts = await fetch(`http://127.0.0.1:${port}/api/artifacts/art-1`, {
          headers: { 'x-antifan-attachment-secret': 'bogus-secret' },
        });
        assert.strictEqual(artifacts.status, 401);
        assert.strictEqual(ledger.lastFailure?.code, 'PAIRING_REFUSED');
        assert.strictEqual(ledger.lastFailure?.message, 'attachment secret invalid or expired');

        // The top-level secrets-in-URL prohibition answers before the artifacts
        // route's own check, so nothing new reaches the ledger.
        const secretsInUrl = await fetch(`http://127.0.0.1:${port}/api/artifacts/art-1?token=abc`);
        assert.strictEqual(secretsInUrl.status, 401);
        assert.strictEqual(ledger.lastFailure?.message, 'attachment secret invalid or expired', 'the generic secrets-in-URL refusal is not an availability failure');

        ledger.lastFailure = null;
        const badJson = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: 'not-json{',
        });
        assert.strictEqual(badJson.status, 400);
        const missingFields = await exchangePairing(port, {});
        assert.strictEqual(missingFields.status, 400);
        const badClass = await exchangePairing(port, { code: 'deadbeef'.repeat(8), clientClass: 'hacker' });
        assert.strictEqual(badClass.status, 400);
        assert.strictEqual(ledger.lastFailure, null, 'malformed requests must never feed the refusal ledger');
        assert.strictEqual(server.getStatus().health, 'listening');
      } finally {
        server.dispose();
      }
    });
  });

  it('records WS_AUTH_REFUSED on every 4001/4003 close and CLIENT_SOCKET_ERROR on socket error', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, 0, true);
      try {
        const port = await server.start();
        const ledger = surface(server);
        const expectations: Array<{ options: Parameters<typeof openRefusedSocket>[1]; code: number; reason: string }> = [
          { options: { query: '?token=abc' }, code: 4001, reason: 'Unauthorized: SECRETS_IN_URL_FORBIDDEN - Tokens in URL query string are strictly prohibited' },
          { options: { headers: { Authorization: 'Bearer wrong' } }, code: 4001, reason: 'Unauthorized: missing or invalid token' },
          { options: { headers: { Authorization: `Bearer ${server.getToken()}` }, origin: 'https://evil.example' }, code: 4003, reason: 'Forbidden: untrusted origin' },
          { options: { headers: { Authorization: `Bearer ${server.getToken()}`, origin: '!!not a url' } }, code: 4003, reason: 'Forbidden: malformed origin header' },
        ];
        for (const expected of expectations) {
          const closed = await openRefusedSocket(port, expected.options);
          assert.strictEqual(closed.code, expected.code);
          assert.strictEqual(ledger.lastFailure?.code, 'WS_AUTH_REFUSED');
          assert.strictEqual(ledger.lastFailure?.message, expected.reason);
        }

        const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
          headers: { Authorization: `Bearer ${server.getToken()}` },
        });
        const { promise: opened, resolve: markOpen, reject: failOpen } = Promise.withResolvers<void>();
        ws.on('open', markOpen);
        ws.on('error', failOpen);
        await opened;
        await waitFor(() => server.getStatus().clientCount === 1, 3000, 'client registration');
        const serverSideSocket = [...ledger.clients][0];
        assert.ok(serverSideSocket, 'server must hold the accepted socket');
        serverSideSocket.emit('error', new Error('boom'));
        assert.strictEqual(ledger.lastFailure?.code, 'CLIENT_SOCKET_ERROR');
        assert.strictEqual(server.getStatus().clientCount, 0, 'the dead socket leaves the client set');
        ws.close();
      } finally {
        server.dispose();
      }
    });
  });

  it('lets an agent that outlived a restart re-pair without reporting the bridge degraded', async () => {
    await withIsolatedRoots(async ({ dataRoot }) => {
      const projectId = makeControlPlaneId('project');
      const workspaceId = makeControlPlaneId('workspace');
      // The agent paired with the previous process and still holds that secret.
      const previousProcess = new AttachmentRegistry(undefined, dataRoot);
      await previousProcess.initialize();
      const lease = issueRuntimeLease(projectId, workspaceId, 3_600_000, 1);
      const { launch } = await previousProcess.issueAttachment(
        makeControlPlaneId('run'),
        makeControlPlaneId('attempt'),
        projectId,
        workspaceId,
        { backendId: 'cli', lease, leaseToken: lease.token, ttlMs: 3_600_000 }
      );
      const restarted = new AttachmentRegistry(undefined, dataRoot);
      await restarted.initialize(issueRuntimeLease(projectId, workspaceId, 3_600_000, 1).runtimeId);

      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, 0, true, undefined, undefined, restarted);
      try {
        const port = await server.start();
        const ledger = surface(server);
        const heldSecret = { Authorization: `Bearer ${launch.secret}`, 'x-antifan-attachment-secret': launch.secret };

        const refused = await openRefusedSocket(port, { headers: heldSecret });
        assert.strictEqual(refused.code, 4001, 'the holder is still told to re-pair');
        const artifact = await fetch(`http://127.0.0.1:${port}/api/artifacts/art-1`, {
          headers: { 'x-antifan-attachment-secret': launch.secret },
        });
        assert.strictEqual(artifact.status, 401);
        assert.strictEqual(server.getStatus().lastFailure, undefined, 'the re-pair signal is not a bridge failure');
        assert.strictEqual(server.getStatus().health, 'listening');

        const stranger = await openRefusedSocket(port, { headers: { Authorization: 'Bearer never-minted' } });
        assert.strictEqual(stranger.code, 4001);
        assert.strictEqual(server.getStatus().lastFailure?.code, 'WS_AUTH_REFUSED', 'a secret never minted here still counts');
        ledger.lastFailure = null;

        // The agent idled for hours, then its next tool call presents the same secret: still a re-pair signal.
        const afterIdle = await openRefusedSocket(port, { headers: heldSecret });
        assert.strictEqual(afterIdle.code, 4001);
        assert.strictEqual(server.getStatus().lastFailure, undefined, 'idle time before the next call is not a failure');

        // A holder looping on the lapsed secret never re-pairs: its twentieth refusal is recorded.
        for (let refusals = 3; refusals < 19; refusals += 1) {
          await openRefusedSocket(port, { headers: heldSecret });
        }
        assert.strictEqual(server.getStatus().lastFailure, undefined);
        const looping = await openRefusedSocket(port, { headers: heldSecret });
        assert.strictEqual(looping.code, 4001);
        assert.strictEqual(server.getStatus().lastFailure?.code, 'WS_AUTH_REFUSED');
        assert.strictEqual(server.getStatus().lastFailure?.message, 'retired attachment secret presented repeatedly without re-pairing');
        assert.strictEqual(server.getStatus().health, 'degraded');
      } finally {
        server.dispose();
      }
    });
  });

  it('records LISTEN_EADDRINUSE before the port-0 retry and still recovers', async () => {
    await withIsolatedRoots(async () => {
      const { server: blocker, port: heldPort } = await bindWithRetries();
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, heldPort, false);
      try {
        const port = await server.start();
        assert.notStrictEqual(port, heldPort, 'the retry binds an ephemeral port');
        const ledger = surface(server);
        assert.strictEqual(ledger.lastFailure?.code, 'LISTEN_EADDRINUSE');
        assert.strictEqual(ledger.lastFailure?.message, 'configured bridge port already in use');
        assert.strictEqual(server.getStatus().health, 'degraded', 'a recovered rebind keeps the failure inside the recency window');
      } finally {
        server.dispose();
        blocker.close();
      }
    });
  });

  it('publishes the derived record, freezes startedAt across publishes, and republishes listening on the heartbeat', async () => {
    await withIsolatedRoots(async ({ configDir }) => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, await freePort(), true);
      const recordPath = path.join(configDir, 'bridge-dev.json');
      try {
        await server.start();
        const ledger = surface(server);
        // DACL'd writes cost seconds each on Windows; the awaited persist is the
        // same write the deferred publish and the heartbeat perform.
        await ledger.persistBridgeInfo();
        const first = readRecord(recordPath)!;
        assert.strictEqual(first.pid, process.pid);
        assert.strictEqual(first.heartbeatMs, 5000);
        assert.strictEqual(typeof first.updatedAt, 'number');
        assert.strictEqual(first.health, 'listening');

        server.recordBridgeFailure('PAIRING_REFUSED', 'pairing code expired');
        await ledger.persistBridgeInfo();
        const degraded = readRecord(recordPath)!;
        assert.strictEqual(degraded.health, 'degraded');
        assert.strictEqual(degraded.startedAt, first.startedAt, 'instance birth never moves between publishes');
        assert.ok((degraded.updatedAt as number) >= (first.updatedAt as number));
        const failure = degraded.lastFailure as { code?: string; message?: string } | null;
        assert.strictEqual(failure?.code, 'PAIRING_REFUSED');
        assert.strictEqual(failure?.message, 'pairing code expired');

        assert.ok(ledger.healthTimer, 'start() arms the 5 s health heartbeat');
        ledger.lastFailure!.at = Date.now() - BRIDGE_FAILURE_RECENCY_MS - 1;
        // The heartbeat's whole job is one persist call; invoke that write
        // directly rather than burning the real 5 s interval.
        await ledger.persistBridgeInfo();
        const republished = readRecord(recordPath)!;
        assert.strictEqual(republished.health, 'listening', 'a republish past the recency window reads listening again');
        assert.ok((republished.updatedAt as number) >= (degraded.updatedAt as number));
        assert.strictEqual(republished.startedAt, first.startedAt, 'startedAt stays frozen across the heartbeat');
        assert.strictEqual(republished.pid, process.pid);
      } finally {
        server.dispose();
      }
    });
  });

  it('refreshes the published Windows discovery record in place, keeping its protected DACL', { skip: process.platform !== 'win32' }, async () => {
    // Each DACL'd publish spawns icacls + powershell. A 5 s heartbeat that went
    // through that path pinned a CPU core on its own; the refresh must reuse the
    // file object whose DACL was already verified.
    await withIsolatedRoots(async ({ configDir }) => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, await freePort(), true);
      const recordPath = path.join(configDir, 'bridge-dev.json');
      const sid = await resolveCurrentUserSid();
      try {
        await server.start();
        const ledger = surface(server);
        await ledger.persistBridgeInfo();
        const published = fs.statSync(recordPath, { bigint: true });
        const first = readRecord(recordPath)!;

        server.recordBridgeFailure('PAIRING_REFUSED', 'pairing code expired');
        await ledger.persistBridgeInfo();
        const refreshed = fs.statSync(recordPath, { bigint: true });
        const degraded = readRecord(recordPath)!;
        assert.strictEqual(refreshed.ino, published.ino, 'the heartbeat rewrites the same file object instead of renaming a new one over it');
        assert.strictEqual(refreshed.size, published.size, 'the padded record never changes size, so readers never see a truncated file');
        assert.strictEqual(degraded.health, 'degraded', 'the in-place refresh carries the new payload');
        assert.ok((degraded.updatedAt as number) >= (first.updatedAt as number));
        assert.ok(await hasProtectedFileDacl(recordPath, sid), 'the refreshed record keeps its protected DACL');

        // A file replaced behind the bridge's back is not the verified object: the
        // next publish must go through the full DACL'd write again.
        fs.rmSync(recordPath);
        fs.writeFileSync(recordPath, '{}');
        assert.strictEqual(await hasProtectedFileDacl(recordPath, sid), false);
        await ledger.persistBridgeInfo();
        assert.strictEqual(readRecord(recordPath)?.pid, process.pid);
        assert.ok(await hasProtectedFileDacl(recordPath, sid), 'a replaced record is republished with the protected DACL');
      } finally {
        server.dispose();
      }
    });
  });

  it('writes the final down record before unlinkDiscoveryIfOwned removes it', async () => {
    await withIsolatedRoots(async ({ configDir }) => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, await freePort(), true);
      const recordPath = path.join(configDir, 'bridge-dev.json');
      await server.start();
      const ledger = surface(server);
      await ledger.persistBridgeInfo();
      assert.strictEqual(readRecord(recordPath)?.health, 'listening');

      const seenAtUnlink: Array<{ file: string; health: unknown; pid: unknown }> = [];
      const original = ledger.unlinkDiscoveryIfOwned.bind(server);
      ledger.unlinkDiscoveryIfOwned = (filePath: string) => {
        const rec = readRecord(filePath);
        seenAtUnlink.push({ file: filePath, health: rec?.health, pid: rec?.pid });
        original(filePath);
      };

      server.dispose();
      const recordSeen = seenAtUnlink.find((s) => s.file === recordPath);
      assert.ok(recordSeen, 'the unlink ran for the instance record');
      assert.strictEqual(recordSeen!.health, 'down', 'the record on disk at unlink time reads down');
      assert.strictEqual(recordSeen!.pid, process.pid);
      assert.strictEqual(fs.existsSync(recordPath), false, 'the owned record is then removed');
      assert.strictEqual(server.getStatus().health, 'down');
      assert.strictEqual(ledger.healthTimer, null, 'the health heartbeat is cleared');
    });
  });

  it('keeps a live holder mirror entry through a second instance heartbeats and its dispose', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-home-'));
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    const mirrorPath = path.join(home, '.gemini', 'antifan_bridge_dev.json');
    const prevHome = process.env.HOME;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      await withIsolatedRoots(async () => {
        const mockHost = new MockTabHost() as unknown as NativeTabHost;
        fs.writeFileSync(mirrorPath, JSON.stringify({ port: 20129, pid: holder.pid, host: '127.0.0.1', health: 'listening' }), 'utf8');

        const server = new BridgeServer(mockHost, await freePort(), true);
        try {
          await server.start();
          // Two heartbeat writes, awaited: each is the same publish a beat would
          // run, so any mirror write the interval could have made has landed.
          await surface(server).persistBridgeInfo();
          await surface(server).persistBridgeInfo();
          const mirror = readRecord(mirrorPath);
          assert.strictEqual(mirror?.pid, holder.pid, 'a live holder keeps its mirror entry across heartbeats');

          server.dispose();
          const afterDispose = readRecord(mirrorPath);
          assert.strictEqual(afterDispose?.pid, holder.pid, 'a foreign-owned mirror survives the final down publish and unlink');
        } finally {
          server.dispose();
        }
      });
    } finally {
      try { holder.kill(); } catch {}
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
      try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
    }
  });

  it('does not resurrect discovery files if dispose() runs while async persistBridgeInfo is in flight', async () => {
    await withIsolatedRoots(async ({ configDir }) => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      const server = new BridgeServer(mockHost, 0, true);
      try {
        await server.start();
        const pending = surface(server).persistBridgeInfo();
        server.dispose();
        await pending;
        const recordPath = path.join(configDir, 'bridge-dev.json');
        assert.strictEqual(fs.existsSync(recordPath), false);
      } finally {
        server.dispose();
      }
    });
  });

  it('emits on the module-level health channel for failures and lifecycle transitions', async () => {
    await withIsolatedRoots(async () => {
      const mockHost = new MockTabHost() as unknown as NativeTabHost;
      let emissions = 0;
      const unsubscribe = subscribeBridgeHealth(() => { emissions++; });
      const server = new BridgeServer(mockHost, 0, true);
      try {
        await server.start();
        assert.ok(emissions >= 1, 'the listen transition emits');
        const afterListen = emissions;
        server.recordBridgeFailure('PAIRING_REFUSED', 'pairing code expired');
        assert.strictEqual(emissions, afterListen + 1, 'a recorded refusal emits');
        server.dispose();
        assert.strictEqual(emissions, afterListen + 2, 'dispose emits the down transition');
      } finally {
        unsubscribe();
        server.dispose();
      }
    });
  });
});

type TerminalWriteSurface = {
  writeTo: (sessionId: string, input: string) => boolean | void;
  write: (input: string) => boolean | void;
  closeSession: (id: string) => Promise<boolean>;
  renameSession: (id: string, name: string) => boolean;
  resizeTo: (id: string, cols: number, rows: number) => void;
  resize: (cols: number, rows: number) => void;
  restart: (cwd?: string) => Promise<void>;
  getActiveSessionId: () => string;
  switchSession: (id: string) => boolean;
  listSessions: () => Array<{ id: string }>;
  createSession: (cwd?: string) => string;
};

// The daemon facade's async twin of the same surface: same method names, Promise results.
type AsyncTerminalFacadeSurface = Omit<TerminalWriteSurface, 'createSession' | 'renameSession' | 'closeSession' | 'switchSession'> & {
  createSession: (cwd?: string, capsuleId?: string) => Promise<string>;
  renameSession: (id: string, name: string) => Promise<boolean>;
  closeSession: (id: string) => Promise<boolean>;
  switchSession: (id: string) => Promise<boolean>;
};

type MobileGrantSurface = {
  mobileGrants: Map<string, MobileSessionGrant>;
};

describe('Bridge terminal write planes', () => {
  it('resolves a terminal session per caller plane: master, mobile grant, and attachment ownership', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const registry = new AttachmentRegistry();
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const lease = { runtimeId: makeControlPlaneId('binding'), projectId, workspaceId, token: 'tok-terminal-write', protocolVersion: 1, hostEpoch: 1, ownerPid: process.pid, issuedAt: Date.now(), expiresAt: Date.now() + 30_000 };
    const { launch } = await registry.issueAttachment(makeControlPlaneId('run'), makeControlPlaneId('attempt'), projectId, workspaceId, {
      backendId: 'omp',
      lease,
      leaseToken: lease.token,
      grant: 'write',
      tabId: 'tab-1',
    });

    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as TerminalWriteSurface;
    const originalWriteTo = tm.writeTo.bind(terminalManager);
    const originalWrite = tm.write.bind(terminalManager);
    const writes: Array<{ sessionId?: string; input: string }> = [];
    tm.writeTo = (sessionId: string, input: string) => { writes.push({ sessionId, input }); };
    tm.write = (input: string) => { writes.push({ input }); };

    const server = new BridgeServer(mockHost, 0, false, undefined, undefined, registry);
    const sockets: WebSocket[] = [];
    const open = async (headers: Record<string, string>) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.getPort()}`, { headers });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
      return socket;
    };
    const call = (socket: WebSocket, id: string, method: string, params: Record<string, unknown>) => new Promise<{ success: boolean; error?: string; data?: unknown }>((resolve) => {
      const onMessage = (raw: unknown) => {
        let frame: unknown;
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (typeof frame !== 'object' || frame === null || !('id' in frame) || frame.id !== id) return;
        socket.off('message', onMessage);
        resolve({
          success: 'success' in frame && frame.success === true,
          error: 'error' in frame && typeof frame.error === 'string' ? frame.error : undefined,
          data: 'data' in frame ? (frame as { data: unknown }).data : undefined,
        });
      };
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });

    try {
      await server.start();
      const master = await open({ Authorization: `Bearer ${server.getToken()}` });
      const attachment = await open({ 'x-antifan-attachment-secret': launch.secret });

      // Master-token sockets are unscoped: an explicit sessionId addresses that session.
      const masterWrite = await call(master, 'term-master-write', 'antifan.terminalInput', { sessionId: 'session-alpha', text: 'echo alpha\r' });
      assert.strictEqual(masterWrite.success, true, masterWrite.error);
      assert.deepStrictEqual(writes[writes.length - 1], { sessionId: 'session-alpha', input: 'echo alpha\r' });

      const masterKey = await call(master, 'term-master-key', 'antifan.terminalSendKey', { sessionId: 'session-alpha', key: 'enter' });
      assert.strictEqual(masterKey.success, true, masterKey.error);
      assert.deepStrictEqual(writes[writes.length - 1], { sessionId: 'session-alpha', input: '\r' });

      // Without a sessionId a master socket keeps writing to the active session.
      const masterActive = await call(master, 'term-master-active', 'antifan.terminalInput', { text: 'echo active\r' });
      assert.strictEqual(masterActive.success, true, masterActive.error);
      assert.deepStrictEqual(writes[writes.length - 1], { input: 'echo active\r' });

      // A write the manager reports as undelivered must not be answered as delivered.
      tm.writeTo = (sessionId: string, input: string) => { writes.push({ sessionId, input }); return false; };
      tm.write = (input: string) => { writes.push({ input }); return false; };
      const lostWrite = await call(master, 'term-master-lost', 'antifan.terminalInput', { sessionId: 'session-alpha', text: 'echo lost\r' });
      assert.strictEqual(lostWrite.success, true, lostWrite.error);
      assert.deepStrictEqual(lostWrite.data, { written: false });
      const lostActive = await call(master, 'term-master-lost-active', 'antifan.terminalInput', { text: 'echo lost\r' });
      assert.deepStrictEqual(lostActive.data, { written: false });
      const lostKey = await call(master, 'term-master-lost-key', 'antifan.terminalSendKey', { sessionId: 'session-alpha', key: 'enter' });
      assert.deepStrictEqual(lostKey.data, { sent: false, key: 'enter' });
      tm.writeTo = (sessionId: string, input: string) => { writes.push({ sessionId, input }); };
      tm.write = (input: string) => { writes.push({ input }); };

      // Attachment sockets cannot reach the legacy terminal RPCs at all: the agent
      // plane writes through antifan.capability.dispatch, which runs its own
      // ownership gate. Refused writes must never reach a terminal.
      const foreign = await call(attachment, 'term-attach-foreign', 'antifan.terminalInput', { sessionId: 'session-alpha', text: 'echo refused\r' });
      assert.strictEqual(foreign.success, false);
      assert.match(foreign.error || '', /Forbidden: Attachment-authenticated connections/);
      assert.strictEqual(writes.some((entry) => entry.input.includes('refused')), false, 'Refused writes must never reach the terminal');

      // A mobile grant carries the companion scopes. Its sessionId names the control-plane
      // session it was paired under; terminal access itself follows the user-plane rule below.
      const grant: MobileSessionGrant = {
        grantToken: 'grant-terminal-write',
        sessionId: 'session-mobile',
        clientClass: 'mobile',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        revoked: false,
        allowedScopes: ['terminal.sync', 'terminal.input', 'tabs.view'],
      };
      // The pairing flow mints grants over HTTP; injecting the record keeps this
      // test on the socket plane without a pairing round-trip.
      const grantSurface = server as unknown as MobileGrantSurface;
      grantSurface.mobileGrants.set(grant.grantToken, grant);
      const mobile = await open({ Authorization: `Bearer ${grant.grantToken}` });

      const mobileUserPlane = await call(mobile, 'term-mobile-user', 'antifan.terminalInput', { sessionId: 'session-mobile', text: 'echo mobile\r' });
      assert.strictEqual(mobileUserPlane.success, true, mobileUserPlane.error);
      assert.deepStrictEqual(writes[writes.length - 1], { sessionId: 'session-mobile', input: 'echo mobile\r' });

      // The companion operates the user plane, so a session it was not minted for is still
      // writable - the same rule as the session list and data frames it receives.
      const mobileShared = await call(mobile, 'term-mobile-shared', 'antifan.terminalInput', { sessionId: 'session-alpha', text: 'echo shared\r' });
      assert.strictEqual(mobileShared.success, true, mobileShared.error);
      assert.deepStrictEqual(writes[writes.length - 1], { sessionId: 'session-alpha', input: 'echo shared\r' });

      // Agent-owned sessions are the boundary: the write is refused and never reaches a shell.
      (mockHost as unknown as { getTerminalAgentAffinity?: (id: string) => unknown }).getTerminalAgentAffinity =
        (id: string) => (id === 'session-agent' ? { status: 'alive' } : undefined);
      const mobileAgent = await call(mobile, 'term-mobile-agent', 'antifan.terminalInput', { sessionId: 'session-agent', text: 'echo agent-refused\r' });
      assert.strictEqual(mobileAgent.success, false);
      assert.match(mobileAgent.error || '', /TERMINAL_FORBIDDEN/);
      assert.strictEqual(writes.some((entry) => entry.input.includes('agent-refused')), false, 'Refused writes must never reach the terminal');
    } finally {
      tm.writeTo = originalWriteTo;
      tm.write = originalWrite;
      for (const socket of sockets) { try { socket.close(); } catch {} }
      server.dispose();
    }
  });

  it('gates session lifecycle, resize, and restart per caller plane', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0, false);
    const sockets: WebSocket[] = [];
    const open = async (headers: Record<string, string>) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.getPort()}`, { headers });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
      return socket;
    };
    const call = (socket: WebSocket, id: string, method: string, params: Record<string, unknown>) => new Promise<{ success: boolean; error?: string; data?: unknown }>((resolve) => {
      const onMessage = (raw: unknown) => {
        let frame: unknown;
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (typeof frame !== 'object' || frame === null || !('id' in frame) || frame.id !== id) return;
        socket.off('message', onMessage);
        resolve({
          success: 'success' in frame && frame.success === true,
          error: 'error' in frame && typeof frame.error === 'string' ? frame.error : undefined,
          data: 'data' in frame ? (frame as { data: unknown }).data : undefined,
        });
      };
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });

    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as TerminalWriteSurface;
    const originalCloseSession = tm.closeSession.bind(terminalManager);
    const originalRenameSession = tm.renameSession.bind(terminalManager);
    const originalResizeTo = tm.resizeTo.bind(terminalManager);
    const originalResize = tm.resize.bind(terminalManager);
    const originalRestart = tm.restart.bind(terminalManager);
    const originalGetActiveSessionId = tm.getActiveSessionId.bind(terminalManager);

    const closed: string[] = [];
    const renamed: Array<{ id: string; name: string }> = [];
    const resizedTo: Array<{ id: string; cols: number; rows: number }> = [];
    const resized: Array<{ cols: number; rows: number }> = [];
    const restarts: Array<{ cwd?: string }> = [];
    let stubbedActiveSessionId = 'session-stubbed-active';

    tm.closeSession = async (id: string) => { closed.push(id); return true; };
    tm.renameSession = (id: string, name: string) => { renamed.push({ id, name }); return true; };
    tm.resizeTo = (id: string, cols: number, rows: number) => { resizedTo.push({ id, cols, rows }); };
    tm.resize = (cols: number, rows: number) => { resized.push({ cols, rows }); };
    tm.restart = async (cwd?: string) => { restarts.push({ cwd }); };
    tm.getActiveSessionId = () => stubbedActiveSessionId;

    try {
      await server.start();
      const master = await open({ Authorization: `Bearer ${server.getToken()}` });

      // 1. Master: close, rename, resize, restart with an explicit session id succeed
      // and reach the patched TerminalManager methods with that session id.
      const masterClose = await call(master, 'term-master-close', 'antifan.terminalCloseSession', { sessionId: 'session-alpha' });
      assert.strictEqual(masterClose.success, true, masterClose.error);
      assert.strictEqual(closed[closed.length - 1], 'session-alpha');

      const masterRename = await call(master, 'term-master-rename', 'antifan.terminalRenameSession', { sessionId: 'session-alpha', name: 'Alpha shell' });
      assert.strictEqual(masterRename.success, true, masterRename.error);
      assert.deepStrictEqual(renamed[renamed.length - 1], { id: 'session-alpha', name: 'Alpha shell' });

      const masterResize = await call(master, 'term-master-resize', 'antifan.terminalResize', { sessionId: 'session-alpha', cols: 120, rows: 30 });
      assert.strictEqual(masterResize.success, true, masterResize.error);
      assert.deepStrictEqual(resizedTo[resizedTo.length - 1], { id: 'session-alpha', cols: 120, rows: 30 });

      const masterRestart = await call(master, 'term-master-restart', 'antifan.terminalRestart', { sessionId: 'session-alpha' });
      assert.strictEqual(masterRestart.success, true, masterRestart.error);
      assert.strictEqual(restarts.length, 1);

      // 2. Mobile grant: issued with terminal.input scope for the companion's own session
      const grant: MobileSessionGrant = {
        grantToken: 'grant-terminal-ops',
        sessionId: 'session-mobile',
        clientClass: 'mobile',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        revoked: false,
        allowedScopes: ['terminal.sync', 'terminal.input', 'tabs.view'],
      };
      const grantSurface = server as unknown as MobileGrantSurface;
      grantSurface.mobileGrants.set(grant.grantToken, grant);
      const mobile = await open({ Authorization: `Bearer ${grant.grantToken}` });

      // The companion drives user-plane sessions; its own session is simply one of them.
      const mobileClose = await call(mobile, 'term-mobile-close', 'antifan.terminalCloseSession', { sessionId: 'session-mobile' });
      assert.strictEqual(mobileClose.success, true, mobileClose.error);
      assert.strictEqual(closed[closed.length - 1], 'session-mobile');

      const mobileRename = await call(mobile, 'term-mobile-rename', 'antifan.terminalRenameSession', { sessionId: 'session-mobile', name: 'Mobile shell' });
      assert.strictEqual(mobileRename.success, true, mobileRename.error);
      assert.deepStrictEqual(renamed[renamed.length - 1], { id: 'session-mobile', name: 'Mobile shell' });

      const mobileResize = await call(mobile, 'term-mobile-resize', 'antifan.terminalResize', { sessionId: 'session-mobile', cols: 80, rows: 24 });
      assert.strictEqual(mobileResize.success, true, mobileResize.error);
      assert.deepStrictEqual(resizedTo[resizedTo.length - 1], { id: 'session-mobile', cols: 80, rows: 24 });

      const mobileRestart = await call(mobile, 'term-mobile-restart', 'antifan.terminalRestart', { sessionId: 'session-mobile' });
      assert.strictEqual(mobileRestart.success, true, mobileRestart.error);
      assert.strictEqual(restarts.length, 2);

      // 3. Agent-owned sessions are the boundary: every op is refused and never reaches the shell.
      (mockHost as unknown as { getTerminalAgentAffinity?: (id: string) => unknown }).getTerminalAgentAffinity =
        (id: string) => (id === 'session-agent' ? { status: 'alive' } : undefined);
      const agentClose = await call(mobile, 'term-agent-close', 'antifan.terminalCloseSession', { sessionId: 'session-agent' });
      assert.strictEqual(agentClose.success, false);
      assert.match(agentClose.error || '', /TERMINAL_FORBIDDEN/);

      const agentRename = await call(mobile, 'term-agent-rename', 'antifan.terminalRenameSession', { sessionId: 'session-agent', name: 'Stolen' });
      assert.strictEqual(agentRename.success, false);
      assert.match(agentRename.error || '', /TERMINAL_FORBIDDEN/);

      const agentResize = await call(mobile, 'term-agent-resize', 'antifan.terminalResize', { sessionId: 'session-agent', cols: 80, rows: 24 });
      assert.strictEqual(agentResize.success, false);
      assert.match(agentResize.error || '', /TERMINAL_FORBIDDEN/);

      const agentRestart = await call(mobile, 'term-agent-restart', 'antifan.terminalRestart', { sessionId: 'session-agent' });
      assert.strictEqual(agentRestart.success, false);
      assert.match(agentRestart.error || '', /TERMINAL_FORBIDDEN/);

      // 4. A call without a sessionId resolves to the active session: drivable while it is on the
      // user plane, refused once the active session is agent-owned.
      stubbedActiveSessionId = 'session-user-active';
      const activeResize = await call(mobile, 'term-active-resize', 'antifan.terminalResize', { cols: 80, rows: 24 });
      assert.strictEqual(activeResize.success, true, activeResize.error);
      assert.deepStrictEqual(resized[resized.length - 1], { cols: 80, rows: 24 });
      assert.strictEqual(resizedTo.some((r) => r.id === 'session-user-active'), false, 'a call without sessionId resizes the active shell, not a named session');

      const resizedBeforeAgent = resized.length;
      const restartsBeforeAgent = restarts.length;
      stubbedActiveSessionId = 'session-agent';
      const noSessionResize = await call(mobile, 'term-nosess-resize', 'antifan.terminalResize', { cols: 80, rows: 24 });
      assert.strictEqual(noSessionResize.success, false);
      assert.match(noSessionResize.error || '', /TERMINAL_FORBIDDEN/);

      const noSessionRestart = await call(mobile, 'term-nosess-restart', 'antifan.terminalRestart', {});
      assert.strictEqual(noSessionRestart.success, false);
      assert.match(noSessionRestart.error || '', /TERMINAL_FORBIDDEN/);

      // Refused calls must never reach the underlying TerminalManager methods
      assert.strictEqual(closed.includes('session-agent'), false, 'agent session close must not reach TerminalManager');
      assert.strictEqual(renamed.some((r) => r.id === 'session-agent'), false, 'agent session rename must not reach TerminalManager');
      assert.strictEqual(resizedTo.some((r) => r.id === 'session-agent'), false, 'agent session resizeTo must not reach TerminalManager');
      assert.strictEqual(resized.length, resizedBeforeAgent, 'agent-owned resize without sessionId must not reach TerminalManager');
      assert.strictEqual(restarts.length, restartsBeforeAgent, 'agent-owned restart must not reach TerminalManager');
    } finally {
      tm.closeSession = originalCloseSession;
      tm.renameSession = originalRenameSession;
      tm.resizeTo = originalResizeTo;
      tm.resize = originalResize;
      tm.restart = originalRestart;
      tm.getActiveSessionId = originalGetActiveSessionId;
      for (const socket of sockets) { try { socket.close(); } catch {} }
      server.dispose();
    }
  });

  it('refuses every terminal method that resolves to an agent-owned session, and drives the user plane (mobile boundary)', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0, false);
    const sockets: WebSocket[] = [];
    const open = async (headers: Record<string, string>) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.getPort()}`, { headers });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
      return socket;
    };
    const call = (socket: WebSocket, id: string, method: string, params: Record<string, unknown>) => new Promise<{ success: boolean; error?: string; data?: unknown }>((resolve) => {
      const onMessage = (raw: unknown) => {
        let frame: unknown;
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (typeof frame !== 'object' || frame === null || !('id' in frame) || frame.id !== id) return;
        socket.off('message', onMessage);
        resolve({
          success: 'success' in frame && frame.success === true,
          error: 'error' in frame && typeof frame.error === 'string' ? frame.error : undefined,
          data: 'data' in frame ? (frame as { data: unknown }).data : undefined,
        });
      };
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });

    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as TerminalWriteSurface;
    const originalWriteTo = tm.writeTo.bind(terminalManager);
    const originalWrite = tm.write.bind(terminalManager);
    const originalCloseSession = tm.closeSession.bind(terminalManager);
    const originalRenameSession = tm.renameSession.bind(terminalManager);
    const originalResizeTo = tm.resizeTo.bind(terminalManager);
    const originalResize = tm.resize.bind(terminalManager);
    const originalRestart = tm.restart.bind(terminalManager);
    const originalGetActiveSessionId = tm.getActiveSessionId.bind(terminalManager);

    const writes: Array<{ sessionId?: string; input: string }> = [];
    const closed: string[] = [];
    const renamed: Array<{ id: string; name: string }> = [];
    const resizedTo: Array<{ id: string; cols: number; rows: number }> = [];
    const resized: Array<{ cols: number; rows: number }> = [];
    const restarts: Array<{ cwd?: string }> = [];
    const originalListSessions = tm.listSessions.bind(terminalManager);
    const originalCreateSession = tm.createSession.bind(terminalManager);
    let stubbedActiveSessionId = 'terminal-1';

    tm.writeTo = (sessionId: string, input: string) => { writes.push({ sessionId, input }); };
    tm.write = (input: string) => { writes.push({ input }); };
    tm.closeSession = async (id: string) => { closed.push(id); return true; };
    tm.renameSession = (id: string, name: string) => { renamed.push({ id, name }); return true; };
    tm.resizeTo = (id: string, cols: number, rows: number) => { resizedTo.push({ id, cols, rows }); };
    tm.resize = (cols: number, rows: number) => { resized.push({ cols, rows }); };
    tm.restart = async (cwd?: string) => { restarts.push({ cwd }); };
    tm.getActiveSessionId = () => stubbedActiveSessionId;
    tm.listSessions = (() => [{ id: 'terminal-1' }, { id: 'terminal-2' }]) as unknown as typeof tm.listSessions;
    tm.createSession = (() => 'terminal-3') as unknown as typeof tm.createSession;

    try {
      await server.start();
      const grant: MobileSessionGrant = {
        grantToken: 'grant-unbound-prod',
        sessionId: makeControlPlaneId('session'),
        clientClass: 'mobile',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        revoked: false,
        allowedScopes: ['terminal.sync', 'terminal.input', 'tabs.view'],
      };
      const grantSurface = server as unknown as MobileGrantSurface;
      grantSurface.mobileGrants.set(grant.grantToken, grant);
      // The active session is agent-owned, so every call that resolves to it must be refused.
      (mockHost as unknown as { getTerminalAgentAffinity?: (id: string) => unknown }).getTerminalAgentAffinity =
        (id: string) => (id === 'terminal-1' ? { status: 'alive' } : undefined);
      const mobile = await open({ Authorization: `Bearer ${grant.grantToken}` });

      const inputRes = await call(mobile, 'fail-closed-input', 'antifan.terminalInput', { text: 'echo fail\r' });
      assert.strictEqual(inputRes.success, false);
      assert.match(inputRes.error || '', /TERMINAL_FORBIDDEN/);

      const sendKeyRes = await call(mobile, 'fail-closed-key', 'antifan.terminalSendKey', { key: 'enter' });
      assert.strictEqual(sendKeyRes.success, false);
      assert.match(sendKeyRes.error || '', /TERMINAL_FORBIDDEN/);

      const closeRes = await call(mobile, 'fail-closed-close', 'antifan.terminalCloseSession', {});
      assert.strictEqual(closeRes.success, false);
      assert.match(closeRes.error || '', /TERMINAL_FORBIDDEN/);

      const renameRes = await call(mobile, 'fail-closed-rename', 'antifan.terminalRenameSession', { name: 'Refused' });
      assert.strictEqual(renameRes.success, false);
      assert.match(renameRes.error || '', /TERMINAL_FORBIDDEN/);

      const resizeRes = await call(mobile, 'fail-closed-resize', 'antifan.terminalResize', { cols: 80, rows: 24 });
      assert.strictEqual(resizeRes.success, false);
      assert.match(resizeRes.error || '', /TERMINAL_FORBIDDEN/);

      const restartRes = await call(mobile, 'fail-closed-restart', 'antifan.terminalRestart', {});
      assert.strictEqual(restartRes.success, false);
      assert.match(restartRes.error || '', /TERMINAL_FORBIDDEN/);

      assert.strictEqual(writes.length, 0);
      assert.strictEqual(closed.length, 0);
      assert.strictEqual(renamed.length, 0);
      assert.strictEqual(resizedTo.length, 0);
      assert.strictEqual(resized.length, 0);
      assert.strictEqual(restarts.length, 0);

      // Positive control: the refusal is affinity-driven, not blanket. Once the active session
      // sits on the user plane the same calls succeed and reach the shell.
      stubbedActiveSessionId = 'terminal-2';
      const userPlaneInput = await call(mobile, 'user-plane-input', 'antifan.terminalInput', { text: 'echo live\r' });
      assert.strictEqual(userPlaneInput.success, true, userPlaneInput.error);
      assert.deepStrictEqual(writes[writes.length - 1], { input: 'echo live\r' });

      const userPlaneResize = await call(mobile, 'user-plane-resize', 'antifan.terminalResize', { cols: 90, rows: 30 });
      assert.strictEqual(userPlaneResize.success, true, userPlaneResize.error);
      assert.deepStrictEqual(resized[resized.length - 1], { cols: 90, rows: 30 });

      // 5. Session listings follow the same plane: an agent-owned session never appears, neither
      //    on the list route nor in the response to creating a session.
      const listed = await call(mobile, 'plane-list', 'antifan.getTerminalSessions', {});
      assert.strictEqual(listed.success, true, listed.error);
      assert.deepStrictEqual((listed.data as { sessions: Array<{ id: string }> }).sessions.map(s => s.id), ['terminal-2']);

      const created = await call(mobile, 'plane-create', 'antifan.terminalNewSession', {});
      assert.strictEqual(created.success, true, created.error);
      assert.strictEqual((created.data as { sessionId: string }).sessionId, 'terminal-3');
      assert.deepStrictEqual((created.data as { sessions: Array<{ id: string }> }).sessions.map(s => s.id), ['terminal-2']);

      const closedList = await call(mobile, 'plane-close', 'antifan.terminalCloseSession', { sessionId: 'terminal-2' });
      assert.strictEqual(closedList.success, true, closedList.error);
      assert.deepStrictEqual((closedList.data as { sessions: Array<{ id: string }> }).sessions.map(s => s.id), ['terminal-2']);

      const renamedList = await call(mobile, 'plane-rename', 'antifan.terminalRenameSession', { sessionId: 'terminal-2', name: 'Plane' });
      assert.strictEqual(renamedList.success, true, renamedList.error);
      assert.deepStrictEqual((renamedList.data as { sessions: Array<{ id: string }> }).sessions.map(s => s.id), ['terminal-2']);

      // 6. The active id a companion receives is always one it can operate: with an agent-owned
      //    shell in focus, responses fall back to a visible session instead of leaking that id.
      stubbedActiveSessionId = 'terminal-1';
      const agentActiveList = await call(mobile, 'plane-list-agent-active', 'antifan.getTerminalSessions', {});
      assert.strictEqual(agentActiveList.success, true, agentActiveList.error);
      const agentActiveData = agentActiveList.data as { sessions: Array<{ id: string }>; activeSessionId: string };
      assert.deepStrictEqual(agentActiveData.sessions.map(s => s.id), ['terminal-2']);
      assert.strictEqual(agentActiveData.activeSessionId, 'terminal-2');

      const closedAgentActive = await call(mobile, 'plane-close-agent-active', 'antifan.terminalCloseSession', { sessionId: 'terminal-2' });
      assert.strictEqual(closedAgentActive.success, true, closedAgentActive.error);
      assert.strictEqual((closedAgentActive.data as { activeSessionId: string }).activeSessionId, 'terminal-2');

      // 7. The session broadcast carries that same plane: an agent shell is invisible in the list,
      //    the active id, and the transcript snapshot, while a control-plane caller still gets it all.
      const master = await open({ Authorization: `Bearer ${server.getToken()}` });
      type SessionFrame = { data: { sessions?: Array<{ id: string }>; activeSessionId?: string; snapshot?: string } };
      const sessionFrames: SessionFrame[] = [];
      let resolveFrames: () => void = () => {};
      const bothFrames = new Promise<void>((resolve) => { resolveFrames = resolve; });
      for (const socket of [mobile, master]) {
        socket.on('message', (raw: unknown) => {
          const text = String(raw);
          if (!text.includes('"event":"antifan:terminal:session"')) return;
          sessionFrames.push(JSON.parse(text) as SessionFrame);
          if (sessionFrames.length >= 2) resolveFrames();
        });
      }

      server.broadcastEvent('antifan:terminal:session', {
        activeSessionId: 'terminal-1',
        sessions: [
          { id: 'terminal-1', name: 'agent-shell', cwd: 'C:/agent', buffer: 'AGENT-ONLY-OUTPUT', snapshotThroughSeq: 9 },
          { id: 'terminal-2', name: 'user-shell', cwd: 'C:/user', buffer: 'user output', snapshotThroughSeq: 4 },
        ],
        snapshot: 'AGENT-ONLY-OUTPUT',
        snapshotThroughSeq: 9,
      });
      await bothFrames;

      const frameWithSessionCount = (count: number) => sessionFrames.find((f) => (f.data.sessions || []).length === count);
      const mobileState = frameWithSessionCount(1);
      const masterState = frameWithSessionCount(2);
      assert.ok(mobileState, 'companion must receive a filtered session state');
      assert.ok(masterState, 'control-plane caller must receive the unfiltered session state');
      assert.deepStrictEqual(mobileState.data.sessions?.map((s) => s.id), ['terminal-2']);
      assert.strictEqual(mobileState.data.activeSessionId, 'terminal-2');
      assert.strictEqual(mobileState.data.snapshot, 'user output');
      assert.strictEqual(JSON.stringify(mobileState.data).includes('AGENT-ONLY-OUTPUT'), false);
      assert.deepStrictEqual(masterState.data.sessions?.map((s) => s.id), ['terminal-1', 'terminal-2']);
      assert.strictEqual(masterState.data.snapshot, 'AGENT-ONLY-OUTPUT');
    } finally {
      tm.writeTo = originalWriteTo;
      tm.write = originalWrite;
      tm.closeSession = originalCloseSession;
      tm.renameSession = originalRenameSession;
      tm.resizeTo = originalResizeTo;
      tm.resize = originalResize;
      tm.restart = originalRestart;
      tm.getActiveSessionId = originalGetActiveSessionId;
      tm.listSessions = originalListSessions;
      tm.createSession = originalCreateSession;
      for (const socket of sockets) { try { socket.close(); } catch {} }
      server.dispose();
    }
  });

  it('returns real session ids and verdicts when the terminal singleton is the async daemon facade', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0, false);
    const terminalManager = TerminalManager.getInstance();
    // tm is the daemon facade shape: createSession/switchSession/renameSession return Promises,
    // which is exactly what DaemonTerminalProxy produces over its WebSocket RPC.
    const tm = terminalManager as unknown as AsyncTerminalFacadeSurface;
    const syncSurface = terminalManager as unknown as TerminalWriteSurface;
    const originalCreateSession = syncSurface.createSession.bind(terminalManager);
    const originalSwitchSession = syncSurface.switchSession.bind(terminalManager);
    const originalRenameSession = syncSurface.renameSession.bind(terminalManager);
    const originalListSessions = syncSurface.listSessions.bind(terminalManager);
    const originalGetActiveSessionId = syncSurface.getActiveSessionId.bind(terminalManager);

    tm.createSession = async () => 'terminal-daemon-1';
    tm.switchSession = async () => true;
    tm.renameSession = async () => true;
    tm.listSessions = () => [{ id: 'terminal-daemon-1' }];
    tm.getActiveSessionId = () => 'terminal-daemon-1';

    const readDataField = (value: unknown, field: string): unknown =>
      (value !== null && typeof value === 'object' && field in value)
        ? (value as Record<string, unknown>)[field]
        : undefined;

    try {
      const port = await server.start();
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: { Authorization: `Bearer ${server.getToken()}` },
      });
      await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
      const call = (id: string, method: string, params: Record<string, unknown>) => new Promise<{ success: boolean; error?: string; data?: unknown }>((resolve) => {
        const onMessage = (raw: unknown) => {
          let frame: unknown;
          try { frame = JSON.parse(String(raw)); } catch { return; }
          if (typeof frame !== 'object' || frame === null || !('id' in frame) || frame.id !== id) return;
          ws.off('message', onMessage);
          resolve({
            success: 'success' in frame && frame.success === true,
            error: 'error' in frame && typeof frame.error === 'string' ? frame.error : undefined,
            data: 'data' in frame ? frame.data : undefined,
          });
        };
        ws.on('message', onMessage);
        ws.send(JSON.stringify({ id, method, params }));
      });

      try {
        const created = await call('daemon-shape-new', 'antifan.terminalNewSession', { cwd: 'E:/Work' });
        assert.strictEqual(created.success, true, created.error);
        assert.strictEqual(readDataField(created.data, 'sessionId'), 'terminal-daemon-1',
          'bridge must return the real session id, not a serialized Promise');

        const switched = await call('daemon-shape-switch', 'antifan.terminalSwitchSession', { sessionId: 'terminal-daemon-1' });
        assert.strictEqual(switched.success, true, switched.error);
        assert.strictEqual(readDataField(switched.data, 'switched'), true);

        const renamed = await call('daemon-shape-rename', 'antifan.terminalRenameSession', { sessionId: 'terminal-daemon-1', name: 'daemon' });
        assert.strictEqual(renamed.success, true, renamed.error);
        assert.strictEqual(readDataField(renamed.data, 'renamed'), true);
      } finally {
        ws.close();
      }
    } finally {
      syncSurface.createSession = originalCreateSession;
      syncSurface.switchSession = originalSwitchSession;
      syncSurface.renameSession = originalRenameSession;
      syncSurface.listSessions = originalListSessions;
      syncSurface.getActiveSessionId = originalGetActiveSessionId;
      server.dispose();
    }
  });
});
interface DirectRpcAdmissionReply {
  id?: string;
  success?: boolean;
  data?: {
    code?: string;
    message?: string;
    navigated?: boolean;
    reloaded?: boolean;
    wentBack?: boolean;
    wentForward?: boolean;
    result?: unknown;
    html?: string;
    imageBase64?: string;
    sessionId?: string;
    sessions?: Array<{ id: string }>;
    switched?: boolean;
    restarted?: boolean;
    written?: boolean;
  };
  error?: string;
}

class DirectRpcTestCloseAdmission implements PageCloseAdmission {
  public began = 0;
  public released = 0;
  public inFlight = 0;
  public readonly attributions: Array<readonly string[] | undefined> = [];
  public readonly reserved = new Set<string>();
  public applicationReserved = false;
  public throwOnApplicationRead = false;
  public throwOnPageRead = false;

  public isPageReserved(tabId: string): boolean {
    if (this.throwOnPageRead) throw new Error('close coordinator page reservation unreadable');
    return this.reserved.has(tabId);
  }

  public isApplicationAdmissionReserved(): boolean {
    if (this.throwOnApplicationRead) throw new Error('close coordinator application admission unreadable');
    return this.applicationReserved;
  }

  public beginAdmittedOperation(tabIds?: string | readonly string[]): () => void {
    this.began++;
    this.inFlight++;
    this.attributions.push(Array.isArray(tabIds) ? [...tabIds] : undefined);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.released++;
      this.inFlight--;
    };
  }
}

describe('Bridge direct RPC close admission', () => {
  async function setupBridgeWithAdmission() {
    const mockHost = new MockTabHost();
    const admission = new DirectRpcTestCloseAdmission();
    const server = new BridgeServer(mockHost as unknown as NativeTabHost, 0, false);
    server.setCloseAdmission(admission);
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
      headers: { Authorization: `Bearer ${server.getToken()}` },
    });
    const pending = new Map<string, (reply: DirectRpcAdmissionReply) => void>();
    ws.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString()) as DirectRpcAdmissionReply;
      if (parsed.id && pending.has(parsed.id)) {
        const cb = pending.get(parsed.id);
        if (cb) {
          pending.delete(parsed.id);
          cb(parsed);
        }
      }
    });
    await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    let seq = 0;
    const call = (method: string, params?: Record<string, unknown>) => {
      const id = `rpc-${++seq}-${Date.now()}`;
      return new Promise<DirectRpcAdmissionReply>((resolve) => {
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    };
    const cleanup = () => {
      ws.close();
      server.dispose();
    };
    return { mockHost, admission, server, ws, call, cleanup };
  }

  it('refuses all five direct RPC handlers with RUNTIME_DRAINING when application holds quit reservation', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    try {
      admission.applicationReserved = true;

      const nav = await call('antifan.navigate', { tabId: 'tab-1', url: 'https://example.com' });
      assert.strictEqual(nav.success, false);
      assert.strictEqual(nav.data?.code, 'RUNTIME_DRAINING');
      assert.ok(nav.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${nav.error}`);

      const rel = await call('antifan.reload', { tabId: 'tab-1' });
      assert.strictEqual(rel.success, false);
      assert.strictEqual(rel.data?.code, 'RUNTIME_DRAINING');
      assert.ok(rel.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${rel.error}`);

      const ev = await call('antifan.evalJS', { tabId: 'tab-1', expression: '1 + 1' });
      assert.strictEqual(ev.success, false);
      assert.strictEqual(ev.data?.code, 'RUNTIME_DRAINING');
      assert.ok(ev.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${ev.error}`);

      const dom = await call('antifan.getDOM', { tabId: 'tab-1', selector: 'body' });
      assert.strictEqual(dom.success, false);
      assert.strictEqual(dom.data?.code, 'RUNTIME_DRAINING');
      assert.ok(dom.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${dom.error}`);

      const shot = await call('antifan.captureScreenshot', { tabId: 'tab-1' });
      assert.strictEqual(shot.success, false);
      assert.strictEqual(shot.data?.code, 'RUNTIME_DRAINING');
      assert.ok(shot.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${shot.error}`);

      assert.strictEqual(admission.began, 0, 'no operation may be admitted while application admission is reserved');
    } finally {
      cleanup();
    }
  });

  it('refuses all five direct RPC handlers with TARGET_STALE when target page is reserved for close', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    try {
      admission.applicationReserved = false;
      admission.reserved.add('tab-1');

      const nav = await call('antifan.navigate', { tabId: 'tab-1', url: 'https://example.com' });
      assert.strictEqual(nav.success, false);
      assert.strictEqual(nav.data?.code, 'TARGET_STALE');
      assert.ok(nav.error?.startsWith('TARGET_STALE:'), `expected TARGET_STALE error, got ${nav.error}`);

      const rel = await call('antifan.reload', { tabId: 'tab-1' });
      assert.strictEqual(rel.success, false);
      assert.strictEqual(rel.data?.code, 'TARGET_STALE');
      assert.ok(rel.error?.startsWith('TARGET_STALE:'), `expected TARGET_STALE error, got ${rel.error}`);

      const ev = await call('antifan.evalJS', { tabId: 'tab-1', expression: '1 + 1' });
      assert.strictEqual(ev.success, false);
      assert.strictEqual(ev.data?.code, 'TARGET_STALE');
      assert.ok(ev.error?.startsWith('TARGET_STALE:'), `expected TARGET_STALE error, got ${ev.error}`);

      const dom = await call('antifan.getDOM', { tabId: 'tab-1', selector: 'body' });
      assert.strictEqual(dom.success, false);
      assert.strictEqual(dom.data?.code, 'TARGET_STALE');
      assert.ok(dom.error?.startsWith('TARGET_STALE:'), `expected TARGET_STALE error, got ${dom.error}`);

      const shot = await call('antifan.captureScreenshot', { tabId: 'tab-1' });
      assert.strictEqual(shot.success, false);
      assert.strictEqual(shot.data?.code, 'TARGET_STALE');
      assert.ok(shot.error?.startsWith('TARGET_STALE:'), `expected TARGET_STALE error, got ${shot.error}`);

      assert.strictEqual(admission.began, 0, 'no operation may be admitted onto a reserved page');
    } finally {
      cleanup();
    }
  });

  it('admits and successfully executes all five direct RPC handlers when neither reservation holds', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    try {
      admission.applicationReserved = false;
      admission.reserved.clear();

      const nav = await call('antifan.navigate', { tabId: 'tab-1', url: 'https://example.com' });
      assert.strictEqual(nav.success, true);
      assert.strictEqual(nav.data?.navigated, true);

      const rel = await call('antifan.reload', { tabId: 'tab-1' });
      assert.strictEqual(rel.success, true);
      assert.strictEqual(rel.data?.reloaded, true);

      const ev = await call('antifan.evalJS', { tabId: 'tab-1', expression: 'window.title' });
      assert.strictEqual(ev.success, true);
      assert.ok(ev.data?.result !== undefined);

      const dom = await call('antifan.getDOM', { tabId: 'tab-1', selector: 'h1' });
      assert.strictEqual(dom.success, true);
      assert.ok(dom.data?.html?.includes('AntiFan'));

      const shot = await call('antifan.captureScreenshot', { tabId: 'tab-1' });
      assert.strictEqual(shot.success, true);
      assert.ok(shot.data?.imageBase64 !== undefined);

      assert.strictEqual(admission.began, 5, 'each successful handler must be registered as admitted work');
      assert.strictEqual(admission.released, 5, 'each admitted operation must release on completion');
      assert.strictEqual(admission.inFlight, 0, 'no operation should remain in-flight after handlers return');
    } finally {
      cleanup();
    }
  });

  it('fails closed when application or page admission queries throw', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    try {
      admission.throwOnApplicationRead = true;
      const appFail = await call('antifan.navigate', { tabId: 'tab-1', url: 'https://example.com' });
      assert.strictEqual(appFail.success, false);
      assert.strictEqual(appFail.data?.code, 'RUNTIME_DRAINING');
      assert.ok(appFail.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING, got ${appFail.error}`);

      admission.throwOnApplicationRead = false;
      admission.throwOnPageRead = true;
      const pageFail = await call('antifan.navigate', { tabId: 'tab-1', url: 'https://example.com' });
      assert.strictEqual(pageFail.success, false);
      assert.strictEqual(pageFail.data?.code, 'TARGET_STALE');
      assert.ok(pageFail.error?.startsWith('TARGET_STALE:'), `expected TARGET_STALE, got ${pageFail.error}`);
    } finally {
      cleanup();
    }
  });

  it('refuses navigation without tabId with RUNTIME_DRAINING during quit before target validation', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    try {
      admission.applicationReserved = true;
      const reply = await call('antifan.navigate', { url: 'https://example.com' });
      assert.strictEqual(reply.success, false);
      assert.strictEqual(reply.data?.code, 'RUNTIME_DRAINING', 'application admission must refuse before target resolution fails');
    } finally {
      cleanup();
    }
  });

  it('holds terminalNewSession under a process admission and attributes it to no page', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as AsyncTerminalFacadeSurface;
    const syncSurface = terminalManager as unknown as TerminalWriteSurface;
    const originalCreateSession = syncSurface.createSession.bind(terminalManager);
    const originalListSessions = syncSurface.listSessions.bind(terminalManager);
    // The daemon facade returns a Promise; holding it pending is what makes the
    // "admission is held across the await" window observable to this test.
    const minted = Promise.withResolvers<string>();
    tm.createSession = () => minted.promise;
    tm.listSessions = () => [{ id: 'terminal-held' }];
    try {
      const pending = call('antifan.terminalNewSession', { cwd: 'E:/Work' });
      for (let i = 0; i < 50 && admission.inFlight === 0; i++) await yieldToLoop();

      assert.strictEqual(admission.inFlight, 1, 'the mint is admitted while its work promise is still pending');
      assert.strictEqual(admission.began, 1, 'the mint registers exactly one in-flight operation');
      assert.deepStrictEqual(
        admission.attributions,
        [undefined],
        'a terminal RPC names no page, so it can never refuse an unrelated page\'s close'
      );

      minted.resolve('terminal-held');
      const created = await pending;
      assert.strictEqual(created.success, true, created.error);
      assert.strictEqual(created.data?.sessionId, 'terminal-held');
      assert.strictEqual(admission.released, 1, 'the admission is released when the mint resolves');
      assert.strictEqual(admission.inFlight, 0, 'nothing stays in flight after the mint settles');
    } finally {
      minted.resolve('terminal-held');
      syncSurface.createSession = originalCreateSession;
      syncSurface.listSessions = originalListSessions;
      cleanup();
    }
  });

  it('releases the process admission when terminalNewSession rejects', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as AsyncTerminalFacadeSurface;
    const syncSurface = terminalManager as unknown as TerminalWriteSurface;
    const originalCreateSession = syncSurface.createSession.bind(terminalManager);
    const minted = Promise.withResolvers<string>();
    tm.createSession = () => minted.promise;
    try {
      const pending = call('antifan.terminalNewSession', {});
      for (let i = 0; i < 50 && admission.inFlight === 0; i++) await yieldToLoop();
      assert.strictEqual(admission.inFlight, 1, 'the mint is admitted before the work settles');

      minted.reject(new Error('pty spawn refused'));
      const refused = await pending;
      assert.strictEqual(refused.success, false);
      assert.match(refused.error || '', /pty spawn refused/);
      assert.strictEqual(admission.began, 1);
      assert.strictEqual(admission.released, 1, 'a failed mint still releases its admission');
      assert.strictEqual(admission.inFlight, 0);
      assert.deepStrictEqual(admission.attributions, [undefined]);
    } finally {
      minted.resolve('aborted');
      syncSurface.createSession = originalCreateSession;
      cleanup();
    }
  });

  it('refuses terminal RPCs with RUNTIME_DRAINING while a quit holds application admission', async () => {
    const { admission, call, cleanup } = await setupBridgeWithAdmission();
    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as TerminalWriteSurface;
    const asyncSurface = terminalManager as unknown as AsyncTerminalFacadeSurface;
    const originalWriteTo = tm.writeTo.bind(terminalManager);
    const originalWrite = tm.write.bind(terminalManager);
    const originalCreateSession = tm.createSession.bind(terminalManager);
    const originalSwitchSession = tm.switchSession.bind(terminalManager);
    const originalRestart = tm.restart.bind(terminalManager);
    const reached: string[] = [];
    tm.writeTo = () => { reached.push('writeTo'); };
    tm.write = () => { reached.push('write'); };
    asyncSurface.createSession = async () => { reached.push('createSession'); return 'terminal-x'; };
    asyncSurface.switchSession = async () => { reached.push('switchSession'); return true; };
    tm.restart = async () => { reached.push('restart'); };
    try {
      admission.applicationReserved = true;

      const created = await call('antifan.terminalNewSession', { cwd: 'E:/Work' });
      assert.strictEqual(created.success, false);
      assert.strictEqual(created.data?.code, 'RUNTIME_DRAINING');
      assert.ok(created.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${created.error}`);

      const switched = await call('antifan.terminalSwitchSession', { sessionId: 'session-live' });
      assert.strictEqual(switched.success, false);
      assert.strictEqual(switched.data?.code, 'RUNTIME_DRAINING');
      assert.ok(switched.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${switched.error}`);

      const restarted = await call('antifan.terminalRestart', { sessionId: 'session-live' });
      assert.strictEqual(restarted.success, false);
      assert.strictEqual(restarted.data?.code, 'RUNTIME_DRAINING');
      assert.ok(restarted.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${restarted.error}`);

      const written = await call('antifan.terminalInput', { sessionId: 'session-live', text: 'echo refused\r' });
      assert.strictEqual(written.success, false);
      assert.strictEqual(written.data?.code, 'RUNTIME_DRAINING');
      assert.ok(written.error?.startsWith('RUNTIME_DRAINING:'), `expected RUNTIME_DRAINING error, got ${written.error}`);

      assert.deepStrictEqual(reached, [], 'a refused call never reaches the terminal manager');
      assert.strictEqual(admission.began, 0, 'no operation is admitted while application admission is reserved');
    } finally {
      tm.writeTo = originalWriteTo;
      tm.write = originalWrite;
      tm.createSession = originalCreateSession;
      tm.switchSession = originalSwitchSession;
      tm.restart = originalRestart;
      cleanup();
    }
  });

  it('refuses an agent-owned terminal with TERMINAL_FORBIDDEN before the admission seam is consulted', async () => {
    const { mockHost, admission, server, call, cleanup } = await setupBridgeWithAdmission();
    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as TerminalWriteSurface;
    const originalWriteTo = tm.writeTo.bind(terminalManager);
    const originalWrite = tm.write.bind(terminalManager);
    const writes: Array<{ sessionId?: string; input: string }> = [];
    tm.writeTo = (sessionId: string, input: string) => { writes.push({ sessionId, input }); };
    tm.write = (input: string) => { writes.push({ input }); };
    // The affinity hook is an optional seam the mock lacks; seating it flips 'session-agent' to agent-owned.
    // The mock tab host is a distinct class with no shared member with the seam shape, so the
    // type has to be widened before seating the optional affinity hook on it.
    const affinitySurface = mockHost as unknown as { getTerminalAgentAffinity?: (id: string) => unknown };
    affinitySurface.getTerminalAgentAffinity = (id: string) => (id === 'session-agent' ? { status: 'alive' } : undefined);
    const sockets: WebSocket[] = [];
    try {
      // The quit admission is in force: if the seam were consulted before the caller's
      // plane check, this call would surface RUNTIME_DRAINING instead of TERMINAL_FORBIDDEN.
      admission.applicationReserved = true;
      const grant: MobileSessionGrant = {
        grantToken: 'grant-terminal-drain-order',
        sessionId: 'session-mobile',
        clientClass: 'mobile',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        revoked: false,
        allowedScopes: ['terminal.sync', 'terminal.input'],
      };
      const grantSurface = server as unknown as MobileGrantSurface;
      grantSurface.mobileGrants.set(grant.grantToken, grant);
      const mobile = new WebSocket(`ws://127.0.0.1:${server.getPort()}`, {
        headers: { Authorization: `Bearer ${grant.grantToken}` },
      });
      sockets.push(mobile);
      await new Promise<void>((resolve, reject) => { mobile.on('open', resolve); mobile.on('error', reject); });
      const reply = new Promise<DirectRpcAdmissionReply>((resolve) => {
        const onMessage = (raw: unknown) => {
          let frame: unknown;
          try { frame = JSON.parse(String(raw)); } catch { return; }
          if (typeof frame !== 'object' || frame === null || !('id' in frame) || frame.id !== 'term-agent-forbidden') return;
          mobile.off('message', onMessage);
          resolve(frame as DirectRpcAdmissionReply);
        };
        mobile.on('message', onMessage);
      });
      mobile.send(JSON.stringify({ id: 'term-agent-forbidden', method: 'antifan.terminalInput', params: { sessionId: 'session-agent', text: 'echo refused\r' } }));

      const refused = await reply;
      assert.strictEqual(refused.success, false);
      assert.strictEqual(refused.data?.code, 'TERMINAL_FORBIDDEN', 'authorization refuses before the draining check runs');
      assert.match(refused.error || '', /TERMINAL_FORBIDDEN/);
      assert.strictEqual(admission.began, 0, 'the seam records no operation for a refused caller');
      assert.deepStrictEqual(admission.attributions, []);
      assert.deepStrictEqual(writes, [], 'a refused write never reaches the terminal');
      mobile.close();

      // A master-socket write that passes authorization is then refused by the draining
      // admission, proving the seam still gates calls the plane check let through.
      const admittedThenRefused = await call('antifan.terminalInput', { sessionId: 'session-mobile', text: 'echo drained\r' });
      assert.strictEqual(admittedThenRefused.success, false);
      assert.strictEqual(admittedThenRefused.data?.code, 'RUNTIME_DRAINING');
    } finally {
      tm.writeTo = originalWriteTo;
      tm.write = originalWrite;
      for (const socket of sockets) { try { socket.close(); } catch {} }
      cleanup();
    }
  });
});

describe('Bridge terminal transcript RPC', () => {
  it('serves antifan.terminalGetFullBuffer to master and mobile callers, refused for agent-owned sessions', async () => {
    const mockHost = new MockTabHost() as unknown as NativeTabHost;
    const server = new BridgeServer(mockHost, 0, false);
    const sockets: WebSocket[] = [];
    const open = async (headers: Record<string, string>) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.getPort()}`, { headers });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
      return socket;
    };
    const call = (socket: WebSocket, id: string, method: string, params: Record<string, unknown>) => new Promise<{ success: boolean; error?: string; data?: unknown }>((resolve) => {
      const onMessage = (raw: unknown) => {
        let frame: unknown;
        try { frame = JSON.parse(String(raw)); } catch { return; }
        if (typeof frame !== 'object' || frame === null || !('id' in frame) || frame.id !== id) return;
        socket.off('message', onMessage);
        resolve({
          success: 'success' in frame && frame.success === true,
          error: 'error' in frame && typeof frame.error === 'string' ? frame.error : undefined,
          data: 'data' in frame ? (frame as { data: unknown }).data : undefined,
        });
      };
      socket.on('message', onMessage);
      socket.send(JSON.stringify({ id, method, params }));
    });

    const terminalManager = TerminalManager.getInstance();
    const tm = terminalManager as unknown as { getFullBuffer: (id: string) => { sessionId: string; buffer: string; snapshotThroughSeq: number } };
    const originalGetFullBuffer = tm.getFullBuffer.bind(terminalManager);
    tm.getFullBuffer = (sessionId: string) => ({ sessionId, buffer: `transcript-of-${sessionId}`, snapshotThroughSeq: 7 });

    try {
      await server.start();
      const master = await open({ Authorization: `Bearer ${server.getToken()}` });

      // The master socket reads the authoritative transcript — the same payload the
      // desktop renderer hydrates from after the broadcast lost its tail.
      const masterRead = await call(master, 'buf-master', 'antifan.terminalGetFullBuffer', { sessionId: 'session-alpha' });
      assert.strictEqual(masterRead.success, true, masterRead.error);
      const masterData = masterRead.data as { buffer?: string; snapshotThroughSeq?: number };
      assert.strictEqual(masterData.buffer, 'transcript-of-session-alpha');
      assert.strictEqual(masterData.snapshotThroughSeq, 7);

      // A companion grant with terminal.sync can hydrate its panes the same way.
      const grant: MobileSessionGrant = {
        grantToken: 'grant-transcript-read',
        sessionId: 'session-mobile',
        clientClass: 'mobile',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        revoked: false,
        allowedScopes: ['terminal.sync'],
      };
      (server as unknown as MobileGrantSurface).mobileGrants.set(grant.grantToken, grant);
      const mobile = await open({ Authorization: `Bearer ${grant.grantToken}` });

      const mobileRead = await call(mobile, 'buf-mobile', 'antifan.terminalGetFullBuffer', { sessionId: 'session-alpha' });
      assert.strictEqual(mobileRead.success, true, mobileRead.error);
      assert.strictEqual((mobileRead.data as { buffer?: string }).buffer, 'transcript-of-session-alpha');

      // Without the sync scope the method never reaches the manager.
      const narrow: MobileSessionGrant = { ...grant, grantToken: 'grant-narrow', allowedScopes: ['tabs.view'] };
      (server as unknown as MobileGrantSurface).mobileGrants.set(narrow.grantToken, narrow);
      const narrowSocket = await open({ Authorization: `Bearer ${narrow.grantToken}` });
      const narrowRead = await call(narrowSocket, 'buf-narrow', 'antifan.terminalGetFullBuffer', { sessionId: 'session-alpha' });
      assert.strictEqual(narrowRead.success, false);
      assert.match(narrowRead.error || '', /FORBIDDEN/);

      // Agent-owned sessions stay out of the companion plane even for reads.
      (mockHost as unknown as { getTerminalAgentAffinity?: (id: string) => unknown }).getTerminalAgentAffinity =
        (id: string) => (id === 'session-agent' ? { status: 'alive' } : undefined);
      const agentRead = await call(mobile, 'buf-agent', 'antifan.terminalGetFullBuffer', { sessionId: 'session-agent' });
      assert.strictEqual(agentRead.success, false);
      assert.match(agentRead.error || '', /TERMINAL_FORBIDDEN/);
    } finally {
      tm.getFullBuffer = originalGetFullBuffer;
      for (const socket of sockets) { try { socket.close(); } catch {} }
      server.dispose();
    }
  });
});

describe('Bridge startSession cwd and project scope validation', () => {
  class ProjectScopeHost extends EventEmitter {
    public readonly tabs: Array<{ id: string; url: string; title: string }> = [];
    public readonly createdTabs: Array<{ id: string; url: string; options?: Record<string, unknown> }> = [];
    private nextSeq = 1;

    constructor(private readonly tag: string) {
      super();
    }

    getTabList() {
      return this.tabs;
    }

    getActiveTabId() {
      return this.tabs[0]?.id ?? null;
    }

    hasTab(tabId?: string | null): boolean {
      return Boolean(tabId && this.tabs.some((t) => t.id === tabId));
    }

    createTab(url = 'about:blank', _activate = false, options?: Record<string, unknown>) {
      const id = `tab-${this.tag}-${this.nextSeq++}`;
      this.tabs.push({ id, url, title: this.tag });
      this.createdTabs.push({ id, url, options });
      return id;
    }

    closeTab(tabId: string) {
      const idx = this.tabs.findIndex((t) => t.id === tabId);
      if (idx >= 0) this.tabs.splice(idx, 1);
      return true;
    }
  }

  it('resolves project from cwd before minting, rejects mismatched projectId, and keeps ambient fallback for unmapped cwd', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-cwd-root-'));
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-proj-a-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-proj-b-'));
    const nestedB = path.join(dirB, 'packages', 'app');
    fs.mkdirSync(nestedB, { recursive: true });
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-bridge-outside-'));

    const runtime = new ControlPlaneRuntime({
      projectId: CONTROL_PLANE_DEFAULT_PROJECT_ID,
      workspaceId: CONTROL_PLANE_DEFAULT_WORKSPACE_ID,
      dataRoot,
    });
    await runtime.initialize();

    const projectA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projectB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');

    runtime.projects.registerProject({
      id: projectA,
      name: 'Project A',
      dataRoot,
      state: 'open',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    runtime.workspaces.register({
      id: wsA,
      projectId: projectA,
      rootPath: dirA,
      state: 'attached',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    runtime.projects.registerProject({
      id: projectB,
      name: 'Project B',
      dataRoot,
      state: 'open',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    runtime.workspaces.register({
      id: wsB,
      projectId: projectB,
      rootPath: dirB,
      state: 'attached',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const hostAmbient = new ProjectScopeHost('ambient');
    const hostA = new ProjectScopeHost('a');
    const hostB = new ProjectScopeHost('b');
    const server = new BridgeServer(
      hostAmbient as unknown as NativeTabHost,
      0,
      false,
      undefined,
      undefined,
      runtime.runs.attachments
    );
    server.setControlPlane(runtime);

    const mintRequests: Array<{ projectId?: string; terminalSessionId?: string; boundTabId?: string }> = [];
    server.setMintHostResolver(async (opts) => {
      mintRequests.push({
        projectId: opts.projectId,
        terminalSessionId: opts.terminalSessionId,
        boundTabId: opts.boundTabId,
      });
      if (opts.projectId === projectA) {
        return { host: hostA as unknown as NativeTabHost, capsuleId: 'capsule-a', projectId: projectA };
      }
      if (opts.projectId === projectB) {
        return { host: hostB as unknown as NativeTabHost, capsuleId: 'capsule-b', projectId: projectB };
      }
      return { host: hostAmbient as unknown as NativeTabHost };
    });

    const sockets: WebSocket[] = [];
    const openWs = async (headers: Record<string, string>) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.getPort()}`, { headers });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
      return socket;
    };

    const callRpc = (socket: WebSocket, id: string, method: string, params: Record<string, unknown>) =>
      new Promise<{ id: string; success: boolean; data?: Record<string, unknown>; error?: string }>((resolve) => {
        const onMessage = (raw: string | Buffer) => {
          const parsed = JSON.parse(raw.toString()) as {
            id?: string;
            success?: boolean;
            data?: Record<string, unknown>;
            error?: string;
          };
          if (parsed.id === id) {
            socket.off('message', onMessage);
            resolve({
              id: parsed.id,
              success: parsed.success === true,
              data: parsed.data,
              error: parsed.error,
            });
          }
        };
        socket.on('message', onMessage);
        socket.send(JSON.stringify({ id, method, params }));
      });

    try {
      const port = await server.start();
      const master = await openWs({ Authorization: `Bearer ${server.getToken()}` });

      const cwdOnlyRes = await callRpc(master, 'cwd-only-b', 'antifan.cli.startSession', {
        backendId: 'cli',
        cwd: nestedB,
        ownerPid: process.pid,
      });
      assert.strictEqual(cwdOnlyRes.success, true, cwdOnlyRes.error);
      assert.strictEqual(cwdOnlyRes.data?.projectId, projectB);
      assert.strictEqual(cwdOnlyRes.data?.workspaceId, wsB);
      assert.strictEqual(mintRequests.at(-1)?.projectId, projectB);
      assert.strictEqual(hostB.createdTabs.length, 1);
      assert.strictEqual(hostA.createdTabs.length, 0);
      assert.strictEqual(hostAmbient.createdTabs.length, 0);

      const matchingRes = await callRpc(master, 'cwd-match-b', 'antifan.cli.startSession', {
        backendId: 'cli',
        cwd: dirB,
        projectId: projectB,
        workspaceId: wsB,
        ownerPid: process.pid,
      });
      assert.strictEqual(matchingRes.success, true, matchingRes.error);
      assert.strictEqual(matchingRes.data?.projectId, projectB);
      assert.strictEqual(matchingRes.data?.workspaceId, wsB);
      assert.strictEqual(hostB.createdTabs.length, 2);

      const mintCountBeforeSpoof = mintRequests.length;
      const spoofedRes = await callRpc(master, 'cwd-spoof-a', 'antifan.cli.startSession', {
        backendId: 'cli',
        cwd: dirB,
        projectId: projectA,
        ownerPid: process.pid,
      });
      assert.strictEqual(spoofedRes.success, false);
      assert.strictEqual(spoofedRes.data?.code, 'PROJECT_MISMATCH');
      assert.match(spoofedRes.error || '', /PROJECT_MISMATCH/);
      assert.strictEqual(mintRequests.length, mintCountBeforeSpoof);
      assert.strictEqual(hostA.createdTabs.length, 0);
      assert.strictEqual(hostB.createdTabs.length, 2);

      const outsideSpoofRes = await callRpc(master, 'outside-spoof-a', 'antifan.cli.startSession', {
        backendId: 'cli',
        cwd: outsideDir,
        projectId: projectA,
        ownerPid: process.pid,
      });
      assert.strictEqual(outsideSpoofRes.success, false);
      assert.strictEqual(outsideSpoofRes.data?.code, 'PROJECT_MISMATCH');
      assert.strictEqual(mintRequests.length, mintCountBeforeSpoof);
      assert.strictEqual(hostA.createdTabs.length, 0);

      const outsideDefaultRes = await callRpc(master, 'outside-default', 'antifan.cli.startSession', {
        backendId: 'cli',
        cwd: outsideDir,
        ownerPid: process.pid,
      });
      assert.strictEqual(outsideDefaultRes.success, true, outsideDefaultRes.error);
      assert.strictEqual(outsideDefaultRes.data?.projectId, CONTROL_PLANE_DEFAULT_PROJECT_ID);
      assert.strictEqual(mintRequests.at(-1)?.projectId, undefined);
      assert.strictEqual(hostAmbient.createdTabs.length, 1);

      const challenge = await server.claimPairingChallenge('mcp');
      assert.ok(challenge?.code);
      const exchangeResp = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: challenge.code,
          clientClass: 'mcp',
          requestedGrant: 'eval',
          cwd: dirB,
        }),
      });
      assert.strictEqual(exchangeResp.status, 200);
      const paired = (await exchangeResp.json()) as {
        success: boolean;
        attachmentId: string;
        secret: string;
        projectId: string;
        workspaceId: string;
      };
      assert.strictEqual(paired.success, true);
      assert.strictEqual(paired.projectId, projectB);
      assert.strictEqual(paired.workspaceId, wsB);

      const pairedWs = await openWs({ 'x-antifan-attachment-secret': paired.secret });
      const mintCountBeforePairedSpoof = mintRequests.length;
      const pairedEscalate = await callRpc(pairedWs, 'paired-escalate', 'antifan.cli.startSession', {
        backendId: 'cli',
        attachmentId: paired.attachmentId,
        projectId: projectA,
        ownerPid: process.pid,
      });
      assert.strictEqual(pairedEscalate.success, false);
      assert.strictEqual(pairedEscalate.data?.code, 'PROJECT_MISMATCH');
      assert.strictEqual(mintRequests.length, mintCountBeforePairedSpoof);
      assert.strictEqual(hostA.createdTabs.length, 0);

      const pairedCwdMismatch = await callRpc(pairedWs, 'paired-cwd-a', 'antifan.cli.startSession', {
        backendId: 'cli',
        attachmentId: paired.attachmentId,
        cwd: dirA,
        ownerPid: process.pid,
      });
      assert.strictEqual(pairedCwdMismatch.success, false);
      assert.strictEqual(pairedCwdMismatch.data?.code, 'PROJECT_MISMATCH');
      assert.strictEqual(mintRequests.length, mintCountBeforePairedSpoof);

      const pairedValid = await callRpc(pairedWs, 'paired-valid-b', 'antifan.cli.startSession', {
        backendId: 'cli',
        attachmentId: paired.attachmentId,
        projectId: paired.projectId,
        workspaceId: paired.workspaceId,
        cwd: dirB,
        ownerPid: process.pid,
      });
      assert.strictEqual(pairedValid.success, true, pairedValid.error);
      assert.strictEqual(pairedValid.data?.projectId, projectB);
      assert.strictEqual(pairedValid.data?.workspaceId, wsB);
      assert.strictEqual(mintRequests.at(-1)?.projectId, projectB);
      assert.strictEqual(hostB.createdTabs.length, 3);
    } finally {
      for (const socket of sockets) {
        try { socket.close(); } catch {}
      }
      server.dispose();
      try { fs.rmSync(dataRoot, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(dirA, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(dirB, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {}
    }
  });
});
