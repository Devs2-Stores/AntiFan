import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');
const TERMINAL_TOOL_NAMES = [
  'terminal.write',
  'terminal.resize',
  'terminal.wait',
  'terminal.list',
  'terminal.create',
  'terminal.close',
];

const ISOLATED_DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-proxy-term-vis-'));

test.after(() => {
  fs.rmSync(ISOLATED_DATA_ROOT, { recursive: true, force: true });
});

function childEnv(port, extra = {}) {
  const env = {
    ...process.env,
    SUPER_CORE_DB: ':memory:',
    ANTIFAN_MCP_BOOTSTRAP: JSON.stringify({
      port,
      host: '127.0.0.1',
      token: 'stale-tok',
      secret: 'stale-tok',
    }),
  };
  for (const key of Object.keys(env)) {
    if (/^ANTIFAN_(TERMINAL|BRIDGE|BOUND|ATTACHMENT|AUTHORITY|RUN_ID|ATTEMPT|PROJECT|WORKSPACE|OWNER|DATA|CONFIG|TOOL_PROFILE|ALLOWED|FORBIDDEN|FIXER)/.test(key)) {
      delete env[key];
    }
  }
  env.ANTIFAN_DATA_ROOT = ISOLATED_DATA_ROOT;
  env.ANTIFAN_CONFIG_DIR = path.join(ISOLATED_DATA_ROOT, 'config');
  return { ...env, ...extra };
}

function startMockBridge(record, options = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        record.push({ method: 'pairing.challenge' });
        res.end(JSON.stringify({ success: true, code: 'challenge-' + crypto.randomUUID() }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        record.push({ method: 'pairing.exchange' });
        res.end(JSON.stringify({
          success: true,
          secret: 'pairing-secret',
          attachmentId: 'att-pairing-unbound',
          authorityRevision: 1,
          runId: 'run-pair',
          attemptId: 'attempt-pair',
          projectId: 'project-x',
          workspaceId: 'workspace-x',
          grant: 'eval',
          ...(options.exchangeOriginTerminalSessionId
            ? { originTerminalSessionId: options.exchangeOriginTerminalSessionId }
            : {}),
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ success: false, error: 'unknown endpoint' }));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer pairing-secret' && auth !== 'Bearer session-secret') {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      record.push(msg);
      const send = (data) => ws.send(JSON.stringify({ id: msg.id, success: true, data }));
      if (msg.method === 'antifan.capability.dispatch' && msg.params?.name === 'browser.list-tabs') {
        return send([]);
      }
      if (msg.method === 'antifan.cli.startSession') {
        return send({
          runId: 'run-session',
          attemptId: 'attempt-session',
          attachmentId: 'att-session-bound',
          secret: 'session-secret',
          authorityRevision: 2,
          projectId: 'project-x',
          workspaceId: 'workspace-x',
          tabId: 'tab-agent-1',
          expiresAt: Date.now() + 3_600_000,
          ...(options.startOriginTerminalSessionId
            ? { originTerminalSessionId: options.startOriginTerminalSessionId }
            : {}),
        });
      }
      if (msg.method === 'antifan.capability.dispatch' && msg.params?.name === 'terminal.list') {
        return ws.send(JSON.stringify({
          id: msg.id,
          success: false,
          error: 'TERMINAL_FORBIDDEN: Attachment "att-session-bound" has no home terminal',
          data: {
            code: 'TERMINAL_FORBIDDEN',
            message: 'Attachment "att-session-bound" has no home terminal',
          },
        }));
      }
      if (msg.method === 'antifan.capability.dispatch') {
        return send({ ok: true });
      }
      return send({ ok: true });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function openProxy(env) {
  const child = spawn(process.execPath, [PROXY], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const send = (value) => child.stdin.write(JSON.stringify(value) + '\n');
  const response = async (id, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const lines = stdout.split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (row.id === id) return row;
        } catch {}
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`No MCP response for ${id}: ${stderr}`);
  };
  const initialize = async () => {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'terminal-vis-test', version: '1' } },
    });
    await response(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  };
  return { child, send, response, initialize, stderr: () => stderr };
}

test('without ANTIFAN_TERMINAL_* env or home terminal, tools/list omits all terminal.* tools and keeps non-terminal tools', async () => {
  const proxy = openProxy(childEnv(1));
  try {
    await proxy.initialize();
    proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const reply = await proxy.response(2);
    const tools = reply.result?.tools || [];
    const names = new Set(tools.map((t) => t.name));

    assert.equal(tools.some((t) => /^terminal[._]/.test(t.name)), false);
    for (const termName of TERMINAL_TOOL_NAMES) {
      assert.equal(names.has(termName), false, `${termName} must be omitted`);
    }
    for (const kept of [
      'anti.browser.tabs.list',
      'anti.browser.tabs.get',
      'core.health',
      'theme.qa_validate',
      'theme.transaction.await_sync_and_reload',
    ]) {
      assert.equal(names.has(kept), true, `${kept} must remain advertised`);
    }
  } finally {
    proxy.child.kill();
  }
});

test('with ANTIFAN_TERMINAL_* env vars, tools/list preserves all 6 terminal.* tools and byte savings are measured', async () => {
  const withoutProxy = openProxy(childEnv(1));
  let withoutResult;
  try {
    await withoutProxy.initialize();
    withoutProxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    withoutResult = (await withoutProxy.response(2)).result;
  } finally {
    withoutProxy.child.kill();
  }

  for (const envKey of [
    'ANTIFAN_TERMINAL_SESSION_ID',
    'ANTIFAN_TERMINAL_AFFINITY_SESSION_ID',
    'ANTIFAN_TERMINAL_PARENT_SESSION_ID',
  ]) {
    const withProxy = openProxy(childEnv(1, { [envKey]: 'term-session-1' }));
    try {
      await withProxy.initialize();
      withProxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const withResult = (await withProxy.response(2)).result;
      const names = new Set(withResult.tools.map((t) => t.name));
      for (const termName of TERMINAL_TOOL_NAMES) {
        assert.equal(names.has(termName), true, `${termName} must be advertised with ${envKey}`);
      }
      assert.equal(withResult.tools.length - withoutResult.tools.length, TERMINAL_TOOL_NAMES.length);
      const savedBytes = Buffer.byteLength(JSON.stringify(withResult)) - Buffer.byteLength(JSON.stringify(withoutResult));
      assert.ok(savedBytes > 2_500, `expected >2500 bytes saved, got ${savedBytes}`);
    } finally {
      withProxy.child.kill();
    }
  }
});

test('blank terminal env or daemon-only terminal env still hides all terminal.* tools', async () => {
  const env = childEnv(1, {
    ANTIFAN_TERMINAL_SESSION_ID: '   ',
    ANTIFAN_TERMINAL_AFFINITY_SESSION_ID: '',
    ANTIFAN_TERMINAL_HOST_VERSION: 'dev',
  });
  const proxy = openProxy(env);
  try {
    await proxy.initialize();
    proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const reply = await proxy.response(2);
    const tools = reply.result?.tools || [];
    assert.equal(tools.some((t) => /^terminal[._]/.test(t.name)), false);
  } finally {
    proxy.child.kill();
  }
});

test('bootstrap or session originTerminalSessionId / homeTerminalId reveals terminal.* tools without terminal env', async () => {
  for (const field of ['homeTerminalId', 'originTerminalSessionId']) {
    const env = childEnv(1, {
      ANTIFAN_MCP_BOOTSTRAP: JSON.stringify({
        port: 1,
        host: '127.0.0.1',
        secret: 'stale-tok',
        [field]: 'term-home-1',
      }),
    });
    const proxy = openProxy(env);
    try {
      await proxy.initialize();
      proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const names = new Set((await proxy.response(2)).result.tools.map((t) => t.name));
      for (const termName of TERMINAL_TOOL_NAMES) {
        assert.equal(names.has(termName), true, `${termName} must appear when bootstrap has ${field}`);
      }
    } finally {
      proxy.child.kill();
    }
  }

  const record = [];
  const { server, port } = await startMockBridge(record, { startOriginTerminalSessionId: 'term-from-session' });
  const proxy = openProxy(childEnv(port));
  try {
    await proxy.initialize();
    proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const beforeNames = new Set((await proxy.response(2)).result.tools.map((t) => t.name));
    assert.equal(beforeNames.has('terminal.list'), false);

    proxy.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'anti.browser.tabs.get', arguments: {} } });
    const callReply = await proxy.response(3);
    assert.notEqual(callReply.result?.isError, true, JSON.stringify(callReply.result));

    proxy.send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    const afterNames = new Set((await proxy.response(4)).result.tools.map((t) => t.name));
    for (const termName of TERMINAL_TOOL_NAMES) {
      assert.equal(afterNames.has(termName), true, `${termName} must appear after autoheal binds originTerminalSessionId`);
    }
  } finally {
    proxy.child.kill();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('direct tools/call to hidden terminal.list still dispatches to bridge and returns TERMINAL_FORBIDDEN', async () => {
  const record = [];
  const { server, port } = await startMockBridge(record);
  const proxy = openProxy(childEnv(port));
  try {
    await proxy.initialize();
    proxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listReply = await proxy.response(2);
    assert.equal(listReply.result.tools.some((t) => t.name === 'terminal.list'), false);

    proxy.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'terminal.list', arguments: { includeBuffer: false } },
    });
    const callReply = await proxy.response(3);
    assert.equal(callReply.result?.isError, true);
    const text = callReply.result?.content?.[0]?.text || '';
    assert.match(text, /TERMINAL_FORBIDDEN/);
    assert.doesNotMatch(text, /REFUSED_TOOL_SURFACE/);

    const terminalCalls = record.filter((m) => m.method === 'antifan.capability.dispatch' && m.params?.name === 'terminal.list');
    assert.equal(terminalCalls.length, 1);
  } finally {
    proxy.child.kill();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('leader keeps connectors with or without a terminal and exposes terminal tools only when attached', async () => {
  let nonTerminalNames;
  const withoutProxy = openProxy(childEnv(1, { ANTIFAN_TOOL_PROFILE: 'leader' }));
  try {
    await withoutProxy.initialize();
    withoutProxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const tools = (await withoutProxy.response(2)).result.tools;
    const names = new Set(tools.map((t) => t.name));
    nonTerminalNames = names;
    assert.ok(names.has('connector.list') && names.has('connector.call'));
    assert.equal(tools.some((t) => t.name.startsWith('terminal.')), false);
    assert.equal(names.has('anti.browser.tabs.list'), true);
    assert.equal(names.has('core.query'), true);
    assert.equal(names.has('anti.automation.list'), true);
    assert.equal(names.has('anti.automation.runs'), true);
  } finally {
    withoutProxy.child.kill();
  }

  const withProxy = openProxy(childEnv(1, {
    ANTIFAN_TOOL_PROFILE: 'leader',
    ANTIFAN_TERMINAL_SESSION_ID: 'term-leader-1',
  }));
  try {
    await withProxy.initialize();
    withProxy.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const tools = (await withProxy.response(2)).result.tools;
    assert.deepEqual(new Set(tools.map(t => t.name)), new Set([...nonTerminalNames, ...TERMINAL_TOOL_NAMES]));
    assert.equal(tools.some((t) => t.name === 'anti.automation.list'), true);
    assert.equal(tools.some((t) => t.name === 'anti.automation.runs'), true);
  } finally {
    withProxy.child.kill();
  }
});
