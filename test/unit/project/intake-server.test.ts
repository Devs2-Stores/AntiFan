import { afterEach, describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getRealpathCacheInfo,
  normalizeProjectPath,
  ProjectRegistry,
  REALPATH_CACHE_MAX,
} from '../../../src/main/project/project-registry';
import { ProjectPreferences } from '../../../src/main/project/project-preferences';
import { ProjectIntakeServer } from '../../../src/main/project/intake-server';
import { CONTROL_PLANE_DEFAULT_PROJECT_ID, CONTROL_PLANE_DEFAULT_WORKSPACE_ID } from '../../../src/shared/control-plane-contracts';

function makeServer(): ProjectIntakeServer {
  return new ProjectIntakeServer({
    registry: new ProjectRegistry(),
    dataRoot: path.join(os.tmpdir(), 'antifan-intake-unit-data'),
    port: 0,
  });
}

function send(port: number, method: string, route: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('intake server hardening', () => {
  afterEach(() => { delete process.env.ANTIFAN_INTAKE_TOKEN; });

  it('maps invalid JSON to 400 and an oversized body to 413', async () => {
    const server = makeServer();
    const port = await server.start();
    try {
      assert.equal((await send(port, 'POST', '/projects', '{nope')).status, 400);
      const big = JSON.stringify({ name: 'x', path: 'p', pad: 'a'.repeat(70 * 1024) });
      let status = 0;
      try {
        status = (await send(port, 'POST', '/projects', big)).status;
      } catch {
        // The server may reset the socket after answering 413; both outcomes mean the body was refused.
        status = 413;
      }
      assert.equal(status, 413);
    } finally {
      server.dispose();
    }
  });

  it('refuses foreign Origin/Referer with 403 and accepts loopback or header-less callers', async () => {
    const server = makeServer();
    const port = await server.start();
    try {
      assert.equal((await send(port, 'GET', '/projects', undefined, { origin: 'https://evil.example' })).status, 403);
      assert.equal((await send(port, 'GET', '/projects', undefined, { referer: 'https://evil.example/x' })).status, 403);
      assert.equal((await send(port, 'GET', '/projects', undefined, { origin: `http://localhost:${port}` })).status, 200);
      assert.equal((await send(port, 'GET', '/projects')).status, 200);
    } finally {
      server.dispose();
    }
  });

  it('requires the shared token only when ANTIFAN_INTAKE_TOKEN is set', async () => {
    const server = makeServer();
    const port = await server.start();
    try {
      process.env.ANTIFAN_INTAKE_TOKEN = 's3cret';
      assert.equal((await send(port, 'GET', '/projects')).status, 401);
      assert.equal((await send(port, 'GET', '/projects', undefined, { 'x-antifan-intake-token': 'wrong' })).status, 401);
      assert.equal((await send(port, 'GET', '/projects', undefined, { 'x-antifan-intake-token': 's3cret' })).status, 200);
      delete process.env.ANTIFAN_INTAKE_TOKEN;
      assert.equal((await send(port, 'GET', '/projects')).status, 200);
    } finally {
      server.dispose();
    }
  });

  it('dedups differing spellings of one path and keeps nested lookup correct', () => {
    const server = makeServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-intake-'));
    try {
      const first = server.openProject({ name: 'a', path: dir });
      assert.equal(first.created, true);
      const spelled = dir.replace(/\\/g, '/').toUpperCase() + '/';
      const second = server.openProject({ name: 'a', path: spelled });
      assert.equal(second.created, false);
      assert.equal(second.project.id, first.project.id);
      assert.equal(server.list().length, 1);

      const child = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-intake-child-'));
      try {
        const nested = server.openProject({ name: 'c', path: child, parentPath: spelled });
        assert.equal(nested.nested, true);
        assert.equal(nested.project.id, first.project.id);
        assert.equal(server.openProject({ name: 'c', path: child }).nested, true);
      } finally {
        fs.rmSync(child, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('collapses a directory junction onto its target', (t) => {
    const server = makeServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-intake-real-'));
    const link = path.join(os.tmpdir(), `antifan-intake-link-${process.pid}-${Date.now()}`);
    try {
      try {
        fs.symlinkSync(dir, link, 'junction');
      } catch {
        t.skip('cannot create junction here');
        return;
      }
      const first = server.openProject({ name: 'r', path: dir });
      const viaLink = server.openProject({ name: 'r', path: link });
      assert.equal(viaLink.created, false);
      assert.equal(viaLink.project.id, first.project.id);
    } finally {
      fs.rmSync(link, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reopens a closed project instead of minting a new id and preserves appearance and shop bindings', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-intake-reopen-'));
    const repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    try {
      const registry = new ProjectRegistry();
      registry.attachAppearanceStore(new ProjectPreferences(path.join(tmpDir, 'prefs.json')));
      const changes: string[] = [];
      const server = new ProjectIntakeServer({
        registry,
        dataRoot: path.join(tmpDir, 'data'),
        port: 0,
        onChange: (change) => changes.push(change.kind),
      });

      const opened = server.openProject({ name: 'Shop Theme', path: repoDir });
      assert.equal(opened.created, true);
      registry.setProjectAppearance(opened.project.id, { color: '#22aaff', starred: true });
      registry.setShopBinding(opened.project.id, {
        shopId: 'haravan:demo.myharavan.com',
        platform: 'haravan',
        environment: 'dev',
        storefrontDomains: ['demo.myharavan.com'],
        liveThemeId: '100001',
      });

      assert.equal(server.closeProject(opened.project.id), true);
      assert.equal(server.list().length, 0);
      assert.equal(registry.findOpenByPath(repoDir), undefined);
      assert.equal(registry.findClosedByPath(repoDir)?.project.id, opened.project.id);

      const spelled = repoDir.replace(/\\/g, '/').toUpperCase() + '/';
      const reopened = server.openProject({ name: 'Shop Theme Renamed', path: spelled });
      assert.equal(reopened.created, false);
      assert.equal(reopened.nested, false);
      assert.equal(reopened.project.id, opened.project.id, 'must reopen the closed project id');
      assert.equal(reopened.workspace.id, opened.workspace.id, 'must preserve workspace id');
      assert.equal(reopened.project.state, 'open');
      assert.equal(reopened.project.name, 'Shop Theme Renamed');
      assert.equal(reopened.project.color, '#22aaff');
      assert.equal(reopened.project.starred, true);
      assert.equal(registry.getShopBindings(reopened.project.id).length, 1);
      assert.equal(registry.findOpenByPath(repoDir)?.project.id, opened.project.id);
      assert.equal(registry.findClosedByPath(repoDir), undefined);
      assert.equal(server.list().length, 1);
      assert.deepEqual(changes, ['project-opened', 'project-closed', 'project-opened']);

      // Subsequent open hits the O(1) open index without scanning listProjects().
      let listProjectsCalls = 0;
      const origListProjects = registry.listProjects.bind(registry);
      registry.listProjects = () => {
        listProjectsCalls++;
        return origListProjects();
      };
      const repeat = server.openProject({ name: 'Shop Theme Again', path: repoDir });
      assert.equal(repeat.project.id, opened.project.id);
      assert.equal(repeat.created, false);
      assert.equal(listProjectsCalls, 0, 'openProject lookup must use O(1) index instead of listProjects()');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prune closes every project outside the keep list, clears each affiliation, and is idempotent', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-intake-prune-'));
    try {
      const registry = new ProjectRegistry();
      const pruned: string[] = [];
      let staleId = '';
      const server = new ProjectIntakeServer({
        registry,
        dataRoot: path.join(tmpDir, 'data'),
        port: 0,
        // false = this project has no capsule affiliation to clear; it must be reported, not dropped.
        onProjectPruned: (projectId) => { pruned.push(projectId); return projectId !== staleId; },
      });
      const keepPath = path.join(tmpDir, 'keep');
      const junkPath = path.join(tmpDir, 'junk');
      const stalePath = path.join(tmpDir, 'stale');
      fs.mkdirSync(keepPath);
      fs.mkdirSync(junkPath);
      fs.mkdirSync(stalePath);
      const keep = server.openProject({ name: 'Keep', path: keepPath });
      const junk = server.openProject({ name: 'Junk', path: junkPath });
      const stale = server.openProject({ name: 'Stale', path: stalePath });
      staleId = stale.project.id;
      registry.ensureInitialWorkspace(CONTROL_PLANE_DEFAULT_PROJECT_ID, CONTROL_PLANE_DEFAULT_WORKSPACE_ID, '', path.join(tmpDir, 'data'));

      const result = server.pruneProjects([keep.project.id, '   ']);
      assert.deepEqual([...result.closed].sort(), [junk.project.id, stale.project.id].sort());
      assert.equal(result.kept, 1);
      assert.equal(result.affiliationCleared, 1);
      assert.deepEqual(result.affiliationKept, [stale.project.id]);
      assert.deepEqual([...pruned].sort(), [junk.project.id, stale.project.id].sort());
      assert.deepEqual(server.list().map((row) => row.project.id), [keep.project.id]);
      assert.equal(registry.getProject(CONTROL_PLANE_DEFAULT_PROJECT_ID).state, 'open', 'prune never closes the control-plane identity');

      const again = server.pruneProjects([keep.project.id]);
      assert.deepEqual(again.closed, [], 'an already-closed row is never reported twice');
      assert.equal(pruned.length, 2, 'the prune hook runs once per row it closes');

      const port = await server.start();
      try {
        const routed = await send(port, 'POST', '/projects/prune', JSON.stringify({ keep: [keep.project.id] }));
        assert.equal(routed.status, 200);
        assert.deepEqual(routed.json.closed, []);
      } finally {
        server.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prune sleeps a busy project first, then closes it like any other dropped row', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-intake-busy-'));
    try {
      const registry = new ProjectRegistry();
      const slept: string[] = [];
      const server = new ProjectIntakeServer({
        registry,
        dataRoot: path.join(tmpDir, 'data'),
        port: 0,
        onProjectSleep: (projectId) => { slept.push(projectId); },
      });
      const busyPath = path.join(tmpDir, 'busy');
      const idlePath = path.join(tmpDir, 'idle');
      fs.mkdirSync(busyPath);
      fs.mkdirSync(idlePath);
      const busy = server.openProject({ name: 'Busy', path: busyPath });
      const idle = server.openProject({ name: 'Idle', path: idlePath });
      const result = server.pruneProjects([]);
      assert.deepEqual(result.closed.sort(), [busy.project.id, idle.project.id].sort());
      assert.deepEqual(slept.sort(), [busy.project.id, idle.project.id].sort());
      assert.equal(registry.getProject(busy.project.id).state, 'closed');
      assert.equal(registry.getProject(idle.project.id).state, 'closed');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('evicts oldest realpath cache entries incrementally instead of clearing wholesale', () => {
    const base = path.join(os.tmpdir(), `antifan-cache-evict-${process.pid}-${Date.now()}`);
    const firstPath = path.join(base, 'entry-0');
    const secondPath = path.join(base, 'entry-1');
    normalizeProjectPath(firstPath);
    normalizeProjectPath(secondPath);
    for (let i = 2; i < REALPATH_CACHE_MAX; i++) {
      normalizeProjectPath(path.join(base, `entry-${i}`));
    }
    const beforeOverflow = getRealpathCacheInfo();
    assert.equal(beforeOverflow.size, REALPATH_CACHE_MAX);

    // Touch entry-0 so LRU makes entry-1 the oldest entry.
    normalizeProjectPath(firstPath);

    // Insert one more entry past the cap: cache stays at REALPATH_CACHE_MAX (not cleared to 1).
    const overflowPath = path.join(base, `entry-${REALPATH_CACHE_MAX}`);
    normalizeProjectPath(overflowPath);
    const afterOverflow = getRealpathCacheInfo();
    assert.equal(afterOverflow.size, REALPATH_CACHE_MAX, 'cache must evict one entry, not clear wholesale');
    assert.ok(afterOverflow.keys.includes(path.resolve(firstPath)), 'recently touched entry must stay cached');
    assert.ok(!afterOverflow.keys.includes(path.resolve(secondPath)), 'least-recently-used entry must be evicted');
    assert.ok(afterOverflow.keys.includes(path.resolve(overflowPath)), 'new entry must be cached');
  });
});
