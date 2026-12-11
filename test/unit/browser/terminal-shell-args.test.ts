import { describe, it, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as pty from 'node-pty';
import type { TerminalManager as TerminalManagerType } from '../../../src/main/browser/terminal-manager';

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-shell-args-'));
const previousConfigDir = process.env.ANTIFAN_CONFIG_DIR;
const previousDataRoot = process.env.ANTIFAN_DATA_ROOT;
process.env.ANTIFAN_CONFIG_DIR = path.join(scratchDir, 'config');
process.env.ANTIFAN_DATA_ROOT = scratchDir;
fs.mkdirSync(process.env.ANTIFAN_CONFIG_DIR, { recursive: true });

const ptyModule = require('node-pty') as { spawn: typeof pty.spawn };
const originalPtySpawn = ptyModule.spawn;
const spawnedArgs: string[][] = [];
ptyModule.spawn = ((
  _file: string,
  args: string[] | string,
  options: pty.IPtyForkOptions
) => {
  spawnedArgs.push(Array.isArray(args) ? [...args] : [args]);
  return {
    pid: 0,
    cols: options.cols ?? 120,
    rows: options.rows ?? 30,
    process: 'stub',
    handleFlowControl: false,
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: () => {},
    resize: () => {},
    clear: () => {},
    kill: () => {},
    pause: () => {},
    resume: () => {},
  } as unknown as pty.IPty;
}) as typeof pty.spawn;

const { buildTerminalShellArgs, TerminalManager } =
  require('../../../src/main/browser/terminal-manager') as typeof import('../../../src/main/browser/terminal-manager');

describe('buildTerminalShellArgs', () => {
  it('adds -NoLogo and -NoProfile on Windows PowerShell for agent panes, Leader workers and sync watchers', () => {
    assert.deepEqual(
      buildTerminalShellArgs({ shell: 'powershell.exe', ownerKey: 'agent:tab-1', platform: 'win32' }),
      ['-NoLogo', '-NoProfile']
    );
    assert.deepEqual(
      buildTerminalShellArgs({ shell: 'powershell.exe', ownerKey: 'agent:unbound', platform: 'win32' }),
      ['-NoLogo', '-NoProfile']
    );
    assert.deepEqual(
      buildTerminalShellArgs({
        shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        ownerKey: 'project:p1',
        role: 'agent',
        platform: 'win32',
      }),
      ['-NoLogo', '-NoProfile']
    );
    assert.deepEqual(
      buildTerminalShellArgs({ shell: 'pwsh.exe', ownerKey: 'project:p1', role: 'sync', platform: 'win32' }),
      ['-NoLogo', '-NoProfile']
    );
  });

  it('keeps an empty arg list for user-interactive PowerShell sessions', () => {
    assert.deepEqual(
      buildTerminalShellArgs({ shell: 'powershell.exe', ownerKey: 'project:p1', platform: 'win32' }),
      []
    );
    assert.deepEqual(
      buildTerminalShellArgs({ shell: 'powershell.exe', ownerKey: 'unassigned', role: 'shell', platform: 'win32' }),
      []
    );
  });

  it('returns an empty arg list for non-Windows platforms and non-PowerShell binaries', () => {
    assert.deepEqual(
      buildTerminalShellArgs({ shell: '/bin/bash', ownerKey: 'agent:tab-1', role: 'agent', platform: 'linux' }),
      []
    );
    assert.deepEqual(
      buildTerminalShellArgs({ shell: 'powershell.exe', ownerKey: 'agent:tab-1', role: 'agent', platform: 'darwin' }),
      []
    );
    assert.deepEqual(
      buildTerminalShellArgs({ shell: 'cmd.exe', ownerKey: 'agent:tab-1', role: 'agent', platform: 'win32' }),
      []
    );
  });
});

describe('TerminalManager shell args wiring', () => {
  let tm: TerminalManagerType;

  before(() => {
    tm = TerminalManager.getInstance();
  });

  after(async () => {
    try {
      await tm.dispose();
    } finally {
      ptyModule.spawn = originalPtySpawn;
      if (previousConfigDir === undefined) delete process.env.ANTIFAN_CONFIG_DIR;
      else process.env.ANTIFAN_CONFIG_DIR = previousConfigDir;
      if (previousDataRoot === undefined) delete process.env.ANTIFAN_DATA_ROOT;
      else process.env.ANTIFAN_DATA_ROOT = previousDataRoot;
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('passes -NoLogo -NoProfile for agent/sync sessions and wakes, while leaving user shells without them', () => {
    const expectedWorkerArgs = process.platform === 'win32' ? ['-NoLogo', '-NoProfile'] : [];
    const userId = tm.createSession(scratchDir, 'cap-1', 'project:user');
    assert.deepEqual(spawnedArgs.at(-1), []);

    const workerId = tm.createSession(scratchDir, 'cap-1', 'project:user', { role: 'agent' });
    assert.deepEqual(spawnedArgs.at(-1), expectedWorkerArgs);

    tm.createSession(scratchDir, 'cap-1', 'project:user', {
      role: 'sync',
      idlePolicy: 'never',
      spaceTerminalId: 'sync-hrv',
    });
    assert.deepEqual(spawnedArgs.at(-1), expectedWorkerArgs);

    tm.createSplitSession(userId, scratchDir, undefined, undefined, { ownerKey: 'agent:tab-9' });
    assert.deepEqual(spawnedArgs.at(-1), expectedWorkerArgs);

    const slept = tm.sleepSession(workerId);
    assert.equal(slept.ok, true);
    assert.equal(tm.wakeSession(workerId), true);
    assert.deepEqual(spawnedArgs.at(-1), expectedWorkerArgs);
  });
});
