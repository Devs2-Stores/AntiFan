import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { BridgeServer } from '../../src/main/bridge/bridge-server';
import { NativeTabHost } from '../../src/main/browser/native-tab-host';
import { StorageLocations } from '../../src/main/config/storage-locations';
import { ControlPlaneRuntime } from '../../src/main/control-plane/control-plane-runtime';
import { ProjectRegistry, ProjectShopBindingStore, PROJECT_SHOP_BINDINGS_FILE } from '../../src/main/project/project-registry';
import { WorkspaceCapsuleManager } from '../../src/main/project/workspace-capsule';
import { ensureProjectForWorkspace } from '../../src/main/project/auto-project';
import { AttachmentRegistry } from '../../src/main/run/attachment-registry';
import { flushMcpAuditEvents, mcpAuditDir } from '../../src/main/session/audit-sink';
import {
  CapabilityError,
  effectiveShopEnvironment,
  issueRuntimeLease,
  makeControlPlaneId,
  resolveP0IdentityMode,
  type McpAuditEvent,
} from '../../src/shared/control-plane-contracts';

const REPO_ROOT = ((): string => {
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'scripts', 'antifan-project-binding.mjs'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'E:\\Work\\apps\\AntiFan';
})();

const BINDING_CLI = path.join(REPO_ROOT, 'scripts', 'antifan-project-binding.mjs');

class P0TabHost extends EventEmitter {
  private tabs: Array<Record<string, unknown>> = [];
  private autoTabId: string | null = null;
  constructor(initialTabs: Array<Record<string, unknown>>, autoTabId: string | null = null) {
    super();
    this.tabs = initialTabs;
    this.autoTabId = autoTabId;
  }
  getTabList() { return this.tabs; }
  getActiveTabId() { return this.tabs[0]?.id as string | undefined; }
  getAutomationTabId() { return this.autoTabId; }
  hasTab(tabId?: string | null): boolean { return Boolean(tabId && this.tabs.some((t) => t.id === tabId)); }
  resolveTargetTabId(tabId?: string | null) { return this.hasTab(tabId) ? tabId! : undefined; }
  isTabAllowed(bound: string, requested: string) { return bound === requested; }
  getDocumentGeneration() { return 1; }
  createTab(url = 'about:blank', _visible = false, opts?: Record<string, unknown>) {
    const id = `tab-minted-${this.tabs.length + 1}`;
    this.tabs.push({ id, url, title: 'Minted', ...(opts || {}) });
    return id;
  }
  switchTab() { return true; }
  closeTab(tabId: string) { this.tabs = this.tabs.filter((t) => t.id !== tabId); return true; }
  navigate() { return true; }
  toggleInspect() { return true; }
  toggleSidebar() { return true; }
  async getDom() { return '<html></html>'; }
  async captureScreenshot() { return 'base64'; }
}

async function readAuditEvents(dataRoot: string): Promise<McpAuditEvent[]> {
  await flushMcpAuditEvents();
  const dir = mcpAuditDir(dataRoot);
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /^mcp-audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  const events: McpAuditEvent[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      events.push(JSON.parse(line) as McpAuditEvent);
    }
  }
  return events;
}

async function postExchange(port: number, payload: Record<string, unknown>) {
  const res = await fetch(`http://127.0.0.1:${port}/api/pairing/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

async function rpcStartSession(port: number, secret: string, params: Record<string, unknown>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-antifan-attachment-secret': secret } });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  try {
    return await new Promise<{ success: boolean; data?: Record<string, unknown>; error?: string }>((resolve, reject) => {
      const id = 'start-p0-test';
      const timer = setTimeout(() => reject(new Error('startSession RPC timed out')), 10_000);
      ws.on('message', (raw) => {
        const resp = JSON.parse(raw.toString()) as { id?: string; success: boolean; data?: Record<string, unknown>; error?: string };
        if (resp.id === id) {
          clearTimeout(timer);
          resolve(resp);
        }
      });
      ws.send(JSON.stringify({ id, method: 'antifan.cli.startSession', params }));
    });
  } finally {
    try { ws.close(); } catch {}
  }
}

describe('P0.1 ProjectShopBinding, pairing identity & external tab scope', () => {
  let tmpDir: string;
  let dataRoot: string;
  let configDir: string;
  let prevEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antifan-p0-id-'));
    dataRoot = path.join(tmpDir, 'data');
    configDir = path.join(dataRoot, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    prevEnv = {
      ANTIFAN_DATA_ROOT: process.env.ANTIFAN_DATA_ROOT,
      ANTIFAN_CONFIG_DIR: process.env.ANTIFAN_CONFIG_DIR,
      ANTIFAN_P0_IDENTITY_MODE: process.env.ANTIFAN_P0_IDENTITY_MODE,
    };
    process.env.ANTIFAN_DATA_ROOT = dataRoot;
    process.env.ANTIFAN_CONFIG_DIR = configDir;
    delete process.env.ANTIFAN_P0_IDENTITY_MODE;
    StorageLocations.resetCache();
  });

  afterEach(async () => {
    await flushMcpAuditEvents();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    StorageLocations.resetCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolveP0IdentityMode defaults to warn, accepts enforce, and falls back to warn on unknown values', () => {
    assert.equal(resolveP0IdentityMode({}), 'warn');
    assert.equal(resolveP0IdentityMode({ ANTIFAN_P0_IDENTITY_MODE: 'enforce' }), 'enforce');
    assert.equal(resolveP0IdentityMode({ ANTIFAN_P0_IDENTITY_MODE: 'ENFORCE' }), 'enforce');
    assert.equal(resolveP0IdentityMode({ ANTIFAN_P0_IDENTITY_MODE: 'invalid-mode' }), 'warn');
  });

  it('persists ProjectShopBinding via store/CLI/WorkspaceCapsule, defaults unset env to production, and reloads live', () => {
    const projectId = makeControlPlaneId('project');
    const registry = new ProjectRegistry();
    const wsDir = path.join(tmpDir, 'ws-shop');
    fs.mkdirSync(wsDir, { recursive: true });
    registry.registerProject({ id: projectId, name: 'Sartor', dataRoot, state: 'open', createdAt: 1, updatedAt: 1 });
    const ws = registry.attachWorkspace(projectId, wsDir);

    const capsules = new WorkspaceCapsuleManager({
      filePath: path.join(configDir, 'workspace-capsules.json'),
      affiliationAuthority: { projectRegistry: registry },
    });
    const cap = capsules.create('Sartor Capsule', wsDir);
    capsules.setAffiliation(cap.id, { projectId, workspaceId: ws.id });
    capsules.setShopBindings(cap.id, [{
      shopId: 'haravan:sartor.myharavan.com',
      platform: 'haravan',
      storefrontDomains: ['sartor.vn'],
      allowedSheetIds: ['sheet-123'],
    }]);

    // Omitted environment is treated as production by effectiveShopEnvironment
    const fromRegistry = registry.findShopBinding(projectId, 'haravan:sartor.myharavan.com');
    assert.ok(fromRegistry);
    assert.equal(fromRegistry.environment, undefined);
    assert.equal(effectiveShopEnvironment(fromRegistry), 'production');

    // Out-of-process CLI script edits the durable file; live ProjectRegistry observes it immediately
    const cliOut = execFileSync(
      process.execPath,
      [
        BINDING_CLI,
        'set',
        '--config-dir', configDir,
        '--project', projectId,
        '--shop', 'sapo:lux-shoes.mysapo.net',
        '--env', 'staging',
        '--domains', 'lux.vn',
        '--json',
      ],
      { encoding: 'utf8' },
    );
    const cliParsed = JSON.parse(cliOut) as { ok: boolean; effectiveEnvironment: string };
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.effectiveEnvironment, 'staging');

    const reloaded = registry.findShopBinding(projectId, 'sapo:lux-shoes.mysapo.net');
    assert.ok(reloaded);
    assert.equal(reloaded.environment, 'staging');
    assert.deepEqual(reloaded.storefrontDomains, ['lux.vn']);

    // Verify store file exists in configDir
    assert.ok(fs.existsSync(path.join(configDir, PROJECT_SHOP_BINDINGS_FILE)));
    assert.equal(new ProjectShopBindingStore(path.join(configDir, PROJECT_SHOP_BINDINGS_FILE)).get(projectId).length, 2);
  });

  async function createPairingHarness(opts?: {
    foreignAutoTab?: boolean;
    foreignBrowserTarget?: boolean;
    tabAffiliationMap?: Record<string, { projectId: string; workspaceId: string }>;
  }) {
    const defaultProjectId = makeControlPlaneId('project');
    const defaultWorkspaceId = makeControlPlaneId('workspace');
    const projectA = makeControlPlaneId('project');
    const workspaceA = makeControlPlaneId('workspace');
    const projectB = makeControlPlaneId('project');
    const workspaceB = makeControlPlaneId('workspace');
    const rootA = path.join(tmpDir, 'root-a');
    const rootB = path.join(tmpDir, 'root-b');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });

    const tabAffil: Record<string, { projectId: string; workspaceId: string }> = {
      'tab-a': { projectId: projectA, workspaceId: workspaceA },
      'tab-b': { projectId: projectB, workspaceId: workspaceB },
      ...(opts?.tabAffiliationMap || {}),
    };

    const runtime = new ControlPlaneRuntime({
      projectId: defaultProjectId,
      workspaceId: defaultWorkspaceId,
      dataRoot,
      resolveTabAffiliation: (tabId) => tabAffil[tabId],
    });
    await runtime.initialize();
    runtime.projects.attachShopBindingStore(new ProjectShopBindingStore(path.join(configDir, PROJECT_SHOP_BINDINGS_FILE)));
    runtime.projects.registerProject({ id: projectA, name: 'ProjA', dataRoot, state: 'open', createdAt: 1, updatedAt: 1 });
    runtime.workspaces.register({ id: workspaceA, projectId: projectA, rootPath: rootA, state: 'attached', createdAt: 1, updatedAt: 1 });
    runtime.projects.registerProject({ id: projectB, name: 'ProjB', dataRoot, state: 'open', createdAt: 1, updatedAt: 1 });
    runtime.workspaces.register({ id: workspaceB, projectId: projectB, rootPath: rootB, state: 'attached', createdAt: 1, updatedAt: 1 });

    runtime.projects.setShopBinding(projectA, {
      shopId: 'sapo:shop-a.mysapo.net',
      platform: 'sapo',
      environment: 'staging',
    });

    const lease = issueRuntimeLease(defaultProjectId, defaultWorkspaceId, 3_600_000, 1);
    const tabHost = new P0TabHost(
      [
        { id: 'tab-a', url: 'https://shop-a.mysapo.net' },
        { id: 'tab-b', url: 'https://shop-b.mysapo.net' },
      ],
      opts?.foreignAutoTab ? 'tab-b' : null,
    );
    const server = new BridgeServer(
      tabHost as unknown as NativeTabHost,
      0,
      false,
      undefined,
      () => ({
        lease,
        projectId: defaultProjectId,
        workspaceId: defaultWorkspaceId,
        ...(opts?.foreignBrowserTarget ? {
          browserTarget: {
            projectId: defaultProjectId,
            workspaceId: defaultWorkspaceId,
            runtimeId: lease.runtimeId,
            tabId: 'tab-b',
            browserEpoch: 1,
            documentGeneration: 1,
          },
        } : {}),
      }),
      runtime.runs.attachments,
      '127.0.0.1',
      runtime,
    );
    const port = await server.start();
    return {
      server,
      runtime,
      port,
      defaultProjectId,
      defaultWorkspaceId,
      projectA,
      workspaceA,
      rootA,
      projectB,
      workspaceB,
      rootB,
      dispose: () => server.dispose(),
    };
  }

  it('enforces missing projectId on write grant, downgrades omitted grant to read, and audits wouldDeny in warn mode', async () => {
    const fx = await createPairingHarness({ foreignAutoTab: true });
    try {
      // 1. warn mode: missing projectId + write -> allowed, cwd/autoTab behavior kept, audit records wouldDeny=true
      process.env.ANTIFAN_P0_IDENTITY_MODE = 'warn';
      const warnCode = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const warnRes = await postExchange(fx.port, {
        code: warnCode,
        clientClass: 'mcp',
        requestedGrant: 'write',
        cwd: fx.rootA,
        actor: { clientClass: 'mcp', actorId: 'orca_session_id:warn-worker', role: 'orca-agent' },
      });
      assert.equal(warnRes.status, 200);
      assert.equal(warnRes.body.grant, 'write');
      assert.equal(warnRes.body.projectId, fx.projectA);
      const warnRecord = fx.runtime.runs.attachments.getRecord(String(warnRes.body.attachmentId));
      assert.equal(warnRecord?.tabId, 'tab-b', 'legacy warn mode still inherits foreign autoTab when not enforcing');

      // 2. enforce mode: missing projectId + requestedGrant='write' -> refused PROJECT_IDENTITY_REQUIRED with fix instructions
      process.env.ANTIFAN_P0_IDENTITY_MODE = 'enforce';
      const enfWriteCode = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const enfWriteRes = await postExchange(fx.port, {
        code: enfWriteCode,
        clientClass: 'mcp',
        requestedGrant: 'write',
        cwd: fx.rootA,
        actor: { clientClass: 'mcp', actorId: 'orca_session_id:enf-worker', role: 'orca-agent' },
      });
      assert.equal(enfWriteRes.status, 403);
      assert.equal(enfWriteRes.body.error, 'PROJECT_IDENTITY_REQUIRED');
      assert.match(String(enfWriteRes.body.message), /ANTIFAN_PROJECT_ID/);
      assert.match(String(enfWriteRes.body.message), /ANTIFAN_SHOP_ID/);
      assert.match(String(enfWriteRes.body.message), /antifan-project-binding\.mjs set/);

      // 3. enforce mode: missing projectId + omitted requestedGrant -> downgraded to read, NO cwd fallback, NO foreign autoTab!
      const enfReadCode = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const enfReadRes = await postExchange(fx.port, {
        code: enfReadCode,
        clientClass: 'mcp',
        cwd: fx.rootA,
      });
      assert.equal(enfReadRes.status, 200);
      assert.equal(enfReadRes.body.grant, 'read');
      assert.equal(enfReadRes.body.grantSource, 'identity-unbound-read-only');
      assert.equal(enfReadRes.body.projectId, fx.defaultProjectId, 'must NOT infer projectA from cwd in enforce mode');
      const readRecord = fx.runtime.runs.attachments.getRecord(String(enfReadRes.body.attachmentId));
      assert.equal(readRecord?.tabId, undefined, 'must NOT bind foreign getAutomationTabId in enforce mode');

      const audits = (await readAuditEvents(dataRoot)).filter((e) => e.kind === 'pairing');
      assert.ok(audits.some((e) => e.outcome === 'would-deny' && e.wouldDeny === true && e.errorCode === 'PROJECT_IDENTITY_REQUIRED'));
      assert.ok(audits.some((e) => e.outcome === 'denied' && e.errorCode === 'PROJECT_IDENTITY_REQUIRED'));
      assert.ok(audits.some((e) => e.outcome === 'completed' && e.action.grant === 'read'));
    } finally {
      fx.dispose();
    }
  });

  it('rejects non-existent declaredProjectId and mismatched declaredShopId, and stores authoritative binding metadata on match', async () => {
    process.env.ANTIFAN_P0_IDENTITY_MODE = 'enforce';
    const fx = await createPairingHarness({ foreignAutoTab: true, foreignBrowserTarget: true });
    try {
      // Unknown projectId -> PROJECT_IDENTITY_REQUIRED
      const unknownProjCode = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const unknownProj = await postExchange(fx.port, {
        code: unknownProjCode,
        clientClass: 'mcp',
        requestedGrant: 'write',
        declaredProjectId: makeControlPlaneId('project'),
      });
      assert.equal(unknownProj.status, 403);
      assert.equal(unknownProj.body.error, 'PROJECT_IDENTITY_REQUIRED');

      // Right projectId, wrong shopId -> SHOP_IDENTITY_MISMATCH
      const wrongShopCode = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const wrongShop = await postExchange(fx.port, {
        code: wrongShopCode,
        clientClass: 'mcp',
        requestedGrant: 'write',
        declaredProjectId: fx.projectA,
        declaredShopId: 'sapo:other-shop.mysapo.net',
      });
      assert.equal(wrongShop.status, 409);
      assert.equal(wrongShop.body.error, 'SHOP_IDENTITY_MISMATCH');

      // Right projectId + right shopId + mismatched declaredEnvironment -> ENVIRONMENT_MISMATCH in enforce
      const wrongEnvCode = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const wrongEnv = await postExchange(fx.port, {
        code: wrongEnvCode,
        clientClass: 'mcp',
        requestedGrant: 'write',
        declaredProjectId: fx.projectA,
        declaredShopId: 'sapo:shop-a.mysapo.net',
        declaredEnvironment: 'dev',
      });
      assert.equal(wrongEnv.status, 409);
      assert.equal(wrongEnv.body.error, 'ENVIRONMENT_MISMATCH');

      // Right projectId + right shopId (no declaredEnvironment) -> stamps binding's staging env & actor, ignores foreign autoTab tab-b
      const okCode = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const actor = {
        clientClass: 'mcp',
        actorId: 'orca_session_id:w5-actor',
        taskId: 'task_123',
        dispatchId: 'ctx_456',
        role: 'orca-agent',
        ownerPid: process.pid,
        originTerminalSessionId: null,
      };
      const okRes = await postExchange(fx.port, {
        code: okCode,
        clientClass: 'mcp',
        requestedGrant: 'write',
        declaredProjectId: fx.projectA,
        declaredShopId: 'sapo:shop-a.mysapo.net',
        cwd: fx.rootB, // must NOT override or conflict with declaredProjectId!
        actor,
      });
      assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
      assert.equal(okRes.body.projectId, fx.projectA);
      assert.equal(okRes.body.workspaceId, fx.workspaceA);
      assert.equal(okRes.body.shopId, 'sapo:shop-a.mysapo.net');
      assert.equal(okRes.body.environment, 'staging');
      assert.equal(okRes.body.grant, 'write');

      const record = fx.runtime.runs.attachments.getRecord(String(okRes.body.attachmentId));
      assert.ok(record);
      assert.equal(record.shopId, 'sapo:shop-a.mysapo.net');
      assert.equal(record.environment, 'staging');
      assert.equal(record.actor?.actorId, 'orca_session_id:w5-actor');
      assert.equal(record.actor?.taskId, 'task_123');
      assert.notEqual(record.tabId, 'tab-b', 'foreign automation tab must not be bound');

      // startSession with declaredProjectId/declaredShopId succeeds even when cwd is rootB
      const started = await rpcStartSession(fx.port, String(okRes.body.secret), {
        attachmentId: okRes.body.attachmentId,
        grant: 'write',
        declaredProjectId: fx.projectA,
        declaredShopId: 'sapo:shop-a.mysapo.net',
        cwd: fx.rootB,
        actor,
      });
      assert.equal(started.success, true, JSON.stringify(started));
      assert.equal(started.data?.projectId, fx.projectA);
      assert.equal(started.data?.shopId, 'sapo:shop-a.mysapo.net');
      assert.equal(started.data?.environment, 'staging');

      const audits = (await readAuditEvents(dataRoot)).filter((e) => e.kind === 'pairing');
      assert.ok(audits.some((e) => e.outcome === 'denied' && e.errorCode === 'SHOP_IDENTITY_MISMATCH'));
      assert.ok(audits.some((e) => e.outcome === 'completed' && e.identity.shopId === 'sapo:shop-a.mysapo.net' && e.actor.actorId === 'orca_session_id:w5-actor'));
    } finally {
      fx.dispose();
    }
  });

  it('treats an echoed plain projectId/workspaceId as no identity claim in warn mode (pairing and startSession)', async () => {
    process.env.ANTIFAN_P0_IDENTITY_MODE = 'warn';
    const fx = await createPairingHarness();
    try {
      // A re-pairing external proxy echoes its previous binding, which is the default
      // (unregistered) project; that echo must not be validated as a declared identity.
      const code = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const paired = await postExchange(fx.port, {
        code,
        clientClass: 'mcp',
        requestedGrant: 'write',
        projectId: fx.defaultProjectId,
        workspaceId: fx.defaultWorkspaceId,
        shopId: 'sapo:unbound.mysapo.net',
      });
      assert.equal(paired.status, 200, JSON.stringify(paired.body));
      assert.equal(paired.body.projectId, fx.defaultProjectId);
      assert.equal(paired.body.shopId, undefined, 'an unbound shop is never stamped as authority');
      const pairingAudits = (await readAuditEvents(dataRoot)).filter((e) => e.kind === 'pairing');
      assert.ok(pairingAudits.some((e) => e.outcome === 'would-deny' && e.errorCode === 'SHOP_IDENTITY_MISMATCH'));

      const started = await rpcStartSession(fx.port, String(paired.body.secret), {
        attachmentId: paired.body.attachmentId,
        projectId: fx.defaultProjectId,
        workspaceId: fx.defaultWorkspaceId,
        declaredShopId: 'sapo:unbound.mysapo.net',
      });
      assert.equal(started.success, true, JSON.stringify(started));
      assert.equal(started.data?.projectId, fx.defaultProjectId);
      assert.equal(started.data?.shopId, undefined);
      const startAudits = (await readAuditEvents(dataRoot)).filter((e) => e.kind === 'pairing' && e.action.capability === 'antifan.cli.startSession');
      assert.ok(startAudits.some((e) => e.outcome === 'would-deny' && e.wouldDeny === true
        && e.action.redactedTarget?.declaredShopId === 'sapo:unbound.mysapo.net' && e.identity.shopId === undefined));
    } finally {
      fx.dispose();
    }
  });

  it('checks external attachment tab affiliation in assertTerminalOriginScope (warn audits, enforce refuses POLICY_DENIED)', async () => {
    const projectA = makeControlPlaneId('project');
    const workspaceA = makeControlPlaneId('workspace');
    const projectB = makeControlPlaneId('project');
    const workspaceB = makeControlPlaneId('workspace');

    const registry = new AttachmentRegistry(undefined, dataRoot);
    registry.setTabAffiliationResolver((tabId) =>
      tabId === 'tab-foreign' ? { projectId: projectB, workspaceId: workspaceB } : { projectId: projectA, workspaceId: workspaceA },
    );

    const lease = issueRuntimeLease(projectA, workspaceA, 3_600_000, 1);
    const { record, launch } = await registry.issueAttachment(
      makeControlPlaneId('run'),
      makeControlPlaneId('attempt'),
      projectA,
      workspaceA,
      {
        backendId: 'mcp',
        lease,
        leaseToken: lease.token,
        grant: 'write',
        tabId: 'tab-foreign',
        shopId: 'sapo:shop-a.mysapo.net',
        environment: 'staging',
        actor: { clientClass: 'mcp', actorId: 'orca_session_id:ext-1', originTerminalSessionId: null },
      },
    );
    assert.equal(record.originTerminalSessionId, undefined);

    // In warn mode: allowed through + audit would-deny
    process.env.ANTIFAN_P0_IDENTITY_MODE = 'warn';
    const warnAuth = registry.validateAttachment({
      attachmentId: launch.attachmentId,
      attachmentSecret: launch.secret,
      invocationId: 'inv-warn-1',
    });
    assert.equal(warnAuth.projectId, projectA);
    assert.equal(warnAuth.shopId, 'sapo:shop-a.mysapo.net');

    // In enforce mode: refused POLICY_DENIED + audit denied
    process.env.ANTIFAN_P0_IDENTITY_MODE = 'enforce';
    assert.throws(
      () => registry.validateLiveExecution(record, launch.authorityRevision, 'inv-enf-1'),
      (err: unknown) => err instanceof CapabilityError && err.code === 'POLICY_DENIED',
    );

    const events = (await readAuditEvents(dataRoot)).filter((e) => e.kind === 'invocation');
    assert.ok(events.some((e) => e.outcome === 'would-deny' && e.wouldDeny === true && e.errorCode === 'POLICY_DENIED'));
    assert.ok(events.some((e) => e.outcome === 'denied' && e.errorCode === 'POLICY_DENIED'));
  });

  it('shares a single ProjectShopBindingStore instance per file and keeps resolveWorkspaceForSession legacy-safe', async () => {
    const fileA = path.join(configDir, PROJECT_SHOP_BINDINGS_FILE);
    const fileAlt = path.join(configDir, '.', PROJECT_SHOP_BINDINGS_FILE);
    const store1 = ProjectShopBindingStore.forFile(fileA);
    const store2 = ProjectShopBindingStore.forFile(fileAlt);
    assert.strictEqual(store1, store2, 'forFile must reuse the same store instance for the same path');

    const defaultProjectId = makeControlPlaneId('project');
    const defaultWorkspaceId = makeControlPlaneId('workspace');
    const runtime = new ControlPlaneRuntime({
      projectId: defaultProjectId,
      workspaceId: defaultWorkspaceId,
      dataRoot,
    });
    await runtime.initialize();
    const unknownProj = makeControlPlaneId('project');
    const legacyWs = runtime.resolveWorkspaceForSession({ projectId: unknownProj });
    assert.equal(legacyWs.projectId, defaultProjectId, 'non-strict projectId-only falls back to default workspace');
    assert.throws(
      () => runtime.resolveWorkspaceForSession({ projectId: unknownProj, strictProjectResolution: true }),
      (err: unknown) => err instanceof CapabilityError && err.code === 'PROJECT_IDENTITY_REQUIRED',
    );
  });

  it('does not throw in warn mode when echoed shopId has no binding (including non-UUID default-project), and preserves async FIFO audit order', async () => {
    process.env.ANTIFAN_P0_IDENTITY_MODE = 'warn';
    const fx = await createPairingHarness();
    try {
      const checkFn = (fx.server as unknown as {
        validateDeclaredShopAndEnv: (
          projectId: string,
          workspaceId: string | undefined,
          declaredShopId: string | undefined,
          declaredEnvironment: string | undefined,
          mode: 'warn' | 'enforce',
        ) => { shopId?: string; environment?: string; wouldDenyCode?: string };
      }).validateDeclaredShopAndEnv.bind(fx.server);

      const nonUuidWarn = checkFn('default-project', undefined, 'sapo:echoed-unbound.mysapo.net', undefined, 'warn');
      assert.deepEqual(nonUuidWarn, { wouldDenyCode: 'SHOP_IDENTITY_MISMATCH' });

      const c1 = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const r1 = await postExchange(fx.port, {
        code: c1,
        clientClass: 'mcp',
        requestedGrant: 'write',
        shopId: 'sapo:echoed-unbound.mysapo.net',
        actor: { clientClass: 'mcp', actorId: 'fifo-1' },
      });
      assert.equal(r1.status, 200, JSON.stringify(r1.body));
      assert.equal(r1.body.shopId, undefined);

      const c2 = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const r2 = await postExchange(fx.port, {
        code: c2,
        clientClass: 'mcp',
        requestedGrant: 'write',
        shopId: 'sapo:echoed-unbound-2.mysapo.net',
        actor: { clientClass: 'mcp', actorId: 'fifo-2' },
      });
      assert.equal(r2.status, 200, JSON.stringify(r2.body));

      const audits = (await readAuditEvents(dataRoot)).filter((e) => e.kind === 'pairing');
      const actorOrder = audits.map((e) => e.actor?.actorId).filter((id) => id === 'fifo-1' || id === 'fifo-2');
      assert.deepEqual(actorOrder, ['fifo-1', 'fifo-2']);
      assert.ok(audits.every((e) => e.outcome === 'would-deny' && e.errorCode === 'SHOP_IDENTITY_MISMATCH'));
    } finally {
      fx.dispose();
    }
  });

  it('mints the project for an opted-in Orca worktree cwd and re-resolves the pairing onto it', async () => {
    const fx = await createPairingHarness();
    try {
      const worktree = path.join(tmpDir, 'orca-worktree');
      fs.mkdirSync(worktree, { recursive: true });
      const capsules = new WorkspaceCapsuleManager({
        filePath: path.join(configDir, 'workspace-capsules.json'),
        affiliationAuthority: { projectRegistry: fx.runtime.projects },
      });
      const bootstrapped: string[] = [];
      fx.server.setWorkspaceBootstrap(async (cwd) => {
        bootstrapped.push(cwd);
        const result = await ensureProjectForWorkspace(
          { registry: fx.runtime.projects, capsules, dataRoot: StorageLocations.getControlPlaneDir() },
          cwd,
        );
        return result ? { projectId: result.projectId, workspaceId: result.workspaceId } : null;
      });

      const code = fx.server.issuePairingCode({ clientClass: 'mcp' }).code;
      const res = await postExchange(fx.port, {
        code,
        clientClass: 'mcp',
        cwd: worktree,
        autoProject: true,
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(bootstrapped, [worktree], 'the bridge asks for the cwd it measured, once');
      const projectId = String(res.body.projectId);
      assert.notEqual(projectId, fx.defaultProjectId, 'the pairing lands on the minted project, not the default');
      const workspaces = fx.runtime.projects.listWorkspaces(projectId);
      assert.equal(workspaces.length, 1);
      const [mintedWorkspace] = workspaces;
      assert.ok(mintedWorkspace);
      assert.equal(path.resolve(String(mintedWorkspace.rootPath)), path.resolve(worktree));
      assert.equal(String(res.body.workspaceId), mintedWorkspace.id);
      assert.ok(capsules.list().some((capsule) => capsule.projectId === projectId), 'a capsule was created for the folder');
    } finally {
      fx.dispose();
    }
  });
});
