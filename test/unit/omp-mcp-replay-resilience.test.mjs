// omp-mcp-replay-resilience.test.mjs - regression tests for dispatch socket keepalive,
// heavy RPC classification, attachment reuse budget, and idempotent/read-alias replay
// across recovered attachments without mutating READ_SAFE_CAPABILITIES parity.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');
const proxyMod = require(PROXY);

const ISOLATED_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-replay-test-'));
test.after(() => {
  fs.rmSync(ISOLATED_DATA_ROOT, { recursive: true, force: true });
});

function childEnv(port, extra = {}) {
  const env = {
    ...process.env,
    ANTIFAN_MCP_BOOTSTRAP: JSON.stringify({
      port,
      host: '127.0.0.1',
      token: 'old-secret',
      secret: 'old-secret',
      attachmentId: 'att-old-1',
      authorityRevision: 1,
      tabId: 'tab-1',
      runId: 'run-old',
      attemptId: 'attempt-old',
      projectId: 'proj-1',
      workspaceId: 'ws-1',
    }),
    ...extra,
  };
  for (const key of Object.keys(env)) {
    if (/^ANTIFAN_(TERMINAL|BRIDGE|BOUND|ATTACHMENT|AUTHORITY|RUN_ID|ATTEMPT|PROJECT|WORKSPACE|OWNER|DATA|CONFIG)/.test(key)) {
      delete env[key];
    }
  }
  env.ANTIFAN_DATA_ROOT = ISOLATED_DATA_ROOT;
  env.ANTIFAN_CONFIG_DIR = path.join(ISOLATED_DATA_ROOT, 'config');
  env.ANTIFAN_BOUND_TAB_ID = 'tab-1';
  env.ANTIFAN_TERMINAL_SESSION_ID = 'terminal-replay-test';
  Object.assign(env, extra);
  return env;
}

function openProxy(env) {
  const child = spawn(process.execPath, [PROXY], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          entry.resolve(msg);
        }
      } catch {}
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  const timers = new Set();
  const exitPromise = new Promise((resolve) => {
    child.once('close', () => resolve());
  });
  child.once('close', () => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.t);
      timers.delete(entry.t);
      pending.delete(id);
      entry.reject(new Error(`Proxy exited before responding to ${id}`));
    }
  });
  const response = (id, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        timers.delete(t);
        pending.delete(id);
        reject(new Error(`Timed out waiting for response ${id}`));
      }, timeoutMs);
      t.unref?.();
      timers.add(t);
      pending.set(id, {
        t,
        resolve(msg) {
          clearTimeout(t);
          timers.delete(t);
          resolve(msg);
        },
        reject,
      });
    });
  return {
    child,
    send,
    response,
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      await Promise.race([
        exitPromise,
        new Promise((r) => {
          const t = setTimeout(r, 2_000);
          t.unref?.();
        }),
      ]);
    },
    async initialize() {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      await response(1);
    },
  };
}

function startRotatingAttachmentBridge(record) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        res.end(JSON.stringify({ success: true, code: 'ch-' + crypto.randomUUID() }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        res.end(JSON.stringify({
          success: true,
          secret: 'new-secret',
          attachmentId: 'att-new-2',
          authorityRevision: 1,
          tabId: 'tab-1',
          runId: 'run-2',
          attemptId: 'attempt-2',
          projectId: 'proj-1',
          workspaceId: 'ws-1',
          grant: 'write',
        }));
        return;
      }
      res.end(JSON.stringify({ success: false }));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  let oldDispatchDropped = false;
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers['authorization'] || '';
    if (auth === 'Bearer old-secret' && !oldDispatchDropped) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return;
    }
    if (auth === 'Bearer new-secret') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return;
    }
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
  });

  wss.on('connection', (ws, req) => {
    const isOld = req.headers.authorization === 'Bearer old-secret';
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      record.push({ isOld, method: msg.method, name: msg.params?.name, attachmentId: msg.params?.attachmentId });
      if (isOld && msg.method === 'antifan.capability.dispatch') {
        // Drop the socket right after receiving the dispatch so transmitted === true
        // and autoheal rotates to a new attachmentId.
        oldDispatchDropped = true;
        ws.close(4001, 'attachment rotated');
        return;
      }
      if (msg.method === 'antifan.cli.renewSession') {
        ws.send(JSON.stringify({ id: msg.id, success: true, data: { authorityRevision: 1 } }));
        return;
      }
      if (msg.method === 'antifan.cli.startSession') {
        ws.send(JSON.stringify({
          id: msg.id,
          success: true,
          data: {
            secret: 'new-secret',
            attachmentId: 'att-new-2',
            tabId: 'tab-1',
            authorityRevision: 1,
          },
        }));
        return;
      }
      if (msg.method === 'antifan.capability.dispatch') {
        if (msg.params?.name === 'browser.list-tabs') {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { tabs: [{ id: 'tab-1', attached: true, affiliated: true }] }, authorityRevision: 1 } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { ok: true, name: msg.params.name }, authorityRevision: 1 } }));
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        wss,
        port: addr.port,
        async close() {
          for (const client of wss.clients) {
            try { client.terminate(); } catch {}
          }
          await new Promise((r) => wss.close(() => r()));
          server.closeAllConnections();
          await new Promise((r) => server.close(r));
        },
      });
    });
  });
}

test('isHeavyRpcName classifies long-running calls and rejects lightweight reads', () => {
  for (const name of [
    'anti.browser.navigate',
    'browser.navigate',
    'anti.browser.evaluate',
    'browser.eval',
    'anti.screenshot.viewport',
    'browser.screenshot',
    'anti.browser.reload',
  ]) {
    assert.equal(proxyMod.isHeavyRpcName(name), true, `expected ${name} to be classified as heavy RPC`);
  }
  for (const name of [
    'anti.browser.tabs.list',
    'anti.browser.tabs.get',
    'anti.browser.get_viewport',
    'anti.agent.cursor.click',
    '',
    null,
  ]) {
    assert.equal(proxyMod.isHeavyRpcName(name), false, `expected ${String(name)} NOT to be classified as heavy RPC`);
  }
});

test('isReplaySafeAcrossAttachment resolves aliases without 2nd arg and covers media freeze without polluting READ_SAFE_CAPABILITIES', () => {
  assert.equal(typeof proxyMod.isReplaySafeAcrossAttachment, 'function', 'isReplaySafeAcrossAttachment must be exported');
  // Parity guard: READ_SAFE_CAPABILITIES must NOT contain idempotent-write tools
  assert.equal(Boolean(proxyMod.READ_SAFE_CAPABILITIES['anti.browser.set_viewport']), false);
  assert.equal(Boolean(proxyMod.READ_SAFE_CAPABILITIES['anti.browser.dump_dom']), false);
  assert.equal(Boolean(proxyMod.READ_SAFE_CAPABILITIES['anti.media.freeze']), false);
  // Idempotent-write tools and read aliases are replay-safe across attachment rotation (testing alias resolution with 1 arg)
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.browser.set_viewport'), true);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.browser.dump_dom'), true);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.media.freeze'), true);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('browser.media-freeze'), true);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('artifact_read'), true);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti_browser_tabs_list'), true);
  // Non-idempotent writes remain fail-closed
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.sheet.write_cell', 'anti.sheet.write_cell'), false);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.agent.cursor.click', 'browser.agent-click'), false);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.agent.cursor.click'), false);
});

test('dispatch socket keepalive detects stale half-open sockets and terminates them when pong is missed', async () => {
  const prevPing = process.env.ANTIFAN_DISPATCH_PING_MS;
  const prevPong = process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS;
  process.env.ANTIFAN_DISPATCH_PING_MS = '250';
  process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS = '120';
  try {
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen(null), false);
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen({ _pingSentAt: 0 }), false);
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen({ _pingSentAt: Date.now() }), false);
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen({ _pingSentAt: Date.now() - 500 }), true);

    const listeners = new Map();
    let pingCount = 0;
    let terminated = false;
    const fakeWs = {
      readyState: 1,
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      once(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      ping() {
        pingCount += 1;
      },
      terminate() {
        terminated = true;
        this.readyState = 3;
      },
      close() {
        this.readyState = 3;
      },
    };
    proxyMod.wireDispatchSocket(fakeWs);
    try {
      await new Promise((r) => setTimeout(r, 700));
      assert.ok(pingCount >= 1, `expected at least one keepalive ping, got ${pingCount}`);
      assert.equal(terminated, true, 'half-open dispatch socket with no pong must be terminated');
    } finally {
      proxyMod.stopDispatchPing(fakeWs);
    }
  } finally {
    if (prevPing === undefined) delete process.env.ANTIFAN_DISPATCH_PING_MS;
    else process.env.ANTIFAN_DISPATCH_PING_MS = prevPing;
    if (prevPong === undefined) delete process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS;
    else process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS = prevPong;
  }
});

test('dispatch socket with a request in flight survives a missed pong, idle one does not', () => {
  const prev = process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS;
  process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS = '120';
  const ws = { readyState: 1, _pingSentAt: Date.now() - 500 };
  try {
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen(ws), true, 'idle socket past pong deadline is half-open');
    proxyMod.pendingDispatchCalls.set('inflight-test', { ws });
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen(ws), false, 'in-flight request keeps the socket alive');
    proxyMod.pendingDispatchCalls.delete('inflight-test');
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen(ws), true);
    delete process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS;
    assert.equal(proxyMod.isDispatchSocketStaleHalfOpen({ _pingSentAt: Date.now() - 20_000 }), false, 'default pong timeout is 30s');
  } finally {
    proxyMod.pendingDispatchCalls.delete('inflight-test');
    if (prev === undefined) delete process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS;
    else process.env.ANTIFAN_DISPATCH_PONG_TIMEOUT_MS = prev;
  }
});

test('tryReuseLiveAttachment retries once after a transient renew timeout and falls back immediately on 4001 auth refusal', async () => {
  let renewAttempts = 0;
  let challengeCalls = 0;
  let firstDispatchDropped = false;
  let authRefusalMode = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        challengeCalls += 1;
        res.end(JSON.stringify({ success: true, code: 'ch-fallback' }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        res.end(JSON.stringify({
          success: true,
          secret: 'new-secret-after-4001',
          attachmentId: 'att-new-after-4001',
          authorityRevision: 3,
          tabId: 'tab-1',
          runId: 'run-3',
          attemptId: 'attempt-3',
          projectId: 'proj-1',
          workspaceId: 'ws-1',
          grant: 'write',
        }));
        return;
      }
      res.end(JSON.stringify({ success: false }));
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers['authorization'];
    if (auth === 'Bearer old-secret' || auth === 'Bearer new-secret-after-4001') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      return;
    }
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
  });
  wss.on('connection', (ws, req) => {
    const isOld = req.headers['authorization'] === 'Bearer old-secret';
    if (authRefusalMode) {
      // Initial dispatch with old-secret drops with 4001 -> autoheal calls tryReuseLiveAttachment ->
      // renewSession also gets 4001 -> must NOT retry reuse twice and must fall back to pairing.
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (isOld && msg.method === 'antifan.capability.dispatch') {
          ws.close(4001, 'revoked');
          return;
        }
        if (msg.method === 'antifan.cli.renewSession') {
          if (msg.id === 'hb') {
            ws.send(JSON.stringify({ id: msg.id, success: true, data: { authorityRevision: 3 } }));
            return;
          }
          if (isOld) {
            renewAttempts += 1;
            ws.close(4001, 'revoked');
          } else {
            ws.send(JSON.stringify({ id: msg.id, success: true, data: { authorityRevision: 3 } }));
          }
          return;
        }
        if (msg.method === 'antifan.cli.startSession') {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { secret: 'new-secret-after-4001', attachmentId: 'att-new-after-4001', tabId: 'tab-1', authorityRevision: 3 } }));
          return;
        }
        if (msg.method === 'antifan.capability.dispatch') {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { tabs: [{ id: 'tab-1', attached: true }] }, authorityRevision: 3 } }));
        }
      });
      return;
    }
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === 'antifan.capability.dispatch' && !firstDispatchDropped) {
        firstDispatchDropped = true;
        ws.terminate();
        return;
      }
      if (msg.method === 'antifan.cli.renewSession') {
        if (msg.id === 'hb') {
          ws.send(JSON.stringify({ id: msg.id, success: true, data: { authorityRevision: 1 } }));
          return;
        }
        renewAttempts += 1;
        if (renewAttempts === 1) {
          // Stall first renew attempt past ANTIFAN_REUSE_RENEW_MS so the retry path fires.
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, success: true, data: { authorityRevision: 2 } }));
        return;
      }
      if (msg.method === 'antifan.capability.dispatch') {
        ws.send(JSON.stringify({ id: msg.id, success: true, data: { data: { tabs: [{ id: 'tab-1', attached: true }] }, authorityRevision: 2 } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const cfgDir = path.join(ISOLATED_DATA_ROOT, 'config-reuse');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'bridge-dev.json'), JSON.stringify({ port, host: '127.0.0.1', pid: process.pid, isDev: true, health: 'listening', updatedAt: Date.now() }), 'utf8');

  try {
    const proxy = openProxy(childEnv(port, {
      ANTIFAN_CONFIG_DIR: cfgDir,
      ANTIFAN_REUSE_CONNECT_MS: '500',
      ANTIFAN_REUSE_RENEW_MS: '250',
    }));
    try {
      await proxy.initialize();
      proxy.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'anti.browser.tabs.list', arguments: {} },
      });
      const reply = await proxy.response(2, 10_000);
      assert.notEqual(reply.result?.isError, true, `expected reuse retry success, got: ${JSON.stringify(reply)}`);
      assert.equal(renewAttempts, 2, 'transient renew timeout must retry live attachment reuse once');
      assert.equal(challengeCalls, 0, 'successful reuse retry must avoid falling back to full pairing');
    } finally {
      await proxy.close();
    }

    // Now verify 4001 auth refusal does NOT retry reuse and immediately falls back to pairing.
    renewAttempts = 0;
    challengeCalls = 0;
    authRefusalMode = true;
    const proxy2 = openProxy(childEnv(port, {
      ANTIFAN_CONFIG_DIR: cfgDir,
      ANTIFAN_REUSE_CONNECT_MS: '500',
      ANTIFAN_REUSE_RENEW_MS: '500',
    }));
    try {
      await proxy2.initialize();
      proxy2.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'anti.browser.tabs.list', arguments: {} },
      });
      const reply2 = await proxy2.response(2, 10_000);
      assert.notEqual(reply2.result?.isError, true, `expected pairing fallback after 4001 refusal, got: ${JSON.stringify(reply2)}`);
      assert.ok(renewAttempts <= 1, `4001 auth refusal must not retry reuse twice (got ${renewAttempts})`);
      assert.ok(challengeCalls >= 1, '4001 auth refusal must fall back to pairing challenge');
    } finally {
      await proxy2.close();
    }
  } finally {
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    await new Promise((r) => wss.close(() => r()));
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('idempotent anti.browser.set_viewport replays cleanly across attachment rotation instead of EXECUTION_UNCERTAIN', async () => {
  const record = [];
  const bridge = await startRotatingAttachmentBridge(record);
  const proxy = openProxy(childEnv(bridge.port));
  try {
    await proxy.initialize();
    proxy.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'anti.browser.set_viewport', arguments: { width: 1280, height: 800 } },
    });
    const reply = await proxy.response(2);
    assert.notEqual(reply.result?.isError, true, `expected replay success, got: ${JSON.stringify(reply.result)}`);
    const oldDispatches = record.filter((r) => r.isOld && r.method === 'antifan.capability.dispatch' && r.name === 'browser.set-viewport');
    const newDispatches = record.filter((r) => !r.isOld && r.method === 'antifan.capability.dispatch' && r.name === 'browser.set-viewport');
    assert.equal(oldDispatches.length, 1, 'initial frame must be transmitted on old attachment');
    assert.equal(newDispatches.length, 1, 'idempotent frame must replay on rotated attachment');
  } finally {
    await proxy.close();
    await bridge.close();
  }
});

test('non-idempotent anti.agent.cursor.click still fails closed with EXECUTION_UNCERTAIN across attachment rotation', async () => {
  const record = [];
  const bridge = await startRotatingAttachmentBridge(record);
  const proxy = openProxy(childEnv(bridge.port));
  try {
    await proxy.initialize();
    proxy.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'anti.agent.cursor.click', arguments: { selector: '#buy' } },
    });
    const reply = await proxy.response(3);
    assert.equal(Boolean(reply.error || reply.result?.isError), true, `expected error envelope, got: ${JSON.stringify(reply)}`);
    assert.match(JSON.stringify(reply), /EXECUTION_UNCERTAIN/);
    const oldDispatches = record.filter((r) => r.isOld && r.method === 'antifan.capability.dispatch' && r.name === 'browser.agent-click');
    const newDispatches = record.filter((r) => !r.isOld && r.method === 'antifan.capability.dispatch' && r.name === 'browser.agent-click');
    assert.equal(oldDispatches.length, 1);
    assert.equal(newDispatches.length, 0, 'non-idempotent mutation must never replay across attachment rotation');
  } finally {
    await proxy.close();
    await bridge.close();
  }
});
