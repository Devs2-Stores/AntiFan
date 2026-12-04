import { afterEach, describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ProjectRegistry } from '../../../src/main/project/project-registry';
import { ProjectIntakeServer } from '../../../src/main/project/intake-server';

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
});
