import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import activate, {
  DEFAULT_REGISTRY_PORT,
  REGISTRY_PORT_ENV,
  createRegistryClient,
  deactivate,
  isLocalWorkspace,
  registerProject,
  resolveRegistryPort,
  unregisterProject,
} from '../worker.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function startMockRegistryServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let jsonBody = null;
      if (rawBody.trim().length > 0) {
        try {
          jsonBody = JSON.parse(rawBody);
        } catch {
          jsonBody = null;
        }
      }
      const record = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        rawBody,
        jsonBody,
      };
      requests.push(record);
      handler(record, res);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    port: address.port,
    requests,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function createMockOrca(workspaces = []) {
  const eventHandlers = new Map();
  const logs = [];
  let listCalls = 0;

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read'],
    events: {
      on(name, fn) {
        eventHandlers.set(name, fn);
        return {
          dispose() {
            eventHandlers.delete(name);
          },
        };
      },
    },
    host: {
      has(method) {
        return method === 'workspace.list';
      },
      async call(method) {
        if (method === 'workspace.list') {
          listCalls += 1;
          return { workspaces: [...workspaces], truncated: false };
        }
        throw new Error(`Unexpected host call: ${method}`);
      },
    },
    log(message) {
      logs.push(message);
    },
  };

  return {
    orca,
    logs,
    getListCalls: () => listCalls,
    async emit(name, payload) {
      const fn = eventHandlers.get(name);
      assert.ok(fn, `Missing event handler for ${name}`);
      await fn(payload);
    },
    hasListener(name) {
      return eventHandlers.has(name);
    },
  };
}

after(async () => {
  await deactivate();
});

test('resolveRegistryPort uses default 20150, accepts env override, and rejects invalid ports', () => {
  assert.equal(resolveRegistryPort({}), DEFAULT_REGISTRY_PORT);
  assert.equal(resolveRegistryPort({ [REGISTRY_PORT_ENV]: '  ' }), DEFAULT_REGISTRY_PORT);
  assert.equal(resolveRegistryPort({ [REGISTRY_PORT_ENV]: '21999' }), 21999);
  assert.throws(() => resolveRegistryPort({ [REGISTRY_PORT_ENV]: 'abc' }), RangeError);
  assert.throws(() => resolveRegistryPort({ [REGISTRY_PORT_ENV]: '70000' }), RangeError);
  assert.throws(() => resolveRegistryPort({}, 0), RangeError);
});

test('registry client sends POST /projects and DELETE /projects/<id> via ANTIFAN_REGISTRY_PORT', async (t) => {
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'POST' && req.url === '/projects') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'proj/alpha 1', name: req.jsonBody?.name }));
      return;
    }
    if (req.method === 'DELETE' && req.url.startsWith('/projects/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  const prevPort = process.env[REGISTRY_PORT_ENV];
  process.env[REGISTRY_PORT_ENV] = String(server.port);
  t.after(async () => {
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
    await server.close();
  });

  const withRunId = await registerProject({
    name: 'Theme Alpha',
    path: 'E:/Work/themes/alpha',
    orchestrationRunId: 'run-42',
  });
  assert.equal(withRunId.ok, true);
  assert.equal(withRunId.status, 201);
  assert.equal(withRunId.id, 'proj/alpha 1');

  const withoutRunId = await registerProject({
    name: 'Theme Beta',
    path: 'E:/Work/themes/beta',
  });
  assert.equal(withoutRunId.ok, true);

  const del = await unregisterProject('proj/alpha 1');
  assert.equal(del.ok, true);
  assert.equal(del.status, 200);

  assert.equal(server.requests.length, 3);
  assert.equal(server.requests[0].method, 'POST');
  assert.equal(server.requests[0].url, '/projects');
  assert.match(String(server.requests[0].headers['content-type']), /application\/json/);
  assert.deepEqual(server.requests[0].jsonBody, {
    name: 'Theme Alpha',
    path: 'E:/Work/themes/alpha',
    orchestrationRunId: 'run-42',
  });

  assert.deepEqual(server.requests[1].jsonBody, {
    name: 'Theme Beta',
    path: 'E:/Work/themes/beta',
  });
  assert.equal('orchestrationRunId' in server.requests[1].jsonBody, false);

  assert.equal(server.requests[2].method, 'DELETE');
  assert.equal(server.requests[2].url, '/projects/proj%2Falpha%201');
});

test('registry client handles HTTP errors and connection refusal without throwing', async (t) => {
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing project' }));
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'intake error' }));
  });
  const closedPort = server.port;

  const client = createRegistryClient({ port: closedPort, timeoutMs: 1000 });
  assert.equal(client.getBaseUrl(), `http://127.0.0.1:${closedPort}`);

  const postErr = await client.registerProject({ name: 'Demo', path: 'E:/Work/demo' });
  assert.equal(postErr.ok, false);
  assert.equal(postErr.status, 500);
  assert.equal(postErr.error, 'intake error');

  const del404 = await client.unregisterProject('missing-id');
  assert.equal(del404.ok, false);
  assert.equal(del404.status, 404);
  assert.equal(del404.notFound, true);

  await server.close();
  const offline = await client.registerProject({ name: 'Demo', path: 'E:/Work/demo' });
  assert.equal(offline.ok, false);
  assert.equal(offline.status, 0);
  assert.ok(offline.error.length > 0);
});

test('worker registers open local workspaces, skips remote/WSL, deduplicates, and unregisters on remove and deactivate', async (t) => {
  let nextSeq = 1;
  let acceptRequests = true;
  const server = await startMockRegistryServer((req, res) => {
    if (!acceptRequests) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'starting' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/projects') {
      const assignedId = `antifan-proj-${nextSeq++}`;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: assignedId }));
      return;
    }
    if (req.method === 'DELETE' && req.url.startsWith('/projects/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const prevPort = process.env[REGISTRY_PORT_ENV];
  const prevRunId = process.env.ORCA_ORCHESTRATION_RUN_ID;
  process.env[REGISTRY_PORT_ENV] = String(server.port);
  process.env.ORCA_ORCHESTRATION_RUN_ID = 'orch-99';

  t.after(async () => {
    await deactivate();
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
    if (prevRunId === undefined) delete process.env.ORCA_ORCHESTRATION_RUN_ID;
    else process.env.ORCA_ORCHESTRATION_RUN_ID = prevRunId;
    await server.close();
  });

  const initialWorkspaces = [
    { id: 'ws-local-1', kind: 'folder', name: 'Storefront A', path: 'E:/Work/themes/storefront-a', branch: null, hostId: 'local' },
    { id: 'ws-ssh-1', kind: 'worktree', name: 'Remote Repo', path: '/srv/repo', branch: 'main', hostId: 'ssh:prod' },
    { id: 'ws-wsl-1', kind: 'folder', name: 'WSL Repo', path: '\\\\wsl$\\Ubuntu\\home\\dev\\repo', branch: null, hostId: 'local' },
  ];

  const host = createMockOrca(initialWorkspaces);
  await activate(host.orca);

  assert.equal(host.hasListener('workspace.created'), true);
  assert.equal(host.hasListener('workspace.removed'), true);
  assert.equal(host.hasListener('workspace.changed'), true);

  assert.equal(server.requests.length, 1);
  assert.deepEqual(server.requests[0].jsonBody, {
    name: 'Storefront A',
    path: 'E:/Work/themes/storefront-a',
    orchestrationRunId: 'orch-99',
  });

  // Changing focus to an already-registered workspace does not re-POST.
  await host.emit('workspace.changed', {
    context: { workspaceId: 'ws-local-1', displayName: 'Storefront A', branch: 'main' },
  });
  assert.equal(server.requests.length, 1);

  // Creating a new workspace while intake fails does not cache; later workspace.changed retries.
  acceptRequests = false;
  const createdWs = {
    id: 'ws-local-2',
    kind: 'worktree',
    name: 'feature-cart',
    path: 'E:/Work/themes/storefront-b',
    branch: 'feat/cart',
    hostId: 'local',
  };
  initialWorkspaces.push(createdWs);
  await host.emit('workspace.created', {
    workspaceId: 'ws-local-2',
    workspaceListId: 'ws-local-2',
    kind: 'worktree',
    path: 'E:/Work/themes/storefront-b',
    branch: 'feat/cart',
  });
  assert.equal(server.requests.length, 2);
  assert.ok(host.logs.some((line) => line.includes('registerProject failed')));

  acceptRequests = true;
  await host.emit('workspace.changed', {
    context: { workspaceId: 'ws-local-2', displayName: 'Storefront B', branch: 'feat/cart' },
  });
  assert.equal(server.requests.length, 3);
  assert.deepEqual(server.requests[2].jsonBody, {
    name: 'Storefront B',
    path: 'E:/Work/themes/storefront-b',
    orchestrationRunId: 'orch-99',
  });

  // Removing ws-local-1 sends DELETE with the id returned by POST /projects (antifan-proj-1).
  await host.emit('workspace.removed', {
    workspaceId: 'ws-local-1',
    workspaceListId: 'ws-local-1',
    kind: 'folder',
    path: 'E:/Work/themes/storefront-a',
  });
  assert.equal(server.requests.length, 4);
  assert.equal(server.requests[3].method, 'DELETE');
  assert.equal(server.requests[3].url, '/projects/antifan-proj-1');

  // Deactivate disposes listeners and unregisters remaining tracked workspace (antifan-proj-2).
  await deactivate();
  assert.equal(host.hasListener('workspace.created'), false);
  assert.equal(host.hasListener('workspace.removed'), false);
  assert.equal(host.hasListener('workspace.changed'), false);
  assert.equal(server.requests.length, 5);
  assert.equal(server.requests[4].method, 'DELETE');
  assert.equal(server.requests[4].url, '/projects/antifan-proj-2');
});

test('isLocalWorkspace filters out remote hosts and WSL paths', () => {
  assert.equal(isLocalWorkspace({ path: 'E:/Work/app', hostId: null }), true);
  assert.equal(isLocalWorkspace({ path: 'E:/Work/app', hostId: 'local' }), true);
  assert.equal(isLocalWorkspace({ path: '/home/user/app', hostId: 'ssh:box' }), false);
  assert.equal(isLocalWorkspace({ path: '\\\\wsl.localhost\\Ubuntu\\app', hostId: 'local' }), false);
  assert.equal(isLocalWorkspace({ path: '   ', hostId: 'local' }), false);
});

test('orca-plugin.json declares only workspace:read and workspace lifecycle events', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'orca-plugin.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.execution, 'trusted-worker');
  assert.equal(manifest.pluginApi, 1);
  assert.equal(manifest.main, 'worker.mjs');
  assert.deepEqual(manifest.capabilities, [{ kind: 'workspace:read' }]);
  assert.deepEqual(manifest.contributes?.events, [
    { on: 'workspace.created' },
    { on: 'workspace.removed' },
    { on: 'workspace.changed' },
  ]);
  assert.equal(manifest.contributes?.hooks, undefined);
  assert.equal(manifest.contributes?.mcpServers, undefined);
  assert.equal(manifest.contributes?.panels, undefined);
  assert.equal(manifest.contributes?.settings, undefined);
  assert.equal(manifest.contributes?.commands, undefined);
  assert.equal(manifest.contributes?.statusBarItems, undefined);
});
