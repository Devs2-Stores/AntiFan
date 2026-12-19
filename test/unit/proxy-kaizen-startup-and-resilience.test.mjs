import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');
const AGENT = path.join(ROOT, 'scripts', 'antifan-agent.cjs');
const SUPER_CORE_DIST = path.join(ROOT, 'packages', 'super-core', 'dist', 'index.js');
const { buildLaneEnv } = require('../../scripts/lane-env.cjs');

// Don't let a developer's attachment, discovery paths or tool profile reach the child.
function proxyEnv(root) {
  return {
    ...buildLaneEnv(root, process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    NODE_DISABLE_COMPILE_CACHE: '1',
    SUPER_CORE_DB: ':memory:',
    ANTIFAN_BRIDGE_HOST: '127.0.0.1',
    ANTIFAN_DISABLE_CORE_PREWARM: '1',
  };
}

function encodeContentLengthFrame(obj) {
  const json = JSON.stringify(obj);
  const len = Buffer.byteLength(json, 'utf8');
  return Buffer.from(`Content-Length: ${len}\r\n\r\n${json}`, 'utf8');
}

function createContentLengthParser() {
  let buf = Buffer.alloc(0);
  const messages = [];
  return {
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const header = buf.slice(0, headerEnd).toString('utf8');
        const match = /content-length\s*:\s*(\d+)/i.exec(header);
        if (!match) {
          throw new Error(`Expected Content-Length header, got: ${header}`);
        }
        const length = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (buf.length < bodyStart + length) break;
        const body = buf.slice(bodyStart, bodyStart + length).toString('utf8');
        buf = buf.slice(bodyStart + length);
        messages.push(JSON.parse(body));
      }
      return messages.splice(0, messages.length);
    },
  };
}

function runNodeEvalAsync(script, env, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...proxyEnv(env.ANTIFAN_DATA_ROOT), ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`runNodeEvalAsync timed out after ${timeoutMs}ms\nstdout=${stdout}\nstderr=${stderr}`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Child exited with ${code}\nstdout=${stdout}\nstderr=${stderr}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function spawnStdioProxy(extraEnv = {}, extraArgs = []) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-kaizen-proxy-'));
  const child = spawn(process.execPath, [PROXY, ...extraArgs], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...proxyEnv(tempRoot),
      ANTIFAN_CORE_INLINE: '1',
      ...extraEnv,
    },
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });
  return {
    child,
    tempRoot,
    getStderr: () => stderr,
    async cleanup() {
      try { child.stdin.end(); } catch {}
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          setTimeout(resolve, 200);
        }, 1500);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

async function createMockBridge(handlers = {}) {
  let activeSecret = handlers.initialSecret || 'sec-initial';
  let activeAttachmentId = handlers.initialAttachmentId || 'att-initial';
  let authorityRevision = 1;
  let challengeCount = 0;
  let assignedPort = 0;

  const readJsonBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });

  const stateAccessor = () => ({
    getSecret: () => activeSecret,
    setSecret: (s) => { activeSecret = s; },
    getAttachmentId: () => activeAttachmentId,
    setAttachmentId: (a) => { activeAttachmentId = a; },
    getRevision: () => authorityRevision,
    bumpRevision: () => ++authorityRevision,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const st = stateAccessor();
    if (handlers.onHttp) {
      const handled = await handlers.onHttp(req, res, st, url);
      if (handled) return;
    }

    if (url.pathname === '/api/pairing/challenge' && req.method === 'POST') {
      challengeCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        code: `chal-${challengeCount}`,
        expiresAt: Date.now() + 60_000,
        clientClass: 'mcp',
      }));
      return;
    }

    if (url.pathname === '/api/pairing/exchange' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (handlers.onPairingExchange) {
        const custom = await handlers.onPairingExchange(body, st);
        if (custom) {
          res.writeHead(custom.status || 200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(custom.body));
          return;
        }
      }
      activeSecret = handlers.nextPairSecret ? handlers.nextPairSecret() : `sec-paired-${challengeCount}`;
      authorityRevision += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        clientClass: 'mcp',
        attachmentId: activeAttachmentId,
        secret: activeSecret,
        authorityRevision,
        runId: 'run-1',
        attemptId: 'att-run-1',
        projectId: 'proj-test',
        workspaceId: 'ws-test',
        host: '127.0.0.1',
        port: assignedPort,
        expiresAt: Date.now() + 3_600_000,
        grant: body.requestedGrant || 'write',
      }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });

  const wss = new WebSocketServer({ server });
  const sockets = new Set();

  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      const sendOk = (data) => {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ id: msg.id, success: true, data }));
        }
      };
      const sendErr = (code, message) => {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ id: msg.id, success: false, error: message, data: { code } }));
        }
      };

      if (handlers.onWsMessage) {
        const handled = await handlers.onWsMessage(msg, ws, {
          sendOk,
          sendErr,
          ...stateAccessor(),
        });
        if (handled) return;
      }

      if (msg.method === 'antifan.cli.startSession') {
        authorityRevision += 1;
        return sendOk({
          attachmentId: activeAttachmentId,
          secret: activeSecret,
          authorityRevision,
          projectId: 'proj-test',
          workspaceId: 'ws-test',
          tabId: 'tab-1',
          runId: 'run-1',
          attemptId: 'att-run-1',
        });
      }
      if (msg.method === 'antifan.cli.renewSession') {
        return sendOk({
          attachmentId: activeAttachmentId,
          secret: activeSecret,
          authorityRevision,
          expiresAt: Date.now() + 60_000,
        });
      }
      return sendErr('METHOD_NOT_FOUND', `Unhandled mock method ${msg.method}`);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  assignedPort = server.address().port;

  return {
    port: assignedPort,
    wss,
    server,
    async close() {
      for (const s of sockets) {
        try { s.close(); } catch {}
      }
      await new Promise((resolve) => wss.close(() => server.close(resolve)));
    },
  };
}

test('lazy-load: initialize, list, local refusal and shutdown stay off the bridge and Core paths', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-proxy-load-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const read = fs.readFileSync;
    let annotationReads = 0;
    fs.readFileSync = function(file, ...args) {
      if (String(file).endsWith('mcp-annotations.json')) annotationReads++;
      return read.call(this, file, ...args);
    };
    const Module = require('node:module');
    const origLoad = Module._load;
    const loaded = [];
    Module._load = function(request, parent, isMain) {
      loaded.push(String(request));
      return origLoad.apply(this, arguments);
    };
    (async () => {
      const proxy = require(${JSON.stringify(PROXY)});
      const server = proxy.createMcpServer();
      await server._dispatchRequest('initialize', { protocolVersion: '2025-11-25' }, 1);
      assert.equal(annotationReads, 0, 'initialize must not read publication metadata');
      const tools = await proxy.listTools();
      const tabs = tools.tools.find(tool => tool.name === 'anti.browser.tabs.list');
      assert.equal(tabs.annotations.readOnlyHint, true);
      assert.deepEqual(await proxy.listTools(), tools);
      assert.equal(annotationReads, 1, 'repeat lists share the same metadata snapshot');
      const refusal = await server._dispatchRequest('tools/call', { name: 'anti.browser.navigate', arguments: {} }, 2);
      assert.equal(refusal.isError, true);
      assert.match(refusal.content[0].text, /INVALID_ARGUMENT/);
      proxy.shutdown();
      const forbidden = loaded.filter((req) =>
        req.includes('@modelcontextprotocol/sdk') ||
        req === 'ws' ||
        /^(?:node:)?(?:https?|tls|crypto|worker_threads|sqlite)$/.test(req) ||
        req.includes('super-core') ||
        req.includes('antifan-agent.cjs') ||
        req.includes('audits.mjs')
      );
      if (forbidden.length > 0) {
        console.error('FORBIDDEN_LOADS=' + JSON.stringify(forbidden));
        process.exit(2);
      }
      if (!server || !Array.isArray(tools.tools) || tools.tools.length < 100) {
        console.error('BAD_TOOLS_COUNT=' + (tools && tools.tools ? tools.tools.length : 0));
        process.exit(3);
      }
      console.log(JSON.stringify({ ok: true, tools: tools.tools.length }));
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  const out = execFileSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: proxyEnv(root),
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.ok(parsed.tools > 100);

  const agentScript = `
    const Module = require('node:module');
    const origLoad = Module._load;
    const loaded = [];
    Module._load = function(request, parent, isMain) {
      loaded.push(String(request));
      return origLoad.apply(this, arguments);
    };
    require(${JSON.stringify(AGENT)});
    const forbidden = loaded.filter((req) =>
      req === 'ws' ||
      req === 'cross-spawn' ||
      req.includes('audits.mjs')
    );
    if (forbidden.length > 0) {
      console.error('AGENT_FORBIDDEN_LOADS=' + JSON.stringify(forbidden));
      process.exit(2);
    }
    console.log('OK');
  `;
  const agentOut = execFileSync(process.execPath, ['-e', agentScript], {
    cwd: ROOT,
    env: proxyEnv(root),
    encoding: 'utf8',
  });
  assert.equal(agentOut.trim(), 'OK');
});

test('concurrent first calls without tools/list share a pairing retry and report the loaded build', async () => {
  const exchanges = [];
  const dispatches = [];
  const bridge = await createMockBridge({
    onPairingExchange(body) {
      exchanges.push(body);
      if (exchanges.length === 1) return { status: 503, body: { error: 'CHALLENGE_QUEUE_DEPLETED' } };
    },
    onWsMessage(msg, _ws, ctx) {
      if (msg.method !== 'antifan.capability.dispatch') return false;
      dispatches.push(msg.params);
      ctx.sendOk({ data: [{ id: msg.params.params.all ? 'all-tabs' : 'local-tabs' }] });
      return true;
    },
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-proxy-first-'));
  try {
    const { stdout } = await runNodeEvalAsync(`
      const fs = require('node:fs');
      const file = ${JSON.stringify(PROXY)};
      const proxy = require(file);
      // Emulate an on-disk upgrade between startup and the very first pairing.
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...args) => path === file ? Buffer.from('new build') : read(path, ...args);
      const server = proxy.createMcpServer();
      Promise.all([
        server._dispatchRequest('tools/call', { name: 'anti_browser_tabs_list', arguments: { all: true } }, 1),
        server._dispatchRequest('tools/call', { name: 'anti.browser.tabs.list', arguments: {} }, 2),
      ]).then((results) => console.log(JSON.stringify(results)))
        .catch((err) => { console.error(err); process.exitCode = 1; })
        .finally(() => proxy.shutdown());
    `, {
      ANTIFAN_DATA_ROOT: root,
      ANTIFAN_BRIDGE_PORT: String(bridge.port),
      ANTIFAN_SESSION_GRANT: 'read',
    });
    const results = JSON.parse(stdout);
    assert.deepEqual(results.map((result) => JSON.parse(result.content[0].text)), [[{ id: 'all-tabs' }], [{ id: 'local-tabs' }]]);
    assert.deepEqual(exchanges.map(({ code }) => code), ['chal-1', 'chal-2']);
    const digest = require('node:crypto').hash('sha256', fs.readFileSync(PROXY), 'hex').slice(0, 16);
    assert.deepEqual(exchanges.map(({ proxyBuild }) => proxyBuild), [digest, digest]);
    assert.deepEqual(dispatches.map(({ name }) => name), ['anti.browser.tabs.list', 'anti.browser.tabs.list']);
    assert.equal(new Set(dispatches.map(({ requestId }) => requestId)).size, 2);
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cold stdio benchmark stays unpaired through idle and completes a real first dispatch', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-proxy-bench-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const benchmark = path.join(ROOT, 'scripts', 'benchmark-mcp-startup.cjs');
  const output = execFileSync(process.execPath, [benchmark, '--runs', '1', '--proxy', PROXY], {
    cwd: root,
    env: {
      ...proxyEnv(root), TMPDIR: root, TMP: root, TEMP: root,
      // A machine-local profile or existing bootstrap must not leak into a run.
      ANTIFAN_ALLOWED_CAPABILITIES: '[]',
      ANTIFAN_MCP_BOOTSTRAP: JSON.stringify({ port: 0, secret: 'invalid', attachmentId: 'invalid' }),
    },
    encoding: 'utf8',
    timeout: 20_000,
  });
  const { candidate } = JSON.parse(output);
  const [sample] = candidate.samples;
  assert.deepEqual(sample.idleModules, []);
  assert.equal(sample.idleBridgeRequests, 0);
  assert.equal(sample.dispatches, 1);
  assert.ok(sample.renewals >= 1);
  assert.ok(sample.idleRssMiB > 0 && sample.idleHeapMiB > 0);
  assert.ok(sample.readyMs >= sample.startupMs && sample.startupMs > 0 && sample.firstCallMs > 0);
});

test('cold stdio JSON-RPC (newline-delimited): initialize, ping, lists, tools/list size, hints, errors', async () => {
  const proc = spawnStdioProxy();
  try {
    let lineBuf = '';
    const responses = [];
    const waiters = [];

    proc.child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = waiters.findIndex((fn) => fn(msg));
        if (w !== -1) {
          const [fn] = waiters.splice(w, 1);
          fn(msg, true);
        } else {
          responses.push(msg);
        }
      }
    });

    const waitForId = (id, timeoutMs = 4000) => {
      const existing = responses.findIndex((m) => m.id === id);
      if (existing !== -1) return Promise.resolve(responses.splice(existing, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timeout waiting for id=${JSON.stringify(id)}. stderr=${proc.getStderr()}`));
        }, timeoutMs);
        waiters.push((msg, consume) => {
          if (msg.id !== id) return false;
          if (consume) {
            clearTimeout(timer);
            resolve(msg);
          }
          return true;
        });
      });
    };

    const sendLine = (obj) => {
      proc.child.stdin.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`);
    };

    sendLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
    const init1 = await waitForId(1);
    assert.equal(init1.result.protocolVersion, '2024-11-05');
    assert.equal(init1.result.serverInfo.name, 'antifan-omp');
    assert.ok(init1.result.capabilities.tools);

    sendLine({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01', capabilities: {} } });
    const init2 = await waitForId(2);
    assert.equal(init2.result.protocolVersion, '2025-11-25');

    sendLine({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    sendLine({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} });
    sendLine({ jsonrpc: '2.0', id: 4, method: 'resources/list', params: {} });
    sendLine({ jsonrpc: '2.0', id: 5, method: 'prompts/list', params: {} });
    const [pingRes, resList, promptList] = await Promise.all([waitForId(3), waitForId(4), waitForId(5)]);
    assert.deepEqual(pingRes.result, {});
    assert.deepEqual(resList.result, { resources: [] });
    assert.deepEqual(promptList.result, { prompts: [] });

    sendLine({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} });
    const listRes = await waitForId(6);
    assert.ok(Array.isArray(listRes.result.tools));
    const listBytes = Buffer.byteLength(JSON.stringify(listRes.result), 'utf8');
    assert.ok(listBytes <= 90_000, `Expected tools/list <= 90000B, got ${listBytes}`);

    sendLine({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'anti.agent.file_upload', arguments: { refOrSelector: '#up' } } });
    const uploadMissing = await waitForId(7);
    assert.equal(uploadMissing.result.isError, true);
    assert.match(uploadMissing.result.content[0].text, /filePaths: string\[\]/);

    sendLine({ jsonrpc: '2.0', id: 8, method: 'no/such_method', params: {} });
    const methErr = await waitForId(8);
    assert.equal(methErr.error.code, -32601);

    sendLine('{broken_json');
    const parseErr = await waitForId(null);
    assert.equal(parseErr.error.code, -32700);
  } finally {
    await proc.cleanup();
  }
});

test('cold stdio JSON-RPC (Content-Length framing): replies use Content-Length framing', async () => {
  const proc = spawnStdioProxy();
  try {
    const parser = createContentLengthParser();
    const received = [];
    const waiters = [];

    proc.child.stdout.on('data', (chunk) => {
      for (const msg of parser.push(chunk)) {
        const idx = waiters.findIndex((fn) => fn(msg));
        if (idx !== -1) {
          const [fn] = waiters.splice(idx, 1);
          fn(msg, true);
        } else {
          received.push(msg);
        }
      }
    });

    const waitForId = (id, timeoutMs = 4000) => {
      const idx = received.findIndex((m) => m.id === id);
      if (idx !== -1) return Promise.resolve(received.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout id=${id}. stderr=${proc.getStderr()}`)), timeoutMs);
        waiters.push((msg, consume) => {
          if (msg.id !== id) return false;
          if (consume) {
            clearTimeout(timer);
            resolve(msg);
          }
          return true;
        });
      });
    };

    proc.child.stdin.write(encodeContentLengthFrame({
      jsonrpc: '2.0',
      id: 'cl-1',
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {} },
    }));
    const init = await waitForId('cl-1');
    assert.equal(init.result.protocolVersion, '2025-11-25');

    proc.child.stdin.write(encodeContentLengthFrame({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }));
    proc.child.stdin.write(encodeContentLengthFrame({
      jsonrpc: '2.0',
      id: 'cl-2',
      method: 'ping',
      params: {},
    }));
    const ping = await waitForId('cl-2');
    assert.deepEqual(ping.result, {});
  } finally {
    await proc.cleanup();
  }
});

test('anti.agent.file_upload rejects empty/non-array filePaths with filePaths: string[] hint and Example', async () => {
  const { invoke } = require(PROXY);

  for (const badArgs of [
    { refOrSelector: '#input' },
    { refOrSelector: '#input', filePaths: 123 },
    { refOrSelector: '#input', filePaths: [] },
    { refOrSelector: '#input', filePaths: [''] },
  ]) {
    await assert.rejects(
      () => invoke('anti.agent.file_upload', badArgs),
      (err) => {
        const payload = JSON.parse(err.message);
        assert.equal(payload.code, 'INVALID_ARGUMENT');
        assert.match(payload.message, /filePaths: string\[\]/);
        assert.ok(!payload.message.includes('Accepted fields:'), `Unexpected Accepted fields in: ${payload.message}`);
        assert.ok(
          payload.message.endsWith(' Example: {"refOrSelector":"#main","filePaths":["C:/path/to/file.txt"]}'),
          `Expected exact Example suffix in: ${payload.message}`
        );
        return true;
      }
    );
  }
});

test('antifan-agent acquireBridgeSession passes cwd: process.cwd() in startParams', async () => {
  const { acquireBridgeSession } = require(AGENT);
  let capturedStartParams = null;

  const bridge = await createMockBridge({
    onWsMessage: (msg, _ws, ctx) => {
      if (msg.method === 'antifan.cli.startSession') {
        capturedStartParams = msg.params;
        ctx.bumpRevision();
        ctx.sendOk({
          attachmentId: ctx.getAttachmentId(),
          secret: ctx.getSecret(),
          authorityRevision: ctx.getRevision(),
          projectId: 'proj-cwd',
          workspaceId: 'ws-cwd',
          tabId: 'tab-cwd',
        });
        return true;
      }
      return false;
    },
  });

  try {
    const acquired = await acquireBridgeSession(
      [{ host: '127.0.0.1', port: bridge.port, pid: process.pid, bridgeId: 'mock' }],
      process.pid,
      undefined,
      'proj-cwd'
    );
    try {
      assert.ok(capturedStartParams, 'startSession should have been called');
      assert.equal(capturedStartParams.cwd, process.cwd());
    } finally {
      try { acquired.ws.close(); } catch {}
    }
  } finally {
    await bridge.close();
  }
});

test('fetchArtifactBinary handles 401 via forced renewal (same-secret reactivation + skipReuse re-pair fallback)', async () => {
  const runCase = async (mode) => {
    let suspended = true;
    let renewCalls = 0;
    let pairCalls = 0;
    const pngBytes = Buffer.from('PNG_OK_' + mode);

    const bridge = await createMockBridge({
      initialSecret: 'sec-1',
      initialAttachmentId: 'att-1',
      onHttp: (req, res, state, url) => {
        if (!url.pathname.startsWith('/api/artifacts/')) return false;
        const provided = req.headers['x-antifan-attachment-secret'];
        if (suspended || provided !== state.getSecret()) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized: Inactive or expired attachment record' }));
          return true;
        }
        res.writeHead(200, {
          'content-type': 'image/png',
          'x-artifact-has-more': 'false',
          'x-artifact-total-bytes': String(pngBytes.length),
        });
        res.end(pngBytes);
        return true;
      },
      onPairingExchange: () => {
        pairCalls += 1;
        suspended = false;
        return null; // use default response with fresh secret
      },
      onWsMessage: (msg, _ws, ctx) => {
        if (msg.method === 'antifan.cli.renewSession') {
          renewCalls += 1;
          if (mode === 'reactivate-same-secret') {
            suspended = false;
          }
          ctx.sendOk({
            attachmentId: 'att-1',
            secret: 'sec-1',
            authorityRevision: ctx.getRevision(),
          });
          return true;
        }
        return false;
      },
    });

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-art401-'));
    try {
      fs.writeFileSync(path.join(tempRoot, 'bridge.json'), JSON.stringify({
        host: '127.0.0.1',
        pid: process.pid,
        port: bridge.port,
        bridgeId: 'mock-art-bridge',
      }), 'utf8');

      const childScript = `
        const { fetchArtifactBinary } = require(${JSON.stringify(PROXY)});
        (async () => {
          const res = await fetchArtifactBinary({
            port: ${bridge.port},
            secret: 'sec-1',
            attachmentId: 'att-1',
            authorityRevision: 1,
            ownerPid: process.pid,
          }, 'art-123');
          console.log(JSON.stringify(res));
          process.exit(0);
        })().catch((e) => {
          console.error(e && e.stack ? e.stack : String(e));
          process.exit(1);
        });
      `;
      const { stdout } = await runNodeEvalAsync(childScript, {
        ANTIFAN_DATA_ROOT: tempRoot,
        ANTIFAN_BRIDGE_PORT: String(bridge.port),
        ANTIFAN_MCP_PORT: String(bridge.port),
        ANTIFAN_ATTACHMENT_SECRET: 'sec-1',
        ANTIFAN_ATTACHMENT_ID: 'att-1',
        ANTIFAN_AUTHORITY_REVISION: '1',
        ANTIFAN_BOUND_TAB_ID: 'tab-1',
        ANTIFAN_DISABLE_CORE_PREWARM: '1',
      });
      const parsed = JSON.parse(stdout.trim());
      assert.equal(Buffer.from(parsed.data, 'base64').toString('utf8'), 'PNG_OK_' + mode);
      assert.equal(parsed.mimeType, 'image/png');
      assert.ok(renewCalls >= 1, `Expected renewCalls >= 1, got ${renewCalls}`);
      if (mode === 'reactivate-same-secret') {
        assert.equal(pairCalls, 0, `Expected pairCalls === 0 for same-secret reactivation, got ${pairCalls}`);
      } else if (mode === 'repair-new-secret') {
        assert.ok(pairCalls >= 1, `Expected pairCalls >= 1, got ${pairCalls}`);
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      await bridge.close();
    }
  };

  await runCase('reactivate-same-secret');
  await runCase('repair-new-secret');
});

test('heartbeatPendingTimer stays open during in-flight heavy RPC and closes fast when idle', async () => {
  const runHeartbeatScenario = async (scenario) => {
    let hbSocketCloses = 0;
    let delayedHbReplies = 0;
    let armHeartbeatTest = false;
    const bridge = await createMockBridge({
      initialSecret: 'sec-hb',
      initialAttachmentId: 'att-hb',
      onWsMessage: (msg, ws, ctx) => {
        if (!ws.__closeHooked) {
          ws.__closeHooked = true;
          ws.once('close', () => {
            if (ws.__isHeartbeat && armHeartbeatTest) hbSocketCloses += 1;
          });
        }
        if (msg.method === 'antifan.cli.renewSession' && msg.id === 'hb') {
          ws.__isHeartbeat = true;
          if (!armHeartbeatTest) {
            ctx.sendOk({ attachmentId: 'att-hb', secret: ctx.getSecret(), authorityRevision: ctx.getRevision() });
            return true;
          }
          if (scenario === 'heavy') {
            setTimeout(() => {
              delayedHbReplies += 1;
              ctx.sendOk({ attachmentId: 'att-hb', secret: ctx.getSecret(), authorityRevision: ctx.getRevision() });
            }, 260);
          }
          // In 'idle' scenario after armed, intentionally drop hb reply so heartbeatPendingTimer fires at ~140ms
          return true;
        }
        if (msg.method === 'antifan.capability.dispatch') {
          const cap = msg.params?.name;
          if (cap === 'browser.list-tabs' || cap === 'anti.browser.tabs.list') {
            if (msg.params?.params?.all === true) {
              armHeartbeatTest = false;
            } else if (scenario === 'idle') {
              armHeartbeatTest = true;
            }
            ctx.sendOk({
              authorityRevision: ctx.getRevision(),
              data: [{ id: 'tab-1', isPrimaryTab: true }],
            });
            return true;
          }
          if (cap === 'browser.rebind-target') {
            ctx.sendOk({
              authorityRevision: ctx.bumpRevision(),
              data: { ok: true, tabId: 'tab-1', authorityRevision: ctx.getRevision() },
            });
            return true;
          }
          if (cap === 'anti.screenshot.full_page') {
            armHeartbeatTest = true;
            setTimeout(() => {
              armHeartbeatTest = false;
              ctx.sendOk({
                authorityRevision: ctx.getRevision(),
                data: { savedTo: 'C:/tmp/fake.png' },
              });
            }, 500);
            return true;
          }
        }
        return false;
      },
    });

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-hb-'));
    fs.writeFileSync(path.join(tempRoot, 'bridge.json'), JSON.stringify({
      host: '127.0.0.1',
      pid: process.pid,
      port: bridge.port,
      bridgeId: 'mock-hb',
    }), 'utf8');

    const childScript = `
      const { invoke, hasHeavyInFlightRpc } = require(${JSON.stringify(PROXY)});
      (async () => {
        await invoke('anti.browser.tabs.list', {});
        if (${JSON.stringify(scenario)} === 'heavy') {
          // A cold call may still be binding its tab at 25ms. Observe the
          // pending window until the bridge replies, not a single wall-clock tick.
          let sawHeavy = false;
          const observer = setInterval(() => { sawHeavy ||= hasHeavyInFlightRpc(); }, 25);
          try {
            await invoke('anti.screenshot.full_page', {});
          } finally {
            clearInterval(observer);
          }
          if (hasHeavyInFlightRpc()) throw new Error('Completed RPC is still pending');
          await invoke('anti.browser.tabs.list', { all: true });
          console.log(JSON.stringify({ ok: true, sawHeavy }));
        } else {
          await new Promise((r) => setTimeout(r, 450));
          await invoke('anti.browser.tabs.list', { all: true });
          console.log(JSON.stringify({ ok: true }));
        }
        process.exit(0);
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    try {
      const { stdout } = await runNodeEvalAsync(childScript, {
        ANTIFAN_DATA_ROOT: tempRoot,
        ANTIFAN_BRIDGE_PORT: String(bridge.port),
        ANTIFAN_HEARTBEAT_MS: '60',
        ANTIFAN_HEARTBEAT_PENDING_MS: '140',
        ANTIFAN_HEARTBEAT_HEAVY_GRACE_MS: '2000',
        ANTIFAN_DISABLE_CORE_PREWARM: '1',
      });
      return { out: JSON.parse(stdout.trim()), hbSocketCloses, delayedHbReplies };
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      await bridge.close();
    }
  };

  const heavy = await runHeartbeatScenario('heavy');
  assert.equal(heavy.out.ok, true);
  assert.equal(heavy.out.sawHeavy, true);
  assert.equal(heavy.hbSocketCloses, 0, 'Heartbeat WS should stay open while heavy RPC is in flight');
  assert.ok(heavy.delayedHbReplies >= 1, 'Delayed hb reply should arrive cleanly while heavy RPC runs');

  const idle = await runHeartbeatScenario('idle');
  assert.equal(idle.out.ok, true);
  assert.ok(idle.hbSocketCloses >= 1, 'Idle unacknowledged heartbeat should still time out and close WS');
});

test('prewarm super-core worker on notifications/initialized speeds up core.stats', async (t) => {
  if (!fs.existsSync(SUPER_CORE_DIST)) {
    t.skip('packages/super-core/dist/index.js not built');
    return;
  }

  const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-prewarm-db-'));
  const dbPath = path.join(tempDbDir, 'core.db');
  const proc = spawnStdioProxy({
    ANTIFAN_DISABLE_CORE_PREWARM: '0',
    ANTIFAN_CORE_INLINE: '0',
    SUPER_CORE_DB: dbPath,
  });

  try {
    let lineBuf = '';
    const responses = new Map();
    const waiters = new Map();

    proc.child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        } else {
          responses.set(msg.id, msg);
        }
      }
    });

    const waitId = (id) => {
      if (responses.has(id)) {
        const m = responses.get(id);
        responses.delete(id);
        return Promise.resolve(m);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout id=${id} stderr=${proc.getStderr()}`)), 8000);
        waiters.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
    };

    proc.child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {} },
    }) + '\n');
    await waitId(1);

    proc.child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }) + '\n');

    await new Promise((r) => setTimeout(r, 900));

    const t0 = performance.now();
    proc.child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'core.stats', arguments: {} },
    }) + '\n');
    const statsRes = await waitId(2);
    const callMs = performance.now() - t0;

    assert.notEqual(statsRes.result.isError, true, `core.stats failed: ${JSON.stringify(statsRes)}`);
    const parsed = JSON.parse(statsRes.result.content[0].text);
    assert.equal(typeof parsed, 'object');
    assert.ok(callMs < 200, `Prewarmed core.stats should respond quickly, took ${callMs.toFixed(1)} ms`);
  } finally {
    await proc.cleanup();
    fs.rmSync(tempDbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('shouldPrewarmCoreWorker is opt-in and idle super-core worker reaps cleanly except for :memory: DBs', async (t) => {
  const proxy = require(PROXY);
  assert.equal(proxy.isEphemeralMemoryCoreDb(':memory:'), true);
  assert.equal(proxy.isEphemeralMemoryCoreDb('file:memdb?mode=memory&cache=shared'), true);
  assert.equal(proxy.isEphemeralMemoryCoreDb('E:\\Work\\.antifan-data\\super-core\\core.db'), false);

  const savedPrewarm = process.env.ANTIFAN_CORE_PREWARM;
  const savedLegacyDisable = process.env.ANTIFAN_DISABLE_CORE_PREWARM;
  const savedInline = process.env.ANTIFAN_CORE_INLINE;
  const savedDb = process.env.SUPER_CORE_DB;
  try {
    delete process.env.ANTIFAN_CORE_PREWARM;
    delete process.env.ANTIFAN_DISABLE_CORE_PREWARM;
    delete process.env.ANTIFAN_CORE_INLINE;
    process.env.SUPER_CORE_DB = ':memory:';
    if (fs.existsSync(SUPER_CORE_DIST)) {
      assert.equal(proxy.shouldPrewarmCoreWorker(), false, 'default env must not prewarm');
      process.env.ANTIFAN_CORE_PREWARM = '1';
      assert.equal(proxy.shouldPrewarmCoreWorker(), true, 'ANTIFAN_CORE_PREWARM=1 opts in');
    }
  } finally {
    if (savedPrewarm === undefined) delete process.env.ANTIFAN_CORE_PREWARM; else process.env.ANTIFAN_CORE_PREWARM = savedPrewarm;
    if (savedLegacyDisable === undefined) delete process.env.ANTIFAN_DISABLE_CORE_PREWARM; else process.env.ANTIFAN_DISABLE_CORE_PREWARM = savedLegacyDisable;
    if (savedInline === undefined) delete process.env.ANTIFAN_CORE_INLINE; else process.env.ANTIFAN_CORE_INLINE = savedInline;
    if (savedDb === undefined) delete process.env.SUPER_CORE_DB; else process.env.SUPER_CORE_DB = savedDb;
  }

  if (!fs.existsSync(SUPER_CORE_DIST)) {
    t.skip('packages/super-core/dist/index.js not built');
    return;
  }

  const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-reap-db-'));
  const dbPath = path.join(tempDbDir, 'core.db');
  const proc = spawnStdioProxy({
    ANTIFAN_CORE_INLINE: '0',
    ANTIFAN_CORE_WORKER_IDLE_MS: '120',
    SUPER_CORE_DB: dbPath,
  });
  try {
    let lineBuf = '';
    const waiters = new Map();
    proc.child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        }
      }
    });
    const callId = (payload) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout id=${payload.id} stderr=${proc.getStderr()}`)), 8000);
      waiters.set(payload.id, (m) => { clearTimeout(timer); resolve(m); });
      proc.child.stdin.write(JSON.stringify(payload) + '\n');
    });

    await callId({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });
    const first = await callId({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'core.stats', arguments: {} } });
    assert.notEqual(first.result?.isError, true);

    await new Promise((r) => setTimeout(r, 380));
    assert.equal(proc.getStderr().includes('CORE_WORKER_LOST'), false, 'graceful idle reap must not emit CORE_WORKER_LOST');

    const second = await callId({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'core.stats', arguments: {} } });
    assert.notEqual(second.result?.isError, true, 'subsequent call after idle reap must respawn cleanly');
  } finally {
    await proc.cleanup();
    fs.rmSync(tempDbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  // :memory: DB must NEVER be reaped after idle timeout (preserving in-memory state)
  const memProc = spawnStdioProxy({
    ANTIFAN_CORE_INLINE: '0',
    ANTIFAN_CORE_WORKER_IDLE_MS: '60',
    SUPER_CORE_DB: ':memory:',
  });
  try {
    let lineBuf = '';
    const waiters = new Map();
    memProc.child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        }
      }
    });
    const callMem = (payload) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout id=${payload.id} stderr=${memProc.getStderr()}`)), 8000);
      waiters.set(payload.id, (m) => { clearTimeout(timer); resolve(m); });
      memProc.child.stdin.write(JSON.stringify(payload) + '\n');
    });
    await callMem({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });
    const rec = await callMem({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'core.record_regression',
        arguments: { newKnowledge: 'mem-persist-check', checks: [{ kind: 'query-hit', text: 'mem-persist-check', min: 0 }] },
      },
    });
    assert.notEqual(rec.result?.isError, true, JSON.stringify(rec));
    const recJson = JSON.parse(rec.result.content[0].text);
    assert.equal(typeof recJson.regressionId, 'string');
    await new Promise((r) => setTimeout(r, 200));
    const rep = await callMem({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'core.replay_regression', arguments: { regressionId: recJson.regressionId } },
    });
    assert.notEqual(rep.result?.isError, true, JSON.stringify(rep));
    assert.equal(rep.result.content[0].text.includes(recJson.regressionId), true, ':memory: worker must retain data across idleMs');
  } finally {
    await memProc.cleanup();
  }
});

test('safe tool naming helpers, LiteMcpServer.getClientVersion(), and --safe-tool-names stdio RPC mapping', async () => {
  const proxy = require(PROXY);

  assert.equal(proxy.resolveCanonicalToolName('anti_browser_navigate'), 'anti.browser.navigate');
  assert.equal(proxy.resolveCanonicalToolName('core_stats'), 'core.stats');
  assert.equal(proxy.resolveCanonicalToolName('theme_qa_validate'), 'theme.qa_validate');
  assert.equal(proxy.resolveCanonicalToolName('anti.browser.navigate'), 'anti.browser.navigate');
  assert.equal(proxy.isEvaluateTool('anti_browser_evaluate'), true);
  assert.equal(proxy.actionOutcomeFailed('anti_agent_cursor_click', { clicked: false }), true);

  // LiteMcpServer records clientInfo via initialize and drives client-matched safe tool naming
  const mcpServer = proxy.createMcpServer();
  const initRes = await mcpServer._dispatchRequest('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'antigravity', version: '1.0.0' },
  }, 1);
  assert.equal(initRes.serverInfo.name, 'antifan-omp');
  assert.deepEqual(mcpServer.getClientVersion(), { name: 'antigravity', version: '1.0.0' });

  const agyToolsRes = await mcpServer._dispatchRequest('tools/list', {}, 2);
  assert.ok(agyToolsRes.tools.length >= 100);
  assert.ok(agyToolsRes.tools.some((t) => t.name === 'anti_browser_navigate'));
  assert.equal(agyToolsRes.tools.some((t) => t.name.includes('.')), false);

  await mcpServer._dispatchRequest('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'claude-code', version: '2.0.0' },
  }, 3);
  assert.deepEqual(mcpServer.getClientVersion(), { name: 'claude-code', version: '2.0.0' });
  const claudeToolsRes = await mcpServer._dispatchRequest('tools/list', {}, 4);
  assert.ok(claudeToolsRes.tools.some((t) => t.name === 'anti.browser.navigate'));

  // Spawn stdio proxy with --safe-tool-names and verify tools/list + underscored tools/call
  const tempDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-safe-names-db-'));
  const proc = spawnStdioProxy(
    { SUPER_CORE_DB: path.join(tempDbDir, 'core.db') },
    ['--safe-tool-names'],
  );
  try {
    let lineBuf = '';
    const responses = new Map();
    const waiters = new Map();

    proc.child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        } else {
          responses.set(msg.id, msg);
        }
      }
    });

    const waitId = (id) => {
      if (responses.has(id)) {
        const m = responses.get(id);
        responses.delete(id);
        return Promise.resolve(m);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout id=${id} stderr=${proc.getStderr()}`)), 8000);
        waiters.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
    };

    const sendLine = (obj) => proc.child.stdin.write(`${JSON.stringify(obj)}\n`);

    sendLine({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'generic-client', version: '1.0' } },
    });
    await waitId(1);
    sendLine({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    sendLine({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listRes = await waitId(2);
    const tools = listRes.result?.tools || [];
    assert.ok(tools.length >= 100);
    for (const tool of tools) {
      assert.match(tool.name, /^[a-zA-Z0-9_-]{1,64}$/, `Expected safe tool name, got: ${tool.name}`);
    }
    assert.ok(tools.some((t) => t.name === 'anti_agent_file_upload'));
    assert.ok(tools.some((t) => t.name === 'core_stats'));

    // Underscored tools/call resolves back to canonical name and validates required schema
    sendLine({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'anti_agent_file_upload', arguments: { refOrSelector: '#up' } },
    });
    const uploadErr = await waitId(3);
    assert.equal(uploadErr.result.isError, true);
    assert.match(uploadErr.result.content[0].text, /filePaths: string\[\]/);

    // Underscored core_stats executes local super-core successfully
    sendLine({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'core_stats', arguments: {} },
    });
    const coreStatsRes = await waitId(4);
    assert.notEqual(coreStatsRes.result.isError, true, JSON.stringify(coreStatsRes));
    const statsPayload = JSON.parse(coreStatsRes.result.content[0].text);
    assert.equal(typeof statsPayload, 'object');
  } finally {
    await proc.cleanup();
    fs.rmSync(tempDbDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
