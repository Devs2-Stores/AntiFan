import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CapabilityCatalogue } from '../../src/main/tools/capability-catalogue';
import { registerTerminalCapabilities, type TerminalOwnershipPort } from '../../src/main/tools/terminal-capabilities';
import type { TerminalManager, SessionSummary } from '../../src/main/browser/terminal-manager';
import { CapabilityError, issueRuntimeLease, makeControlPlaneId } from '../../src/shared/control-plane-contracts';
import { BridgeServer } from '../../src/main/bridge/bridge-server';
import { TabAuthorityDirectory } from '../../src/main/browser/tab-authority-directory';
import type { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';

describe('terminal.create and pairing recovery when browser anchor tab is dead', () => {
  it('allows non-leader terminal.create when browser tab is dead as long as home terminal is live, and refuses when both are dead', async () => {
    const splitCreates: Array<{ parentId: string; ownerKey?: unknown }> = [];
    let nextId = 1;
    let homeState: SessionSummary['state'] = 'running';
    const rows: SessionSummary[] = [
      { id: 'terminal-home', name: 'home', cwd: 'E:/Work/proj', state: homeState, ownerKey: 'project:p1' } as SessionSummary,
    ];
    const facade = {
      listSessions: () => rows.map((r) => (r.id === 'terminal-home' ? { ...r, state: homeState } : r)),
      getSession: (id: string) => rows.find((r) => r.id === id),
      createSplitSession: async (parentId: string, cwd?: string, _cols?: number, _rows?: number, opts?: { ownerKey?: unknown }) => {
        splitCreates.push({ parentId, ownerKey: opts?.ownerKey });
        const id = `split-${nextId++}`;
        rows.push({ id, name: id, cwd: cwd || 'E:/Work/proj', state: 'running', splitOf: parentId, ownerKey: typeof opts?.ownerKey === 'string' ? opts.ownerKey : undefined } as SessionSummary);
        return id;
      },
      closeSplitSession: async () => true,
    } as unknown as TerminalManager;

    const ownership: TerminalOwnershipPort = {
      ownerTabId: () => 'tab-dead',
      homeTerminalId: () => 'terminal-home',
      isHomeSplit: (homeId: string, id: string) => rows.some((r) => r.id === id && r.splitOf === homeId),
      tabAffiliation: () => ({ live: false }),
    };

    const p1 = makeControlPlaneId('project');
    const w1 = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(p1, w1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId: p1,
      workspaceId: w1,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      getActiveLease: () => lease,
    });
    registerTerminalCapabilities(catalogue, facade, ownership, {
      probePressure: async () => ({
        ok: true,
        freeBytes: 8 * 1024 * 1024 * 1024,
        freeMb: 8192,
        ramLow: false,
        estimatedMb: 64,
        reasons: [],
        thresholds: { requiredFreeBytes: 2048 * 1024 * 1024, hardReserveFloorMb: 2048 },
      } as never),
    });

    const ctx = {
      projectId: p1,
      workspaceId: w1,
      lease,
      leaseToken: lease.token,
      grant: 'write' as const,
      attachmentId: 'att-1',
      browserTarget: { tabId: 'tab-dead', frameId: 'main', browserEpoch: 1, documentGeneration: 1, projectId: p1, workspaceId: w1, runtimeId: lease.runtimeId },
    } as never;

    // 1. Dead browser tab + live home terminal -> succeeds anchored to home terminal
    const created = (await catalogue.dispatch('terminal.create', { cwd: 'E:/Work/proj' }, ctx)) as { sessionId: string; ownerBound: boolean };
    assert.equal(created.sessionId, 'split-1');
    assert.equal(created.ownerBound, true);
    assert.equal(splitCreates.length, 1);
    assert.equal(splitCreates[0]?.parentId, 'terminal-home');
    assert.match(String(splitCreates[0]?.ownerKey || ''), /home:terminal-home/);

    // 2. Dead browser tab + dead home terminal -> still refuses fail-closed with TARGET_STALE
    homeState = 'closed';
    await assert.rejects(
      () => catalogue.dispatch('terminal.create', { cwd: 'E:/Work/proj', reuse: false }, ctx),
      (err: unknown) => err instanceof CapabilityError && err.code === 'TARGET_STALE'
    );
    assert.equal(splitCreates.length, 1, 'refused terminal.create must not spawn an extra split');
  });

  it('unifies reuse and maxAgentPanes quota across agent:<tabId> and agent:home:<homeId> panes', async () => {
    const splitCreates: Array<{ parentId: string; ownerKey?: unknown }> = [];
    let nextId = 1;
    const rows: SessionSummary[] = [
      { id: 'terminal-home', name: 'home', cwd: 'E:/Work/proj', state: 'running', ownerKey: 'project:p1' } as SessionSummary,
      // Existing live pane minted earlier while tab-dead was still alive
      { id: 'split-legacy', name: 'legacy', cwd: 'E:/Work/proj', state: 'running', splitOf: 'terminal-home', ownerKey: 'agent:tab-dead' } as SessionSummary,
    ];
    const facade = {
      listSessions: () => rows,
      getSession: (id: string) => rows.find((r) => r.id === id),
      createSplitSession: async (parentId: string, cwd?: string, _cols?: number, _rows?: number, opts?: { ownerKey?: unknown }) => {
        splitCreates.push({ parentId, ownerKey: opts?.ownerKey });
        const id = `split-new-${nextId++}`;
        rows.push({ id, name: id, cwd: cwd || 'E:/Work/proj', state: 'running', splitOf: parentId, ownerKey: typeof opts?.ownerKey === 'string' ? opts.ownerKey : undefined } as SessionSummary);
        return id;
      },
      closeSplitSession: async () => true,
    } as unknown as TerminalManager;
    const ownership: TerminalOwnershipPort = {
      ownerTabId: () => 'tab-dead',
      homeTerminalId: () => 'terminal-home',
      isHomeSplit: (homeId: string, id: string) => rows.some((r) => r.id === id && r.splitOf === homeId),
      tabAffiliation: () => ({ live: false }),
    };
    const p1 = makeControlPlaneId('project');
    const w1 = makeControlPlaneId('workspace');
    const lease = issueRuntimeLease(p1, w1);
    const catalogue = new CapabilityCatalogue({
      runtime: { mode: 'standalone', lifecycle: 'active' },
      projectId: p1,
      workspaceId: w1,
      runtimeId: lease.runtimeId,
      hostEpoch: 1,
      getActiveLease: () => lease,
    });
    registerTerminalCapabilities(catalogue, facade, ownership, {
      maxAgentPanes: 1,
      probePressure: async () => ({
        ok: true,
        freeBytes: 8 * 1024 * 1024 * 1024,
        freeMb: 8192,
        ramLow: false,
        estimatedMb: 64,
        reasons: [],
        thresholds: { requiredFreeBytes: 2048 * 1024 * 1024, hardReserveFloorMb: 2048 },
      } as never),
    });
    const ctx = {
      projectId: p1,
      workspaceId: w1,
      lease,
      leaseToken: lease.token,
      grant: 'write' as const,
      attachmentId: 'att-1',
      browserTarget: { tabId: 'tab-dead', frameId: 'main', browserEpoch: 1, documentGeneration: 1, projectId: p1, workspaceId: w1, runtimeId: lease.runtimeId },
    } as never;

    // 1. reuse: true reuses the existing agent:tab-dead pane even after tab-dead closed
    const reused = (await catalogue.dispatch('terminal.create', { cwd: 'E:/Work/proj', reuse: true }, ctx)) as { sessionId: string; reused?: boolean };
    assert.equal(reused.sessionId, 'split-legacy');
    assert.equal(reused.reused, true);
    assert.equal(splitCreates.length, 0);

    // 2. reuse: false counts the existing agent:tab-dead pane against maxAgentPanes: 1
    await assert.rejects(
      () => catalogue.dispatch('terminal.create', { cwd: 'E:/Work/proj', reuse: false }, ctx),
      (err: unknown) => err instanceof CapabilityError && /TERMINAL_LIMIT/.test(err.message)
    );
    assert.equal(splitCreates.length, 0);
  });

  it('allows pairing exchange with stale anchor tab when terminalSessionId resolves a measured project scope without client-supplied projectId/workspaceId', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-stale-pair-'));
    const dataRoot = path.join(tmp, 'data');
    const projRoot = path.join(tmp, 'proj-a');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(projRoot, { recursive: true });
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    let server: BridgeServer | null = null;
    let runtime: ControlPlaneRuntime | null = null;
    try {
      const mockTabHost = {
        getActiveTabId: () => 'tab-live',
        getTabList: () => [{ id: 'tab-live', url: 'https://example.test', title: 'Live', isLoading: false }],
        hasTab: (id: string) => id === 'tab-live',
        on: () => {},
        off: () => {},
        removeListener: () => {},
      };
      const owners = new Map<string, string>([['term-live-1', `project:${projA}`]]);
      runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        workspaceRoot: projRoot,
        dataRoot,
        terminal: {
          sessionCapsuleId: () => undefined,
          sessionOwnerKey: (id: string) => owners.get(id),
          getStats: () => ({ sessions: 1 }),
          getSession: (id: string) => ({ id, sessionGeneration: 1, state: 'live' }),
          listSessions: () => [{ id: 'term-live-1', cwd: projRoot, state: 'running', ownerKey: `project:${projA}` }],
        } as unknown as TerminalManager,
      });
      await runtime.initialize();
      runtime.projects.registerProject({
        id: projA,
        name: 'Proj A',
        dataRoot,
        state: 'open',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      runtime.workspaces.register({
        id: wsA,
        projectId: projA,
        rootPath: projRoot,
        state: 'attached',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const lease = issueRuntimeLease(projA, wsA, 3_600_000, 1);
      const browserTarget = {
        projectId: projA,
        workspaceId: wsA,
        runtimeId: lease.runtimeId,
        tabId: 'tab-live',
        browserEpoch: 1,
        documentGeneration: 1,
      };
      server = new BridgeServer(
        mockTabHost as unknown as NativeTabHost,
        0,
        false,
        undefined,
        () => ({ lease, projectId: projA, workspaceId: wsA, browserTarget }),
        runtime.runs.attachments
      );
      server.setControlPlane(runtime);
      const port = await server.start();

      const chRes = await fetch(`http://127.0.0.1:${port}/api/pairing/challenge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ clientClass: 'mcp' }),
      });
      const chBody = (await chRes.json()) as { code: string };
      assert.ok(chBody.code);

      // Supply dead tabId + live terminalSessionId, omitting projectId/workspaceId.
      const exRes = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({
          code: chBody.code,
          clientClass: 'mcp',
          tabId: 'tab-dead-before-restart',
          terminalSessionId: 'term-live-1',
        }),
      });
      const exBody = (await exRes.json()) as { success?: boolean; attachmentId?: string; projectId?: string; workspaceId?: string; error?: string };
      assert.equal(exRes.status, 200, `expected 200 with measured terminal scope, got ${exRes.status}: ${JSON.stringify(exBody)}`);
      assert.equal(exBody.success, true);
      assert.ok(exBody.attachmentId);
      assert.equal(exBody.projectId, projA);
    } finally {
      server?.dispose();
      runtime?.runs.attachments.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recognizes agent:home:<homeId> splits as agent-held while the home terminal is live and releases once closed', () => {
    const dir = new TabAuthorityDirectory();
    const live = new Set(['terminal-home']);
    assert.equal(
      dir.agentHoldsTerminal('split-1', 'agent:home:terminal-home', (id) => live.has(id)),
      true,
      'home-anchored agent split must stay protected while home terminal is live'
    );
    live.delete('terminal-home');
    assert.equal(
      dir.agentHoldsTerminal('split-1', 'agent:home:terminal-home', (id) => live.has(id)),
      false,
      'once home terminal closes, agentHoldsTerminal releases the stale home-anchored split'
    );
    assert.equal(
      dir.agentHoldsTerminal('split-1', 'agent:home:terminal-home'),
      true,
      'without an explicit liveness probe, home-anchored agent splits fail closed as held'
    );
    assert.equal(
      dir.agentHoldsTerminal('split-1', 'agent:home:', (id) => live.has(id)),
      false,
      'malformed agent:home: with empty homeId must not hold a terminal'
    );
  });
});
