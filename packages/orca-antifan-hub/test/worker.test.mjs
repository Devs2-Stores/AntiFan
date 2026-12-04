import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';

// Tests must never touch the production ownership file (~/.orca/antifan-web-hub-ownership.json):
// override it process-wide before any test activates the plugin.
process.env.ANTIFAN_HUB_OWNERSHIP_FILE = path.join(
  os.tmpdir(),
  `antifan-hub-test-ownership-${process.pid}.json`,
);
fs.rmSync(process.env.ANTIFAN_HUB_OWNERSHIP_FILE, { force: true });
import { fileURLToPath } from 'node:url';
import activate, {
  whenActivationSettled,
  flushOwnership,
  normalizePathKey,
  DEFAULT_REGISTRY_PORT,
  REGISTRY_PORT_ENV,
  createRegistryClient,
  deactivate,
  extractOrcaWorktreeFolder,
  isLocalWorkspace,
  openProjectTab,
  registerProject,
  resolveRegistryPort,
  resolveWorkspaceParent,
  unregisterProject,
  unregisterWorkspace,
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

function createMockOrca({
  workspaces = [],
  projects = [],
  supportsProjectList = true,
  focusedContext = null,
} = {}) {
  const eventHandlers = new Map();
  const commandHandlers = new Map();
  const logs = [];
  let currentContext = focusedContext;

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read'],
    commands: {
      register(id, fn) {
        commandHandlers.set(id, fn);
        return {
          dispose() {
            commandHandlers.delete(id);
          },
        };
      },
    },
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
        if (method === 'workspace.list') return true;
        if (method === 'workspace.readContext') return true;
        if (method === 'project.list') return supportsProjectList;
        return false;
      },
      async call(method) {
        if (method === 'workspace.list') {
          return { workspaces: [...workspaces], truncated: false };
        }
        if (method === 'workspace.readContext') {
          return currentContext;
        }
        if (method === 'project.list') {
          return { projects: [...projects], truncated: false };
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
    setFocusedContext(nextContext) {
      currentContext = nextContext;
    },
    async emit(name, payload) {
      const fn = eventHandlers.get(name);
      assert.ok(fn, `Missing event handler for ${name}`);
      await fn(payload);
    },
    async runCommand(id, args) {
      const fn = commandHandlers.get(id);
      assert.ok(fn, `Missing command handler for ${id}`);
      return fn(args, { signal: new AbortController().signal });
    },
    hasListener(name) {
      return eventHandlers.has(name);
    },
    hasCommand(id) {
      return commandHandlers.has(id);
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

test('registry client sends POST /projects with nesting fields and DELETE project/workspace paths', async (t) => {
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'POST' && req.url === '/projects') {
      if (req.jsonBody?.role === 'worker') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projectId: 'proj/parent 1', workspaceId: 'ws/child 1' }));
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'proj/parent 1', name: req.jsonBody?.name }));
      return;
    }
    if (req.method === 'GET' && req.url === '/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [] }));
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

  const parentRes = await registerProject({
    name: 'AntiFan',
    path: 'E:/Work/apps/AntiFan',
    role: 'project',
    orchestrationRunId: 'run-42',
  });
  assert.equal(parentRes.ok, true);
  assert.equal(parentRes.projectId, 'proj/parent 1');

  const workerRes = await registerProject({
    name: 'w-plugin',
    path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-plugin',
    parentPath: 'E:/Work/apps/AntiFan',
    parentProjectId: 'proj/parent 1',
    role: 'worker',
  });
  assert.equal(workerRes.ok, true);
  assert.equal(workerRes.projectId, 'proj/parent 1');
  assert.equal(workerRes.workspaceId, 'ws/child 1');

  const delWs = await unregisterWorkspace('proj/parent 1', 'ws/child 1');
  assert.equal(delWs.ok, true);

  const delProj = await unregisterProject('proj/parent 1');
  assert.equal(delProj.ok, true);

  assert.equal(server.requests.length, 4);
  assert.deepEqual(server.requests[0].jsonBody, {
    name: 'AntiFan',
    path: 'E:/Work/apps/AntiFan',
    role: 'project',
    orchestrationRunId: 'run-42',
  });
  assert.deepEqual(server.requests[1].jsonBody, {
    name: 'w-plugin',
    path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-plugin',
    parentPath: 'E:/Work/apps/AntiFan',
    parentProjectId: 'proj/parent 1',
    role: 'worker',
  });
  assert.equal(server.requests[2].method, 'DELETE');
  assert.equal(server.requests[2].url, '/projects/proj%2Fparent%201/workspaces/ws%2Fchild%201');
  assert.equal(server.requests[3].method, 'DELETE');
  assert.equal(server.requests[3].url, '/projects/proj%2Fparent%201');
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

  const del404 = await client.unregisterWorkspace('missing-proj', 'missing-ws');
  assert.equal(del404.ok, false);
  assert.equal(del404.status, 404);
  assert.equal(del404.notFound, true);

  await server.close();
  const offline = await client.registerProject({ name: 'Demo', path: 'E:/Work/demo' });
  assert.equal(offline.ok, false);
  assert.equal(offline.status, 0);
  assert.ok(offline.error.length > 0);
});

test('worker nests child worktrees via project.list + workspace.list and unregisters worker vs parent correctly', async (t) => {
  let projSeq = 1;
  let wsSeq = 1;
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'POST' && req.url === '/projects') {
      if (req.jsonBody?.role === 'worker') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            projectId: req.jsonBody.parentProjectId ?? 'af-proj-1',
            workspaceId: `af-ws-${wsSeq++}`,
          }),
        );
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projectId: `af-proj-${projSeq++}` }));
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
  process.env[REGISTRY_PORT_ENV] = String(server.port);
  t.after(async () => {
    await deactivate();
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
    await server.close();
  });

  const projects = [
    {
      id: '89c1dbb0-85aa-4ca8-a334-5e9c87eee0b9',
      name: 'AntiFan',
      kind: 'git',
      hostId: 'local',
      path: 'E:/Work/apps/AntiFan',
    },
  ];

  // Put child worktree first in workspace.list to prove worker orders project before worker.
  const workspaces = [
    {
      id: 'ws-w-plugin',
      kind: 'worktree',
      name: 'w-plugin',
      project: 'AntiFan',
      projectId: '89c1dbb0-85aa-4ca8-a334-5e9c87eee0b9',
      path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-plugin',
      branch: 'Devs2-Stores/w-plugin',
      hostId: 'local',
    },
    {
      id: 'ws-main',
      kind: 'worktree',
      name: 'main',
      project: 'AntiFan',
      projectId: '89c1dbb0-85aa-4ca8-a334-5e9c87eee0b9',
      path: 'E:/Work/apps/AntiFan',
      branch: 'main',
      hostId: 'local',
    },
    {
      id: 'ws-ssh-1',
      kind: 'worktree',
      name: 'Remote',
      path: '/srv/repo',
      branch: 'main',
      hostId: 'ssh:prod',
    },
  ];

  const host = createMockOrca({ workspaces, projects, supportsProjectList: true });
  await activate(host.orca);
  await whenActivationSettled();

  const writes = () => server.requests.filter((entry) => entry.method !== 'GET');
  assert.equal(writes().length, 2);
  assert.deepEqual(writes()[0].jsonBody, {
    name: 'main',
    path: 'E:/Work/apps/AntiFan',
    role: 'project',
  });
  assert.deepEqual(writes()[1].jsonBody, {
    name: 'w-plugin',
    path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-plugin',
    role: 'worker',
    parentPath: 'E:/Work/apps/AntiFan',
    parentProjectId: 'af-proj-1',
  });

  // Closing worker calls DELETE /projects/:projectId/workspaces/:workspaceId.
  await host.emit('workspace.removed', {
    workspaceId: 'ws-w-plugin',
    kind: 'worktree',
    path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-plugin',
  });
  assert.equal(writes().length, 3);
  assert.equal(writes()[2].method, 'DELETE');
  assert.equal(writes()[2].url, '/projects/af-proj-1/workspaces/af-ws-1');

  // Deactivate unregisters the remaining parent project via DELETE /projects/:projectId.
  await deactivate();
  assert.equal(writes().length, 4);
  assert.equal(writes()[3].method, 'DELETE');
  assert.equal(writes()[3].url, '/projects/af-proj-1');
});

test('resolveWorkspaceParent handles direct parent field, path convention fallback, and orphan worktrees', () => {
  const parentWs = {
    id: 'ws-root',
    kind: 'worktree',
    name: 'main',
    path: 'E:/Work/apps/AntiFan',
    hostId: 'local',
  };

  // Direct parentWorkspaceId field takes precedence when present.
  const viaField = resolveWorkspaceParent(
    {
      id: 'ws-child',
      kind: 'worktree',
      name: 'w-mcp',
      path: 'D:/custom/w-mcp',
      parentWorkspaceId: 'ws-root',
      hostId: 'local',
    },
    { workspaces: [parentWs], projects: [] },
  );
  assert.equal(viaField.role, 'worker');
  assert.equal(viaField.parentPath, 'E:/Work/apps/AntiFan');
  assert.equal(viaField.source, 'parent-field');

  // Path convention fallback when project.list and projectId are absent.
  const viaPath = resolveWorkspaceParent(
    {
      id: 'ws-child-2',
      kind: 'worktree',
      name: 'w-renderer',
      path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-renderer',
      hostId: 'local',
    },
    { workspaces: [parentWs], projects: [] },
  );
  assert.equal(viaPath.role, 'worker');
  assert.equal(viaPath.parentPath, 'E:/Work/apps/AntiFan');
  assert.equal(viaPath.source, 'path-fallback');

  // Orphan worktree under orca/workspaces without matching parent.
  const orphan = resolveWorkspaceParent(
    {
      id: 'ws-orphan',
      kind: 'worktree',
      name: 'mystery',
      path: 'C:/Users/Admin/orca/workspaces/UnregisteredRepo/mystery',
      hostId: 'local',
    },
    { workspaces: [parentWs], projects: [] },
  );
  assert.equal(orphan.role, 'worker');
  assert.equal(orphan.parentPath, null);
  assert.equal(orphan.orphan, true);

  assert.deepEqual(extractOrcaWorktreeFolder('C:/Users/Admin/orca/workspaces/AntiFan/w-plugin'), {
    projectFolder: 'AntiFan',
    worktreeName: 'w-plugin',
  });
});

test('worker logs offline intake once, logs orphan-worktree once, and retries when intake starts', async (t) => {
  // Reserve an ephemeral closed port by opening and immediately closing a server.
  const tempServer = await startMockRegistryServer((_req, res) => res.end());
  const port = tempServer.port;
  await tempServer.close();

  const prevPort = process.env[REGISTRY_PORT_ENV];
  process.env[REGISTRY_PORT_ENV] = String(port);

  let liveServer = null;
  t.after(async () => {
    await deactivate();
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
    if (liveServer) await liveServer.close();
  });

  const workspaces = [
    {
      id: 'ws-orphan-1',
      kind: 'worktree',
      name: 'orphan-branch',
      path: 'C:/Users/Admin/orca/workspaces/MissingRepo/orphan-branch',
      hostId: 'local',
    },
    {
      id: 'ws-folder-1',
      kind: 'folder',
      name: 'Theme One',
      path: 'E:/Work/themes/theme-one',
      hostId: 'local',
    },
  ];

  const host = createMockOrca({ workspaces, projects: [], supportsProjectList: false });
  await activate(host.orca);
  await whenActivationSettled();

  const offlineLogsFirst = host.logs.filter((line) => line.includes('registerProject offline'));
  const orphanLogsFirst = host.logs.filter((line) => line.includes('orphan-worktree'));
  assert.equal(offlineLogsFirst.length, 1);
  // The health gate skips the initial sync while offline, so no orphan registration ran yet.
  assert.equal(orphanLogsFirst.length, 0);

  // Another open attempt while still offline does not spam offline or orphan logs.
  await host.emit('workspace.changed', {
    context: { workspaceId: 'ws-orphan-1', displayName: 'orphan-branch', branch: 'feat' },
  });
  assert.equal(host.logs.filter((line) => line.includes('registerProject offline')).length, 1);
  assert.equal(host.logs.filter((line) => line.includes('orphan-worktree')).length, 1);

  // Start mock intake on the same port and trigger workspace.changed -> retries and succeeds.
  const retryRequests = [];
  liveServer = await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        retryRequests.push({
          method: req.method,
          url: req.url,
          body: raw.trim().length > 0 ? JSON.parse(raw) : null,
        });
        if (req.method === 'DELETE') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projectId: 'proj-retried' }));
      });
    });
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve({ close: () => new Promise((r) => srv.close(() => r())) }));
  });

  await host.emit('workspace.changed', {
    context: { workspaceId: 'ws-folder-1', displayName: 'Theme One', branch: 'main' },
  });
  assert.equal(retryRequests.length, 1);
  assert.deepEqual(retryRequests[0].body, {
    name: 'Theme One',
    path: 'E:/Work/themes/theme-one',
    role: 'project',
  });
});

test('openProjectTab sends POST /projects/<id>/open with optional workspaceId and handles 200 and 409', async (t) => {
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'POST' && req.url === '/projects/proj%2F1/open') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ opened: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/projects/proj%2Fmissing/open') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ opened: false }));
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

  const resDefault = await openProjectTab('proj/1');
  assert.equal(resDefault.ok, true);
  assert.equal(resDefault.status, 200);
  assert.equal(resDefault.opened, true);

  const resWorker = await openProjectTab('proj/1', 'ws-worker-1');
  assert.equal(resWorker.ok, true);
  assert.equal(resWorker.status, 200);
  assert.equal(resWorker.opened, true);

  const resConflict = await openProjectTab('proj/missing', 'ws-missing');
  assert.equal(resConflict.ok, false);
  assert.equal(resConflict.status, 409);
  assert.equal(resConflict.opened, false);
  assert.equal(resConflict.conflict, true);

  assert.equal(server.requests.length, 3);
  assert.equal(server.requests[0].url, '/projects/proj%2F1/open');
  assert.deepEqual(server.requests[0].jsonBody, {});
  assert.equal(server.requests[1].url, '/projects/proj%2F1/open');
  assert.deepEqual(server.requests[1].jsonBody, { workspaceId: 'ws-worker-1' });
  assert.equal(server.requests[2].url, '/projects/proj%2Fmissing/open');
  assert.deepEqual(server.requests[2].jsonBody, { workspaceId: 'ws-missing' });

  await server.close();
  const resOffline = await openProjectTab('proj/1');
  assert.equal(resOffline.ok, false);
  assert.equal(resOffline.status, 0);
  assert.equal(resOffline.opened, false);
});

test('antifan-hub.openTab resolves focused workspace, opens parent or worker tab, and handles 409/offline safely', async (t) => {
  let openStatus = 200;
  const registeredRows = [];
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'POST' && req.url === '/projects') {
      registeredRows.push({
        project: { id: 'af-proj-1', name: req.jsonBody?.name },
        workspaces: [{ id: 'x', rootPath: req.jsonBody?.path }],
      });
      if (req.jsonBody?.role === 'worker') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            projectId: req.jsonBody.parentProjectId ?? 'af-proj-1',
            workspaceId: 'af-ws-1',
          }),
        );
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projectId: 'af-proj-1' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: registeredRows }));
      return;
    }
    if (req.method === 'POST' && req.url === '/projects/af-proj-1/open') {
      res.writeHead(openStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ opened: openStatus === 200 }));
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const prevPort = process.env[REGISTRY_PORT_ENV];
  process.env[REGISTRY_PORT_ENV] = String(server.port);
  t.after(async () => {
    await deactivate();
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
    await server.close();
  });

  const projects = [
    {
      id: 'repo-af',
      name: 'AntiFan',
      kind: 'git',
      hostId: 'local',
      path: 'E:/Work/apps/AntiFan',
    },
  ];
  const workspaces = [
    {
      id: 'ws-main',
      kind: 'worktree',
      name: 'main',
      project: 'AntiFan',
      projectId: 'repo-af',
      path: 'E:/Work/apps/AntiFan',
      branch: 'main',
      hostId: 'local',
    },
    {
      id: 'ws-w-plugin',
      kind: 'worktree',
      name: 'w-plugin',
      project: 'AntiFan',
      projectId: 'repo-af',
      path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-plugin',
      branch: 'Devs2-Stores/w-plugin',
      hostId: 'local',
    },
  ];

  const host = createMockOrca({
    workspaces,
    projects,
    supportsProjectList: true,
    focusedContext: { workspaceId: 'ws-w-plugin', displayName: 'w-plugin', branch: 'Devs2-Stores/w-plugin' },
  });
  await activate(host.orca);
  await whenActivationSettled();
  assert.equal(host.hasCommand('antifan-hub.openTab'), true);
  const writes = () => server.requests.filter((entry) => entry.method !== 'GET');

  // Opening focused worker worktree sends worker workspaceId.
  const workerMsg = await host.runCommand('antifan-hub.openTab');
  assert.match(workerMsg, /w-plugin/);
  assert.equal(writes()[2].method, 'POST');
  assert.equal(writes()[2].url, '/projects/af-proj-1/open');
  assert.deepEqual(writes()[2].jsonBody, { workspaceId: 'af-ws-1' });

  // Opening focused parent project sends {} (no workspaceId).
  host.setFocusedContext({ workspaceId: 'ws-main', displayName: 'main', branch: 'main' });
  const parentMsg = await host.runCommand('antifan-hub.openTab');
  assert.match(parentMsg, /main/);
  assert.equal(writes()[3].method, 'POST');
  assert.equal(writes()[3].url, '/projects/af-proj-1/open');
  assert.deepEqual(writes()[3].jsonBody, {});

  // 409 conflict logs warning without throwing.
  openStatus = 409;
  const conflictMsg = await host.runCommand('antifan-hub.openTab');
  assert.match(conflictMsg, /409/);
  assert.ok(host.logs.some((line) => line.includes('openProjectTab conflict (409)')));

  // Offline server logs once without throwing.
  await server.close();
  const offlineMsg = await host.runCommand('antifan-hub.openTab');
  assert.match(offlineMsg, /Không thể mở tab Web AntiFan/);
  assert.equal(host.logs.filter((line) => line.includes('openProjectTab offline')).length, 1);

  await deactivate();
  assert.equal(host.hasCommand('antifan-hub.openTab'), false);
});

test('isLocalWorkspace filters out remote hosts and WSL paths', () => {
  assert.equal(isLocalWorkspace({ path: 'E:/Work/app', hostId: null }), true);
  assert.equal(isLocalWorkspace({ path: 'E:/Work/app', hostId: 'local' }), true);
  assert.equal(isLocalWorkspace({ path: '/home/user/app', hostId: 'ssh:box' }), false);
  assert.equal(isLocalWorkspace({ path: '\\\\wsl.localhost\\Ubuntu\\app', hostId: 'local' }), false);
  assert.equal(isLocalWorkspace({ path: '   ', hostId: 'local' }), false);
});

test('orca-plugin.json declares workspace:read, antifan-hub.openTab command, and workspace lifecycle events', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'orca-plugin.json'), 'utf8'));
  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.execution, 'trusted-worker');
  assert.equal(manifest.pluginApi, 1);
  assert.equal(manifest.main, 'worker.mjs');
  assert.deepEqual(manifest.capabilities, [{ kind: 'workspace:read' }]);
  assert.deepEqual(manifest.contributes?.commands, [
    {
      id: 'antifan-hub.openTab',
      title: 'AntiFan Web Hub: Mở tab Web cho workspace hiện tại',
      when: 'global',
    },
  ]);
  assert.deepEqual(manifest.contributes?.events, [
    { on: 'workspace.created' },
    { on: 'workspace.removed' },
    { on: 'workspace.changed' },
  ]);
  assert.equal(manifest.contributes?.hooks, undefined);
  assert.equal(manifest.contributes?.mcpServers, undefined);
  assert.equal(manifest.contributes?.panels, undefined);
  assert.equal(manifest.contributes?.settings, undefined);
  assert.equal(manifest.contributes?.statusBarItems, undefined);
});

test('hidden and unowned Orca projects are never registered', async (t) => {
  const writes = [];
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          projects:
            req.url === '/projects'
              ? writes.map((body, index) => ({
                  project: { id: `p${index + 1}`, name: body.name },
                  workspaces: [{ id: `w${index + 1}`, rootPath: body.path }],
                }))
              : [],
        }),
      );
      return;
    }
    writes.push(req.jsonBody ?? {});
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ projectId: 'p1', workspaceId: 'ws-live' }));
  });
  const prevPort = process.env[REGISTRY_PORT_ENV];
  process.env[REGISTRY_PORT_ENV] = String(server.port);
  t.after(async () => {
    await deactivate();
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
    await server.close();
  });

  const host = createMockOrca({
    workspaces: [
      { id: 'ws-live', kind: 'worktree', name: 'live', path: 'E:/Work/fake-orca/live', projectId: 'p1', hostId: 'local' },
      { id: 'ws-hidden', kind: 'worktree', name: 'hidden', path: 'E:/Work/fake-orca/hidden', projectId: 'p2', hostId: 'local' },
      { id: 'ws-orphan', kind: 'folder', name: 'orphan', path: 'E:/Work/fake-orca/orphan', hostId: 'local' },
    ],
    projects: [
      { id: 'p1', name: 'Live', path: 'E:/Work/fake-orca/live' },
      { id: 'p2', name: 'Hidden', path: 'E:/Work/fake-orca/hidden', hidden: true },
    ],
    supportsProjectList: true,
  });
  await activate(host.orca);
  await whenActivationSettled();

  const paths = writes.map((body) => String(body.path ?? '').toLowerCase());
  assert.deepEqual(paths, ['e:/work/fake-orca/live']);
});

test('reconcile drops plugin-owned projects Orca no longer lists, keeps live and foreign rows', async (t) => {
  const requests = [];
  const projects = [
    {
      project: { id: 'project-live', name: 'Live' },
      workspaces: [{ id: 'ws-live', projectId: 'project-live', rootPath: 'E:/Work/fake-orca/live-project' }],
    },
    {
      project: { id: 'project-stale', name: 'Removed In Orca' },
      workspaces: [{ id: 'ws-stale', projectId: 'project-stale', rootPath: 'E:/Work/fake-orca/removed-project' }],
    },
    {
      project: { id: 'project-foreign', name: 'Native AntiFan Project' },
      workspaces: [{ id: 'ws-foreign', projectId: 'project-foreign', rootPath: 'E:/Work/customer-store' }],
    },
  ];
  const server = await startMockRegistryServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (req.method === 'GET' && req.url === '/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects }));
      return;
    }
    if (req.method === 'POST' && req.url === '/projects') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projectId: 'project-live', workspaceId: 'ws-live' }));
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unexpected' }));
  });

  const prevPort = process.env[REGISTRY_PORT_ENV];
  process.env[REGISTRY_PORT_ENV] = String(server.port);
  const ownershipFile = process.env.ANTIFAN_HUB_OWNERSHIP_FILE;
  // Seed ownership as if a previous plugin run (crashed before deactivate) had registered
  // project-stale: only rows the plugin itself owns may ever be reconciled away.
  const staleKey = path.win32.resolve('E:/Work/fake-orca/removed-project').toLowerCase();
  fs.writeFileSync(
    ownershipFile,
    JSON.stringify({
      version: 1,
      entries: {
        [staleKey]: {
          role: 'project',
          projectId: 'project-stale',
          workspaceId: 'ws-stale',
          parentPath: null,
          workspaceIds: ['ws-stale'],
          path: 'E:/Work/fake-orca/removed-project',
          name: 'Removed In Orca',
        },
      },
    }),
    'utf8',
  );
  t.after(async () => {
    await deactivate();
    fs.rmSync(ownershipFile, { force: true });
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
    await server.close();
  });

  const host = createMockOrca({
    workspaces: [
      { id: 'ws-live', kind: 'folder', name: 'Live', path: 'E:/Work/fake-orca/live-project', hostId: 'local' },
    ],
    projects: [],
    supportsProjectList: false,
  });
  await activate(host.orca);
  await whenActivationSettled();

  const deletes = requests.filter((entry) => entry.method === 'DELETE');
  assert.deepEqual(deletes.map((entry) => entry.url), ['/projects/project-stale']);
  assert.ok(host.logs.some((line) => line.includes('reconciled removed project Removed In Orca')));
  assert.ok(
    !deletes.some((entry) => entry.url === '/projects/project-foreign'),
    'foreign (native AntiFan) project must survive reconcile even with no Orca path match',
  );
});

// Registry mock that remembers what was POSTed so GET /projects stays consistent with writes.
function createStatefulRegistryHandler({ seededRows = [], healthStatus = 200 } = {}) {
  const rows = [...seededRows];
  const posts = [];
  const handler = (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') return json(healthStatus, { ok: healthStatus < 500 });
    if (req.method === 'GET' && req.url === '/projects') return json(200, { projects: rows });
    if (req.method === 'POST' && req.url === '/projects') {
      const body = req.jsonBody ?? {};
      posts.push(body);
      const id = `reg-${posts.length}`;
      rows.push({ project: { id, name: body.name }, workspaces: [{ id: `${id}-ws`, rootPath: body.path }] });
      return json(201, { projectId: id });
    }
    return json(404, { error: 'unexpected' });
  };
  return { handler, posts, rows };
}

async function withRegistryPort(t, port) {
  const prevPort = process.env[REGISTRY_PORT_ENV];
  process.env[REGISTRY_PORT_ENV] = String(port);
  t.after(async () => {
    await deactivate();
    if (prevPort === undefined) delete process.env[REGISTRY_PORT_ENV];
    else process.env[REGISTRY_PORT_ENV] = prevPort;
  });
}

test('reconcile re-registers tracked and untracked workspaces missing from the registry, skips present ones', async (t) => {
  const present = { project: { id: 'reg-present', name: 'Present' }, workspaces: [{ id: 'w', rootPath: 'E:/Work/fake-orca/present' }] };
  const registry = createStatefulRegistryHandler({ seededRows: [present] });
  const server = await startMockRegistryServer(registry.handler);
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  // A previous run registered "lost"; AntiFan has since lost the row but ownership survived.
  const ownershipFile = process.env.ANTIFAN_HUB_OWNERSHIP_FILE;
  const lostPath = 'E:/Work/fake-orca/lost';
  fs.writeFileSync(
    ownershipFile,
    JSON.stringify({
      version: 1,
      entries: {
        [path.win32.resolve(lostPath).toLowerCase()]: {
          role: 'project',
          projectId: 'reg-gone',
          workspaceId: null,
          parentPath: null,
          workspaceIds: ['ws-lost'],
          path: lostPath,
          name: 'Lost',
        },
      },
    }),
    'utf8',
  );

  const host = createMockOrca({
    workspaces: [
      { id: 'ws-lost', kind: 'folder', name: 'Lost', path: lostPath, hostId: 'local' },
      { id: 'ws-present', kind: 'folder', name: 'Present', path: 'E:/Work/fake-orca/present', hostId: 'local' },
      { id: 'ws-new', kind: 'folder', name: 'New', path: 'E:/Work/fake-orca/new', hostId: 'local' },
    ],
    supportsProjectList: false,
  });
  await activate(host.orca);
  await whenActivationSettled();

  // Sync skips "lost" (still tracked from the ownership file) and posts new + present; only the
  // reconcile pass can post "lost", and it must not repost rows the registry already lists.
  const postedPaths = registry.posts.map((body) => body.path).sort();
  assert.deepEqual(postedPaths, [
    'E:/Work/fake-orca/lost',
    'E:/Work/fake-orca/new',
    'E:/Work/fake-orca/present',
  ]);
});

test('ownership writes are coalesced during a burst and flushed on demand', async (t) => {
  const registry = createStatefulRegistryHandler();
  const server = await startMockRegistryServer(registry.handler);
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const ownershipFile = process.env.ANTIFAN_HUB_OWNERSHIP_FILE;
  fs.rmSync(ownershipFile, { force: true });
  const workspaces = ['a', 'b', 'c'].map((name) => ({
    id: `ws-${name}`,
    kind: 'folder',
    name,
    path: `E:/Work/fake-orca/burst-${name}`,
    hostId: 'local',
  }));
  const host = createMockOrca({ workspaces, supportsProjectList: false });
  await activate(host.orca);
  await whenActivationSettled();

  assert.equal(registry.posts.length, 3);
  assert.equal(fs.existsSync(ownershipFile), false, 'no per-registration write happened');

  flushOwnership();
  const saved = JSON.parse(fs.readFileSync(ownershipFile, 'utf8'));
  assert.equal(Object.keys(saved.entries).length, 3);
});

test('sync pass is skipped quietly when the intake health check fails', async (t) => {
  const registry = createStatefulRegistryHandler({ healthStatus: 503 });
  const server = await startMockRegistryServer(registry.handler);
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const host = createMockOrca({
    workspaces: [{ id: 'ws-h', kind: 'folder', name: 'H', path: 'E:/Work/fake-orca/health', hostId: 'local' }],
    supportsProjectList: false,
  });
  await activate(host.orca);
  await whenActivationSettled();

  // One probe for the sync pass, one for the reconcile pass; nothing else touches the intake.
  assert.deepEqual(server.requests.map((r) => `${r.method} ${r.url}`), ['GET /health', 'GET /health']);
  assert.equal(registry.posts.length, 0);
  assert.deepEqual(host.logs, []);
});

test('path key cache is dropped when the host context refreshes', async (t) => {
  // Closed port: activation must never reach a real intake.
  const temp = await startMockRegistryServer((_req, res) => res.end());
  const closedPort = temp.port;
  await temp.close();
  await withRegistryPort(t, closedPort);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-hub-keys-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const target = path.join(base, 'target');
  const link = path.join(base, 'link');
  fs.mkdirSync(target);

  const host = createMockOrca({ supportsProjectList: false });
  await activate(host.orca);
  await whenActivationSettled();

  const beforeLink = normalizePathKey(link);
  fs.symlinkSync(target, link, 'junction');
  assert.equal(normalizePathKey(link), beforeLink, 'served from cache until the context refreshes');

  await host.emit('workspace.changed', { context: { workspaceId: 'ws-none', displayName: 'x' } });
  const afterRefresh = normalizePathKey(link);
  assert.notEqual(afterRefresh, beforeLink);
  assert.equal(afterRefresh, normalizePathKey(target));
});
