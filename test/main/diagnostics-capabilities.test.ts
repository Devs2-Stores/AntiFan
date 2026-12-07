import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import type * as os from 'node:os';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { annotationsFromPolicy, needsExecuteTier } from '../../src/main/tools/capability-annotations';
import { checkRequiredArgs } from '../../src/main/tools/required-args';
import {
  FOR_ME_MEMORY_MASK_LABEL,
  buildDiagnosticsMemorySnapshot,
  collectDescendants,
  computeProcessCpuPercent,
  computeSystemCpuPercent,
  indexOsProcesses,
  parseDiagnosticsMemoryInput,
  parseLinuxProcStatRow,
  parsePosixPsRows,
  registerDiagnosticsCapabilities,
  type DiagnosticsMemoryProviders,
  type DiagnosticsMemoryResult,
  type DiagnosticsTerminalPort,
  type ProcessStatSample,
} from '../../src/main/tools/diagnostics-capabilities';
import {
  CapabilityError,
  PERSONAL_OWNER_PARTITION,
  PERSONAL_OWNER_PROJECT_ID,
  type CapabilityRequestContext,
  type RuntimeLease,
} from '../../src/shared/control-plane-contracts';

function makeContext(): CapabilityRequestContext {
  const lease: RuntimeLease = {
    token: 'lease-tok',
    expiresAt: Date.now() + 60_000,
    runtimeId: 'run-diag',
    projectId: 'proj-1',
    workspaceId: 'ws-1',
    protocolVersion: 1,
    hostEpoch: 1,
    ownerPid: process.pid,
    issuedAt: Date.now(),
  };
  return {
    lease,
    leaseToken: 'lease-tok',
    projectId: 'proj-1',
    workspaceId: 'ws-1',
    runId: 'run-diag',
    attemptId: 'att-1',
    grant: 'read',
  };
}

function makeCpu(user: number, sys: number, idle: number): os.CpuInfo {
  return { model: 'Test CPU', speed: 3000, times: { user, nice: 0, sys, idle, irq: 0 } };
}

describe('registerDiagnosticsCapabilities', () => {
  it('registers anti.diagnostics.memory as read-only, non-tab-bound, and readOnlyHint annotated', () => {
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      runtimeId: 'run-diag',
      hostEpoch: 1,
    });
    registerDiagnosticsCapabilities(catalogue, {});
    const def = catalogue.get('anti.diagnostics.memory');
    assert.ok(def, 'anti.diagnostics.memory is registered');
    assert.equal(def.risk, 'read');
    assert.equal(def.requiresBrowserTarget, false);
    assert.equal(def.policy.effect, 'read');
    assert.equal(def.policy.schedulerLane, 'unbounded');
    assert.deepEqual(annotationsFromPolicy(def.name, def.policy), { readOnlyHint: true });
    assert.equal(needsExecuteTier(def.name), false);
    assert.equal(checkRequiredArgs(def.name, def.inputSchema, {}), undefined);
    assert.equal(checkRequiredArgs(def.name, def.inputSchema, { topN: 5 }), undefined);
  });

  it('rejects invalid topN values with typed INVALID_ARGUMENT errors', () => {
    assert.deepEqual(parseDiagnosticsMemoryInput(undefined), { topN: 10 });
    assert.deepEqual(parseDiagnosticsMemoryInput({}), { topN: 10 });
    assert.deepEqual(parseDiagnosticsMemoryInput({ topN: 1 }), { topN: 1 });
    assert.deepEqual(parseDiagnosticsMemoryInput({ topN: 50 }), { topN: 50 });

    for (const bad of [0, -1, 51, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '10', null]) {
      assert.throws(
        () => parseDiagnosticsMemoryInput({ topN: bad }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT'
      );
    }
    assert.throws(
      () => parseDiagnosticsMemoryInput([]),
      (err: unknown) => err instanceof CapabilityError && err.code === 'INVALID_ARGUMENT'
    );
  });
});

describe('diagnostics pure helpers', () => {
  it('computes system CPU percentage from two os.cpus() samples', () => {
    const before = [makeCpu(100, 50, 850), makeCpu(200, 100, 700)];
    const after = [makeCpu(180, 70, 900), makeCpu(260, 140, 750)];
    // delta total = (80+20+50) + (60+40+50) = 300, delta idle = 100 => 66.7%
    assert.equal(computeSystemCpuPercent(before, after), 66.7);
    assert.equal(computeSystemCpuPercent(before, before), null);
    assert.equal(computeSystemCpuPercent([], []), null);
  });

  it('computes per-process total-machine CPU percentage from 100ns FILETIME deltas', () => {
    // 200ms wall * 4 cores = 800ms total CPU capacity; process used 200ms (2_000_000 * 100ns) => 25%
    assert.equal(computeProcessCpuPercent(1_000_000n, 3_000_000n, 200, 4), 25);
    assert.equal(computeProcessCpuPercent(null, 3_000_000n, 200, 4), null);
    assert.equal(computeProcessCpuPercent(3_000_000n, 1_000_000n, 200, 4), null);
    assert.equal(computeProcessCpuPercent(1_000_000n, 2_000_000n, 0, 4), null);
  });

  it('guards against PID-reuse cycles while walking process descendants', () => {
    const index = indexOsProcesses([
      { pid: 100, ppid: 200, cmd: 'shell.exe' },
      { pid: 200, ppid: 100, cmd: 'child.exe' },
      { pid: 300, ppid: 200, cmd: 'leaf.exe' },
    ]);
    const descendants = collectDescendants(index, 100);
    assert.deepEqual(
      descendants.map((r) => r.pid).sort((a, b) => a - b),
      [200, 300]
    );
  });

  it('parses Linux /proc/stat and POSIX ps rows with short command names only', () => {
    const linux = parseLinuxProcStatRow(
      '421 (Web Content (isolated)) S 105 421 421 0 -1 4194304 0 0 0 0 10 20 0 0 20 0 1 0 100 0 256',
      4096
    );
    assert.deepEqual(linux, { pid: 421, ppid: 105, cmd: 'Web Content (isolated)', rssBytes: 256 * 4096 });
    assert.equal(parseLinuxProcStatRow('malformed'), null);

    const posix = parsePosixPsRows('  PID PPID RSS %CPU COMM\n  500 100 20480 12.5 /usr/local/bin/node\n');
    assert.deepEqual(posix, [{ pid: 500, ppid: 100, cmd: 'node', rssBytes: 20480 * 1024, cpuPercent: 12.5 }]);
  });
});

describe('buildDiagnosticsMemorySnapshot', () => {
  it('combines Electron metrics, daemon + PTY trees, system RAM/CPU, and top N without reading terminal buffers', async () => {
    let clock = 1_700_000_000_000;
    let cpuSampleIdx = 0;
    const cpuSamples: os.CpuInfo[][] = [
      [makeCpu(1000, 500, 500), makeCpu(1000, 500, 500)],
      [makeCpu(1150, 550, 550), makeCpu(1100, 550, 600)],
    ];

    const statSamples: Array<Map<number, ProcessStatSample>> = [
      new Map([
        [1000, { rssBytes: 180 * 1024 * 1024, privateBytes: 120 * 1024 * 1024, cpuTime100ns: 1_000_000n }],
        [1001, { rssBytes: 420 * 1024 * 1024, privateBytes: 380 * 1024 * 1024, cpuTime100ns: 2_000_000n }],
        [2000, { rssBytes: 95 * 1024 * 1024, privateBytes: 70 * 1024 * 1024, cpuTime100ns: 500_000n }],
        [2100, { rssBytes: 40 * 1024 * 1024, privateBytes: 30 * 1024 * 1024, cpuTime100ns: 100_000n }],
        [2101, { rssBytes: 640 * 1024 * 1024, privateBytes: 600 * 1024 * 1024, cpuTime100ns: 4_000_000n }],
        [2200, { rssBytes: 25 * 1024 * 1024, privateBytes: 20 * 1024 * 1024, cpuTime100ns: 100_000n }],
      ]),
      new Map([
        [1000, { rssBytes: 180 * 1024 * 1024, privateBytes: 120 * 1024 * 1024, cpuTime100ns: 1_200_000n }],
        [1001, { rssBytes: 420 * 1024 * 1024, privateBytes: 380 * 1024 * 1024, cpuTime100ns: 2_500_000n }],
        [2000, { rssBytes: 95 * 1024 * 1024, privateBytes: 70 * 1024 * 1024, cpuTime100ns: 600_000n }],
        [2100, { rssBytes: 40 * 1024 * 1024, privateBytes: 30 * 1024 * 1024, cpuTime100ns: 120_000n }],
        [2101, { rssBytes: 640 * 1024 * 1024, privateBytes: 600 * 1024 * 1024, cpuTime100ns: 5_200_000n }],
        [2200, { rssBytes: 25 * 1024 * 1024, privateBytes: 20 * 1024 * 1024, cpuTime100ns: 100_000n }],
      ]),
    ];
    let statCallIdx = 0;

    // Session object whose `.buffer` getter throws if accessed — proves terminal contents are never read.
    const guardedSession = {
      id: 'term-1',
      name: 'Agent Shell',
      state: 'running',
      shellPid: 2100,
      get buffer(): string {
        throw new Error('terminal buffer must never be read by anti.diagnostics.memory');
      },
    };
    const sleepingSession = {
      id: 'term-2',
      name: 'Sleeping Shell',
      state: 'sleeping',
      get buffer(): string {
        throw new Error('sleeping buffer must never be read');
      },
    };

    const terminal: DiagnosticsTerminalPort = {
      listSessions: () => [guardedSession, sleepingSession],
      ping: async () => ({ pong: true, pid: 2000 }),
    };

    const providers: Partial<DiagnosticsMemoryProviders> = {
      mainPid: 1000,
      platform: 'win32',
      cpuSampleMs: 100,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      readCpuTimes: () => cpuSamples[Math.min(cpuSampleIdx++, cpuSamples.length - 1)]!,
      totalMemBytes: () => 16 * 1024 * 1024 * 1024,
      freeMemBytes: () => 2 * 1024 * 1024 * 1024,
      loadAvg: () => [0, 0, 0],
      getSystemMemoryInfo: () => ({ total: 16 * 1024 * 1024, swapTotal: 32 * 1024 * 1024, swapFree: 8 * 1024 * 1024 }),
      getAppMetrics: () => [
        { pid: 1000, type: 'Browser', cpu: { percentCPUUsage: 4.5 }, memory: { workingSetSize: 184320, privateBytes: 122880 } },
        { pid: 1001, type: 'Tab', name: 'Renderer', cpu: { percentCPUUsage: 18.2 }, memory: { workingSetSize: 430080, privateBytes: 389120 } },
        { pid: 1002, type: 'GPU', cpu: { percentCPUUsage: 6.1 }, memory: { workingSetSize: 204800, privateBytes: 153600 } },
      ],
      readDaemonLiveRecord: () => ({ pid: 2000, version: 'v1.2.3' }),
      getDaemonVersionStatus: () => ({ running: 'v1.2.3', staged: 'v1.2.4', outdated: true }),
      isProcessAlive: () => true,
      snapshotOsProcesses: async () => [
        { pid: 1000, ppid: 500, cmd: 'AntiFan.exe' },
        { pid: 1001, ppid: 1000, cmd: 'AntiFan.exe' },
        { pid: 2000, ppid: 4, cmd: 'AntiFan.exe' },
        { pid: 2100, ppid: 2000, cmd: 'pwsh.exe' },
        { pid: 2101, ppid: 2100, cmd: 'omp.exe' },
        { pid: 2200, ppid: 2000, cmd: 'conhost.exe' },
        // Unrelated system process must NOT appear in AntiFan tree
        { pid: 9999, ppid: 4, cmd: 'unrelated.exe' },
      ],
      sampleProcessStats: () => statSamples[Math.min(statCallIdx++, statSamples.length - 1)]!,
    };

    const res = await buildDiagnosticsMemorySnapshot({ topN: 3 }, terminal, providers);

    assert.equal(res.system.ram.totalMb, 16384);
    assert.equal(res.system.ram.usedPercent, 87.5);
    assert.equal(res.system.commit?.usedPercent, 75);
    assert.equal(res.system.cpu.cores, 2);
    assert.equal(res.system.cpu.usedPercent, 70);

    assert.equal(res.electron.available, true);
    assert.equal(res.electron.processCount, 3);
    assert.equal(res.electron.processes[0]?.type, 'Tab');
    assert.equal(res.electron.processes[0]?.memory.rssMb, 420);

    assert.equal(res.terminalDaemon.mode, 'daemon');
    assert.equal(res.terminalDaemon.pid, 2000);
    assert.equal(res.terminalDaemon.alive, true);
    assert.equal(res.terminalDaemon.outdated, true);
    assert.equal(res.terminalDaemon.sessionCount, 2);
    assert.equal(res.terminalDaemon.runningSessionCount, 1);
    assert.equal(res.terminalDaemon.shells[0]?.sessionId, 'term-1');
    assert.equal(res.terminalDaemon.shells[0]?.cmd, 'pwsh.exe');
    assert.equal(res.terminalDaemon.shells[0]?.children.length, 1);
    assert.equal(res.terminalDaemon.shells[0]?.children[0]?.cmd, 'omp.exe');
    assert.equal(res.terminalDaemon.shells[0]?.children[0]?.rssMb, 640);
    // 1_200_000 * 100ns = 120ms CPU / (100ms wall * 2 cores) = 60%
    assert.equal(res.terminalDaemon.shells[0]?.children[0]?.cpuPercent, 60);
    assert.equal(res.terminalDaemon.otherChildren.length, 1);
    assert.equal(res.terminalDaemon.otherChildren[0]?.cmd, 'conhost.exe');

    // Top 3 across AntiFan tree: omp.exe (640MB) > Tab (420MB) > GPU (200MB, from appMetrics fallback)
    assert.equal(res.topProcesses.limit, 3);
    assert.equal(res.topProcesses.items.length, 3);
    assert.deepEqual(
      res.topProcesses.items.map((p) => p.pid),
      [2101, 1001, 1002]
    );
    assert.equal(res.topProcesses.items[0]?.source, 'terminal-child');
    assert.equal(res.topProcesses.items[0]?.sessionId, 'term-1');
    assert.equal(res.topProcesses.items[1]?.source, 'electron');
    assert.equal(res.topProcesses.items[2]?.source, 'electron');
    assert.ok(!res.topProcesses.items.some((p) => p.pid === 9999), 'unrelated OS process is excluded');
  });

  it('degrades gracefully when Electron app metrics and OS table are unavailable or daemon ping fails', async () => {
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      runtimeId: 'run-diag',
      hostEpoch: 1,
    });
    const terminal: DiagnosticsTerminalPort = {
      listSessions: () => [],
      ping: async () => {
        throw new Error('daemon offline');
      },
    };
    registerDiagnosticsCapabilities(catalogue, terminal, {
      getAppMetrics: () => null,
      getSystemMemoryInfo: () => null,
      readDaemonLiveRecord: () => null,
      getDaemonVersionStatus: () => ({ outdated: false }),
      snapshotOsProcesses: async () => null,
      sampleProcessStats: () => new Map(),
      cpuSampleMs: 0,
    });

    const result = (await catalogue.get('anti.diagnostics.memory')!.execute({}, makeContext())) as DiagnosticsMemoryResult;
    assert.equal(result.electron.available, false);
    assert.equal(result.electron.processCount, 0);
    assert.equal(result.terminalDaemon.mode, 'unknown');
    assert.equal(result.terminalDaemon.alive, false);
    assert.equal(result.topProcesses.items.length, 0);
  });

  it('runs a live OS probe on the current host within 3 seconds and reports this process RSS', async () => {
    const t0 = Date.now();
    const result = await buildDiagnosticsMemorySnapshot({ topN: 10 }, undefined, { cpuSampleMs: 50 });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 3_000, `expected live probe < 3000ms, got ${elapsed}ms`);
    assert.ok(result.system.ram.totalMb > 0, 'system total RAM > 0');
    assert.ok(result.system.cpu.cores >= 1, 'CPU cores >= 1');
    const selfRow = result.topProcesses.items.find((p) => p.pid === process.pid);
    assert.ok(selfRow, 'current process appears in AntiFan tree topProcesses');
    assert.ok(typeof selfRow.rssMb === 'number' && selfRow.rssMb > 0, 'current process has positive RSS MB');
  });

  it('attaches tab OS PIDs onto Electron renderer processes and reports read-only browser counters', async () => {
    const res = await buildDiagnosticsMemorySnapshot({ topN: 5 }, undefined, {
      cpuSampleMs: 0,
      readCpuTimes: () => [makeCpu(100, 100, 800)],
      totalMemBytes: () => 8 * 1024 * 1024 * 1024,
      freeMemBytes: () => 4 * 1024 * 1024 * 1024,
      loadAvg: () => [0, 0, 0],
      getSystemMemoryInfo: () => null,
      readDaemonLiveRecord: () => null,
      getDaemonVersionStatus: () => ({ outdated: false }),
      snapshotOsProcesses: async () => null,
      sampleProcessStats: () => new Map(),
      getAppMetrics: () => [
        { pid: 1000, type: 'Browser', cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: 102400 } },
        { pid: 3001, type: 'Tab', cpu: { percentCPUUsage: 2 }, memory: { workingSetSize: 204800 } },
        { pid: 3002, type: 'Tab', cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: 153600 } },
      ],
      getAllWebContentsSummary: () => ({ total: 5, byType: { window: 3, webContentsView: 2 } }),
      getBrowserDiagnostics: () => ({
        windowCount: 2,
        tabs: {
          total: 4,
          awake: 2,
          hibernated: 2,
          attached: 1,
          hidden: 1,
          ephemeral: 1,
          splitMode: 1,
          liveMobilePanes: 1,
          placeholderDefault: 0,
        },
        networkBuffer: {
          tabCount: 2,
          entryCount: 45,
          maxEntriesPerTab: 500,
          attachedTargetCount: 2,
          inflightRequestCount: 1,
        },
        partitions: {
          activeTabCount: 2,
          activeTabNames: ['persist:profile-clean', 'persist:jar-demo'],
          configuredCount: 3,
        },
        tabProcesses: [
          {
            tabId: 'tab-a',
            pane: 'desktop',
            osPid: 3001,
            url: 'https://shop.example/',
            title: 'Shop',
            windowOwnerKey: 'project:p1',
            attached: true,
            active: true,
            splitMode: true,
            ephemeral: false,
          },
          {
            tabId: 'tab-a',
            pane: 'mobile',
            osPid: 3002,
            url: 'https://shop.example/',
            title: 'Shop',
            windowOwnerKey: 'project:p1',
            attached: true,
            active: true,
            splitMode: true,
            ephemeral: false,
          },
        ],
      }),
    });

    const procDesktop = res.electron.processes.find((p) => p.pid === 3001);
    const procMobile = res.electron.processes.find((p) => p.pid === 3002);
    const procMain = res.electron.processes.find((p) => p.pid === 1000);
    assert.deepEqual(procDesktop?.tabIds, ['tab-a']);
    assert.equal(procDesktop?.tabs?.[0]?.pane, 'desktop');
    assert.deepEqual(procMobile?.tabIds, ['tab-a']);
    assert.equal(procMobile?.tabs?.[0]?.pane, 'mobile');
    assert.equal(procMain?.tabIds, undefined);
    assert.deepEqual(res.browser, {
      windowCount: 2,
      tabs: {
        total: 4,
        awake: 2,
        hibernated: 2,
        attached: 1,
        hidden: 1,
        ephemeral: 1,
        splitMode: 1,
        liveMobilePanes: 1,
        placeholderDefault: 0,
      },
      webContents: { total: 5, byType: { window: 3, webContentsView: 2 } },
      networkBuffer: {
        tabCount: 2,
        entryCount: 45,
        maxEntriesPerTab: 500,
        attachedTargetCount: 2,
        inflightRequestCount: 1,
      },
      partitions: {
        activeTabCount: 2,
        activeTabNames: ['persist:profile-clean', 'persist:jar-demo'],
        configuredCount: 3,
      },
    });
  });

  it('masks personal-owner tabs, renderer PIDs, and partition names in diagnostics memory snapshots', async () => {
    const res = await buildDiagnosticsMemorySnapshot({ topN: 5 }, undefined, {
      cpuSampleMs: 0,
      readCpuTimes: () => [makeCpu(100, 100, 800)],
      totalMemBytes: () => 8 * 1024 * 1024 * 1024,
      freeMemBytes: () => 4 * 1024 * 1024 * 1024,
      loadAvg: () => [0, 0, 0],
      getSystemMemoryInfo: () => null,
      readDaemonLiveRecord: () => null,
      getDaemonVersionStatus: () => ({ outdated: false }),
      snapshotOsProcesses: async () => null,
      sampleProcessStats: () => new Map(),
      getPersonalOwnerMemoryMask: () => ({ pids: new Set([4001]), protectedPaths: [] }),
      getAppMetrics: () => [
        { pid: 1000, type: 'Browser', cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: 102400 } },
        { pid: 3001, type: 'Tab', name: 'persist:profile-clean', cpu: { percentCPUUsage: 2 }, memory: { workingSetSize: 204800 } },
        { pid: 4001, type: 'Tab', name: PERSONAL_OWNER_PARTITION, cpu: { percentCPUUsage: 3 }, memory: { workingSetSize: 256000 } },
        { pid: 4002, type: 'Tab', name: 'GenericRenderer', cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: 180000 } },
      ],
      getAllWebContentsSummary: () => ({ total: 3, byType: { window: 1, webContentsView: 2 } }),
      getBrowserDiagnostics: () => ({
        windowCount: 1,
        tabs: {
          total: 2,
          awake: 2,
          hibernated: 0,
          attached: 0,
          hidden: 0,
          ephemeral: 0,
          splitMode: 0,
          liveMobilePanes: 0,
          placeholderDefault: 0,
        },
        networkBuffer: {
          tabCount: 1,
          entryCount: 10,
          maxEntriesPerTab: 500,
          attachedTargetCount: 1,
          inflightRequestCount: 0,
        },
        partitions: {
          activeTabCount: 3,
          activeTabNames: ['persist:profile-clean', PERSONAL_OWNER_PARTITION, `${PERSONAL_OWNER_PARTITION}-work`],
          configuredCount: 3,
        },
        tabProcesses: [
          {
            tabId: 'tab-public',
            pane: 'desktop',
            osPid: 3001,
            url: 'https://shop.example/',
            title: 'Public Shop',
            projectId: 'proj-public',
            windowOwnerKey: 'project:proj-public',
          },
          {
            tabId: 'tab-private-1',
            pane: 'desktop',
            osPid: 4001,
            url: 'https://secret-bank.example/vault',
            title: 'Private Vault Title',
            projectId: PERSONAL_OWNER_PROJECT_ID,
            windowOwnerKey: 'project:for-me',
          },
          {
            tabId: 'tab-private-2',
            pane: 'desktop',
            osPid: 4002,
            url: 'https://secret-mail.example/inbox',
            title: 'Private Inbox Title',
            projectId: PERSONAL_OWNER_PROJECT_ID,
            windowOwnerKey: 'project:for-me',
          },
        ],
      }),
    });

    const procPublic = res.electron.processes.find((p) => p.pid === 3001);
    const procMaskPid = res.electron.processes.find((p) => p.pid === 4001);
    const procProjectMasked = res.electron.processes.find((p) => p.pid === 4002);

    assert.deepEqual(procPublic?.tabIds, ['tab-public']);
    assert.equal(procPublic?.tabs?.[0]?.title, 'Public Shop');

    assert.equal(procMaskPid?.name, FOR_ME_MEMORY_MASK_LABEL);
    assert.equal(procMaskPid?.tabIds, undefined);
    assert.equal(procMaskPid?.tabs, undefined);

    assert.equal(procProjectMasked?.name, FOR_ME_MEMORY_MASK_LABEL);
    assert.equal(procProjectMasked?.tabIds, undefined);
    assert.equal(procProjectMasked?.tabs, undefined);

    assert.deepEqual(res.browser?.partitions, {
      activeTabCount: 1,
      activeTabNames: ['persist:profile-clean'],
      configuredCount: 3,
    });

    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes('secret-bank.example'), false);
    assert.equal(serialized.includes('secret-mail.example'), false);
    assert.equal(serialized.includes('Private Vault Title'), false);
    assert.equal(serialized.includes('Private Inbox Title'), false);
    assert.equal(serialized.includes('tab-private-1'), false);
    assert.equal(serialized.includes('tab-private-2'), false);
    assert.equal(serialized.includes('for-me-owner'), false);
  });

  it('includes webContents.byRole and networkBuffer.estimatedBytes while still masking personal-owner details', async () => {
    const res = await buildDiagnosticsMemorySnapshot({ topN: 5 }, undefined, {
      cpuSampleMs: 0,
      readCpuTimes: () => [makeCpu(100, 100, 800)],
      totalMemBytes: () => 8 * 1024 * 1024 * 1024,
      freeMemBytes: () => 4 * 1024 * 1024 * 1024,
      loadAvg: () => [0, 0, 0],
      getSystemMemoryInfo: () => null,
      readDaemonLiveRecord: () => null,
      getDaemonVersionStatus: () => ({ outdated: false }),
      snapshotOsProcesses: async () => null,
      sampleProcessStats: () => new Map(),
      getAppMetrics: () => [{ pid: 1000, type: 'Browser', cpu: { percentCPUUsage: 1 }, memory: { workingSetSize: 102400 } }],
      getAllWebContentsSummary: () => ({
        total: 9,
        byType: { window: 2, webContentsView: 7 },
        byRole: {
          'tab-desktop': 3,
          'tab-mobile': 1,
          toolbar: 2,
          overlay: 0,
          terminal: 1,
          window: 2,
          other: 0,
        },
      }),
      getBrowserDiagnostics: () => ({
        windowCount: 2,
        tabs: {
          total: 4,
          awake: 3,
          hibernated: 1,
          attached: 1,
          hidden: 2,
          ephemeral: 0,
          splitMode: 1,
          liveMobilePanes: 1,
          placeholderDefault: 0,
        },
        networkBuffer: {
          tabCount: 1,
          entryCount: 12,
          maxEntriesPerTab: 500,
          attachedTargetCount: 1,
          inflightRequestCount: 0,
          estimatedBytes: 4096,
        },
        partitions: {
          activeTabCount: 2,
          activeTabNames: ['persist:profile-clean', PERSONAL_OWNER_PARTITION],
          configuredCount: 2,
        },
        tabProcesses: [],
      }),
    });

    assert.deepEqual(res.browser?.webContents?.byRole, {
      'tab-desktop': 3,
      'tab-mobile': 1,
      toolbar: 2,
      overlay: 0,
      terminal: 1,
      window: 2,
      other: 0,
    });
    assert.equal(res.browser?.networkBuffer.estimatedBytes, 4096);
    assert.deepEqual(res.browser?.partitions.activeTabNames, ['persist:profile-clean']);
  });
});
