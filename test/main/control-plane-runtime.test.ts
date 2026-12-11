import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ControlPlaneRuntime, resolveArtifactStoreOptionsFromEnv } from '../../src/main/control-plane/control-plane-runtime';
import { makeControlPlaneId, CapabilityError } from '../../src/shared/control-plane-contracts';
import type { ExecutionBackend } from '../../src/main/agent/execution-backend';
import type { TerminalManager } from '../../src/main/browser/terminal-manager';
describe('ControlPlaneRuntime Main Launch Owner & Attachment Authority', () => {
  it('issues attempt attachments bound to authoritative runtime lease and host epoch', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-test-'));
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-ws-test-'));
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');

    try {
      const runtime = new ControlPlaneRuntime({
        projectId,
        workspaceId,
        dataRoot,
        workspaceRoot,
        hostEpoch: 5,
      });

      runtime.projects.registerProject({
        id: projectId,
        name: 'Project',
        dataRoot,
        state: 'open',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      runtime.workspaces.register({
        id: workspaceId,
        projectId,
        rootPath: workspaceRoot,
        state: 'attached',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const chat = runtime.chats.create(projectId, workspaceId, 'Test Chat');
      const run = runtime.runs.createRun(projectId, workspaceId, chat.id, 'codex');

      let activeAttemptId = '';
      let finishBackend: () => void;
      const backendPromise = new Promise<void>((r) => { finishBackend = r; });
      let startedResolve: () => void;
      const startedPromise = new Promise<void>((r) => { startedResolve = r; });

      const backend: ExecutionBackend = {
        id: 'codex',
        startRun: async function* (input) {
          activeAttemptId = input.attemptId;
          yield { type: 'text', runId: input.runId, attemptId: input.attemptId, stream: 'stdout', text: 'started' };
          yield {
            type: 'session/ref',
            runId: input.runId,
            attemptId: input.attemptId,
            sessionRef: { backendId: 'codex', opaqueRef: `${input.runId}:${input.attemptId}`, processPid: process.pid, createdAt: Date.now() },
          };
          startedResolve();
          await backendPromise;
          yield { type: 'status', runId: input.runId, attemptId: input.attemptId, state: 'completed' };
        },
        cancel: async () => {},
      };
      const runPromise = runtime.runs.start(run.id, 'prompt', backend, { cwd: workspaceRoot });
      await startedPromise;

      const { launch, record } = await runtime.issueAttemptAttachment(run.id, activeAttemptId, {
        backendId: 'codex',
        chatId: chat.id,
        grant: 'execute',
      });

      assert.ok(launch.attachmentId.startsWith('attachment-') || launch.attachmentId.startsWith('binding-'));
      assert.strictEqual(launch.attemptId, activeAttemptId);
      assert.strictEqual(launch.hostEpoch, 5);
      assert.strictEqual(record.grant, 'execute');
      assert.strictEqual(record.lease?.hostEpoch, 5);

      // Validate attachment against the runtime's runs attachment registry
      const validated = runtime.runs.attachments.validateAttachment({
        attachmentId: launch.attachmentId,
        attachmentSecret: launch.secret,
        runId: run.id,
        attemptId: activeAttemptId,
        projectId,
        workspaceId,
        invocationId: 'inv-runtime-1',
        ownerPid: process.pid,
      });

      assert.strictEqual(validated.attachmentId, launch.attachmentId);
      assert.strictEqual(validated.grant, 'execute');
      assert.strictEqual(validated.hostEpoch, 5);

      finishBackend!();
      await runPromise;
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('maintains valid CLI session and attachment dispatch across runtime lease renewal boundaries (>20s)', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-renewal-'));
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-ws-renewal-'));
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');

    try {
      const runtime = new ControlPlaneRuntime({
        projectId,
        workspaceId,
        dataRoot,
        workspaceRoot,
        hostEpoch: 1,
      });

      // Register a test capability
      runtime.capabilities.register({
        name: 'test.echo',
        description: 'Test echo capability',
        risk: 'read',
        policy: {
          effect: 'read',
          risk: 'read',
          requiresBrowserTarget: false,
          schedulerLane: 'unbounded',
          duplicateMode: 'in-process-join',
          recordedVisibility: 'tenant-scoped',
          receiptReadPermission: 'read',
          timeoutMs: 10_000,
          retentionPolicy: 'run-durable',
          ownerCancellationBehavior: 'abort-immediate',
          subscriberDisconnectBehavior: 'abort-when-unobserved',
          cancellationAckTimeoutMs: 5000,
          policyVersion: 1,
        },
        inputSchema: { type: 'object' },
        execute: async (params: Record<string, unknown>) => ({ echo: params.msg }),
      });

      // 1. Create a CLI session (default ttl 300,000ms)
      const cliSession = await runtime.createCliSession({
        backendId: 'cli',
        grant: 'write',
        ownerPid: process.pid,
        ttlMs: 300_000,
      });

      const initialLease = runtime.getLease();
      const initialToken = initialLease.token;

      // 2. Validate attachment and dispatch before renewal
      const claims1 = {
        attachmentId: cliSession.launch.attachmentId,
        attachmentSecret: cliSession.launch.secret,
        runId: cliSession.run.id,
        attemptId: cliSession.attempt.id,
        projectId,
        workspaceId,
        invocationId: 'inv-before-renewal',
        ownerPid: process.pid,
      };
      const authContext1 = runtime.runs.attachments.validateAttachment(claims1);
      const result1 = await runtime.capabilities.dispatch('test.echo', { msg: 'hello-1' }, authContext1) as { echo: string };
      assert.strictEqual(result1.echo, 'hello-1');

      // 3. Simulate crossing the 20s renewal threshold and the original 30s lease expiry
      const internalRuntime = runtime as unknown as { leaseState: { expiresAt: number } };
      internalRuntime.leaseState.expiresAt = Date.now() + 5_000; // only 5s left
      const renewedLease = runtime.getLease();
      assert.strictEqual(renewedLease.token, initialToken, 'Authoritative lease token must remain stable across renewals');
      assert.ok(renewedLease.expiresAt > Date.now() + 20_000, 'Renewed lease expiresAt must advance');
      const claims2 = {
        attachmentId: cliSession.launch.attachmentId,
        attachmentSecret: cliSession.launch.secret,
        runId: cliSession.run.id,
        attemptId: cliSession.attempt.id,
        projectId,
        workspaceId,
        invocationId: 'inv-after-renewal',
        ownerPid: process.pid,
      };
      const authContext2 = runtime.runs.attachments.validateAttachment(claims2);
      const result2 = await runtime.capabilities.dispatch('test.echo', { msg: 'hello-2' }, authContext2) as { echo: string };
      assert.strictEqual(result2.echo, 'hello-2');
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('elevates effective lease expiry to cover active attachment lifetime even when embedded lease.expiresAt is in the past', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-effective-lease-'));
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-ws-effective-lease-'));
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');

    try {
      const runtime = new ControlPlaneRuntime({
        projectId,
        workspaceId,
        dataRoot,
        workspaceRoot,
        hostEpoch: 1,
      });

      runtime.capabilities.register({
        name: 'test.ping',
        description: 'Test ping capability',
        risk: 'read',
        policy: {
          effect: 'read',
          risk: 'read',
          requiresBrowserTarget: false,
          schedulerLane: 'unbounded',
          duplicateMode: 'in-process-join',
          recordedVisibility: 'tenant-scoped',
          receiptReadPermission: 'read',
          timeoutMs: 10_000,
          retentionPolicy: 'run-durable',
          ownerCancellationBehavior: 'abort-immediate',
          subscriberDisconnectBehavior: 'abort-when-unobserved',
          cancellationAckTimeoutMs: 5000,
          policyVersion: 1,
        },
        inputSchema: { type: 'object' },
        execute: async () => ({ pong: true }),
      });

      const cliSession = await runtime.createCliSession({
        backendId: 'cli',
        grant: 'write',
        ownerPid: process.pid,
        ttlMs: 300_000,
      });

      // Manually set embedded record.lease.expiresAt to the past (simulating expired initial 30s lease)
      const registryInternal = runtime.runs.attachments as unknown as {
        records: Map<string, { lease: { expiresAt: number }; expiresAt: number }>;
      };
      const record = registryInternal.records.get(cliSession.launch.attachmentId);
      if (!record || !record.lease) {
        assert.fail('Expected attachment record and embedded lease to exist');
      }
      record.lease.expiresAt = Date.now() - 5_000; // past!
      assert.ok(record.expiresAt > Date.now() + 200_000); // attachment still active
      // Validate attachment: must return effectiveLease with expiresAt >= record.expiresAt
      const claims = {
        attachmentId: cliSession.launch.attachmentId,
        attachmentSecret: cliSession.launch.secret,
        runId: cliSession.run.id,
        attemptId: cliSession.attempt.id,
        projectId,
        workspaceId,
        invocationId: 'inv-elevated-lease',
        ownerPid: process.pid,
      };
      const authContext = runtime.runs.attachments.validateAttachment(claims);
      assert.ok(authContext.lease.expiresAt > Date.now(), 'Effective lease expiresAt must be in the future');
      assert.strictEqual(authContext.lease.expiresAt, record.expiresAt, 'Effective lease expiresAt must match record.expiresAt');

      // Dispatch capability through capability catalogue: must succeed without throwing LEASE_EXPIRED
      const res = await runtime.capabilities.dispatch('test.ping', {}, authContext) as { pong: boolean };
      assert.strictEqual(res.pong, true);
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('enables artifact retention for the production runtime, and honors env ceilings', () => {
    const defaults = resolveArtifactStoreOptionsFromEnv({});
    assert.strictEqual(defaults.enableRetentionCleaner, true, 'production must not leave the retention cleaner dormant');
    assert.strictEqual(defaults.maxArtifactBytes, undefined, 'defaults must not invent capacity ceilings');
    assert.strictEqual(defaults.maxRunBytes, undefined, 'defaults must not invent capacity ceilings');

    const tuned = resolveArtifactStoreOptionsFromEnv({
      ANTIFAN_ARTIFACT_MAX_ARTIFACT_BYTES: '1048576',
      ANTIFAN_ARTIFACT_MAX_RUN_BYTES: 'not-a-number',
    });
    assert.strictEqual(tuned.enableRetentionCleaner, true, 'env tuning must not disable retention');
    assert.strictEqual(tuned.maxArtifactBytes, 1048576);
    assert.strictEqual(tuned.maxRunBytes, undefined, 'a non-numeric override must be ignored');
  });

  it('scopes attachment-bound terminal capabilities to the calling attachment through the injected host authority', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-terminal-'));
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-terminal-ws-'));
    const projectId = makeControlPlaneId('project');
    const workspaceId = makeControlPlaneId('workspace');

    const writes: Array<{ sessionId: string; input: string }> = [];
    // The runtime joins its own attachment registry to the host authority; `tabHomeTerminal` /
    // `tabAffiliation` are the host half, wired as src/main/index.ts wires them.
    const homeByTab: Record<string, string> = { 'tab-mine': 'terminal-mine', 'tab-other': 'terminal-foreign' };
    const rows: Array<{ id: string; splitOf?: string; state: string; disposed?: boolean }> = [
      { id: 'terminal-mine', state: 'running' },
      { id: 'pane-mine', splitOf: 'terminal-mine', state: 'running' },
      { id: 'terminal-foreign', state: 'running' },
      { id: 'pane-foreign', splitOf: 'terminal-foreign', state: 'running' },
    ];
    const terminal = {
      writeTo: (sessionId: string, input: string) => {
        writes.push({ sessionId, input });
      },
      getSession: (sessionId: string) => rows.find((row) => row.id === sessionId),
      listSessions: () => rows,
      getActiveSessionId: () => 'terminal-mine',
      closeSession: async () => true,
      closeSplitSession: async () => true,
      createSession: () => 'terminal-new',
      createSplitSession: () => 'terminal-new-split',
    } as unknown as TerminalManager;

    try {
      const runtime = new ControlPlaneRuntime({
        projectId,
        workspaceId,
        dataRoot,
        workspaceRoot,
        terminal,
        terminalAuthority: {
          tabHomeTerminal: (tabId) => homeByTab[tabId],
          tabAffiliation: () => ({ live: true }),
        },
      });
      await runtime.initialize();

      const lease = runtime.getLease();
      const runId = makeControlPlaneId('run');
      const attemptId = makeControlPlaneId('attempt');
      const { launch } = await runtime.runs.attachments.issueAttachment(runId, attemptId, projectId, workspaceId, {
        backendId: 'mcp',
        lease,
        leaseToken: lease.token,
        tabId: 'tab-mine',
        grant: 'write',
      });
      // Built literally rather than through `validateAttachment`: this case exercises the
      // ownership join (registry record -> host authority), not attachment authentication,
      // which the transport suites already cover. The attachment itself IS real, so the tab
      // the gate resolves is the one the registry actually stored.
      const context = {
        attachmentId: launch.attachmentId,
        runId,
        attemptId,
        projectId,
        workspaceId,
        backendId: 'mcp',
        hostEpoch: lease.hostEpoch,
        invocationId: 'inv-terminal-scope',
        lease,
        leaseToken: lease.token,
        grant: 'write' as const,
      };

      await runtime.capabilities.dispatch('terminal.write', { sessionId: 'pane-mine', input: 'echo MINE\r\n' }, context);
      assert.deepStrictEqual(writes.map((w) => w.sessionId), ['pane-mine'], 'the attachment drives the panes under the terminal its tab is rooted in');

      for (const refused of ['terminal-mine', 'terminal-foreign', 'pane-foreign']) {
        await assert.rejects(
          () => runtime.capabilities.dispatch('terminal.write', { sessionId: refused, input: 'echo STOLEN\r\n' }, context),
          (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_FORBIDDEN',
          refused
        );
      }
      assert.strictEqual(writes.length, 1, 'a refused write must never reach the PTY');

      const listed = (await runtime.capabilities.dispatch('terminal.list', {}, context)) as {
        sessions: Array<{ id: string }>;
        omittedOutOfScopeTerminals?: number;
      };
      assert.deepStrictEqual(
        listed.sessions.map((s) => s.id),
        ['pane-mine'],
        'the caller sees only the split panes of its own terminal'
      );
      assert.strictEqual(listed.omittedOutOfScopeTerminals, 3);

      // Fail-closed: a runtime wired without host authority cannot verify ownership, so an
      // attachment-bound terminal call is refused instead of silently allowed unverified.
      const unwired = new ControlPlaneRuntime({
        projectId,
        workspaceId,
        dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-cp-terminal-unwired-')),
        workspaceRoot,
        terminal,
      });
      await unwired.initialize();
      const unwiredLease = unwired.getLease();
      const unwiredAttemptId = makeControlPlaneId('attempt');
      const unwiredLaunch = await unwired.runs.attachments.issueAttachment(
        makeControlPlaneId('run'),
        unwiredAttemptId,
        projectId,
        workspaceId,
        { backendId: 'mcp', lease: unwiredLease, leaseToken: unwiredLease.token, tabId: 'tab-mine', grant: 'write' }
      );
      const unwiredContext = {
        attachmentId: unwiredLaunch.launch.attachmentId,
        runId: unwiredLaunch.record.runId,
        attemptId: unwiredAttemptId,
        projectId,
        workspaceId,
        backendId: 'mcp',
        hostEpoch: unwiredLease.hostEpoch,
        invocationId: 'inv-terminal-unwired',
        lease: unwiredLease,
        leaseToken: unwiredLease.token,
        grant: 'write' as const,
      };
      await assert.rejects(
        () => unwired.capabilities.dispatch('terminal.write', { sessionId: 'terminal-mine', input: 'x' }, unwiredContext),
        (err: unknown) => err instanceof CapabilityError && err.code === 'TERMINAL_FORBIDDEN'
      );
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});

describe('ControlPlaneRuntime resolveWorkspaceForSession git worktree mapping', () => {
  function registerOpenProject(
    runtime: ControlPlaneRuntime,
    projectId: string,
    workspaceId: string,
    rootPath: string,
    dataRoot: string
  ) {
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

  function createRuntime(dataRoot: string, terminal?: TerminalManager) {
    const defaultProjectId = makeControlPlaneId('project');
    const defaultWorkspaceId = makeControlPlaneId('workspace');
    const runtime = new ControlPlaneRuntime({
      projectId: defaultProjectId,
      workspaceId: defaultWorkspaceId,
      dataRoot,
      terminal: terminal ?? ({
        getCurrentCwd: () => undefined,
        getActiveSessionId: () => undefined,
        getSession: () => undefined,
        listSessions: () => [],
      } as unknown as TerminalManager),
    });
    return { runtime, defaultProjectId, defaultWorkspaceId };
  }

  it('resolves a linked git worktree cwd to the registered main repo workspace', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wt-map-'));
    const dataRoot = path.join(tempRoot, 'data');
    const repoA = path.join(tempRoot, 'repos', 'repo-a');
    const repoB = path.join(tempRoot, 'repos', 'repo-b');
    const wtA = path.join(tempRoot, 'worktrees', 'wt-a');
    const wtB = path.join(tempRoot, 'worktrees', 'wt-b');

    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      fs.mkdirSync(path.join(repoA, '.git', 'worktrees', 'wt-a'), { recursive: true });
      fs.writeFileSync(path.join(repoA, '.git', 'worktrees', 'wt-a', 'commondir'), '../..\n', 'utf8');
      fs.mkdirSync(path.join(repoB, '.git', 'worktrees', 'wt-b'), { recursive: true });
      fs.mkdirSync(wtA, { recursive: true });
      fs.mkdirSync(wtB, { recursive: true });

      fs.writeFileSync(
        path.join(wtA, '.git'),
        `gitdir: ${path.join(repoA, '.git', 'worktrees', 'wt-a').replace(/\\/g, '/')}\n`,
        'utf8'
      );
      const relGitDirB = path.relative(wtB, path.join(repoB, '.git', 'worktrees', 'wt-b')).replace(/\\/g, '/');
      fs.writeFileSync(path.join(wtB, '.git'), `gitdir: ${relGitDirB}\n`, 'utf8');

      const { runtime } = createRuntime(dataRoot);
      const projectA = makeControlPlaneId('project');
      const wsA = makeControlPlaneId('workspace');
      const projectB = makeControlPlaneId('project');
      const wsB = makeControlPlaneId('workspace');
      registerOpenProject(runtime, projectA, wsA, repoA, dataRoot);
      registerOpenProject(runtime, projectB, wsB, repoB, dataRoot);

      const resolvedA = runtime.resolveWorkspaceForSession({ cwd: wtA });
      assert.strictEqual(resolvedA.projectId, projectA);
      assert.strictEqual(resolvedA.id, wsA);

      const resolvedBrowserA = runtime.resolveBrowserSessionWorkspace({ cwd: wtA });
      assert.strictEqual(resolvedBrowserA.projectId, projectA);
      assert.strictEqual(resolvedBrowserA.id, wsA);

      const resolvedB = runtime.resolveWorkspaceForSession({ cwd: wtB });
      assert.strictEqual(resolvedB.projectId, projectB);
      assert.strictEqual(resolvedB.id, wsB);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('resolves nested subdirectories inside a worktree and preserves longest-prefix matching', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wt-sub-'));
    const dataRoot = path.join(tempRoot, 'data');
    const repoMain = path.join(tempRoot, 'repos', 'main');
    const subPkgRoot = path.join(repoMain, 'packages', 'sub');
    const wtMain = path.join(tempRoot, 'worktrees', 'wt-main');
    const wtOtherSub = path.join(wtMain, 'only-in-worktree', 'nested');
    const wtSubPkg = path.join(wtMain, 'packages', 'sub', 'new-src');

    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      fs.mkdirSync(subPkgRoot, { recursive: true });
      fs.mkdirSync(path.join(repoMain, '.git', 'worktrees', 'wt-main'), { recursive: true });
      fs.writeFileSync(path.join(repoMain, '.git', 'worktrees', 'wt-main', 'commondir'), '../..\n', 'utf8');
      fs.mkdirSync(wtOtherSub, { recursive: true });
      fs.mkdirSync(wtSubPkg, { recursive: true });
      fs.writeFileSync(
        path.join(wtMain, '.git'),
        `gitdir: ${path.join(repoMain, '.git', 'worktrees', 'wt-main').replace(/\\/g, '/')}\n`,
        'utf8'
      );

      const { runtime } = createRuntime(dataRoot);
      const projectMain = makeControlPlaneId('project');
      const wsMain = makeControlPlaneId('workspace');
      const projectSub = makeControlPlaneId('project');
      const wsSub = makeControlPlaneId('workspace');
      registerOpenProject(runtime, projectMain, wsMain, repoMain, dataRoot);
      registerOpenProject(runtime, projectSub, wsSub, subPkgRoot, dataRoot);

      const resolvedMainSub = runtime.resolveWorkspaceForSession({ cwd: wtOtherSub });
      assert.strictEqual(resolvedMainSub.projectId, projectMain);
      assert.strictEqual(resolvedMainSub.id, wsMain);

      const resolvedNestedPkg = runtime.resolveWorkspaceForSession({ cwd: wtSubPkg });
      assert.strictEqual(resolvedNestedPkg.projectId, projectSub);
      assert.strictEqual(resolvedNestedPkg.id, wsSub);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('keeps default fallback when .git is a regular directory', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wt-dir-'));
    const dataRoot = path.join(tempRoot, 'data');
    const repoA = path.join(tempRoot, 'repos', 'repo-a');
    const wtA = path.join(tempRoot, 'worktrees', 'wt-a');
    const regularRepo = path.join(tempRoot, 'regular-repo');
    const regularSub = path.join(regularRepo, 'sub');
    const nestedRegular = path.join(wtA, 'nested-repo');
    const nestedRegularSub = path.join(nestedRegular, 'src');

    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      fs.mkdirSync(path.join(repoA, '.git', 'worktrees', 'wt-a'), { recursive: true });
      fs.writeFileSync(path.join(repoA, '.git', 'worktrees', 'wt-a', 'commondir'), '../..\n', 'utf8');
      fs.mkdirSync(wtA, { recursive: true });
      fs.writeFileSync(
        path.join(wtA, '.git'),
        `gitdir: ${path.join(repoA, '.git', 'worktrees', 'wt-a').replace(/\\/g, '/')}\n`,
        'utf8'
      );
      fs.mkdirSync(path.join(regularRepo, '.git'), { recursive: true });
      fs.mkdirSync(regularSub, { recursive: true });
      fs.mkdirSync(path.join(nestedRegular, '.git'), { recursive: true });
      fs.mkdirSync(nestedRegularSub, { recursive: true });

      const { runtime, defaultProjectId, defaultWorkspaceId } = createRuntime(dataRoot);
      const projectA = makeControlPlaneId('project');
      const wsA = makeControlPlaneId('workspace');
      registerOpenProject(runtime, projectA, wsA, repoA, dataRoot);

      for (const cwd of [regularRepo, regularSub, nestedRegular, nestedRegularSub]) {
        const resolved = runtime.resolveWorkspaceForSession({ cwd });
        assert.strictEqual(resolved.projectId, defaultProjectId);
        assert.strictEqual(resolved.id, defaultWorkspaceId);
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('keeps default fallback when .git points to an unregistered repo, a submodule, or a non-git folder', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wt-unreg-'));
    const dataRoot = path.join(tempRoot, 'data');
    const repoA = path.join(tempRoot, 'repos', 'repo-a');
    const unregisteredRepo = path.join(tempRoot, 'repos', 'unregistered');
    const wtUnreg = path.join(tempRoot, 'worktrees', 'wt-unreg');
    const plainDir = path.join(tempRoot, 'plain-dir');
    const submoduleDir = path.join(tempRoot, 'submodule-dir');

    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      fs.mkdirSync(path.join(repoA, '.git', 'modules', 'sub'), { recursive: true });
      fs.mkdirSync(path.join(unregisteredRepo, '.git', 'worktrees', 'wt-unreg'), { recursive: true });
      fs.writeFileSync(path.join(unregisteredRepo, '.git', 'worktrees', 'wt-unreg', 'commondir'), '../..\n', 'utf8');
      fs.mkdirSync(wtUnreg, { recursive: true });
      fs.writeFileSync(
        path.join(wtUnreg, '.git'),
        `gitdir: ${path.join(unregisteredRepo, '.git', 'worktrees', 'wt-unreg').replace(/\\/g, '/')}\n`,
        'utf8'
      );
      fs.mkdirSync(plainDir, { recursive: true });
      fs.mkdirSync(submoduleDir, { recursive: true });
      fs.writeFileSync(
        path.join(submoduleDir, '.git'),
        `gitdir: ${path.join(repoA, '.git', 'modules', 'sub').replace(/\\/g, '/')}\n`,
        'utf8'
      );

      const { runtime, defaultProjectId, defaultWorkspaceId } = createRuntime(dataRoot);
      const projectA = makeControlPlaneId('project');
      const wsA = makeControlPlaneId('workspace');
      registerOpenProject(runtime, projectA, wsA, repoA, dataRoot);

      for (const cwd of [wtUnreg, plainDir, submoduleDir]) {
        const resolved = runtime.resolveWorkspaceForSession({ cwd });
        assert.strictEqual(resolved.projectId, defaultProjectId);
        assert.strictEqual(resolved.id, defaultWorkspaceId);
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('does not throw and keeps default fallback on malformed .git files', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wt-bad-'));
    const dataRoot = path.join(tempRoot, 'data');
    const repoA = path.join(tempRoot, 'repos', 'repo-a');
    const bareRepo = path.join(tempRoot, 'repos', 'bare.git');

    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      fs.mkdirSync(path.join(repoA, '.git', 'worktrees', 'wt-empty-common'), { recursive: true });
      fs.writeFileSync(path.join(repoA, '.git', 'worktrees', 'wt-empty-common', 'commondir'), '', 'utf8');
      fs.mkdirSync(path.join(bareRepo, 'worktrees', 'wt-bare'), { recursive: true });
      fs.writeFileSync(path.join(bareRepo, 'worktrees', 'wt-bare', 'commondir'), '../..\n', 'utf8');

      const { runtime, defaultProjectId, defaultWorkspaceId } = createRuntime(dataRoot);
      const projectA = makeControlPlaneId('project');
      const wsA = makeControlPlaneId('workspace');
      registerOpenProject(runtime, projectA, wsA, repoA, dataRoot);

      const badCases = [
        { name: 'empty', content: '' },
        { name: 'garbage', content: 'invalid-content\n' },
        { name: 'missing-gitdir', content: 'gitdir:   \n' },
        { name: 'nul-byte', content: 'gitdir: bad\0path\n' },
        { name: 'not-worktree', content: `gitdir: ${repoA.replace(/\\/g, '/')}\n` },
        { name: 'bare-commondir', content: `gitdir: ${path.join(bareRepo, 'worktrees', 'wt-bare').replace(/\\/g, '/')}\n` },
        { name: 'empty-commondir', content: `gitdir: ${path.join(repoA, '.git', 'worktrees', 'wt-empty-common').replace(/\\/g, '/')}\n` },
      ];

      for (const item of badCases) {
        const dir = path.join(tempRoot, 'cases', item.name);
        const nested = path.join(dir, 'nested');
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(path.join(dir, '.git'), item.content, 'utf8');

        for (const cwd of [dir, nested]) {
          assert.doesNotThrow(() => {
            const resolved = runtime.resolveWorkspaceForSession({ cwd });
            assert.strictEqual(resolved.projectId, defaultProjectId, item.name);
            assert.strictEqual(resolved.id, defaultWorkspaceId, item.name);
          });
        }
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('keeps existing terminal-scope and open/attached workspace checks intact for worktree cwds', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-wt-scope-'));
    const dataRoot = path.join(tempRoot, 'data');
    const repoA = path.join(tempRoot, 'repos', 'repo-a');
    const repoB = path.join(tempRoot, 'repos', 'repo-b');
    const wtA = path.join(tempRoot, 'worktrees', 'wt-a');

    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      fs.mkdirSync(path.join(repoA, '.git', 'worktrees', 'wt-a'), { recursive: true });
      fs.writeFileSync(path.join(repoA, '.git', 'worktrees', 'wt-a', 'commondir'), '../..\n', 'utf8');
      fs.mkdirSync(repoB, { recursive: true });
      fs.mkdirSync(wtA, { recursive: true });
      fs.writeFileSync(
        path.join(wtA, '.git'),
        `gitdir: ${path.join(repoA, '.git', 'worktrees', 'wt-a').replace(/\\/g, '/')}\n`,
        'utf8'
      );

      const projectA = makeControlPlaneId('project');
      const wsA = makeControlPlaneId('workspace');
      const projectB = makeControlPlaneId('project');
      const wsB = makeControlPlaneId('workspace');
      const terminal = {
        sessionOwnerKey: (id: string) => (id === 'term-b' ? `project:${projectB}` : undefined),
        getCurrentCwd: () => undefined,
        getActiveSessionId: () => undefined,
        getSession: () => undefined,
        listSessions: () => [],
      } as unknown as TerminalManager;

      const { runtime, defaultProjectId, defaultWorkspaceId } = createRuntime(dataRoot, terminal);
      registerOpenProject(runtime, projectA, wsA, repoA, dataRoot);
      registerOpenProject(runtime, projectB, wsB, repoB, dataRoot);

      const terminalScoped = runtime.resolveBrowserSessionWorkspace({ originTerminalSessionId: 'term-b', cwd: wtA });
      assert.strictEqual(terminalScoped.projectId, projectB);
      assert.strictEqual(terminalScoped.id, wsB);

      runtime.projects.closeProject(projectA);
      const closedResolved = runtime.resolveWorkspaceForSession({ cwd: wtA });
      assert.strictEqual(closedResolved.projectId, defaultProjectId);
      assert.strictEqual(closedResolved.id, defaultWorkspaceId);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
