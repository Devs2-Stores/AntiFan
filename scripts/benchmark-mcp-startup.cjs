#!/usr/bin/env node
'use strict';

// node scripts/benchmark-mcp-startup.cjs [--baseline ../original/scripts/antifan-omp-mcp.cjs] [--proxy path] [--runs 5] [--idle-ms 125]
// Supply intact checkouts: each proxy resolves its own launcher, metadata and ws.
// Preload this same file in both children. Only the memory probe runs there;
// MCP still uses the real CLI entry point and stdin/stdout, never the IPC pipe.
const TOOL = 'anti.browser.tabs.list';
const TAB = 'startup-loopback-tab';
if (require.main === module) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
} else if (process.send && process.env.MCP_STARTUP_PROBE === '1') {
  process.once('message', () => {
    const { rss, heapUsed, external } = process.memoryUsage();
    const idleModules = ['crypto', 'http', 'https', 'tls'].filter(name => process.moduleLoadList.includes(`NativeModule ${name}`));
    for (const file of Object.keys(require.cache)) {
      const normalized = file.replaceAll('\\', '/');
      if (normalized.endsWith('/antifan-agent.cjs')) idleModules.push('launcher');
      if (normalized.endsWith('/ws/index.js')) idleModules.push('ws');
      if (normalized.endsWith('/super-core/dist/index.js')) idleModules.push('super-core');
    }
    process.send({ idleRssMiB: rss / 2 ** 20, idleHeapMiB: heapUsed / 2 ** 20, idleExternalMiB: external / 2 ** 20, idleModules });
  });
  // Stdin owns the lifetime, including an early failure before sampling.
  process.channel.unref();
}

// Deliberately no bootstrap: first use must pay for discovery, an HTTP pairing
// exchange and authenticated WebSocket dispatch. Never open a desktop session.
async function loopback() {
  const { once } = require('node:events');
  const { WebSocketServer } = require('ws');
  const state = { requests: 0, dispatches: 0, exchanges: 0, renewals: 0 };
  const renewed = Promise.withResolvers();
  function onError(err) {
    state.error = err;
    renewed.resolve(false);
  }
  const session = { secret: 'loopback-only', attachmentId: 'bench', authorityRevision: 1, grant: 'read' };
  const server = require('node:http').createServer((req, res) => {
    state.requests++;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('error', () => res.destroy());
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/api/pairing/challenge') {
        return res.end(JSON.stringify({ success: true, code: 'benchmark' }));
      }
      if (req.method === 'POST' && req.url === '/api/pairing/exchange') {
        let payload;
        try { payload = JSON.parse(body); } catch { return res.writeHead(400).end(); }
        if (payload?.code === 'benchmark' && payload.requestedGrant === 'read') {
          state.exchanges++;
          return res.end(JSON.stringify({ success: true, ...session, projectId: 'bench', workspaceId: 'bench', runId: 'run', attemptId: 'attempt' }));
        }
      }
      res.writeHead(403).end(JSON.stringify({ error: 'POLICY_DENIED' }));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on('error', onError);
  wss.on('connection', (socket, req) => {
    socket.on('error', onError);
    state.requests++;
    if (req.headers.authorization !== `Bearer ${session.secret}`) return socket.close(4001);
    socket.on('message', raw => {
      let frame;
      try { frame = JSON.parse(raw); } catch { return socket.close(1007); }
      if (!frame || typeof frame.method !== 'string') return socket.close(1007);
      const { id, method, params } = frame;
      if (method === 'antifan.cli.renewSession' && params?.secret === session.secret) {
        socket.send(JSON.stringify({ id, success: true, data: { authorityRevision: 1, expiresAt: Date.now() + 60000 } }));
        state.renewals++;
        renewed.resolve(true);
      } else if (method === 'antifan.capability.dispatch' && params?.name === TOOL &&
                 params.attachmentId === session.attachmentId && params.attachmentSecret === session.secret) {
        state.dispatches++;
        socket.send(JSON.stringify({ id, success: true, data: { authorityRevision: 1, data: [{ id: TAB }] } }));
      } else {
        socket.send(JSON.stringify({ id, success: false, error: 'Unexpected benchmark RPC', data: { code: 'POLICY_DENIED' } }));
      }
    });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return {
    port: server.address().port, state, renewed: renewed.promise,
    async close() {
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      if (state.error) throw state.error;
    },
  };
}

async function measure(proxy, root, bridge, idleMs) {
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const { createInterface } = require('node:readline');
  const { setTimeout: delay } = require('node:timers/promises');
  const { buildLaneEnv } = require('./lane-env.cjs');
  const env = {
    ...buildLaneEnv(root, process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    TMP: root, TEMP: root, TMPDIR: root, MCP_STARTUP_PROBE: '1', NODE_DISABLE_COMPILE_CACHE: '1',
    ANTIFAN_BRIDGE_HOST: '127.0.0.1', ANTIFAN_BRIDGE_PORT: String(bridge.port),
    ANTIFAN_SESSION_GRANT: 'read', ANTIFAN_AUTOHEAL_RESTART_WAIT_MS: '0',
    ANTIFAN_DISABLE_CORE_PREWARM: '1', SUPER_CORE_DB: ':memory:',
  };
  const started = performance.now();
  const child = spawn(process.execPath, ['--require', __filename, proxy], {
    cwd: root, env, stdio: ['pipe', 'pipe', 'inherit', 'ipc'], windowsHide: true, timeout: 15000,
  });
  let ioError;
  child.on('error', err => { ioError = err; });
  child.stdin.on('error', err => { ioError = err; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = frame => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  async function request(id, method, params) {
    send({ id, method, params });
    const line = await lines.next();
    if (line.done) throw new Error(`Proxy closed during ${method}`);
    const reply = JSON.parse(line.value);
    if (reply.id !== id || reply.error || !reply.result || reply.result.isError) throw new Error(`Unsuccessful ${method} (id ${id})`);
    return reply.result;
  }
  try {
    const init = await request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'startup-benchmark', version: '1' } });
    const startupMs = performance.now() - started;
    if (!init.capabilities?.tools) throw new Error('Proxy did not negotiate tools');
    send({ method: 'notifications/initialized', params: {} });
    const { tools } = await request(2, 'tools/list', {});
    const readyMs = performance.now() - started;
    if (!tools?.some(tool => tool.name === TOOL)) throw new Error(`Proxy did not advertise ${TOOL}`);
    await delay(idleMs);
    const snapshot = once(child, 'message');
    child.send('snapshot');
    const [memory] = await Promise.race([snapshot, closed.then(() => [])]);
    if (!memory?.idleRssMiB) throw new Error('No idle memory sample from proxy');
    const idleBridgeRequests = bridge.state.requests;
    const t0 = performance.now();
    const call = await request(3, 'tools/call', { name: TOOL, arguments: {} });
    const firstCallMs = performance.now() - t0;
    const rows = JSON.parse(call.content[0].text);
    const { dispatches, exchanges } = bridge.state;
    if (rows?.[0]?.id !== TAB || dispatches !== 1 || exchanges !== 1) throw new Error('Missing or duplicate loopback pairing/dispatch');
    // The independent heartbeat can still be connecting when the first reply
    // arrives. Drain its handshake outside the timing window before closing stdin.
    if (!await Promise.race([bridge.renewed, closed.then(() => false)])) throw new Error('Missing loopback renewal');
    const catalogue = require('node:crypto').hash('sha256', JSON.stringify(tools), 'hex');
    return { startupMs, readyMs, firstCallMs, ...memory, idleBridgeRequests, dispatches, renewals: bridge.state.renewals, toolCount: tools.length, catalogue };
  } finally {
    // Let the child close IPC on exit. Parent-side disconnect can suppress
    // ChildProcess's final 'close' event on Windows even after a clean exit.
    child.stdin.end();
    const { code, signal } = await closed;
    if (ioError) throw ioError;
    if (code !== 0) throw new Error(`Proxy exited with ${signal || code}`);
  }
}

async function main() {
  const path = require('node:path');
  const fs = require('node:fs');
  const { values } = require('node:util').parseArgs({ options: {
    proxy: { type: 'string', default: path.join(__dirname, 'antifan-omp-mcp.cjs') },
    baseline: { type: 'string' }, runs: { type: 'string', default: '5' },
    'idle-ms': { type: 'string', default: '125' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node scripts/benchmark-mcp-startup.cjs [--baseline path] [--proxy path] [--runs 5] [--idle-ms 125]\nEach proxy needs its own sibling files and ws. Startup ends at initialize; ready includes tools/list. First call includes pairing + authenticated loopback dispatch.');
    return;
  }
  const runs = Number(values.runs);
  const idleMs = Number(values['idle-ms']);
  if (!Number.isInteger(runs) || runs < 1 || runs > 100) throw new Error('--runs must be an integer from 1 to 100');
  if (!Number.isInteger(idleMs) || idleMs < 50 || idleMs > 5000) throw new Error('--idle-ms must be an integer from 50 to 5000');
  const targets = values.baseline === undefined ? ['candidate'] : ['baseline', 'candidate'];
  const report = { node: process.version, platform: process.platform, runs, idleMs, tool: TOOL };
  for (const key of targets) {
    const proxy = path.resolve(key === 'candidate' ? values.proxy : values.baseline);
    if (!fs.statSync(proxy).isFile()) throw new Error(`${key}: expected a proxy script`);
    report[key] = { proxy, samples: [] };
  }
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'antifan-mcp-startup-'));
  try {
    for (let i = 0; i < runs; i++) {
      for (const key of targets) {
        const target = report[key];
        const bridge = await loopback();
        try {
          const lane = fs.mkdtempSync(path.join(root, `${key}-`));
          target.samples.push(await measure(target.proxy, lane, bridge, idleMs));
        } finally {
          await bridge.close();
        }
      }
      targets.reverse(); // Alternate launch order rather than warming only the second checkout.
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  const metrics = ['startupMs', 'readyMs', 'firstCallMs', 'idleRssMiB', 'idleHeapMiB', 'idleExternalMiB'];
  for (const key of targets) {
    const target = report[key];
    target.median = Object.fromEntries(metrics.map(metric => {
      const sorted = target.samples.map(sample => sample[metric]).sort((a, b) => a - b);
      return [metric, (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2];
    }));
  }
  if (report.baseline) {
    report.candidateMinusBaseline = Object.fromEntries(metrics.map(metric => [metric, report.candidate.median[metric] - report.baseline.median[metric]]));
    report.sameTools = targets.every(key => report[key].samples.every(sample => sample.catalogue === report.baseline.samples[0].catalogue));
  }
  console.log(JSON.stringify(report, (_, value) => typeof value === 'number' ? Number(value.toFixed(3)) : value, 2));
}
