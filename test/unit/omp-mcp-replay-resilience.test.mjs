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
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  const response = (id, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for response ${id}`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
    });
  return {
    child,
    send,
    response,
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
      resolve({ server, port: addr.port });
    });
  });
}

test('isHeavyRpcName includes long-running browser and terminal calls', () => {
  for (const name of [
    'terminal.wait',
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
});

test('isReplaySafeAcrossAttachment covers read aliases and idempotent-write without polluting READ_SAFE_CAPABILITIES', () => {
  assert.equal(typeof proxyMod.isReplaySafeAcrossAttachment, 'function', 'isReplaySafeAcrossAttachment must be exported');
  // Parity guard: READ_SAFE_CAPABILITIES must NOT contain idempotent-write tools
  assert.equal(Boolean(proxyMod.READ_SAFE_CAPABILITIES['anti.browser.set_viewport']), false);
  assert.equal(Boolean(proxyMod.READ_SAFE_CAPABILITIES['anti.browser.dump_dom']), false);
  // Idempotent-write tools and read aliases are replay-safe across attachment rotation
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.browser.set_viewport', 'browser.set-viewport'), true);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.browser.dump_dom', 'browser.dump_dom'), true);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('artifact_read', 'artifact.read'), true);
  // Non-idempotent writes remain fail-closed
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('terminal.write', 'terminal.write'), false);
  assert.equal(proxyMod.isReplaySafeAcrossAttachment('anti.agent.cursor.click', 'cursor.click'), false);
});

test('idempotent anti.browser.set_viewport replays cleanly across attachment rotation instead of EXECUTION_UNCERTAIN', async () => {
  const record = [];
  const { server, port } = await startRotatingAttachmentBridge(record);
  const proxy = openProxy(childEnv(port));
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
    proxy.child.kill();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('non-idempotent anti.agent.cursor.click still fails closed with EXECUTION_UNCERTAIN across attachment rotation', async () => {
  const record = [];
  const { server, port } = await startRotatingAttachmentBridge(record);
  const proxy = openProxy(childEnv(port));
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
    proxy.child.kill();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
