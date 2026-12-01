import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OrcaWorkerApi } from 'orca/worker';
import {
  BridgeClient,
  BridgeRpcError,
  discoverBridgeCandidates,
  isBridgeAlive,
  isPidAlive,
  pickLiveBridgeCandidate,
  redactBridgeSecrets,
  validateWebHubUrl,
} from './bridge-client';
import {
  FALLBACK_ERROR_CODES,
  REFUSED_ORCA_BROWSER_ANTIFAN_FIRST,
  REFUSED_PLAYWRIGHT_ANTIFAN_FIRST,
  detectAntiFanFallbackUnlock,
  detectOrcaBrowserCommand,
  evaluateToolBefore,
  isClaudeCodeAgent,
  isWslWorkspacePath,
  planAgentLaunchEnv,
  scopeKeyOf,
} from './browser-default-guard';
import {
  ORCA_TARGET_PATTERN,
  PROJECT_PREFERENCES_FILE,
  WORKSPACE_CAPSULES_FILE,
  clearProjectOrcaTarget,
  getProjectOrcaTarget,
  isValidOrcaTarget,
  isValidProjectId,
  readProjectPreferencesDocument,
  readWorkspaceCapsules,
  resolveAntiFanProjectForWorkspace,
  setProjectOrcaTarget,
  writeJsonAtomic,
} from './orca-target-sync';
import type {
  BridgeTabInfo,
  MatchedAntiFanProject,
  WebHubSettings,
  WebHubStateSnapshot,
  WorkspaceAgentSummary,
} from './protocol';

export {
  BridgeClient,
  BridgeRpcError,
  FALLBACK_ERROR_CODES,
  ORCA_TARGET_PATTERN,
  PROJECT_PREFERENCES_FILE,
  REFUSED_ORCA_BROWSER_ANTIFAN_FIRST,
  REFUSED_PLAYWRIGHT_ANTIFAN_FIRST,
  WORKSPACE_CAPSULES_FILE,
  clearProjectOrcaTarget,
  detectAntiFanFallbackUnlock,
  detectOrcaBrowserCommand,
  discoverBridgeCandidates,
  evaluateToolBefore,
  getProjectOrcaTarget,
  isBridgeAlive,
  isClaudeCodeAgent,
  isPidAlive,
  isValidOrcaTarget,
  isValidProjectId,
  isWslWorkspacePath,
  pickLiveBridgeCandidate,
  planAgentLaunchEnv,
  readProjectPreferencesDocument,
  readWorkspaceCapsules,
  redactBridgeSecrets,
  resolveAntiFanProjectForWorkspace,
  scopeKeyOf,
  setProjectOrcaTarget,
  validateWebHubUrl,
  writeJsonAtomic,
};

const DEFAULT_SETTINGS: WebHubSettings = {
  enforceDefaultBrowser: true,
  autoInjectEnv: true,
  webHubDataRoot: 'E:/Work/.antifan-data',
  webHubAppRoot: 'E:/Work/apps/AntiFan',
};

const RECENT_URLS_KEY = 'recentUrls';
const MAX_RECENT_URLS = 8;
const MAX_UNLOCKED_SESSIONS = 256;
const WORKSPACE_CACHE_TTL_MS = 10_000;
const STATUS_POLL_INTERVAL_MS = 15_000;
const UNSAFE_CMD_METACHAR_RE = /["\r\n&|<>^%]/;

interface CachedWorkspaceEntry {
  id: string;
  kind: 'worktree' | 'folder';
  name: string;
  path: string;
  branch: string | null;
  hostId: string | null;
}

interface UnlockedSessionEntry {
  code: string;
  at: number;
  tool: string;
}

export interface WebHubLaunchSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}

export type SpawnDetachedLauncher = (
  command: string,
  args: readonly string[],
  options: WebHubLaunchSpawnOptions,
) => { pid?: number; unref?: () => void };

function defaultSpawnLauncher(
  command: string,
  args: readonly string[],
  options: WebHubLaunchSpawnOptions,
): ChildProcess {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  child.unref();
  return child;
}

let activeSpawnLauncher: SpawnDetachedLauncher = defaultSpawnLauncher;

export function setLaunchSpawnerForTest(spawner: SpawnDetachedLauncher | null): void {
  activeSpawnLauncher = spawner ?? defaultSpawnLauncher;
}

export type ProjectAppearanceSyncFn = (input: {
  projectId: string;
  orcaTarget: string | null;
}) => Promise<{
  ok: boolean;
  projectId: string;
  orcaTarget?: string;
  appearance?: Record<string, unknown>;
}>;

let activeProjectAppearanceSync: ProjectAppearanceSyncFn | null = null;

export function setProjectAppearanceSyncForTest(syncFn: ProjectAppearanceSyncFn | null): void {
  activeProjectAppearanceSync = syncFn;
}

let activeOrca: OrcaWorkerApi | null = null;
let bridgeClient = new BridgeClient({ dataRoot: DEFAULT_SETTINGS.webHubDataRoot });
let settingsCache: WebHubSettings = { ...DEFAULT_SETTINGS };
let settingsLoaded = false;
let workspaceCache: { byId: Map<string, CachedWorkspaceEntry>; at: number } | null = null;
const unlockedSessions = new Map<string, UnlockedSessionEntry>();
const disposables: Array<{ dispose(): void }> = [];
let statusTimer: ReturnType<typeof setInterval> | null = null;
let lastStatusBadgeKey = '';

function markSessionUnlocked(key: string, entry: UnlockedSessionEntry): void {
  if (unlockedSessions.has(key)) {
    unlockedSessions.delete(key);
  }
  unlockedSessions.set(key, entry);
  while (unlockedSessions.size > MAX_UNLOCKED_SESSIONS) {
    const oldestKey = unlockedSessions.keys().next().value;
    if (oldestKey === undefined) break;
    unlockedSessions.delete(oldestKey);
  }
}

function isSessionUnlocked(key: string): boolean {
  const existing = unlockedSessions.get(key);
  if (!existing) return false;
  unlockedSessions.delete(key);
  unlockedSessions.set(key, existing);
  return true;
}

function clearUnlockedForAgentEvent(event: unknown): void {
  if (!event || typeof event !== 'object') return;
  const rec = event as Record<string, unknown>;
  const state = typeof rec.state === 'string' ? rec.state.trim().toLowerCase() : '';
  if (state !== 'stopped' && state !== 'closed' && state !== 'exited') return;

  const terminalId = typeof rec.terminalId === 'string' ? rec.terminalId.trim() : '';
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
  const workspaceId = typeof rec.workspaceId === 'string' ? rec.workspaceId.trim() : '';

  if (terminalId) unlockedSessions.delete(terminalId);
  if (sessionId) unlockedSessions.delete(sessionId);
  if (!terminalId && workspaceId) unlockedSessions.delete(workspaceId);
}

function clearRuntimeState(): void {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
  while (disposables.length > 0) {
    const item = disposables.pop();
    try {
      item?.dispose();
    } catch {
      // Ignore disposal errors during worker shutdown.
    }
  }
  bridgeClient.dispose();
  bridgeClient = new BridgeClient({ dataRoot: DEFAULT_SETTINGS.webHubDataRoot });
  settingsCache = { ...DEFAULT_SETTINGS };
  settingsLoaded = false;
  workspaceCache = null;
  unlockedSessions.clear();
  lastStatusBadgeKey = '';
  activeOrca = null;
}

function normalizeSettings(raw: Record<string, unknown> | null | undefined): WebHubSettings {
  const enforceDefaultBrowser =
    typeof raw?.enforceDefaultBrowser === 'boolean'
      ? raw.enforceDefaultBrowser
      : DEFAULT_SETTINGS.enforceDefaultBrowser;
  const autoInjectEnv =
    typeof raw?.autoInjectEnv === 'boolean' ? raw.autoInjectEnv : DEFAULT_SETTINGS.autoInjectEnv;
  const webHubDataRoot =
    typeof raw?.webHubDataRoot === 'string' && raw.webHubDataRoot.trim()
      ? raw.webHubDataRoot.trim()
      : DEFAULT_SETTINGS.webHubDataRoot;
  const webHubAppRoot =
    typeof raw?.webHubAppRoot === 'string' && raw.webHubAppRoot.trim()
      ? raw.webHubAppRoot.trim()
      : DEFAULT_SETTINGS.webHubAppRoot;

  return {
    enforceDefaultBrowser,
    autoInjectEnv,
    webHubDataRoot,
    webHubAppRoot,
  };
}

async function refreshSettings(orca: OrcaWorkerApi): Promise<WebHubSettings> {
  try {
    const raw = await orca.settings.get();
    settingsCache = normalizeSettings(raw as Record<string, unknown>);
  } catch {
    // Keep last known defaults when settings capability is absent in minimal mocks.
  }
  settingsLoaded = true;
  bridgeClient.setDataRoot(settingsCache.webHubDataRoot);
  return settingsCache;
}

async function ensureSettings(orca: OrcaWorkerApi): Promise<WebHubSettings> {
  if (settingsLoaded) return settingsCache;
  return refreshSettings(orca);
}

function isLocalWorkspaceRecord(entry: CachedWorkspaceEntry): boolean {
  if (entry.hostId !== null && entry.hostId !== 'local') return false;
  if (isWslWorkspacePath(entry.path)) return false;
  return true;
}

async function lookupWorkspaceEntry(
  orca: OrcaWorkerApi,
  workspaceId: string | null | undefined,
): Promise<CachedWorkspaceEntry | null> {
  const id = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!id) return null;

  const now = Date.now();
  if (workspaceCache && now - workspaceCache.at <= WORKSPACE_CACHE_TTL_MS) {
    const cached = workspaceCache.byId.get(id);
    if (cached) return cached;
  }

  if (!orca.host.has('workspace.list')) return null;
  try {
    const result = await orca.host.call('workspace.list');
    const byId = new Map<string, CachedWorkspaceEntry>();
    for (const item of result.workspaces ?? []) {
      byId.set(item.id, {
        id: item.id,
        kind: item.kind,
        name: item.name,
        path: item.path,
        branch: item.branch,
        hostId: item.hostId,
      });
    }
    workspaceCache = { byId, at: Date.now() };
    return byId.get(id) ?? null;
  } catch {
    return null;
  }
}

async function readFocusedWorkspaceDetails(orca: OrcaWorkerApi): Promise<{
  workspaceId: string | null;
  displayName: string | null;
  branch: string | null;
  path: string | null;
}> {
  if (!orca.host.has('workspace.readContext')) {
    return { workspaceId: null, displayName: null, branch: null, path: null };
  }
  try {
    const ctx = await orca.host.call('workspace.readContext');
    if (!ctx) {
      return { workspaceId: null, displayName: null, branch: null, path: null };
    }
    const workspaceId = typeof ctx.workspaceId === 'string' && ctx.workspaceId ? ctx.workspaceId : null;
    const entry = await lookupWorkspaceEntry(orca, workspaceId);
    return {
      workspaceId,
      displayName: ctx.displayName ?? entry?.name ?? null,
      branch: ctx.branch ?? entry?.branch ?? null,
      path: entry && isLocalWorkspaceRecord(entry) ? entry.path : null,
    };
  } catch {
    return { workspaceId: null, displayName: null, branch: null, path: null };
  }
}

async function readRecentUrls(orca: OrcaWorkerApi): Promise<string[]> {
  try {
    const stored = await orca.storage.get(RECENT_URLS_KEY);
    if (!Array.isArray(stored)) return [];
    return stored
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .slice(0, MAX_RECENT_URLS);
  } catch {
    return [];
  }
}

async function recordRecentUrl(orca: OrcaWorkerApi, url: string): Promise<string[]> {
  const existing = await readRecentUrls(orca);
  const next = [url, ...existing.filter((item) => item !== url)].slice(0, MAX_RECENT_URLS);
  try {
    await orca.storage.set(RECENT_URLS_KEY, next);
  } catch {
    // Ignore storage errors if capability was revoked.
  }
  return next;
}

async function readWorkspaceAgents(
  orca: OrcaWorkerApi,
  workspaceId: string | null,
): Promise<WorkspaceAgentSummary[]> {
  if (!orca.host.has('agents.list')) return [];
  try {
    const res = await orca.host.call(
      'agents.list',
      workspaceId ? { workspaceId } : undefined,
    );
    return (res.agents ?? []).map((item) => ({
      terminalId: item.terminalId ?? null,
      title: item.title ?? null,
      agent: item.agent ?? null,
      state: item.state,
      stateStartedAt: item.stateStartedAt,
      sessionId: item.sessionId ?? null,
    }));
  } catch {
    return [];
  }
}

function buildMatchedProject(
  dataRoot: string,
  workspacePath: string | null,
): MatchedAntiFanProject | null {
  if (!workspacePath) return null;
  const match = resolveAntiFanProjectForWorkspace(dataRoot, workspacePath);
  if (!match) return null;
  return {
    ...match,
    currentOrcaTarget: getProjectOrcaTarget(dataRoot, match.projectId),
  };
}

async function buildStateSnapshot(
  orca: OrcaWorkerApi,
  options?: { refreshTabs?: boolean },
): Promise<WebHubStateSnapshot> {
  const settings = await ensureSettings(orca);
  const workspace = await readFocusedWorkspaceDetails(orca);
  bridgeClient.setCwd(workspace.path);

  const summary = bridgeClient.readOfflineSummary();
  let bridge = summary;
  let tabs: BridgeTabInfo[] = [];
  let tabsError: string | null = null;

  if (summary.alive && options?.refreshTabs !== false) {
    try {
      const [liveStatus, tabSnapshot] = await Promise.all([
        bridgeClient.getLiveStatus().catch(() => summary),
        bridgeClient.listTabs(),
      ]);
      tabs = tabSnapshot.tabs;
      bridge = {
        ...liveStatus,
        alive: true,
        activeTabId: tabSnapshot.activeTabId ?? liveStatus.activeTabId,
        tabCount: tabs.length > 0 ? tabs.length : liveStatus.tabCount,
      };
    } catch (err) {
      tabsError = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
      bridge = {
        ...summary,
        error: tabsError,
      };
    }
  }

  const [recentUrls, agents] = await Promise.all([
    readRecentUrls(orca),
    readWorkspaceAgents(orca, workspace.workspaceId),
  ]);

  const matchedProject = buildMatchedProject(settings.webHubDataRoot, workspace.path);

  return {
    updatedAt: Date.now(),
    workspace,
    settings,
    bridge,
    tabs,
    tabsError,
    recentUrls,
    matchedProject,
    agents,
    unlockedSessionsCount: unlockedSessions.size,
  };
}

async function updateStatusBar(orca: OrcaWorkerApi): Promise<void> {
  if (!orca.host.has('statusBar.update')) return;
  const settings = await ensureSettings(orca);
  const live = pickLiveBridgeCandidate(settings.webHubDataRoot);
  const ws = await readFocusedWorkspaceDetails(orca);
  const matched = buildMatchedProject(settings.webHubDataRoot, ws.path);

  const tone: 'neutral' | 'success' | 'warning' = !live
    ? 'neutral'
    : live.health === 'degraded'
      ? 'warning'
      : 'success';
  const text = !live
    ? 'Web Hub: Tắt'
    : `Web Hub :${live.port}`;
  const tooltipParts = [
    live
      ? `AntiFan Web Hub đang chạy (${live.host}:${live.port}, ${live.isDev ? 'dev' : 'prod'})`
      : 'AntiFan Web Hub chưa chạy — bấm để mở bảng điều khiển hoặc khởi chạy',
    `Mặc định: ${settings.enforceDefaultBrowser ? 'Bật' : 'Tắt'}`,
    matched?.currentOrcaTarget ? `Picker → ${matched.currentOrcaTarget}` : 'Picker chưa gắn đích Orca',
  ];
  const tooltip = tooltipParts.join(' | ');
  const key = `${text}|${tone}|${tooltip}`;
  if (key === lastStatusBadgeKey) return;
  lastStatusBadgeKey = key;

  try {
    await orca.host.call('statusBar.update', {
      id: 'webhub-status',
      icon: 'globe',
      text,
      tone,
      tooltip,
    });
  } catch {
    // Ignore statusBar errors when running in non-desktop test hosts.
  }
}

function broadcastState(orca: OrcaWorkerApi, state: WebHubStateSnapshot): void {
  try {
    orca.panels.post('webhub.state', state);
  } catch {
    // Ignore if no panel or test host has no broadcast support.
  }
}

function safeNotify(orca: OrcaWorkerApi, title: string, body?: string): void {
  if (!orca.host.has('notifications.show')) return;
  void orca.host.call('notifications.show', body ? { title, body } : { title }).catch(() => {});
}

export function resolveWebHubLaunchCommand(
  appRoot: string,
  dataRoot: string,
):
  | {
      command: string;
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
      spawnOptions?: { windowsVerbatimArguments?: boolean };
    }
  | { error: string } {
  const resolvedAppRoot = path.resolve(appRoot);
  const electronExe = path.join(resolvedAppRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ANTIFAN_NO_TERMINAL: '1',
    ANTIFAN_DATA_ROOT: dataRoot,
  };

  if (fs.existsSync(electronExe)) {
    return {
      command: electronExe,
      args: [resolvedAppRoot, '--allow-eval', '--no-terminal'],
      cwd: resolvedAppRoot,
      env,
    };
  }

  const cmdWrapper = path.join(resolvedAppRoot, 'scripts', 'antifan-webhub.cmd');
  if (fs.existsSync(cmdWrapper)) {
    if (UNSAFE_CMD_METACHAR_RE.test(resolvedAppRoot) || UNSAFE_CMD_METACHAR_RE.test(cmdWrapper)) {
      return {
        error: `Đường dẫn Web Hub chứa ký tự shell không an toàn khi gọi cmd.exe: '${resolvedAppRoot}'.`,
      };
    }
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `""${cmdWrapper}""`],
      cwd: resolvedAppRoot,
      env: { ...env, ANTIFAN_APP_ROOT: resolvedAppRoot },
      spawnOptions: { windowsVerbatimArguments: true },
    };
  }

  const vbsWrapper = path.join(resolvedAppRoot, 'run-antifan-webhub.vbs');
  if (fs.existsSync(vbsWrapper)) {
    return {
      command: 'wscript.exe',
      args: ['//nologo', vbsWrapper],
      cwd: resolvedAppRoot,
      env,
    };
  }

  return {
    error: `Không tìm thấy Electron tại '${electronExe}' hoặc launcher Web Hub trong '${resolvedAppRoot}'.`,
  };
}

async function launchWebHub(
  orca: OrcaWorkerApi,
  force = false,
): Promise<{ ok: boolean; alreadyRunning?: boolean; launched?: boolean; pid?: number | null; message: string }> {
  const settings = await ensureSettings(orca);
  const live = pickLiveBridgeCandidate(settings.webHubDataRoot);
  if (live && !force) {
    return {
      ok: true,
      alreadyRunning: true,
      launched: false,
      pid: live.pid,
      message: `AntiFan Web Hub đang chạy tại ${live.host}:${live.port}.`,
    };
  }

  const spec = resolveWebHubLaunchCommand(settings.webHubAppRoot, settings.webHubDataRoot);
  if ('error' in spec) {
    return {
      ok: false,
      launched: false,
      pid: null,
      message: spec.error,
    };
  }

  try {
    const child = activeSpawnLauncher(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      ...(spec.spawnOptions?.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.unref?.();
    return {
      ok: true,
      alreadyRunning: false,
      launched: true,
      pid: typeof child.pid === 'number' ? child.pid : null,
      message: 'Đã khởi chạy AntiFan Web Hub ở chế độ --allow-eval --no-terminal.',
    };
  } catch (err) {
    return {
      ok: false,
      launched: false,
      pid: null,
      message: `Không thể khởi chạy AntiFan Web Hub: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function resolveAgentOrcaTarget(agent: {
  terminalId?: string | null;
  sessionId?: string | null;
}): string {
  const sessionId = typeof agent.sessionId === 'string' ? agent.sessionId.trim() : '';
  if (sessionId.startsWith('orca_session_id:')) return sessionId;
  const terminalId = typeof agent.terminalId === 'string' ? agent.terminalId.trim() : '';
  if (terminalId) return terminalId;
  if (sessionId) return sessionId;
  return '';
}

function isUnsupportedAppearanceRpcError(err: unknown): boolean {
  const code = err instanceof BridgeRpcError ? err.code : '';
  if (code === 'CAPABILITY_NOT_FOUND' || code === 'UNKNOWN_METHOD') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /\b(?:CAPABILITY_NOT_FOUND|UNKNOWN_METHOD)\b/i.test(msg) ||
    /unknown\s+(?:bridge\s+)?method/i.test(msg) ||
    /Attachment-authenticated connections may only invoke/i.test(msg)
  );
}

function isBridgeOfflineRpcError(err: unknown): boolean {
  const code = err instanceof BridgeRpcError ? err.code : '';
  if (code === 'MCP_BRIDGE_OFFLINE' || code === 'BRIDGE_UNREACHABLE' || code === 'PAIRING_UNAVAILABLE') {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:MCP_BRIDGE_OFFLINE|BRIDGE_UNREACHABLE|PAIRING_UNAVAILABLE)\b/i.test(msg);
}

type SyncTargetResult =
  | {
      ok: true;
      projectId: string;
      target: string | null;
      syncMode: 'bridge' | 'file-offline' | 'file-fallback';
      message: string;
    }
  | {
      ok: false;
      projectId: string;
      error: string;
      message: string;
    };

function formatTargetSyncSuccess(
  target: string | null,
  syncMode: 'bridge' | 'file-offline' | 'file-fallback',
  projectLabel?: string,
): string {
  const projectSuffix = projectLabel ? ` cho project '${projectLabel}'` : '';
  const modeNote =
    syncMode === 'bridge'
      ? 'Đã đồng bộ qua Bridge'
      : syncMode === 'file-fallback'
        ? 'Đã lưu file preferences — Bridge chưa hỗ trợ RPC đồng bộ trực tiếp'
        : 'Đã lưu file preferences (Bridge offline)';
  if (target === null) {
    return `Đã gỡ cấu hình đích Element Picker${projectSuffix} (${modeNote}).`;
  }
  return `Đã gắn đích Element Picker '${target}'${projectSuffix} (${modeNote}).`;
}

async function syncProjectOrcaTarget(
  dataRoot: string,
  projectId: string,
  target: string | null,
  projectLabel?: string,
): Promise<SyncTargetResult> {
  if (!isValidProjectId(projectId)) {
    const errMsg = `projectId không hợp lệ: '${String(projectId)}'`;
    return { ok: false, projectId, error: errMsg, message: errMsg };
  }

  let normalizedTarget: string | null = null;
  if (target !== null) {
    if (!isValidOrcaTarget(target)) {
      const errMsg = `Đích Orca '${String(target)}' không khớp ${ORCA_TARGET_PATTERN.source}`;
      return { ok: false, projectId, error: errMsg, message: errMsg };
    }
    normalizedTarget = target.trim();
  }

  bridgeClient.setDataRoot(dataRoot);
  const bridgeOnline = activeProjectAppearanceSync !== null || bridgeClient.isAlive();

  if (bridgeOnline) {
    try {
      const syncResp = activeProjectAppearanceSync
        ? await activeProjectAppearanceSync({ projectId, orcaTarget: normalizedTarget })
        : await bridgeClient.setProjectAppearance({ projectId, orcaTarget: normalizedTarget });
      if (syncResp.ok) {
        const resolvedTarget =
          normalizedTarget === null
            ? null
            : typeof syncResp.orcaTarget === 'string' && syncResp.orcaTarget.trim()
              ? syncResp.orcaTarget.trim()
              : normalizedTarget;
        return {
          ok: true,
          projectId,
          target: resolvedTarget,
          syncMode: 'bridge',
          message: formatTargetSyncSuccess(resolvedTarget, 'bridge', projectLabel),
        };
      }
      const errMsg = 'Bridge từ chối cập nhật orcaTarget.';
      return { ok: false, projectId, error: errMsg, message: errMsg };
    } catch (err) {
      if (isUnsupportedAppearanceRpcError(err)) {
        const fileRes =
          normalizedTarget === null
            ? clearProjectOrcaTarget(dataRoot, projectId)
            : setProjectOrcaTarget(dataRoot, projectId, normalizedTarget);
        if (!fileRes.ok) {
          return { ok: false, projectId, error: fileRes.error, message: fileRes.error };
        }
        const resolved = fileRes.orcaTarget ?? normalizedTarget;
        return {
          ok: true,
          projectId,
          target: resolved,
          syncMode: 'file-fallback',
          message: formatTargetSyncSuccess(resolved, 'file-fallback', projectLabel),
        };
      }
      if (!isBridgeOfflineRpcError(err)) {
        const errMsg = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        return { ok: false, projectId, error: errMsg, message: errMsg };
      }
    }
  }

  const fileRes =
    normalizedTarget === null
      ? clearProjectOrcaTarget(dataRoot, projectId)
      : setProjectOrcaTarget(dataRoot, projectId, normalizedTarget);
  if (!fileRes.ok) {
    return { ok: false, projectId, error: fileRes.error, message: fileRes.error };
  }
  const resolved = fileRes.orcaTarget ?? normalizedTarget;
  return {
    ok: true,
    projectId,
    target: resolved,
    syncMode: 'file-offline',
    message: formatTargetSyncSuccess(resolved, 'file-offline', projectLabel),
  };
}

async function bindActiveWorkspaceAgent(orca: OrcaWorkerApi): Promise<{
  ok: boolean;
  projectId?: string;
  target?: string;
  syncMode?: 'bridge' | 'file-offline' | 'file-fallback';
  message: string;
}> {
  const settings = await ensureSettings(orca);
  const ws = await readFocusedWorkspaceDetails(orca);
  if (!ws.path) {
    return {
      ok: false,
      message: 'Chưa có workspace local đang focus để đối chiếu project AntiFan.',
    };
  }
  const match = resolveAntiFanProjectForWorkspace(settings.webHubDataRoot, ws.path);
  if (!match) {
    return {
      ok: false,
      message: `Không tìm thấy capsule AntiFan khớp với workspace '${ws.path}'.`,
    };
  }

  const agents = await readWorkspaceAgents(orca, ws.workspaceId);
  const preferredAgent =
    agents.find((a) => a.state === 'working' && resolveAgentOrcaTarget(a).length > 0) ??
    agents.find((a) => resolveAgentOrcaTarget(a).length > 0);

  const candidateTarget = preferredAgent ? resolveAgentOrcaTarget(preferredAgent) : '';
  if (!candidateTarget || !isValidOrcaTarget(candidateTarget)) {
    return {
      ok: false,
      projectId: match.projectId,
      message: 'Chưa có agent/terminal hợp lệ trong workspace hiện tại để gắn làm đích Element Picker.',
    };
  }

  const updated = await syncProjectOrcaTarget(
    settings.webHubDataRoot,
    match.projectId,
    candidateTarget,
    match.capsuleName,
  );
  if (!updated.ok) {
    return {
      ok: false,
      projectId: match.projectId,
      message: updated.error,
    };
  }

  return {
    ok: true,
    projectId: match.projectId,
    target: updated.target ?? candidateTarget,
    syncMode: updated.syncMode,
    message: updated.message,
  };
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  clearRuntimeState();
  activeOrca = orca;

  await refreshSettings(orca);
  void updateStatusBar(orca);

  disposables.push(
    orca.settings.onDidChange(() => {
      void refreshSettings(orca).then(async () => {
        await updateStatusBar(orca);
        const snapshot = await buildStateSnapshot(orca, { refreshTabs: false });
        broadcastState(orca, snapshot);
      });
    }),
  );

  disposables.push(
    orca.events.on('workspace.changed', () => {
      workspaceCache = null;
      void updateStatusBar(orca);
      void buildStateSnapshot(orca, { refreshTabs: false }).then((snapshot) => {
        broadcastState(orca, snapshot);
      });
    }),
  );

  disposables.push(
    orca.events.on('agent.status.changed', (event) => {
      clearUnlockedForAgentEvent(event);
      void buildStateSnapshot(orca, { refreshTabs: false }).then((snapshot) => {
        broadcastState(orca, snapshot);
      });
    }),
  );

  disposables.push(
    orca.hooks.on('agent.launch.before', async (event, next) => {
      try {
        const settings = await ensureSettings(orca);
        if (!settings.autoInjectEnv) return undefined;

        const hasWorkspaceList = orca.host.has('workspace.list');
        if (hasWorkspaceList) {
          if (!event.workspaceId) return undefined;
          const wsEntry = await lookupWorkspaceEntry(orca, event.workspaceId);
          if (!wsEntry || !isLocalWorkspaceRecord(wsEntry)) return undefined;
          const nextEnv = planAgentLaunchEnv(event, {
            autoInjectEnv: settings.autoInjectEnv,
            webHubDataRoot: settings.webHubDataRoot,
            workspacePath: wsEntry.path,
            isLocalWorkspace: true,
          });
          if (!nextEnv) return undefined;
          return next({ ...event, env: nextEnv });
        }

        const nextEnv = planAgentLaunchEnv(event, {
          autoInjectEnv: settings.autoInjectEnv,
          webHubDataRoot: settings.webHubDataRoot,
          workspacePath: null,
          isLocalWorkspace: true,
        });
        return nextEnv ? next({ ...event, env: nextEnv }) : undefined;
      } catch (err) {
        orca.log(`agent.launch.before pass-through error: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    }),
  );

  disposables.push(
    orca.hooks.on('agent.tool.before', (event) => {
      try {
        if (!isClaudeCodeAgent(event.agent)) return undefined;
        if (!settingsCache.enforceDefaultBrowser) return undefined;
        const key = scopeKeyOf(event);
        if (isSessionUnlocked(key)) return undefined;

        const alive = isBridgeAlive(settingsCache.webHubDataRoot);
        const decision = evaluateToolBefore(event, {
          enforceDefaultBrowser: settingsCache.enforceDefaultBrowser,
          bridgeAlive: alive,
          isSessionUnlocked: false,
        });
        if (decision?.deny) {
          orca.log(`Blocked tool '${event.tool}' (${key}): ${decision.deny}`);
          safeNotify(
            orca,
            'AntiFan Web Hub đang là trình duyệt mặc định',
            `Đã chặn '${event.tool}' — vui lòng dùng AntiFan MCP.`,
          );
          return decision;
        }
        return undefined;
      } catch (err) {
        orca.log(`agent.tool.before pass-through error: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    }),
  );

  disposables.push(
    orca.hooks.on('agent.tool.after', (event) => {
      try {
        const code = detectAntiFanFallbackUnlock(event);
        if (!code) return;
        const key = scopeKeyOf(event);
        markSessionUnlocked(key, { code, at: Date.now(), tool: event.tool });
        orca.log(`Unlocked fallback for session '${key}' after '${event.tool}' returned ${code}`);
        void buildStateSnapshot(orca, { refreshTabs: false }).then((snapshot) => {
          broadcastState(orca, snapshot);
        });
      } catch (err) {
        orca.log(`agent.tool.after error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
  );

  disposables.push(
    orca.commands.register('antifan-hub.openPanel', async () => {
      const snapshot = await buildStateSnapshot(orca, { refreshTabs: true });
      await updateStatusBar(orca);
      broadcastState(orca, snapshot);
      const statusText = snapshot.bridge.alive
        ? `Bridge Online (${snapshot.bridge.host}:${snapshot.bridge.port}, ${snapshot.bridge.tabCount} tab)`
        : 'Bridge Offline (chạy lệnh "Khởi chạy Web Hub (--no-terminal)" hoặc mở trong bảng điều khiển AntiFan Web Hub)';
      return `AntiFan Web Hub — ${statusText}. Mở tab "AntiFan Web Hub" ở thanh bên phải Orca để điều khiển chi tiết.`;
    }),
  );

  disposables.push(
    orca.commands.register('antifan-hub.launch', async () => {
      const res = await launchWebHub(orca);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      safeNotify(orca, 'AntiFan Web Hub', res.message);
      return res.message;
    }),
  );

  disposables.push(
    orca.commands.register('antifan-hub.togglePicker', async () => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.toggleInspect();
        const msg = res.inspecting
          ? 'Đã BẬT Element Picker trên AntiFan Web Hub.'
          : 'Đã TẮT Element Picker trên AntiFan Web Hub.';
        safeNotify(orca, 'Element Picker', msg);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        state.bridge.inspecting = res.inspecting;
        broadcastState(orca, state);
        return msg;
      } catch (err) {
        const msg = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        safeNotify(orca, 'Element Picker', msg);
        return `Không thể bật/tắt Element Picker: ${msg}`;
      }
    }),
  );

  disposables.push(
    orca.commands.register('antifan-hub.bindActiveAgent', async () => {
      const res = await bindActiveWorkspaceAgent(orca);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      safeNotify(orca, 'Element Picker Target', res.message);
      return res.message;
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.getState', async (input) => {
      const refreshTabs = input?.refreshTabs !== false;
      const state = await buildStateSnapshot(orca, { refreshTabs });
      await updateStatusBar(orca);
      return state;
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.openUrl', async (input) => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.openUrl(input?.url ?? '', { activate: input?.activate ?? true });
        await recordRecentUrl(orca, res.url);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        await updateStatusBar(orca);
        broadcastState(orca, state);
        return { ok: true, url: res.url, tabId: res.tabId, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, error, state };
      }
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.launch', async (input) => {
      const res = await launchWebHub(orca, Boolean(input?.force));
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      return { ...res, state };
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.switchTab', async (input) => {
      const tabId = typeof input?.tabId === 'string' ? input.tabId.trim() : '';
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.switchTab(tabId);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        await updateStatusBar(orca);
        broadcastState(orca, state);
        return { ok: res.ok, tabId: res.tabId, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, tabId, error, state };
      }
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.reloadTab', async (input) => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.reloadTab(input?.tabId);
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        broadcastState(orca, state);
        return { ok: res.ok, tabId: res.tabId, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, tabId: input?.tabId ?? null, error, state };
      }
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.togglePicker', async () => {
      try {
        const settings = await ensureSettings(orca);
        bridgeClient.setDataRoot(settings.webHubDataRoot);
        const res = await bridgeClient.toggleInspect();
        const state = await buildStateSnapshot(orca, { refreshTabs: true });
        state.bridge.inspecting = res.inspecting;
        broadcastState(orca, state);
        return { ok: true, inspecting: res.inspecting, state };
      } catch (err) {
        const error = redactBridgeSecrets(err instanceof Error ? err.message : String(err));
        const state = await buildStateSnapshot(orca, { refreshTabs: false });
        return { ok: false, error, state };
      }
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.bindOrcaTarget', async (input) => {
      const settings = await ensureSettings(orca);
      const projectId = typeof input?.projectId === 'string' ? input.projectId.trim() : '';
      const target = typeof input?.target === 'string' ? input.target.trim() : '';
      const updated = await syncProjectOrcaTarget(settings.webHubDataRoot, projectId, target);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      if (!updated.ok) {
        return { ok: false, projectId, error: updated.error, message: updated.message, state };
      }
      return {
        ok: true,
        projectId,
        target: updated.target ?? target,
        syncMode: updated.syncMode,
        message: updated.message,
        state,
      };
    }),
  );

  disposables.push(
    orca.panels.handle('webhub.clearOrcaTarget', async (input) => {
      const settings = await ensureSettings(orca);
      const projectId = typeof input?.projectId === 'string' ? input.projectId.trim() : '';
      const cleared = await syncProjectOrcaTarget(settings.webHubDataRoot, projectId, null);
      await updateStatusBar(orca);
      const state = await buildStateSnapshot(orca, { refreshTabs: false });
      broadcastState(orca, state);
      if (!cleared.ok) {
        return { ok: false, projectId, error: cleared.error, message: cleared.message, state };
      }
      return {
        ok: true,
        projectId,
        syncMode: cleared.syncMode,
        message: cleared.message,
        state,
      };
    }),
  );

  statusTimer = setInterval(() => {
    if (!activeOrca) return;
    void updateStatusBar(activeOrca);
  }, STATUS_POLL_INTERVAL_MS);
  statusTimer.unref?.();
}

export function deactivate(): void {
  clearRuntimeState();
}
