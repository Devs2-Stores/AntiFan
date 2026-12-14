import { strict as assert } from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { applyOwnedPriority, applyServicePriorities, applyTerminalHostPriority } from '../../src/main/process/startup-priority';
import { snapshotWindowsImage } from '../../src/main/process/process-tree-snapshot';

const { PRIORITY_NORMAL, PRIORITY_ABOVE_NORMAL, PRIORITY_BELOW_NORMAL } = os.constants.priority;

// Only the children created here are writable. Give each a known Normal baseline even
// when the test runner itself was launched from a BelowNormal terminal.
async function child(t: TestContext): Promise<number> {
  const proc = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  await once(proc, 'spawn');
  t.after(async () => {
    const closed = once(proc, 'close');
    proc.stdin.end();
    await closed;
  });
  assert.ok(proc.pid);
  os.setPriority(proc.pid, PRIORITY_NORMAL);
  return proc.pid;
}

describe('Windows startup priorities', { skip: process.platform !== 'win32' }, () => {
  it('raises only the UI process, yields new watchers, and respects manual overrides on re-entry', async (t) => {
    const main = await child(t);
    const watcher = await child(t);
    const worker = await child(t);
    applyOwnedPriority('main', main);
    applyOwnedPriority('leader-watcher', watcher);
    assert.equal(os.getPriority(main), PRIORITY_ABOVE_NORMAL);
    assert.equal(os.getPriority(watcher), PRIORITY_BELOW_NORMAL);
    assert.equal(os.getPriority(worker), PRIORITY_NORMAL);
    os.setPriority(main, PRIORITY_BELOW_NORMAL);
    applyOwnedPriority('main', main);
    assert.equal(os.getPriority(main), PRIORITY_BELOW_NORMAL);
    assert.equal(applyOwnedPriority('leader-watcher', undefined), false);
  });

  it('only boosts the daemon that actually answers on the connected terminal channel', async (t) => {
    const pid = await child(t);
    const other = await child(t);
    await applyTerminalHostPriority({ ping: async () => ({ pong: true, pid: other }) }, pid);
    await applyTerminalHostPriority({ ping: async () => ({ pong: false, pid }) }, pid);
    await applyTerminalHostPriority({ ping: async () => { throw new Error('disconnected'); } }, pid);
    assert.equal(os.getPriority(pid), PRIORITY_NORMAL);
    assert.equal(os.getPriority(other), PRIORITY_NORMAL);
    await applyTerminalHostPriority({ ping: async () => ({ pong: true, pid }) }, pid);
    assert.equal(os.getPriority(pid), PRIORITY_ABOVE_NORMAL);
  });

  it('distinguishes the real network utility from tabs, other services, and reused PIDs', async (t) => {
    const pid = await child(t);
    const serviceName = 'network.mojom.NetworkService';
    const creationTime = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[DateTimeOffset]::new((Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`], { windowsHide: true, encoding: 'utf8' }));
    const metric = { pid, type: 'Utility' as const, serviceName, creationTime };
    applyServicePriorities(() => [
      { ...metric, type: 'Tab' },
      { ...metric, name: 'Network Service', serviceName: 'audio.mojom.AudioService' },
      { ...metric, creationTime: creationTime - 5000 },
    ], '');
    assert.equal(os.getPriority(pid), PRIORITY_NORMAL);
    applyServicePriorities(() => [metric], '');
    assert.equal(os.getPriority(pid), PRIORITY_ABOVE_NORMAL);
  });

  it('filters image basenames exactly and tolerates unavailable services', async (t) => {
    const pid = await child(t);
    const image = path.basename(process.execPath);
    assert.ok(snapshotWindowsImage(image.toUpperCase()).some(row => row.pid === pid && row.ppid === process.pid));
    assert.ok(!snapshotWindowsImage(image.slice(0, -1)).some(row => row.pid === pid));
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'af-priority-'));
    t.after(() => fs.rmdirSync(local));
    applyServicePriorities(() => { throw new Error('metrics not ready'); }, local);
    assert.equal(os.getPriority(pid), PRIORITY_NORMAL);
  });

  it('lowers the desktop language server, not the same executable started outside Antigravity', async () => {
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'af-priority-tree-'));
    const install = path.join(local, 'Programs', 'antigravity');
    const desktop = path.join(install, 'Antigravity.exe');
    const server = path.join(install, 'resources', 'bin', 'language_server.exe');
    try {
      fs.mkdirSync(path.dirname(server), { recursive: true });
      // Tiny local process tree with real Windows image paths. Never link an
      // installed executable or touch a developer's running Antigravity process.
      const cmd = path.join(process.env.SystemRoot!, 'System32', 'cmd.exe');
      fs.copyFileSync(cmd, desktop);
      fs.copyFileSync(cmd, server);
      const parent = spawn(desktop, ['/d', '/q', '/c', 'resources\\bin\\language_server.exe', '/d', '/q', '/k', 'echo ready'],
        { cwd: install, windowsHide: true });
      const standalone = spawn(server, ['/d', '/q'], { windowsHide: true });
      const closed = Promise.all([once(parent, 'close'), once(standalone, 'close')]);
      try {
        await Promise.race([once(parent.stdout, 'data'), once(parent, 'close')]);
        const pid = snapshotWindowsImage('language_server.exe').find(row => row.ppid === parent.pid)?.pid;
        assert.ok(pid, 'the desktop service is running');
        assert.ok(standalone.pid && parent.pid);
        for (const target of [pid, standalone.pid, parent.pid]) os.setPriority(target, PRIORITY_NORMAL);
        applyServicePriorities(() => [], local);
        assert.equal(os.getPriority(pid), PRIORITY_BELOW_NORMAL);
        assert.equal(os.getPriority(standalone.pid), PRIORITY_NORMAL);
        assert.equal(os.getPriority(parent.pid), PRIORITY_NORMAL);
      } finally {
        parent.stdin.end();
        standalone.stdin.end();
        await closed;
      }
    } finally {
      fs.rmSync(local, { recursive: true, maxRetries: 3 });
    }
  });

  it('allows a launch to opt out without changing a running child', async (t) => {
    const pid = await child(t);
    const old = process.env.ANTIFAN_STARTUP_PRIORITY;
    process.env.ANTIFAN_STARTUP_PRIORITY = '0';
    try {
      applyOwnedPriority('main', pid);
      assert.equal(os.getPriority(pid), PRIORITY_NORMAL);
    } finally {
      if (old === undefined) delete process.env.ANTIFAN_STARTUP_PRIORITY;
      else process.env.ANTIFAN_STARTUP_PRIORITY = old;
    }
  });
});
