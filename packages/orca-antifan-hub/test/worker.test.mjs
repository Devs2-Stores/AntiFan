import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, beforeEach, test } from 'node:test';

// Tests must never touch the production ownership file (~/.orca/antifan-web-hub-ownership.json):
// override it process-wide before any test activates the plugin.
process.env.ANTIFAN_HUB_OWNERSHIP_FILE = path.join(
  os.tmpdir(),
  `antifan-hub-test-ownership-${process.pid}.json`,
);
fs.rmSync(process.env.ANTIFAN_HUB_OWNERSHIP_FILE, { force: true });
import { fileURLToPath } from 'node:url';
import activate, {
  HEALTH_PROBE_INTERVAL_MS,
  RECONCILE_INTERVAL_MS,
  whenActivationSettled,
  flushOwnership,
  normalizePathKey,
  probeIntakeHealth,
  DEFAULT_REGISTRY_PORT,
  PERSONAL_OWNER_DIR_ENV,
  PERSONAL_OWNER_PROJECT_ID,
  PERSONAL_OWNER_WORKSPACE_ID,
  REGISTRY_PORT_ENV,
  createRegistryClient,
  deactivate,
  deriveWorkspaceName,
  extractOrcaWorktreeFolder,
  isLocalWorkspace,
  isPersonalOwnerRecord,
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
  workspacesTruncated = false,
  projectsTruncated = false,
  projectListError = null,
  workspaceListError = null,
} = {}) {
  const eventHandlers = new Map();
  const commandHandlers = new Map();
  const logs = [];
  let currentContext = focusedContext;
  let currentWorkspaces = workspaces;
  let currentProjects = projects;
  let currentWorkspacesTruncated = workspacesTruncated;
  let currentProjectsTruncated = projectsTruncated;
  let currentProjectListError = projectListError;
  let currentWorkspaceListError = workspaceListError;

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
          if (currentWorkspaceListError) throw currentWorkspaceListError;
          return { workspaces: [...currentWorkspaces], truncated: currentWorkspacesTruncated };
        }
        if (method === 'workspace.readContext') {
          return currentContext;
        }
        if (method === 'project.list') {
          if (currentProjectListError) throw currentProjectListError;
          return { projects: [...currentProjects], truncated: currentProjectsTruncated };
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
    setWorkspaces(nextWorkspaces, { truncated = currentWorkspacesTruncated } = {}) {
      currentWorkspaces = nextWorkspaces;
      currentWorkspacesTruncated = truncated;
    },
    setProjects(nextProjects, { truncated = currentProjectsTruncated } = {}) {
      currentProjects = nextProjects;
      currentProjectsTruncated = truncated;
    },
    setProjectListError(err) {
      currentProjectListError = err;
    },
    setWorkspaceListError(err) {
      currentWorkspaceListError = err;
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

beforeEach(() => {
  fs.rmSync(process.env.ANTIFAN_HUB_OWNERSHIP_FILE, { force: true });
});

after(async () => {
  await deactivate();
  fs.rmSync(process.env.ANTIFAN_HUB_OWNERSHIP_FILE, { force: true });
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
    name: 'AntiFan',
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

  // Deactivate preserves remaining rows in AntiFan (reconcile owns removal).
  await deactivate();
  assert.equal(writes().length, 3);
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
  assert.match(parentMsg, /AntiFan/);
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

test('project naming uses record.project for project rows and parent/leaf on generic or colliding names', async (t) => {
  assert.equal(deriveWorkspaceName('Custom', 'E:/Work/apps/Repo'), 'Custom');
  assert.equal(deriveWorkspaceName('', 'E:/Work/apps/Repo'), 'Repo');

  const registry = createStatefulRegistryHandler();
  const server = await startMockRegistryServer(registry.handler);
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const projects = [
    { id: 'p-af', name: 'AntiFan', kind: 'git', hostId: 'local', path: 'E:/Work/apps/AntiFan' },
    { id: 'p-bill', name: 'Billing', kind: 'git', hostId: 'local', path: 'E:/Work/apps/Billing' },
    { id: 'p-gen', name: 'main', kind: 'git', hostId: 'local', path: 'E:/Work/apps/FallbackRepo' },
    { id: 'p-h1', name: 'Haravan', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/S2 Construct/Haravan' },
    { id: 'p-h2', name: 'Haravan', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/S2 Alpha/Haravan' },
    { id: 'p-solo', name: 'Storefront', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/Solo/Storefront' },
  ];
  const workspaces = [
    {
      id: 'ws-af-main',
      kind: 'worktree',
      name: 'main',
      project: 'AntiFan',
      projectId: 'p-af',
      path: 'E:/Work/apps/AntiFan',
      branch: 'main',
      hostId: 'local',
    },
    {
      id: 'ws-af-worker',
      kind: 'worktree',
      name: 'worker',
      project: 'AntiFan',
      projectId: 'p-af',
      path: 'C:/Users/Admin/orca/workspaces/AntiFan/worker',
      branch: 'feat/worker',
      hostId: 'local',
    },
    {
      id: 'ws-bill-master',
      kind: 'worktree',
      name: 'master',
      project: 'Billing',
      projectId: 'p-bill',
      path: 'E:/Work/apps/Billing',
      branch: 'master',
      hostId: 'local',
    },
    {
      id: 'ws-gen-main',
      kind: 'worktree',
      name: 'main',
      project: null,
      projectId: 'p-gen',
      path: 'E:/Work/apps/FallbackRepo',
      branch: 'main',
      hostId: 'local',
    },
    {
      id: 'ws-h1',
      kind: 'folder',
      name: 'Haravan',
      project: 'Haravan',
      projectId: 'p-h1',
      path: 'E:/Work/themes/S2 Construct/Haravan',
      branch: null,
      hostId: 'local',
    },
    {
      id: 'ws-h2',
      kind: 'folder',
      name: 'Haravan',
      project: 'Haravan',
      projectId: 'p-h2',
      path: 'E:/Work/themes/S2 Alpha/Haravan',
      branch: null,
      hostId: 'local',
    },
    {
      id: 'ws-solo',
      kind: 'folder',
      name: 'Storefront',
      project: 'Storefront',
      projectId: 'p-solo',
      path: 'E:/Work/themes/Solo/Storefront',
      branch: null,
      hostId: 'local',
    },
  ];

  const host = createMockOrca({ workspaces, projects, supportsProjectList: true });
  await activate(host.orca);
  await whenActivationSettled();

  const byPath = new Map(registry.posts.map((body) => [body.path, body.name]));
  assert.equal(byPath.get('E:/Work/apps/AntiFan'), 'AntiFan');
  assert.equal(byPath.get('E:/Work/apps/Billing'), 'Billing');
  assert.equal(byPath.get('E:/Work/apps/FallbackRepo'), 'apps/FallbackRepo');
  assert.equal(byPath.get('E:/Work/themes/S2 Construct/Haravan'), 'S2 Construct/Haravan');
  assert.equal(byPath.get('E:/Work/themes/S2 Alpha/Haravan'), 'S2 Alpha/Haravan');
  assert.equal(byPath.get('E:/Work/themes/Solo/Storefront'), 'Storefront');
  assert.equal(byPath.get('C:/Users/Admin/orca/workspaces/AntiFan/worker'), 'AntiFan/worker');
});

test('generic platform/client leaf names use parent/leaf even without siblings, and multiple Haravan folders stay disambiguated', async (t) => {
  const registry = createStatefulRegistryHandler();
  const server = await startMockRegistryServer(registry.handler);
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  // Case A: solo generic leaf folders (no duplicate names in workspace.list)
  const soloProjects = [
    { id: 'p-nova', name: 'Haravan', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/devs2/S2 Tech Nova/Haravan' },
    { id: 'p-sapo', name: 'Sapo', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/devs2/S2 Alpha/Sapo' },
    { id: 'p-shop', name: 'Shopify', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/devs2/S2 Beta/Shopify' },
    { id: 'p-cli', name: 'client', kind: 'folder', hostId: 'local', path: 'E:/Work/apps/F1GENZ Review/client' },
  ];
  const soloWorkspaces = [
    { id: 'ws-nova', kind: 'folder', name: 'Haravan', project: 'Haravan', projectId: 'p-nova', path: 'E:/Work/themes/devs2/S2 Tech Nova/Haravan', branch: null, hostId: 'local' },
    { id: 'ws-sapo', kind: 'folder', name: 'Sapo', project: 'Sapo', projectId: 'p-sapo', path: 'E:/Work/themes/devs2/S2 Alpha/Sapo', branch: null, hostId: 'local' },
    { id: 'ws-shop', kind: 'folder', name: 'Shopify', project: 'Shopify', projectId: 'p-shop', path: 'E:/Work/themes/devs2/S2 Beta/Shopify', branch: null, hostId: 'local' },
    { id: 'ws-cli', kind: 'folder', name: 'client', project: 'client', projectId: 'p-cli', path: 'E:/Work/apps/F1GENZ Review/client', branch: null, hostId: 'local' },
  ];

  const hostSolo = createMockOrca({ workspaces: soloWorkspaces, projects: soloProjects, supportsProjectList: true });
  await activate(hostSolo.orca);
  await whenActivationSettled();

  const soloByPath = new Map(registry.posts.map((body) => [body.path, body.name]));
  assert.equal(soloByPath.get('E:/Work/themes/devs2/S2 Tech Nova/Haravan'), 'S2 Tech Nova/Haravan');
  assert.equal(soloByPath.get('E:/Work/themes/devs2/S2 Alpha/Sapo'), 'S2 Alpha/Sapo');
  assert.equal(soloByPath.get('E:/Work/themes/devs2/S2 Beta/Shopify'), 'S2 Beta/Shopify');
  assert.equal(soloByPath.get('E:/Work/apps/F1GENZ Review/client'), 'F1GENZ Review/client');
  await deactivate();

  // Case B: multiple Haravan leaf folders together remain distinct
  registry.posts.length = 0;
  registry.rows.length = 0;
  const multiProjects = [
    { id: 'p-move', name: 'Haravan', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/devs2/S2 Move Express/Haravan' },
    { id: 'p-tech', name: 'Haravan', kind: 'folder', hostId: 'local', path: 'E:/Work/themes/devs2/S2 Tech Nova/Haravan' },
  ];
  const multiWorkspaces = [
    { id: 'ws-move', kind: 'folder', name: 'Haravan', project: 'Haravan', projectId: 'p-move', path: 'E:/Work/themes/devs2/S2 Move Express/Haravan', branch: null, hostId: 'local' },
    { id: 'ws-tech', kind: 'folder', name: 'Haravan', project: 'Haravan', projectId: 'p-tech', path: 'E:/Work/themes/devs2/S2 Tech Nova/Haravan', branch: null, hostId: 'local' },
  ];

  const hostMulti = createMockOrca({ workspaces: multiWorkspaces, projects: multiProjects, supportsProjectList: true });
  await activate(hostMulti.orca);
  await whenActivationSettled();

  const multiByPath = new Map(registry.posts.map((body) => [body.path, body.name]));
  assert.equal(multiByPath.get('E:/Work/themes/devs2/S2 Move Express/Haravan'), 'S2 Move Express/Haravan');
  assert.equal(multiByPath.get('E:/Work/themes/devs2/S2 Tech Nova/Haravan'), 'S2 Tech Nova/Haravan');
});

test('reconcile single-flight guard coalesces concurrent triggers into at most one trailing pass', async (t) => {
  let getProjectsCount = 0;
  let gateFirstPass = false;
  let releaseGate = null;
  let gateReached = null;
  const firstPassEntered = new Promise((resolve) => {
    gateReached = resolve;
  });
  const deleteUrls = [];
  const rows = [
    {
      project: { id: 'proj-live', name: 'Live' },
      workspaces: [{ id: 'ws-live', rootPath: 'E:/Work/fake-orca/live' }],
    },
    {
      project: { id: 'proj-stale', name: 'Stale' },
      workspaces: [{ id: 'ws-stale', rootPath: 'E:/Work/fake-orca/stale' }],
    },
  ];

  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && req.url === '/projects') {
      getProjectsCount += 1;
      const respond = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects: rows }));
      };
      if (gateFirstPass) {
        gateFirstPass = false;
        gateReached();
        releaseGate = respond;
        return;
      }
      respond();
      return;
    }
    if (req.method === 'POST' && req.url === '/projects') {
      const id = req.jsonBody?.path === 'E:/Work/fake-orca/stale' ? 'proj-stale' : 'proj-live';
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projectId: id }));
      return;
    }
    if (req.method === 'DELETE') {
      deleteUrls.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const host = createMockOrca({
    workspaces: [
      { id: 'ws-live', kind: 'folder', name: 'Live', path: 'E:/Work/fake-orca/live', hostId: 'local' },
      { id: 'ws-stale', kind: 'folder', name: 'Stale', path: 'E:/Work/fake-orca/stale', hostId: 'local' },
    ],
    supportsProjectList: false,
  });
  await activate(host.orca);
  await whenActivationSettled();

  // Drop stale from Orca without removing it via its own workspace.removed payload so
  // reconcile owns deleting proj-stale.
  host.setWorkspaces([
    { id: 'ws-live', kind: 'folder', name: 'Live', path: 'E:/Work/fake-orca/live', hostId: 'local' },
  ]);

  const countBeforeBurst = getProjectsCount;
  gateFirstPass = true;

  // Fire 4 concurrent workspace.removed events (for unrelated paths so reconcile handles proj-stale).
  const burst = Promise.all([
    host.emit('workspace.removed', { workspaceId: 'ws-other-1', path: 'E:/Work/fake-orca/other-1' }),
    host.emit('workspace.removed', { workspaceId: 'ws-other-2', path: 'E:/Work/fake-orca/other-2' }),
    host.emit('workspace.removed', { workspaceId: 'ws-other-3', path: 'E:/Work/fake-orca/other-3' }),
    host.emit('workspace.removed', { workspaceId: 'ws-other-4', path: 'E:/Work/fake-orca/other-4' }),
  ]);

  await firstPassEntered;
  // Let the other 3 concurrent handlers reach reconcileRegistry while Pass 1 is in flight.
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseGate();
  await burst;

  const passesDuringBurst = getProjectsCount - countBeforeBurst;
  assert.equal(passesDuringBurst, 2, '4 concurrent triggers must coalesce into 1 in-flight + 1 trailing pass');
  assert.deepEqual(
    deleteUrls.filter((u) => u === '/projects/proj-stale'),
    ['/projects/proj-stale'],
    'stale project must only be deleted once',
  );
  assert.equal(
    host.logs.filter((line) => line.includes('reconciled removed project Stale')).length,
    1,
  );
});

test('fail-closed hidden filter skips registrations and deletions when project.list throws or returns empty', async (t) => {
  const posts = [];
  const deletes = [];
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && req.url === '/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          projects: [
            {
              project: { id: 'proj-owned', name: 'Owned' },
              workspaces: [{ id: 'ws-owned', rootPath: 'E:/Work/fake-orca/owned' }],
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/projects') {
      posts.push(req.jsonBody);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projectId: 'proj-new' }));
      return;
    }
    if (req.method === 'DELETE') {
      deletes.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const ownershipFile = process.env.ANTIFAN_HUB_OWNERSHIP_FILE;
  const seedOwnership = () => {
    fs.writeFileSync(
      ownershipFile,
      JSON.stringify({
        version: 1,
        entries: {
          [path.win32.resolve('E:/Work/fake-orca/owned').toLowerCase()]: {
            role: 'project',
            projectId: 'proj-owned',
            workspaceId: null,
            parentPath: null,
            workspaceIds: ['ws-owned'],
            path: 'E:/Work/fake-orca/owned',
            name: 'Owned',
          },
        },
      }),
      'utf8',
    );
  };

  // Case 1: project.list throws
  seedOwnership();
  const hostError = createMockOrca({
    workspaces: [
      { id: 'ws-hidden', kind: 'folder', name: 'Hidden', projectId: 'p-hidden', path: 'E:/Work/fake-orca/hidden', hostId: 'local' },
    ],
    projects: [],
    supportsProjectList: true,
    projectListError: new Error('host busy'),
  });
  await activate(hostError.orca);
  await whenActivationSettled();
  assert.equal(posts.length, 0, 'must not register anything when project.list throws');
  assert.equal(deletes.length, 0, 'must not delete anything when project.list throws');
  await deactivate();

  // Case 2: project.list returns empty array
  seedOwnership();
  const hostEmpty = createMockOrca({
    workspaces: [
      { id: 'ws-hidden', kind: 'folder', name: 'Hidden', projectId: 'p-hidden', path: 'E:/Work/fake-orca/hidden', hostId: 'local' },
    ],
    projects: [],
    supportsProjectList: true,
  });
  await activate(hostEmpty.orca);
  await whenActivationSettled();
  assert.equal(posts.length, 0, 'must not register anything when project.list returns empty');
  assert.equal(deletes.length, 0, 'must not delete anything when project.list returns empty');
  assert.ok(hostEmpty.logs.some((line) => line.includes('project.list returned empty')));
});

test('truncated host responses skip reconcile deletions while allowing registrations', async (t) => {
  const posts = [];
  const deletes = [];
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && req.url === '/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          projects: [
            {
              project: { id: 'proj-off-page', name: 'Off Page' },
              workspaces: [{ id: 'ws-off-page', rootPath: 'E:/Work/fake-orca/off-page' }],
            },
            ...posts.map((body, idx) => ({
              project: { id: `proj-reg-${idx + 1}`, name: body.name },
              workspaces: [{ id: `ws-reg-${idx + 1}`, rootPath: body.path }],
            })),
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/projects') {
      posts.push(req.jsonBody);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projectId: `proj-reg-${posts.length}` }));
      return;
    }
    if (req.method === 'DELETE') {
      deletes.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const ownershipFile = process.env.ANTIFAN_HUB_OWNERSHIP_FILE;
  const seedOffPageOwnership = () => {
    fs.writeFileSync(
      ownershipFile,
      JSON.stringify({
        version: 1,
        entries: {
          [path.win32.resolve('E:/Work/fake-orca/off-page').toLowerCase()]: {
            role: 'project',
            projectId: 'proj-off-page',
            workspaceId: null,
            parentPath: null,
            workspaceIds: ['ws-off-page'],
            path: 'E:/Work/fake-orca/off-page',
            name: 'Off Page',
          },
        },
      }),
      'utf8',
    );
  };

  // Case 1: workspace.list truncated: true
  seedOffPageOwnership();
  const hostWsTrunc = createMockOrca({
    workspaces: [
      { id: 'ws-on-page', kind: 'folder', name: 'On Page', project: 'On Page', projectId: 'p1', path: 'E:/Work/fake-orca/on-page', hostId: 'local' },
    ],
    projects: [{ id: 'p1', name: 'On Page', kind: 'folder', path: 'E:/Work/fake-orca/on-page' }],
    supportsProjectList: true,
    workspacesTruncated: true,
  });
  await activate(hostWsTrunc.orca);
  await whenActivationSettled();
  assert.equal(deletes.length, 0, 'must not delete when workspace.list is truncated');
  assert.deepEqual(posts.map((p) => p.path), ['E:/Work/fake-orca/on-page']);
  assert.equal(
    hostWsTrunc.logs.filter((line) => line.includes('truncated')).length,
    1,
    'logs one warning line per reconcile pass',
  );
  await deactivate();

  // Case 2: project.list truncated: true
  posts.length = 0;
  seedOffPageOwnership();
  const hostProjTrunc = createMockOrca({
    workspaces: [
      { id: 'ws-on-page-2', kind: 'folder', name: 'On Page 2', project: 'On Page 2', projectId: 'p2', path: 'E:/Work/fake-orca/on-page-2', hostId: 'local' },
    ],
    projects: [{ id: 'p2', name: 'On Page 2', kind: 'folder', path: 'E:/Work/fake-orca/on-page-2' }],
    supportsProjectList: true,
    projectsTruncated: true,
  });
  await activate(hostProjTrunc.orca);
  await whenActivationSettled();
  assert.equal(deletes.length, 0, 'must not delete when project.list is truncated');
  assert.deepEqual(posts.map((p) => p.path), ['E:/Work/fake-orca/on-page-2']);
  assert.equal(
    hostProjTrunc.logs.filter((line) => line.includes('truncated')).length,
    1,
    'logs one warning line per reconcile pass',
  );
});

test('deactivate preserves registered rows, flushes ownership, and reconcile interval is 5 minutes', async (t) => {
  assert.equal(RECONCILE_INTERVAL_MS, 300_000);

  const deletes = [];
  const rows = [];
  let seq = 1;
  const server = await startMockRegistryServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && req.url === '/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: rows }));
      return;
    }
    if (req.method === 'POST' && req.url === '/projects') {
      const id = `proj-${seq++}`;
      rows.push({
        project: { id, name: req.jsonBody?.name },
        workspaces: [{ id: `${id}-ws`, rootPath: req.jsonBody?.path }],
      });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projectId: id }));
      return;
    }
    if (req.method === 'DELETE') {
      deletes.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const host = createMockOrca({
    workspaces: [
      { id: 'ws-keep', kind: 'folder', name: 'Keep', project: 'Keep', projectId: 'p-keep', path: 'E:/Work/fake-orca/keep', hostId: 'local' },
      { id: 'ws-drop', kind: 'folder', name: 'Drop', project: 'Drop', projectId: 'p-drop', path: 'E:/Work/fake-orca/drop', hostId: 'local' },
    ],
    projects: [
      { id: 'p-keep', name: 'Keep', kind: 'folder', path: 'E:/Work/fake-orca/keep' },
      { id: 'p-drop', name: 'Drop', kind: 'folder', path: 'E:/Work/fake-orca/drop' },
    ],
    supportsProjectList: true,
  });
  await activate(host.orca);
  await whenActivationSettled();

  // Deactivate twice to verify idempotency and that ownership on disk is not wiped.
  await deactivate();
  await deactivate();
  assert.equal(deletes.length, 0, 'rows must survive deactivate');

  const ownershipFile = process.env.ANTIFAN_HUB_OWNERSHIP_FILE;
  const saved = JSON.parse(fs.readFileSync(ownershipFile, 'utf8'));
  assert.equal(Object.keys(saved.entries).length, 2, 'ownership entries persist across deactivate');

  // Re-activate after "Drop" was removed while Orca was closed: reconcile deletes only "Drop".
  host.setWorkspaces([
    { id: 'ws-keep', kind: 'folder', name: 'Keep', project: 'Keep', projectId: 'p-keep', path: 'E:/Work/fake-orca/keep', hostId: 'local' },
  ]);
  host.setProjects([{ id: 'p-keep', name: 'Keep', kind: 'folder', path: 'E:/Work/fake-orca/keep' }]);

  await activate(host.orca);
  await whenActivationSettled();
  assert.deepEqual(deletes, ['/projects/proj-2']);
});

test('health probe fail->pass transition triggers immediate full sync+reconcile while failed/steady probes are no-ops', async (t) => {
  assert.ok(HEALTH_PROBE_INTERVAL_MS > 0 && HEALTH_PROBE_INTERVAL_MS < RECONCILE_INTERVAL_MS);

  let healthStatus = 200;
  const rows = [];
  const posts = [];
  const deletes = [];
  let listCalls = 0;
  let seq = 1;

  const server = await startMockRegistryServer((req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') {
      return json(healthStatus, { ok: healthStatus < 500 });
    }
    if (req.method === 'GET' && req.url === '/projects') {
      listCalls += 1;
      return json(200, { projects: rows });
    }
    if (req.method === 'POST' && req.url === '/projects') {
      const id = `proj-${seq++}`;
      posts.push(req.jsonBody);
      rows.push({
        project: { id, name: req.jsonBody?.name },
        workspaces: [{ id: `${id}-ws`, rootPath: req.jsonBody?.path }],
      });
      return json(201, { projectId: id });
    }
    if (req.method === 'DELETE') {
      deletes.push(req.url);
      return json(200, { ok: true });
    }
    return json(404, { error: 'unexpected' });
  });
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  const wsA = {
    id: 'ws-a',
    kind: 'folder',
    name: 'Alpha',
    project: 'Alpha',
    projectId: 'p-a',
    path: 'E:/Work/fake-orca/alpha',
    hostId: 'local',
  };
  const wsB = {
    id: 'ws-b',
    kind: 'folder',
    name: 'Beta',
    project: 'Beta',
    projectId: 'p-b',
    path: 'E:/Work/fake-orca/beta',
    hostId: 'local',
  };
  const host = createMockOrca({
    workspaces: [wsA],
    projects: [{ id: 'p-a', name: 'Alpha', kind: 'folder', path: 'E:/Work/fake-orca/alpha' }],
    supportsProjectList: true,
  });

  // 1. Initial activation while healthy registers wsA.
  await activate(host.orca);
  await whenActivationSettled();
  assert.deepEqual(posts.map((p) => p.path), ['E:/Work/fake-orca/alpha']);

  // 2. Steady healthy probe is a no-op (no GET /projects, no POST /projects).
  const postsBeforeSteady = posts.length;
  const listCallsBeforeSteady = listCalls;
  const steadyRes = await probeIntakeHealth(host.orca);
  assert.deepEqual(steadyRes, { ok: true, recovered: false });
  assert.equal(posts.length, postsBeforeSteady);
  assert.equal(listCalls, listCallsBeforeSteady);

  // 3. AntiFan restarts: intake fails /health and loses in-memory registry rows.
  healthStatus = 503;
  rows.length = 0;
  const failRes = await probeIntakeHealth(host.orca);
  assert.deepEqual(failRes, { ok: false, recovered: false });
  assert.equal(posts.length, postsBeforeSteady, 'failed probe must be a no-op');
  assert.equal(listCalls, listCallsBeforeSteady, 'failed probe must not list registry');
  assert.equal(deletes.length, 0);

  // 4. Intake comes back up (fail -> pass) while a new workspace wsB is also open in Orca.
  host.setWorkspaces([wsA, wsB]);
  host.setProjects([
    { id: 'p-a', name: 'Alpha', kind: 'folder', path: 'E:/Work/fake-orca/alpha' },
    { id: 'p-b', name: 'Beta', kind: 'folder', path: 'E:/Work/fake-orca/beta' },
  ]);
  healthStatus = 200;
  const postsBeforeRecovery = posts.length;
  const recoverRes = await probeIntakeHealth(host.orca);
  assert.deepEqual(recoverRes, { ok: true, recovered: true });

  const recoveredPaths = posts.slice(postsBeforeRecovery).map((p) => p.path).sort();
  assert.deepEqual(
    recoveredPaths,
    ['E:/Work/fake-orca/alpha', 'E:/Work/fake-orca/beta'],
    'fail->pass must refill both previously tracked rows lost on restart and newly opened workspaces',
  );
  assert.ok(host.logs.some((line) => line.includes('intake health recovered')));

  // 5. Next healthy probe after recovery is once again a no-op.
  const postsAfterRecovery = posts.length;
  const listCallsAfterRecovery = listCalls;
  const postSteadyRes = await probeIntakeHealth(host.orca);
  assert.deepEqual(postSteadyRes, { ok: true, recovered: false });
  assert.equal(posts.length, postsAfterRecovery);
  assert.equal(listCalls, listCallsAfterRecovery);
});

test('dual guard prevents syncing "For Me" to Orca and never deletes "For Me" during reconcile', async (t) => {
  const prevForMeEnv = process.env[PERSONAL_OWNER_DIR_ENV];
  const forMeDir = path.join(os.tmpdir(), `antifan-hub-forme-${process.pid}`);
  process.env[PERSONAL_OWNER_DIR_ENV] = forMeDir;
  t.after(() => {
    if (prevForMeEnv === undefined) delete process.env[PERSONAL_OWNER_DIR_ENV];
    else process.env[PERSONAL_OWNER_DIR_ENV] = prevForMeEnv;
  });

  // Helper recognizes all For Me markers
  assert.equal(isPersonalOwnerRecord({ projectId: PERSONAL_OWNER_PROJECT_ID }), true);
  assert.equal(isPersonalOwnerRecord({ workspaceId: PERSONAL_OWNER_WORKSPACE_ID }), true);
  assert.equal(isPersonalOwnerRecord({ personalOwnerOnly: true, name: 'Custom' }), true);
  assert.equal(isPersonalOwnerRecord({ path: forMeDir }), true);
  assert.equal(isPersonalOwnerRecord({ path: 'C:\\Users\\Admin\\AppData\\Roaming\\AntiFan\\for-me' }), true);
  assert.equal(isPersonalOwnerRecord({ name: 'AntiFan', path: 'E:/Work/apps/AntiFan' }), false);

  const posts = [];
  const deletes = [];
  const openTabs = [];
  const rows = [
    // Already present in AntiFan, unknown to Orca — reconcile must NEVER delete it.
    {
      project: { id: PERSONAL_OWNER_PROJECT_ID, name: 'For Me', personalOwnerOnly: true },
      workspaces: [{ id: PERSONAL_OWNER_WORKSPACE_ID, rootPath: forMeDir }],
    },
    // Foreign stale row that WAS owned by plugin earlier (wait: let us register and remove one too)
  ];

  const server = await startMockRegistryServer((req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health') return json(200, { ok: true });
    if (req.method === 'GET' && req.url === '/projects') return json(200, { projects: rows });
    if (req.method === 'POST' && req.url === '/projects') {
      posts.push(req.jsonBody);
      const id = `proj-normal-${posts.length}`;
      rows.push({
        project: { id, name: req.jsonBody?.name },
        workspaces: [{ id: `${id}-ws`, rootPath: req.jsonBody?.path }],
      });
      return json(201, { projectId: id, workspaceId: `${id}-ws` });
    }
    if (req.method === 'POST' && req.url.endsWith('/open')) {
      openTabs.push(req.url);
      return json(200, { ok: true });
    }
    if (req.method === 'DELETE') {
      deletes.push(req.url);
      return json(200, { ok: true });
    }
    return json(404, { error: 'unexpected' });
  });
  t.after(() => server.close());
  await withRegistryPort(t, server.port);

  // Even if Orca has a workspace pointing at For Me (by ID or path) alongside a normal workspace,
  // only the normal workspace is synced and opened.
  const host = createMockOrca({
    workspaces: [
      {
        id: PERSONAL_OWNER_WORKSPACE_ID,
        kind: 'folder',
        name: 'For Me',
        project: 'For Me',
        projectId: PERSONAL_OWNER_PROJECT_ID,
        path: forMeDir,
        personalOwnerOnly: true,
        hostId: 'local',
      },
      {
        id: 'ws-normal-for-test',
        kind: 'folder',
        name: 'NormalApp',
        project: 'NormalApp',
        projectId: 'p-normal',
        path: 'E:/Work/fake-orca/normal-app',
        hostId: 'local',
      },
    ],
    projects: [
      { id: PERSONAL_OWNER_PROJECT_ID, name: 'For Me', kind: 'folder', path: forMeDir, personalOwnerOnly: true },
      { id: 'p-normal', name: 'NormalApp', kind: 'folder', path: 'E:/Work/fake-orca/normal-app' },
    ],
    supportsProjectList: true,
  });

  await activate(host.orca);
  await whenActivationSettled();

  // Only NormalApp should have been POSTed
  assert.deepEqual(posts.map((p) => p.name), ['NormalApp']);

  // Trigger openFocusedWorkspaceTab on the For Me workspace via antifan-hub.openTab — must stay silent
  host.setFocusedContext({
    workspaceId: PERSONAL_OWNER_WORKSPACE_ID,
    displayName: 'For Me',
    branch: 'main',
  });
  await host.runCommand('antifan-hub.openTab');
  assert.equal(openTabs.some((u) => u.includes(PERSONAL_OWNER_PROJECT_ID)), false);

  // Now remove NormalApp in Orca while For Me remains only on AntiFan side -> reconcile deletes only NormalApp
  host.setWorkspaces([]);
  host.setProjects([]);
  host.emit('workspace.removed', { id: 'ws-normal-for-test', path: 'E:/Work/fake-orca/normal-app' });
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(deletes.some((u) => u.includes(PERSONAL_OWNER_PROJECT_ID)), false, 'reconcile must NEVER delete For Me');
  assert.equal(deletes.some((u) => u.includes('proj-normal-1')), true, 'reconcile deletes removed normal project');
});
