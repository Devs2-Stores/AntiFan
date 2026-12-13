import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROXY = path.join(ROOT, 'scripts', 'antifan-omp-mcp.cjs');

const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-mcp-r2-'));
test.after(() => {
  fs.rmSync(ISOLATED_ROOT, { recursive: true, force: true });
});

async function startMockBridge(handlers = {}) {
  let httpConnections = 0;
  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/api/artifacts/')) {
      const id = decodeURIComponent(req.url.slice('/api/artifacts/'.length).split('?')[0]);
      if (handlers.onArtifact) {
        handlers.onArtifact(id, req, res);
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/pairing/challenge') {
        res.end(JSON.stringify({ success: true, code: `ch-${crypto.randomUUID()}` }));
        return;
      }
      if (req.url === '/api/pairing/exchange') {
        res.end(JSON.stringify({
          success: true,
          secret: 'r2-secret',
          attachmentId: 'att-r2',
          authorityRevision: 'rev-1',
          runId: 'run-r2',
          attemptId: 'att-r2',
          projectId: 'proj-r2',
          workspaceId: 'ws-r2',
          grant: 'eval',
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  server.on('connection', () => {
    httpConnections += 1;
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id === 'hb') {
        ws.send(JSON.stringify({ id: 'hb', success: true, data: { expiresAt: Date.now() + 60_000 } }));
        return;
      }
      if (msg.method === 'antifan.capability.dispatch') {
        const name = msg.params?.name || '';
        const params = msg.params?.params || {};
        const data = handlers.onDispatch ? handlers.onDispatch(name, params) : { ok: true, capability: name };
        ws.send(JSON.stringify({ id: msg.id, success: true, data }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, success: true, data: {} }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    getHttpConnections: () => httpConnections,
    close: async () => {
      for (const client of wss.clients) { try { client.terminate(); } catch {} }
      await new Promise((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function childEnv(port, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIFAN_')) delete env[key];
  }
  env.SUPER_CORE_DB = ':memory:';
  env.ANTIFAN_DATA_ROOT = ISOLATED_ROOT;
  env.ANTIFAN_RUNTIME_DIR = path.join(ISOLATED_ROOT, 'runtime');
  env.ANTIFAN_CONFIG_DIR = path.join(ISOLATED_ROOT, 'config');
  env.ANTIFAN_DISABLE_CORE_PREWARM = '1';
  env.ANTIFAN_HEARTBEAT_MS = '60000';
  env.ANTIFAN_MCP_BOOTSTRAP = JSON.stringify({
    port,
    secret: 'r2-secret',
    attachmentId: 'att-r2',
    authorityRevision: 'rev-1',
    runId: 'run-r2',
    attemptId: 'att-r2',
    projectId: 'proj-r2',
    workspaceId: 'ws-r2',
    tabId: 'tab-r2',
  });
  return { ...env, ...extra };
}

function openProxy(env) {
  const child = spawn(process.execPath, [PROXY], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [];
  const pending = new Map();
  let stdoutBuf = '';
  let stderr = '';

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed);
      messages.push(parsed);
      if (parsed.id !== undefined && pending.has(parsed.id)) {
        const resolve = pending.get(parsed.id);
        pending.delete(parsed.id);
        resolve(parsed);
      }
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout id=${id}; stderr=${stderr}`)), 15_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const initialize = async (protocolVersion = '2025-11-25') => {
    const res = await request(0, 'initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'r2-opt-test', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    return res;
  };

  return {
    initialize,
    request,
    callTool: (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args }),
    messages: () => [...messages],
    close: async () => {
      try { child.stdin.end(); } catch {}
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 2000);
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

test('LiteMcpServer advertises capabilities.tools.listChanged=true and emits notifications/tools/list_changed on dynamic profile switch', async () => {
  process.env.SUPER_CORE_DB = ':memory:';
  const proxy = require(PROXY);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const emitted = [];
  let buf = '';
  stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) emitted.push(JSON.parse(line));
    }
  });

  const srv = proxy.createMcpServer();
  await srv.connect(new proxy.LiteStdioTransport(stdin, stdout));

  try {
    stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'dyn-test', version: '1' } },
    })}\n`);
    await new Promise((r) => setTimeout(r, 40));

    const initReply = emitted.find((m) => m.id === 1);
    assert.ok(initReply, 'initialize reply received');
    assert.equal(initReply.result.protocolVersion, '2025-11-25');
    assert.deepEqual(initReply.result.capabilities.tools, { listChanged: true });
    assert.equal(srv.getProtocolVersion(), '2025-11-25');

    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(srv.isInitialized(), true);

    assert.equal(proxy.getActiveToolProfile(), 'full');
    const switched = await proxy.setToolProfile('browser-core', srv);
    assert.equal(switched.profile, 'browser-core');
    assert.equal(switched.changed, true);
    assert.equal(switched.notified, true);
    const browserTools = (await proxy.listTools()).tools.map(t => t.name);
    assert.equal(switched.toolCount, browserTools.length);
    assert.ok(browserTools.includes('connector.list') && browserTools.includes('connector.call'));
    assert.ok(!browserTools.includes('file.write'));

    await new Promise((r) => setTimeout(r, 20));
    const listChangedNotifs = emitted.filter((m) => m.method === 'notifications/tools/list_changed');
    assert.equal(listChangedNotifs.length, 1, 'exactly one list_changed notification emitted');

    // Switching to the same profile is a no-op and emits no redundant notification.
    const same = await proxy.setToolProfile('browser-core', srv);
    assert.equal(same.changed, false);
    assert.equal(same.notified, false);

    // Switching to worker-lean emits a second notification.
    const lean = await proxy.setToolProfile('worker-lean', srv);
    assert.equal(lean.profile, 'worker-lean');
    assert.equal(lean.changed, true);
    const workerTools = (await proxy.listTools()).tools.map(t => t.name);
    assert.equal(lean.toolCount, workerTools.length);
    assert.ok(workerTools.includes('connector.list') && workerTools.includes('connector.call'));
    assert.ok(workerTools.includes('file.write'));

    // Reject unknown profile names fail-closed.
    await assert.rejects(() => proxy.setToolProfile('nonexistent-profile', srv), /INVALID_TOOL_PROFILE/);
  } finally {
    await proxy.setToolProfile(null, srv);
    await srv.close();
  }
});

test('compact JSON responses (no pretty-print) and protocol-gated structuredContent (>= 2025-06-18)', async () => {
  const unicodeDom = '<html><body><h1>Xin chào Việt Nam 🚀</h1></body></html>';
  const largeText = 'x'.repeat(70_000);
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );

  const bridge = await startMockBridge({
    onDispatch: (name) => {
      if (name === 'artifact.stat' || name === 'anti.artifact.stat') {
        return { _type: 'ArtifactRef', id: 'artifact-stat-1', byteLength: 123, mime: 'text/plain' };
      }
      if (name === 'browser.dom' || name === 'anti.inspect.dom') {
        return { id: 'artifact-dom-small', byteLength: Buffer.byteLength(unicodeDom, 'utf8'), mime: 'text/html' };
      }
      if (name === 'browser.snapshot' || name === 'anti.inspect.snapshot') {
        return { id: 'artifact-dom-large', byteLength: largeText.length, mime: 'text/plain', sha256: 'abc123' };
      }
      if (name === 'browser.screenshot-viewport' || name === 'anti.screenshot.viewport') {
        return {
          ok: true,
          artifactRef: { id: 'artifact-img-1', byteLength: tinyPng.length, mime: 'image/png', sha256: 'deadbeef' },
        };
      }
      if (name === 'browser.list-tabs' || name === 'anti.browser.tabs.list') {
        return [{ id: 'tab-r2', url: 'https://shop.example/' }];
      }
      if (name === 'browser.evaluate' || name === 'anti.browser.evaluate') {
        return { title: 'Shop', count: 3 };
      }
      return { ok: true, capability: name };
    },
    onArtifact: (id, _req, res) => {
      if (id === 'artifact-dom-small') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(Buffer.from(unicodeDom, 'utf8'));
        return;
      }
      if (id === 'artifact-img-1') {
        res.setHeader('content-type', 'image/png');
        res.end(tinyPng);
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    },
  });

  try {
    // 1. Modern client (2025-11-25): compact JSON + structuredContent for plain objects only
    const modern = openProxy(childEnv(bridge.port));
    try {
      const init = await modern.initialize('2025-11-25');
      assert.equal(init.result.protocolVersion, '2025-11-25');
      assert.deepEqual(init.result.capabilities.tools, { listChanged: true });

      // artifact.stat: compact JSON (no "\n  ") + structuredContent
      const stat = await modern.callTool(2, 'anti.artifact.stat', { artifactId: 'artifact-stat-1' });
      const statText = stat.result.content[0].text;
      assert.doesNotMatch(statText, /\n {2}/, 'artifact.stat text must not be pretty-printed');
      assert.deepEqual(stat.result.structuredContent, JSON.parse(statText));

      // evaluate: compact JSON + structuredContent
      const ev = await modern.callTool(3, 'anti.browser.evaluate', { expression: '1' });
      assert.equal(ev.result.structuredContent.ok, true);
      assert.deepEqual(ev.result.structuredContent.value, { title: 'Shop', count: 3 });

      // screenshot inline=false: compact metadata JSON + structuredContent
      const shotMeta = await modern.callTool(4, 'anti.screenshot.viewport', { inline: false });
      const shotMetaText = shotMeta.result.content[0].text;
      assert.doesNotMatch(shotMetaText, /\n {2}/, 'screenshot metadata must not be pretty-printed');
      assert.equal(shotMeta.result.structuredContent._type, 'ArtifactRef');
      assert.equal(shotMeta.result.structuredContent.id, 'artifact-img-1');

      // large text artifact (>=64KB): compact ArtifactRef JSON + structuredContent
      const large = await modern.callTool(5, 'anti.inspect.snapshot', {});
      const largeTextResp = large.result.content[0].text;
      assert.doesNotMatch(largeTextResp, /\n {2}/, 'large ArtifactRef must not be pretty-printed');
      assert.equal(large.result.structuredContent._type, 'ArtifactRef');
      assert.equal(large.result.structuredContent.byteLength, 70_000);

      // small text artifact (<64KB): direct Buffer->utf8 decode preserves Vietnamese + emoji, no structuredContent for plain text
      const dom = await modern.callTool(6, 'anti.inspect.dom', {});
      assert.equal(dom.result.content[0].text, unicodeDom);
      assert.equal(dom.result.structuredContent, undefined);

      // array payload (tabs.list): valid content, NO structuredContent (MCP requires plain object)
      const tabs = await modern.callTool(7, 'anti.browser.tabs.list', {});
      assert.deepEqual(JSON.parse(tabs.result.content[0].text), [{ id: 'tab-r2', url: 'https://shop.example/' }]);
      assert.equal(tabs.result.structuredContent, undefined);

      // screenshot inline=true: image block + compact metadata + structuredContent
      const shotInline = await modern.callTool(8, 'anti.screenshot.viewport', { inline: true });
      assert.equal(shotInline.result.content.length, 2);
      assert.equal(shotInline.result.content[1].type, 'image');
      assert.equal(shotInline.result.content[1].mimeType, 'image/png');
      assert.equal(shotInline.result.structuredContent.id, 'artifact-img-1');
    } finally {
      await modern.close();
    }

    // 2. Legacy client (2024-11-05): backward-compatible, NO structuredContent field attached
    const legacy = openProxy(childEnv(bridge.port));
    try {
      const init = await legacy.initialize('2024-11-05');
      assert.equal(init.result.protocolVersion, '2024-11-05');

      const stat = await legacy.callTool(2, 'anti.artifact.stat', { artifactId: 'artifact-stat-1' });
      assert.equal(stat.result.structuredContent, undefined, 'legacy 2024-11-05 client must not receive structuredContent');
      assert.equal(JSON.parse(stat.result.content[0].text).id, 'artifact-stat-1');

      const ev = await legacy.callTool(3, 'anti.browser.evaluate', { expression: '1' });
      assert.equal(ev.result.structuredContent, undefined);
    } finally {
      await legacy.close();
    }
  } finally {
    await bridge.close();
  }
});

test('fetchArtifactBuffer returns raw Buffer directly and reuses HTTP keep-alive pool across requests', async () => {
  process.env.SUPER_CORE_DB = ':memory:';
  const proxy = require(PROXY);
  assert.equal(proxy.HTTP_KEEP_ALIVE_AGENT.keepAlive, true);
  assert.equal(proxy.HTTP_KEEP_ALIVE_AGENT.maxSockets, 8);

  const sampleText = 'Kiểm thử keep-alive & raw Buffer — không double base64!';
  const bridge = await startMockBridge({
    onArtifact: (_id, req, res) => {
      assert.equal(req.headers['x-antifan-attachment-secret'], 'pool-secret');
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end(Buffer.from(sampleText, 'utf8'));
    },
  });

  try {
    const auth = { port: bridge.port, secret: 'pool-secret' };
    const first = await proxy.fetchArtifactBuffer(auth, 'artifact-ka-1');
    const second = await proxy.fetchArtifactBuffer(auth, 'artifact-ka-2');
    assert.equal(Buffer.isBuffer(first.buffer), true);
    assert.equal(first.buffer.toString('utf8'), sampleText);
    assert.equal(second.buffer.toString('utf8'), sampleText);
    assert.equal(bridge.getHttpConnections(), 1, 'two sequential artifact fetches must reuse 1 keep-alive TCP socket');

    // fetchArtifactBinary remains backward-compatible and returns base64
    const bin = await proxy.fetchArtifactBinary(auth, 'artifact-ka-3');
    assert.equal(Buffer.from(bin.data, 'base64').toString('utf8'), sampleText);
    assert.equal(bridge.getHttpConnections(), 1, 'third fetch also reuses the same keep-alive socket');
  } finally {
    proxy.HTTP_KEEP_ALIVE_AGENT.destroy();
    await bridge.close();
  }
});
