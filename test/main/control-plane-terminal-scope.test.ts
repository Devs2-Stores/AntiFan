/**
 * Terminal-origin CLI session authority is scoped to the project the terminal
 * lives in — measured at mint through the composition-root seams — never derived
 * from the caller's cwd or claimed project/workspace ids.
 *
 * Why this exists: `resolveWorkspaceForSession` resolves an unattributed cwd by
 * filesystem containment. A terminal living under project B but started from a
 * cwd inside project A's workspace root minted browser authority under A while
 * the operator saw the terminal in B's window — silent cross-project scope.
 * Worse, the minted attachment kept that authority even after the terminal moved
 * to another project.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { makeControlPlaneId, CapabilityError } from '../../src/shared/control-plane-contracts';
import type { TerminalManager } from '../../src/main/browser/terminal-manager';
import { TabAuthorityDirectory } from '../../src/main/browser/tab-authority-directory';
import { TabAmbientAuthority } from '../../src/main/browser/tab-ambient-authority';

/**
 * A terminal manager facade that knows exactly the rows the caller declares: a row present in
 * either map is a session the manager can describe, an id absent from both is unknown — the
 * distinction production reads through `sessionCapsuleId`/`sessionOwnerKey`.
 */
function makeTerminalStub(ownerBySession: Map<string, string>, capsuleBySession: Map<string, string> = new Map()) {
  return {
    sessionCapsuleId: (id: string) => capsuleBySession.get(id),
    sessionOwnerKey: (id: string) => ownerBySession.get(id),
    getStats: () => ({ sessions: 0 }),
    getSession: (id: string) => ({ id, sessionGeneration: 1, state: 'live' }),
    listSessions: () => [] as Array<{ id: string }>,
    getActiveSessionId: () => undefined as string | undefined,
    getCurrentCwd: () => undefined as string | undefined,
    writeTo: async () => {},
    createSession: async () => 'terminal-new',
    createSplitSession: async () => 'terminal-new-split',
    closeSession: async () => true,
    closeSplitSession: async () => true,
  } as unknown as TerminalManager;
}

function register(runtime: ControlPlaneRuntime, projectId: string, workspaceId: string, rootPath: string, dataRoot: string) {
  runtime.projects.registerProject({
    id: projectId,
    name: projectId,
    dataRoot,
    state: 'open',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  runtime.workspaces.register({
    id: workspaceId,
    projectId,
    rootPath,
    state: 'attached',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

function claimsFor(launch: { attachmentId: string; secret: string; runId: string; attemptId: string; projectId: string; workspaceId: string; authorityRevision: string; hostEpoch: number; grant?: string }, invocationId: string) {
  return {
    attachmentId: launch.attachmentId,
    attachmentSecret: launch.secret,
    runId: launch.runId,
    attemptId: launch.attemptId,
    projectId: launch.projectId,
    workspaceId: launch.workspaceId,
    authorityRevision: launch.authorityRevision,
    backendId: 'cli',
    hostEpoch: launch.hostEpoch,
    invocationId,
    grant: (launch.grant || 'eval') as 'eval',
  };
}

describe('ControlPlaneRuntime terminal-origin project scope', () => {
  it('requires measured unchanged terminal authority for stale-anchor recovery', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-restart-scope-'));
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');
    const unregisteredWorkspaceId = makeControlPlaneId('workspace');
    try {
      const runtime = new ControlPlaneRuntime({
        projectId, workspaceId, dataRoot, terminal: makeTerminalStub(new Map()),
        resolveTerminalProjectScope: id => {
          if (id === 'terminal-live') return { projectId, workspaceId };
          if (id === 'terminal-missing-workspace') return { projectId, workspaceId: unregisteredWorkspaceId };
          return undefined;
        },
      });
      await runtime.initialize();
      const options = { originTerminalSessionId: 'terminal-live', projectId, workspaceId, requireMeasuredTerminalScope: true };
      assert.strictEqual(runtime.resolveBrowserSessionWorkspace(options).id, workspaceId);
      assert.throws(() => runtime.resolveBrowserSessionWorkspace({ ...options, originTerminalSessionId: 'missing' }),
        (error: unknown) => error instanceof CapabilityError && error.code === 'TERMINAL_SCOPE_UNRESOLVED');
      assert.throws(() => runtime.resolveBrowserSessionWorkspace({ ...options, projectId: 'foreign-project' }),
        (error: unknown) => error instanceof CapabilityError && error.code === 'PROJECT_MISMATCH');
      assert.throws(() => runtime.resolveBrowserSessionWorkspace({ ...options, workspaceId: 'foreign-workspace' }),
        (error: unknown) => error instanceof CapabilityError && error.code === 'WORKSPACE_MISMATCH');
      assert.throws(() => runtime.resolveBrowserSessionWorkspace({ ...options, originTerminalSessionId: 'terminal-missing-workspace', workspaceId: unregisteredWorkspaceId }),
        (error: unknown) => error instanceof CapabilityError && error.code === 'TERMINAL_SCOPE_UNRESOLVED');
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });
  it('mints anchor scope rather than bootstrap scope and refuses foreign rebinding', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-anchor-scope-'));
    const projectA = makeControlPlaneId('project');
    const workspaceA = makeControlPlaneId('workspace');
    const projectB = makeControlPlaneId('project');
    const workspaceB = makeControlPlaneId('workspace');
    try {
      const runtime = new ControlPlaneRuntime({
        projectId: projectA, workspaceId: workspaceA, dataRoot,
        terminal: makeTerminalStub(new Map()),
        resolveTabAffiliation: (tabId) => tabId === 'anchor-b'
          ? { projectId: projectB, workspaceId: workspaceB }
          : { projectId: projectA, workspaceId: workspaceA },
      });
      await runtime.initialize();
      register(runtime, projectB, workspaceB, '', dataRoot);
      const pairingWorkspace = runtime.resolveBrowserSessionWorkspace({ tabId: 'anchor-b' });
      assert.strictEqual(pairingWorkspace.projectId, projectB);
      assert.strictEqual(pairingWorkspace.id, workspaceB);
      const session = await runtime.createCliSession({ tabId: 'anchor-b' });
      assert.strictEqual(session.launch.projectId, projectB);
      assert.strictEqual(session.launch.workspaceId, workspaceB);
      await runtime.runs.attachments.updateAttachmentTab(session.launch.attachmentId, 'anchor-b', 1);
      await assert.rejects(
        () => runtime.runs.attachments.updateAttachmentTab(session.launch.attachmentId, 'foreign-a', 1),
        (error: unknown) => error instanceof CapabilityError && error.code === 'PROJECT_MISMATCH'
      );
      assert.strictEqual(runtime.runs.attachments.getAttachment(session.launch.attachmentId)?.tabId, 'anchor-b');
      await assert.rejects(
        () => runtime.createCliSession({ tabId: 'anchor-b', projectId: projectA, workspaceId: workspaceA }),
        (error: unknown) => error instanceof CapabilityError && error.code === 'PROJECT_MISMATCH'
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('mints a terminal-origin session under the terminal measured project, not the caller cwd', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projB-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');
    try {
      const owners = new Map<string, string>([['term-b', `project:${projB}`]]);
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      register(runtime, projB, wsB, rootB, dataRoot);

      // A cwd inside projA's root must NOT scope the session to projA: the
      // terminal's owner key measures projB, and that measurement wins.
      const res = await runtime.createCliSession({
        originTerminalSessionId: 'term-b',
        cwd: path.join(rootA, 'nested'),
      });
      assert.strictEqual(res.run.projectId, projB, 'the run must record the terminal project, not the cwd project');
      assert.strictEqual(res.launch.projectId, projB);
      assert.strictEqual(res.launch.workspaceId, wsB);
      const record = runtime.runs.attachments.getAttachment(res.launch.attachmentId);
      assert.ok(record);
      assert.strictEqual(record!.projectId, projB);
      assert.strictEqual(record!.originTerminalSessionId, 'term-b', 'the origin terminal is stamped for per-dispatch re-checks');
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('refuses a caller-supplied project or workspace that conflicts with the terminal measured scope', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');
    try {
      const owners = new Map<string, string>([['term-b', `project:${projB}`]]);
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      register(runtime, projB, wsB, '', dataRoot);

      await assert.rejects(
        () => runtime.createCliSession({ originTerminalSessionId: 'term-b', projectId: projA }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'PROJECT_MISMATCH'
      );
      await assert.rejects(
        () => runtime.createCliSession({ originTerminalSessionId: 'term-b', projectId: projB, workspaceId: wsA }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'WORKSPACE_MISMATCH'
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  });

  it('fails closed when a project-claimed terminal has no single measurable workspace', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const rootA2 = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA2-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const wsA2 = makeControlPlaneId('workspace');
    try {
      // The row names a project, but that project holds two attached workspaces (with
      // distinct roots under the single-owner path invariant): the measured workspace is
      // ambiguous, which is a question about a real claim. It must be refused rather than
      // answered by whichever project the caller's cwd lands in.
      const owners = new Map<string, string>([['term-ambiguous', `project:${projA}`]]);
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      runtime.workspaces.register({
        id: wsA2,
        projectId: projA,
        rootPath: rootA2,
        state: 'attached',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      assert.strictEqual(
        runtime.projects.listWorkspaces(projA).filter((w) => w.state === 'attached').length,
        2,
        'fixture must attach two distinct workspaces to projA'
      );

      await assert.rejects(
        () => runtime.createCliSession({ originTerminalSessionId: 'term-ambiguous' }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_SCOPE_UNRESOLVED'
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootA2, { recursive: true, force: true });
    }
  });

  it('fails closed when the terminal owner stamp names a project without a usable id', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    try {
      // A `project:`-prefixed stamp is a project claim even when its id did not survive.
      // Treating the empty id as "no claim" would answer the question from the caller's
      // cwd — the exact ambient fallback this gate exists to deny.
      const owners = new Map<string, string>([['term-empty', 'project:']]);
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);

      await assert.rejects(
        () => runtime.createCliSession({ originTerminalSessionId: 'term-empty' }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_SCOPE_UNRESOLVED'
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  });

  it('mints from a terminal the manager reports nothing about, matching the daemon host', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    try {
      // The default terminal host is a daemon, and its session summaries carry neither a
      // capsule nor an owner key, so every daemon-owned terminal reads as claiming nothing —
      // an id it never held is indistinguishable from a row it holds unclaimed. Refusing
      // this case would refuse every terminal the daemon owns: the whole surface, not an edge.
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(new Map()),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);

      const res = await runtime.createCliSession({ originTerminalSessionId: 'terminal-6' });
      assert.strictEqual(res.launch.projectId, projA);
      assert.strictEqual(
        runtime.runs.attachments.getRecord(res.launch.attachmentId)?.originTerminalSessionId,
        undefined
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  });

  it('mints from an unattributed terminal without stamping a terminal-origin binding', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    try {
      // Every PTY the app mints carries terminal affinity, but a row no window claimed —
      // a legacy record written before owner keys existed, the workspace-less built-in
      // project's terminal, a daemon boot shell — is attributed to nothing. It cannot be
      // foreign to any project, so the caller's own resolution stands and no origin
      // binding is recorded. The row is still one the manager knows it holds.
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(new Map(), new Map([['term-legacy', 'default']])),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);

      const res = await runtime.createCliSession({ originTerminalSessionId: 'term-legacy' });
      assert.strictEqual(res.launch.projectId, projA);
      assert.strictEqual(
        runtime.runs.attachments.getRecord(res.launch.attachmentId)?.originTerminalSessionId,
        undefined
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  });

  it('refuses to mint when the bound tab measures in a different project than the terminal', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projB-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');
    try {
      const owners = new Map<string, string>([['term-b', `project:${projB}`]]);
      const affiliation = new Map<string, { projectId?: string }>([['tab-a', { projectId: projA }], ['tab-b', {}]]);
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
        resolveTabAffiliation: (tabId) => affiliation.get(tabId),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      register(runtime, projB, wsB, rootB, dataRoot);

      // A tab measuring in projA must not ride a session minted from a projB terminal.
      await assert.rejects(
        () => runtime.createCliSession({ originTerminalSessionId: 'term-b', tabId: 'tab-a' }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'POLICY_DENIED'
      );
      // An unmeasured tab affiliation is allowed — the bootstrap default capsule
      // legitimately carries none.
      const res = await runtime.createCliSession({ originTerminalSessionId: 'term-b', tabId: 'tab-b' });
      assert.strictEqual(res.launch.projectId, projB);
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('revokes authority when the minting terminal moves to another project, on both dispatch paths', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projB-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');
    try {
      const owners = new Map<string, string>([['term-b', `project:${projB}`]]);
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      register(runtime, projB, wsB, rootB, dataRoot);

      const res = await runtime.createCliSession({ originTerminalSessionId: 'term-b' });
      const launch = res.launch;

      // In-scope dispatch validates on both surfaces: MCP claims and lineage intents.
      const claims = claimsFor(launch, 'inv-1');
      const ctx = runtime.runs.attachments.validateAttachment(claims);
      assert.strictEqual(ctx.projectId, projB);
      const intent = {
        requestId: 'req-1',
        idempotencyKey: 'idem-1',
        attachmentId: launch.attachmentId,
        attachmentSecret: launch.secret,
        authorityRevision: launch.authorityRevision,
        name: 'noop',
      };
      const authority = runtime.runs.attachments.resolveAuthority(intent);
      assert.strictEqual(authority.projectId, projB);

      // The terminal moves to projA — the authority minted under projB must stop.
      owners.set('term-b', `project:${projA}`);

      await assert.rejects(
        async () => runtime.runs.attachments.validateAttachment(claimsFor(launch, 'inv-2')),
        (err: unknown) => err instanceof CapabilityError && err.code === 'PROJECT_MISMATCH'
      );
      assert.throws(
        () => runtime.runs.attachments.resolveAuthority({ ...intent, requestId: 'req-2', idempotencyKey: 'idem-2' }),
        (err: unknown) => err instanceof CapabilityError && err.code === 'PROJECT_MISMATCH'
      );

      // An attachment with no terminal origin is untouched by the same move.
      const other = await runtime.createCliSession({});
      const otherCtx = runtime.runs.attachments.validateAttachment(claimsFor(other.launch, 'inv-3'));
      assert.strictEqual(otherCtx.projectId, projA);
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('keeps authority when only the terminal capsule gains its own project, and revokes it once the terminal moves', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const rootB = fs.mkdtempSync(path.join(rootA, 'worker-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');
    try {
      // A Leader's worker in a subfolder of the Leader's project: filed under that project, its
      // capsule created with no project of its own.
      const owners = new Map<string, string>([['worker', `project:${projA}`]]);
      let capsuleScope: { projectId: string; workspaceId: string } | undefined;
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
        resolveTerminalProjectScope: () => capsuleScope,
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      register(runtime, projB, wsB, rootB, dataRoot);

      const { launch } = await runtime.createCliSession({ originTerminalSessionId: 'worker' });
      assert.strictEqual(runtime.runs.attachments.validateAttachment(claimsFor(launch, 'inv-1')).projectId, projA);

      // The subfolder is opened as a project of its own: the capsule now measures there.
      capsuleScope = { projectId: projB, workspaceId: wsB };
      assert.strictEqual(runtime.runs.attachments.validateAttachment(claimsFor(launch, 'inv-2')).projectId, projA);

      // The terminal itself is re-filed under that project: now it has moved.
      owners.set('worker', `project:${projB}`);
      assert.throws(
        () => runtime.runs.attachments.validateAttachment(claimsFor(launch, 'inv-3')),
        (err: unknown) => err instanceof CapabilityError && err.code === 'PROJECT_MISMATCH'
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
    }
  });

  it('does not throw when the bound tab is dead: affiliation and document-generation degrade', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projB-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');
    try {
      const owners = new Map<string, string>([['term-b', `project:${projB}`]]);
      // The real routing module: 'tab-dead' is owned by no live host (the directory
      // is empty), so affiliation measures undefined and document generation
      // degrades to 1 — the two seams validateAttachment consults for a bound tab.
      const deadAuthority = new TabAmbientAuthority({ directory: new TabAuthorityDirectory() });
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
        resolveTabAffiliation: (tabId) => deadAuthority.measuredTabAffiliation(tabId),
        getDocumentGeneration: (tabId) => deadAuthority.hostForTabOrDegrade(tabId, 'test.getDocumentGeneration')?.getDocumentGeneration(tabId) ?? 1,
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      register(runtime, projB, wsB, rootB, dataRoot);

      // Mint bound to a tab that no live host owns — the tab died between mint and
      // dispatch. The affiliation measures nothing, which is allowed: a dead bound
      // tab degrades, it does not refuse (TARGET_STALE is the write-seam answer).
      const res = await runtime.createCliSession({ originTerminalSessionId: 'term-b', tabId: 'tab-dead' });
      assert.strictEqual(res.launch.projectId, projB);

      // Both dispatch validations must answer the dead binding instead of throwing.
      const ctx = runtime.runs.attachments.validateAttachment(claimsFor(res.launch, 'inv-dead-1'));
      assert.strictEqual(ctx.projectId, projB);
      assert.strictEqual(ctx.browserTarget?.documentGeneration, 1);
      const authority = runtime.runs.attachments.resolveAuthority({
        requestId: 'req-dead-1',
        idempotencyKey: 'idem-dead-1',
        attachmentId: res.launch.attachmentId,
        attachmentSecret: res.launch.secret,
        authorityRevision: res.launch.authorityRevision,
        name: 'noop',
      });
      assert.strictEqual(authority.projectId, projB);
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  it('exposes resolveTerminalScope and resolveTabAffiliation for bridge validation', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-termscope-'));
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projA-'));
    const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-projB-'));
    const projA = makeControlPlaneId('project');
    const wsA = makeControlPlaneId('workspace');
    const projB = makeControlPlaneId('project');
    const wsB = makeControlPlaneId('workspace');
    try {
      const owners = new Map<string, string>([['term-b', `project:${projB}`]]);
      const runtime = new ControlPlaneRuntime({
        projectId: projA,
        workspaceId: wsA,
        dataRoot,
        workspaceRoot: rootA,
        terminal: makeTerminalStub(owners),
        resolveTabAffiliation: (tabId) => (tabId === 'tab-a' ? { projectId: projA, workspaceId: wsA } : undefined),
      });
      await runtime.initialize();
      register(runtime, projA, wsA, rootA, dataRoot);
      register(runtime, projB, wsB, rootB, dataRoot);

      const scope = runtime.resolveTerminalScope('term-b');
      assert.strictEqual(scope.kind, 'measured');
      if (scope.kind === 'measured') {
        assert.strictEqual(scope.projectId, projB);
        assert.strictEqual(scope.workspaceId, wsB);
      }
      const affA = runtime.resolveTabAffiliation('tab-a');
      assert.strictEqual(affA?.projectId, projA);
      const affNone = runtime.resolveTabAffiliation('tab-unknown');
      assert.strictEqual(affNone, undefined);
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });
});
