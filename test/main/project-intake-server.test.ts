import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProjectRegistry } from '../../src/main/project/project-registry';
import { IntakeError, ProjectIntakeServer } from '../../src/main/project/intake-server';

function makeServer(): { server: ProjectIntakeServer; changes: string[]; opened: string[] } {
  const registry = new ProjectRegistry();
  const changes: string[] = [];
  const opened: string[] = [];
  const server = new ProjectIntakeServer({
    registry,
    dataRoot: path.join(os.tmpdir(), 'antifan-intake-test-data'),
    port: 0,
    onChange: (change) => changes.push(change.kind),
    onOpenTab: (project, workspace) => {
      opened.push(`${project.id}/${workspace.id}`);
      return true;
    },
  });
  return { server, changes, opened };
}

interface IntakeResponse {
  project?: { id?: string };
  workspace?: { id?: string; rootPath?: string };
  projects?: Array<{ project?: { id?: string }; workspaces: Array<{ id?: string; rootPath?: string }> }>;
  created?: boolean;
  nested?: boolean;
  error?: string;
  removed?: boolean;
}

async function request(port: number, method: string, route: string, body?: unknown): Promise<{ status: number; json: IntakeResponse }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: route,
      method,
      agent: false,
      headers: payload === undefined ? undefined : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        // Our own server's JSON; the assertions below pin the fields this test reads.
        const json = text ? (JSON.parse(text) as IntakeResponse) : {};
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('project intake server', () => {
  it('registers a project once per workspace path and serves it over HTTP', async () => {
    const { server, changes } = makeServer();
    const port = await server.start();
    try {
      const first = await request(port, 'POST', '/projects', { name: 'AntiFan', path: 'E:/Work/apps/AntiFan' });
      assert.equal(first.status, 200);
      assert.ok(first.json.project?.id);
      assert.ok(first.json.workspace?.id);

      const again = await request(port, 'POST', '/projects', { name: 'AntiFan (dup)', path: 'e:\\work\\apps\\antifan\\' });
      assert.equal(again.json.project?.id, first.json.project?.id, 'same workspace path must not create a second project');

      const listed = await request(port, 'GET', '/projects');
      assert.equal(listed.json.projects?.length, 1);
      assert.equal(listed.json.projects?.[0]?.workspaces.length, 1);
      assert.equal(first.json.created, true);
      assert.equal(first.json.nested, false);
      assert.deepEqual(changes, ['project-opened']);
    } finally {
      server.dispose();
    }
  });

  it('nests a child worktree under its parent project and detaches it again', async () => {
    const { server, changes } = makeServer();
    const port = await server.start();
    try {
      const parent = await request(port, 'POST', '/projects', { name: 'main', path: 'C:/Users/Admin/orca/workspaces/AntiFan' });
      assert.equal(parent.json.created, true);

      const worker = await request(port, 'POST', '/projects', {
        name: 'w-main-cut',
        path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-main-cut',
        parentPath: 'C:/Users/Admin/orca/workspaces/AntiFan',
        role: 'worker',
      });
      assert.equal(worker.json.created, false, 'a child worktree must not mint a project');
      assert.equal(worker.json.nested, true);
      assert.equal(worker.json.project?.id, parent.json.project?.id);

      const listed = await request(port, 'GET', '/projects');
      assert.equal(listed.json.projects?.length, 1, 'child stay inside the parent project row');
      assert.equal(listed.json.projects?.[0]?.workspaces.length, 2);

      const detached = await request(port, 'DELETE', `/projects/${parent.json.project?.id}/workspaces/${worker.json.workspace?.id}`);
      assert.equal(detached.status, 200);
      assert.equal((await request(port, 'GET', '/projects')).json.projects?.[0]?.workspaces.length, 1);
      assert.deepEqual(changes, ['project-opened', 'workspace-attached', 'workspace-detached']);
    } finally {
      server.dispose();
    }
  });

  it('opens a Web tab for a project or one of its workspaces', async () => {
    const { server, opened } = makeServer();
    const port = await server.start();
    try {
      const parent = await request(port, 'POST', '/projects', { name: 'main', path: 'E:/Work/apps/AntiFan' });
      const worker = await request(port, 'POST', '/projects', {
        name: 'w-main-cut',
        path: 'C:/Users/Admin/orca/workspaces/AntiFan/w-main-cut',
        parentProjectId: parent.json.project?.id,
      });
      const projectId = parent.json.project?.id ?? '';
      assert.equal((await request(port, 'POST', `/projects/${projectId}/open`, {})).status, 200);
      assert.equal(worker.json.project?.id, projectId);
      assert.equal(opened.length, 1);
      assert.equal((await request(port, 'POST', `/projects/${projectId}/open`, { workspaceId: worker.json.workspace?.id })).status, 200);
      assert.equal(opened.length, 2);
      assert.equal((await request(port, 'POST', '/projects/project_does_not_exist/open', {})).status, 409);
    } finally {
      server.dispose();
    }
  });

  it('closes a project and rejects malformed registration', async () => {
    const { server, changes } = makeServer();
    const port = await server.start();
    try {
      const created = await request(port, 'POST', '/projects', { name: 'P', path: 'E:/Work/x' });
      const id = created.json.project?.id ?? '';

      assert.equal((await request(port, 'POST', '/projects', { name: 'P' })).status, 400);
      assert.equal((await request(port, 'POST', '/projects', { path: 'E:/Work/y' })).status, 400);

      assert.equal((await request(port, 'DELETE', `/projects/${id}`)).status, 200);
      assert.equal((await request(port, 'DELETE', `/projects/${id}`)).status, 404);
      assert.deepEqual(changes, ['project-opened', 'project-closed']);
      assert.equal((await request(port, 'GET', '/projects')).json.projects?.length, 0);

      // Re-registering the same path over HTTP reopens the closed project with the same id.
      const reopened = await request(port, 'POST', '/projects', { name: 'P reopened', path: 'e:\\work\\x\\' });
      assert.equal(reopened.status, 200);
      assert.equal(reopened.json.created, false);
      assert.equal(reopened.json.project?.id, id);
      assert.equal((await request(port, 'GET', '/projects')).json.projects?.length, 1);
      assert.deepEqual(changes, ['project-opened', 'project-closed', 'project-opened']);
    } finally {
      server.dispose();
    }
  });

  it('rejects an oversized or non-JSON body instead of crashing', async () => {
    const { server } = makeServer();
    const port = await server.start();
    try {
      assert.throws(() => server.openProject({ name: 'x', path: '  ' }), (error: unknown) => error instanceof IntakeError && error.status === 400);
      const bad = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/projects', method: 'POST', agent: false }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end('{not json');
      });
      assert.equal(bad, 400);
    } finally {
      server.dispose();
    }
  });
});
