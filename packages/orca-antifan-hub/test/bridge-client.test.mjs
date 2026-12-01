import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { WebSocketServer } from 'ws';
import {
  BridgeClient,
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

async function startMockBridgeServer({ requirePairing = true, directToken = '' } = {}) {
  const secret = 'secret_att_test_999';
  const attachmentId = 'attachment-00000000-0000-4000-8000-000000000099';
  let currentRev = 'rev-1';
  let inspecting = false;
  let activeTabId = 'tab-1';
  let staleOnce = false;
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
