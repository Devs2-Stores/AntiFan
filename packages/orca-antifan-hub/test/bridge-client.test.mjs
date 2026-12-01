import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { WebSocketServer } from 'ws';
import {
  BridgeClient,
  BridgeRpcError,
  discoverBridgeCandidates,
  isBridgeAlive,
  isPidAlive,
  redactBridgeSecrets,
  validateWebHubUrl,
} from '../worker.mjs';

const TEMP_DIRS = [];

function makeTempDataRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-antifan-bridge-'));
  TEMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  return dir;
}

after(() => {
  for (const dir of TEMP_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockBridgeServer({
  requirePairing = true,
  directToken = '',
  appearanceMode = 'ok',
  reloadStaleOnce = false,
  hangMethods = [],
} = {}) {
  const secret = 'secret_att_test_999';
  const attachmentId = 'attachment-00000000-0000-4000-8000-000000000099';
  let currentRev = 'rev-1';
  let inspecting = false;
  let activeTabId = 'tab-1';
  let staleOnce = false;
  let reloadStalePending = reloadStaleOnce;
  const hangSet = new Set(hangMethods);
  const appearances = new Map();
  const tabs = [
    { id: 'tab-1', title: 'Home', url: 'https://demo.myharavan.com/', active: true },
    { id: 'tab-2', title: 'Product', url: 'https://demo.myharavan.com/products/ao', active: false },
  ];
  const calls = [];
  let revCounter = 1;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (reqUrl.pathname === '/api/pairing/challenge' && req.method === 'POST') {
        calls.push({ type: 'http', path: reqUrl.pathname });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, code: 'pair_code_123', expiresAt: Date.now() + 60_000 }));
        return;
      }
      if (reqUrl.pathname === '/api/pairing/exchange' && req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        calls.push({ type: 'http', path: reqUrl.pathname, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            attachmentId,
            secret,
            authorityRevision: currentRev,
            grant: body.requestedGrant || 'write',
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/status' && req.method === 'GET') {
        const auth = req.headers.authorization || '';
        const expected = requirePairing ? `Bearer ${secret}` : `Bearer ${directToken}`;
        if (auth !== expected) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        calls.push({ type: 'http', path: '/status' });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            active: true,
            health: 'listening',
            activeTabId,
            tabCount: tabs.length,
            inspecting,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    const auth = req.headers.authorization || '';
    const expected = requirePairing ? `Bearer ${secret}` : `Bearer ${directToken}`;
    if (auth !== expected) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const { id, method, params } = msg;
      calls.push({ type: 'ws', method, params });

      if (hangSet.has(method)) {
        return;
      }

      if (method === 'antifan.project.setAppearance') {
        if (staleOnce) {
          staleOnce = false;
          ws.send(
            JSON.stringify({
              id,
              success: false,
              data: { code: 'AUTHORITY_STALE', message: 'AUTHORITY_STALE: rotated' },
              error: 'AUTHORITY_STALE: rotated',
            }),
          );
          return;
        }
        if (appearanceMode === 'unknown_method') {
          ws.send(JSON.stringify({ id, success: false, error: `Unknown bridge method: ${method}` }));
          return;
        }
        if (appearanceMode === 'capability_not_found') {
          ws.send(
            JSON.stringify({
              id,
              success: false,
              data: { code: 'CAPABILITY_NOT_FOUND' },
              error: 'CAPABILITY_NOT_FOUND: appearance RPC unavailable',
            }),
          );
          return;
        }
        const projectId = String(params?.projectId || '');
        if (params?.orcaTarget === null) {
          appearances.delete(projectId);
          ws.send(JSON.stringify({ id, success: true, data: { status: 'UPDATED', projectId } }));
          return;
        }
        const orcaTarget = String(params?.orcaTarget || '');
        appearances.set(projectId, { orcaTarget });
        ws.send(
          JSON.stringify({
            id,
            success: true,
            data: { status: 'UPDATED', projectId, orcaTarget },
          }),
        );
        return;
      }

      if (method === 'antifan.capability.dispatch') {
        if (staleOnce) {
          staleOnce = false;
          ws.send(
            JSON.stringify({
              id,
              success: false,
              data: { code: 'AUTHORITY_STALE', message: 'AUTHORITY_STALE: rotated' },
              error: 'AUTHORITY_STALE: rotated',
            }),
          );
          return;
        }

        revCounter += 1;
        currentRev = `rev-${revCounter}`;
        const capName = params?.name;
        const capParams = params?.params || {};

        if (capName === 'browser.list-tabs') {
          ws.send(
            JSON.stringify({
              id,
              success: true,
              data: {
                data: tabs.map((t) => ({ ...t, active: t.id === activeTabId })),
                replacementAuthorityRevision: currentRev,
              },
            }),
          );
          return;
        }
        if (capName === 'browser.open-tab') {
          const newId = `tab-${tabs.length + 1}`;
          tabs.push({ id: newId, title: 'New Tab', url: capParams.url, active: true });
          activeTabId = newId;
          ws.send(
            JSON.stringify({
              id,
              success: true,
              data: {
                data: { tabId: newId },
                replacementAuthorityRevision: currentRev,
              },
            }),
          );
          return;
        }
        if (capName === 'browser.rebind-target') {
          ws.send(
            JSON.stringify({
              id,
              success: true,
              data: {
                data: { success: true, tabId: capParams.tabId },
                replacementAuthorityRevision: currentRev,
              },
            }),
          );
          return;
        }
        if (capName === 'browser.switch-tab') {
          activeTabId = capParams.tabId;
          ws.send(
            JSON.stringify({
              id,
              success: true,
              data: {
                data: { switched: true, tabId: capParams.tabId },
                replacementAuthorityRevision: currentRev,
              },
            }),
          );
          return;
        }
        if (capName === 'browser.reload') {
          if (reloadStalePending) {
            reloadStalePending = false;
            ws.send(
              JSON.stringify({
                id,
                success: false,
                data: { code: 'TARGET_STALE', message: 'TARGET_STALE: document navigated' },
                error: 'TARGET_STALE: document navigated',
              }),
            );
            return;
          }
          ws.send(
            JSON.stringify({
              id,
              success: true,
              data: {
                data: { reloaded: true },
                replacementAuthorityRevision: currentRev,
              },
            }),
          );
          return;
        }
        if (capName === 'browser.toggle-inspect') {
          inspecting = !inspecting;
          ws.send(
            JSON.stringify({
              id,
              success: true,
              data: {
                data: { inspecting },
                replacementAuthorityRevision: currentRev,
              },
            }),
          );
          return;
        }
      }

      if (!requirePairing) {
        if (method === 'antifan.getTabs') {
          ws.send(JSON.stringify({ id, success: true, data: { tabs, activeTabId } }));
          return;
        }
        if (method === 'antifan.openTab') {
          const newId = `tab-${tabs.length + 1}`;
          tabs.push({ id: newId, title: 'Direct Tab', url: params.url, active: true });
          activeTabId = newId;
          ws.send(JSON.stringify({ id, success: true, data: { tabId: newId } }));
          return;
        }
        if (method === 'antifan.switchTab') {
          activeTabId = params.tabId;
          ws.send(JSON.stringify({ id, success: true, data: { switched: true } }));
          return;
        }
        if (method === 'antifan.reload') {
          ws.send(JSON.stringify({ id, success: true, data: { reloaded: true } }));
          return;
        }
        if (method === 'antifan.toggleInspect') {
          inspecting = !inspecting;
          ws.send(JSON.stringify({ id, success: true, data: { inspecting } }));
          return;
        }
      }

      ws.send(JSON.stringify({ id, success: false, error: `UNKNOWN_METHOD: ${method}` }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    port,
    calls,
    appearances,
    secret,
    setStaleOnce(val) {
      staleOnce = val;
    },
    async close() {
      for (const client of wss.clients) {
        try {
          client.close();
        } catch {}
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('discovery validates loopback hosts, pid liveness, health ranking, and strips tokens', () => {
  const dataRoot = makeTempDataRoot();

  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(-1), null);
  assert.equal(isPidAlive(0), null);

  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge.json'),
    JSON.stringify({
      host: '192.168.1.10',
      port: 20129,
      pid: process.pid,
      health: 'listening',
      token: 'leaked_token_1',
    }),
    'utf8',
  );
  // Non-loopback host is rejected completely
  assert.equal(discoverBridgeCandidates(dataRoot).length, 0);
  assert.equal(isBridgeAlive(dataRoot), false);

  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: 20129,
      pid: process.pid,
      health: 'down',
      startedAt: 1000,
      isDev: false,
      token: 'secret_should_never_leak',
    }),
    'utf8',
  );
  assert.equal(isBridgeAlive(dataRoot), false);

  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge-dev.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: 20130,
      pid: process.pid,
      health: 'listening',
      startedAt: 2000,
      isDev: true,
      token: 'secret_dev_should_never_leak',
    }),
    'utf8',
  );

  const candidates = discoverBridgeCandidates(dataRoot);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].port, 20130);
  assert.equal(candidates[0].hasToken, true);
  assert.equal('token' in candidates[0], false);
  assert.equal(isBridgeAlive(dataRoot), true);
});

test('validateWebHubUrl normalizes safe URLs and rejects unsafe schemes', () => {
  assert.deepEqual(validateWebHubUrl('example.com/shop'), {
    ok: true,
    url: 'https://example.com/shop',
  });
  assert.deepEqual(validateWebHubUrl('localhost:3000/preview'), {
    ok: true,
    url: 'http://localhost:3000/preview',
  });
  assert.deepEqual(validateWebHubUrl('about:blank'), {
    ok: true,
    url: 'about:blank',
  });
  assert.equal(validateWebHubUrl('javascript:alert(1)').ok, false);
  assert.equal(validateWebHubUrl('file:///C:/secret.txt').ok, false);
  assert.equal(validateWebHubUrl('   ').ok, false);
});

test('redactBridgeSecrets strips Bearer tokens, query params, and JSON secrets', () => {
  const sanitized = redactBridgeSecrets(
    'Failed Bearer abc.def-123 at ?token=xyz&secret=999 {"secret":"topsecret","code":"1234"}',
  );
  assert.equal(sanitized.includes('abc.def-123'), false);
  assert.equal(sanitized.includes('xyz'), false);
  assert.equal(sanitized.includes('topsecret'), false);
  assert.equal(sanitized.includes('1234'), false);
});

test('BridgeClient pairs over HTTP/WS, dispatches capabilities, handles authority rotation, and cleans up', async () => {
  const mock = await startMockBridgeServer({ requirePairing: true });
  const dataRoot = makeTempDataRoot();

  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge-dev.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: mock.port,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      isDev: true,
    }),
    'utf8',
  );

  const client = new BridgeClient({ dataRoot, cwd: 'E:/Work/themes/demo' });
  try {
    const initialTabs = await client.listTabs();
    assert.equal(initialTabs.tabs.length, 2);
    assert.equal(initialTabs.activeTabId, 'tab-1');

    const opened = await client.openUrl('demo.myharavan.com/cart');
    assert.equal(opened.ok, true);
    assert.equal(opened.url, 'https://demo.myharavan.com/cart');
    assert.equal(opened.tabId, 'tab-3');

    const switched = await client.switchTab('tab-2');
    assert.deepEqual(switched, { ok: true, tabId: 'tab-2' });

    const reloaded = await client.reloadTab('tab-2');
    assert.deepEqual(reloaded, { ok: true, tabId: 'tab-2' });

    const toggled = await client.toggleInspect();
    assert.deepEqual(toggled, { ok: true, inspecting: true });

    // Force one AUTHORITY_STALE refusal -> client automatically re-pairs and succeeds
    mock.setStaleOnce(true);
    const liveStatus = await client.getLiveStatus();
    assert.equal(liveStatus.alive, true);
    assert.equal(liveStatus.inspecting, true);
    assert.equal(liveStatus.mode, 'pairing');

    const rebindCall = mock.calls.find(
      (c) => c.type === 'ws' && c.method === 'antifan.capability.dispatch' && c.params?.name === 'browser.rebind-target',
    );
    assert.ok(rebindCall);
    assert.deepEqual(rebindCall.params.params, { tabId: 'tab-2' });
  } finally {
    client.dispose();
    await mock.close();
  }
});

test('BridgeClient supports direct-token mode when discovery provides token', async () => {
  const token = 'direct_token_test_123';
  const mock = await startMockBridgeServer({ requirePairing: false, directToken: token });
  const dataRoot = makeTempDataRoot();

  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: mock.port,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      isDev: false,
      token,
    }),
    'utf8',
  );

  const client = new BridgeClient({ dataRoot });
  try {
    const listed = await client.listTabs();
    assert.equal(listed.tabs.length, 2);
    const opened = await client.openUrl('https://direct.example.com');
    assert.equal(opened.tabId, 'tab-3');
    const toggled = await client.toggleInspect();
    assert.equal(toggled.inspecting, true);
    const status = await client.getLiveStatus();
    assert.equal(status.mode, 'direct-token');
  } finally {
    client.dispose();
    await mock.close();
  }
});

test('BridgeClient.setProjectAppearance syncs via WS RPC, retries AUTHORITY_STALE, and preserves CAPABILITY_NOT_FOUND/UNKNOWN_METHOD', async () => {
  const projectId = 'project-00000000-0000-4000-8000-000000000101';
  const mock = await startMockBridgeServer({ requirePairing: true });
  const dataRoot = makeTempDataRoot();

  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge-dev.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: mock.port,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      isDev: true,
    }),
    'utf8',
  );

  const client = new BridgeClient({ dataRoot });
  try {
    mock.setStaleOnce(true);
    const bound = await client.setProjectAppearance({
      projectId,
      orcaTarget: 'orca_session_id:11111111-1111-4111-8111-111111111111',
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.projectId, projectId);
    assert.equal(bound.orcaTarget, 'orca_session_id:11111111-1111-4111-8111-111111111111');
    assert.equal(mock.appearances.get(projectId)?.orcaTarget, 'orca_session_id:11111111-1111-4111-8111-111111111111');

    const cleared = await client.setProjectAppearance({ projectId, orcaTarget: null });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.orcaTarget, undefined);
    assert.equal(mock.appearances.has(projectId), false);
  } finally {
    client.dispose();
    await mock.close();
  }

  for (const [mode, expectedCode] of [
    ['unknown_method', 'UNKNOWN_METHOD'],
    ['capability_not_found', 'CAPABILITY_NOT_FOUND'],
  ]) {
    const oldMock = await startMockBridgeServer({ requirePairing: true, appearanceMode: mode });
    const oldRoot = makeTempDataRoot();
    fs.writeFileSync(
      path.join(oldRoot, 'config', 'bridge-dev.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: oldMock.port,
        pid: process.pid,
        health: 'listening',
        startedAt: Date.now(),
        isDev: true,
      }),
      'utf8',
    );
    const oldClient = new BridgeClient({ dataRoot: oldRoot });
    try {
      await assert.rejects(
        () => oldClient.setProjectAppearance({ projectId, orcaTarget: 'term_1' }),
        (err) => err instanceof BridgeRpcError && err.code === expectedCode,
      );
    } finally {
      oldClient.dispose();
      await oldMock.close();
    }
  }
});

test('BridgeClient.reloadTab auto-rebinds once on TARGET_STALE', async () => {
  const mock = await startMockBridgeServer({ requirePairing: true, reloadStaleOnce: true });
  const dataRoot = makeTempDataRoot();
  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge-dev.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: mock.port,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      isDev: true,
    }),
    'utf8',
  );

  const client = new BridgeClient({ dataRoot });
  try {
    // Bind tab-1 first so reloadTab hits the cached boundTabId path
    await client.switchTab('tab-1');
    mock.calls.length = 0;

    const reloaded = await client.reloadTab('tab-1');
    assert.deepEqual(reloaded, { ok: true, tabId: 'tab-1' });

    const rebinds = mock.calls.filter(
      (c) => c.type === 'ws' && c.method === 'antifan.capability.dispatch' && c.params?.name === 'browser.rebind-target',
    );
    const reloads = mock.calls.filter(
      (c) => c.type === 'ws' && c.method === 'antifan.capability.dispatch' && c.params?.name === 'browser.reload',
    );
    assert.equal(rebinds.length, 1);
    assert.equal(reloads.length, 2);
  } finally {
    client.dispose();
    await mock.close();
  }
});

test('BridgeClient.resetConnection handles CONNECTING WebSocket safely and rejects pending RPCs immediately', async () => {
  // 1. Pending in-flight RPC rejects immediately instead of hanging for timeoutMs (8s)
  const hangMock = await startMockBridgeServer({
    requirePairing: false,
    directToken: 'tok-hang',
    hangMethods: ['antifan.getTabs'],
  });
  const dataRoot = makeTempDataRoot();
  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: hangMock.port,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      token: 'tok-hang',
    }),
    'utf8',
  );

  const client = new BridgeClient({ dataRoot, timeoutMs: 8000 });
  try {
    // Establish connection cleanly first via toggleInspect
    await client.toggleInspect();

    const startedAt = Date.now();
    const pendingPromise = client.listTabs();
    await new Promise((resolve) => setTimeout(resolve, 40));
    client.resetConnection();

    await assert.rejects(
      () => pendingPromise,
      (err) => err instanceof Error && err.message.includes('WS_CLOSED: connection reset'),
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1000, `Expected immediate rejection (<1000ms), took ${elapsed}ms`);
  } finally {
    client.dispose();
    await hangMock.close();
  }

  // 2. Socket stuck in CONNECTING state: resetConnection() must not throw unhandled 'error' event
  const acceptedSockets = [];
  const rawTcpServer = net.createServer((sock) => {
    acceptedSockets.push(sock);
    // Intentionally never reply to HTTP Upgrade so client WebSocket stays CONNECTING.
  });
  await new Promise((resolve) => rawTcpServer.listen(0, '127.0.0.1', resolve));
  const rawPort = rawTcpServer.address().port;

  const connectingRoot = makeTempDataRoot();
  fs.writeFileSync(
    path.join(connectingRoot, 'config', 'bridge.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: rawPort,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      token: 'tok-connecting',
    }),
    'utf8',
  );

  const connectingClient = new BridgeClient({ dataRoot: connectingRoot, timeoutMs: 5000 });
  try {
    const connectPromise = connectingClient.listTabs();
    // Wait until TCP socket arrives on the raw server (WebSocket is in CONNECTING state)
    for (let i = 0; i < 40 && acceptedSockets.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(acceptedSockets.length >= 1, 'Expected WebSocket client to reach TCP server');

    connectingClient.resetConnection();
    await assert.rejects(() => connectPromise);
    // Allow microtasks/nextTick to flush any late socket error events
    await new Promise((resolve) => setTimeout(resolve, 40));
  } finally {
    connectingClient.dispose();
    for (const s of acceptedSockets) s.destroy();
    await new Promise((resolve) => rawTcpServer.close(resolve));
  }
});

test('BridgeClient.dispose cancels in-flight ensureConnected via connectionEpoch without leaking WS', async () => {
  let wsConnections = 0;
  let releaseExchange;
  const exchangeGate = new Promise((resolve) => {
    releaseExchange = resolve;
  });

  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      if (req.url === '/api/pairing/challenge') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, code: 'c-slow', expiresAt: Date.now() + 60_000 }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        await exchangeGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            success: true,
            attachmentId: 'att-epoch',
            secret: 'sec-epoch',
            authorityRevision: 'rev-1',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  const wss = new WebSocketServer({ server });
  wss.on('connection', () => {
    wsConnections += 1;
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const dataRoot = makeTempDataRoot();
  fs.writeFileSync(
    path.join(dataRoot, 'config', 'bridge-dev.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port,
      pid: process.pid,
      health: 'listening',
      startedAt: Date.now(),
      isDev: true,
    }),
    'utf8',
  );

  const client = new BridgeClient({ dataRoot, timeoutMs: 4000 });
  try {
    const inFlight = client.listTabs();
    await new Promise((resolve) => setTimeout(resolve, 40));
    client.dispose();
    releaseExchange();

    await assert.rejects(
      () => inFlight,
      (err) => err instanceof Error && /WS_CLOSED|dispose|reset|MCP_BRIDGE_OFFLINE/.test(err.message),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(wsConnections, 0, 'Disposed BridgeClient must abort before opening WebSocket');
    assert.equal(wss.clients.size, 0);
  } finally {
    client.dispose();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});
