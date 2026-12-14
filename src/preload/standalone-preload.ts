import { contextBridge, ipcRenderer, clipboard } from 'electron';
import {
  AUTOMATION_CHANNELS,
  BRIDGE_CHANNELS,
  CAPSULE_CRUD_CHANNELS,
  FOLDER_GROUP_CHANNELS,
  GIT_WORKTREE_CHANNELS,
  LEADER_NEEDS_YOU_CHANNELS,
  NOTIFICATION_CHANNELS,
  PROJECT_WINDOW_CHANNELS,
  TERMINAL_CHANNELS,
} from '../shared/contracts';
import type {
  AutomationCreateIpcRequest,
  AutomationRunsIpcQuery,
  AutomationUpdateIpcRequest,
  BridgeHealthReport,
  CapsuleBrief,
  CapsuleBriefResult,
  DesktopNotificationConfig,
  LeaderNeedsYouAnswerRequest,
  LeaderNeedsYouItem,
  NotificationFocusTargetPayload,
  ProjectAppearanceRequest,
  ProjectAppearanceResult,
  ProjectOpenListResult,
  ProjectOpenPickerAnswerPayload,
  ProjectOpenPickerPush,
  ProjectOpenResult,
  ProjectWebEvent,
  ProjectWebRequest,
  ProjectWebState,
  WebHubRequest,
  WebHubState,
  ProjectRemoveRequest,
  ProjectRenameResult,
  ProjectRemoveResult,
  RunCardState,
  RunControlOp,
  RunControlResult,
  TerminalDataPayload,
  TerminalNewInFolderResult,
  SpaceOpenResult,
  SpaceInitResult,
  SpaceSplitsInfo,
  TerminalTabPrefs,
  ReadFilePreviewResult,
  OpenTerminalDocumentResult,
  TerminalLeaderSetResult,
} from '../shared/contracts';
import type { FolderGroup, ScannedProjectCandidate } from '../main/project/folder-groups';
import type { GitWorktreeInfo } from '../main/project/git-worktree-service';

/**
 * Read the host OS release string (`major.minor.build`) for xterm `windowsPty`.
 * Prefers `process.getSystemVersion()` (available even under Chromium sandbox),
 * falling back to `node:os` when `sandbox: false` allows it.
 */
function readHostOsRelease(): string {
  try {
    if (typeof process.getSystemVersion === 'function') {
      const version = process.getSystemVersion();
      if (typeof version === 'string' && /\d+\.\d+\.\d+/.test(version)) return version;
    }
  } catch {}
  try {
    return (require('node:os') as typeof import('node:os')).release();
  } catch {
    return '';
  }
}

const api = {
  copyToClipboard: (text: string) => clipboard.writeText(text),
  readFromClipboard: () => clipboard.readText(),
  pasteImageFromClipboard: () => ipcRenderer.invoke('antifan:terminal:paste-image'),
  openWorkspace: (sessionId?: string) => ipcRenderer.invoke('antifan:standalone:open-workspace', { sessionId }),
  // The one explicit user intention to open a project. With no id, Main presents its own
  // project-opening surface; the renderer never guesses a project from a title, a path or
  // whatever tab happens to be focused. `pickFolder: true` asks Main to go straight to the
  // native folder chooser instead of the stored-inventory picker.
  openProject: (projectId?: string, options?: { pickFolder?: boolean }): Promise<ProjectOpenResult> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_OPEN, { projectId, pickFolder: options?.pickFolder === true }),
  // The picker's own three calls: the inventory Main offers, the push that asks this
  // surface to host the modal, and the one answer that settles the request. The renderer
  // echoes the requestId Main gave it back verbatim — it is the only proof the answer
  // belongs to this request.
  listProjects: (): Promise<ProjectOpenListResult> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_LIST),
  onProjectOpenPicker: (cb: (payload: ProjectOpenPickerPush) => void) => {
    const handler = (_e: unknown, payload: ProjectOpenPickerPush) => cb(payload);
    ipcRenderer.on(PROJECT_WINDOW_CHANNELS.PROJECT_OPEN_PICKER, handler);
    return () => ipcRenderer.removeListener(PROJECT_WINDOW_CHANNELS.PROJECT_OPEN_PICKER, handler);
  },
  // Main's no-payload notice that the stored project list moved: re-read `listProjects`.
  onProjectInventoryChanged: (cb: () => void) => {
    const handler = (): void => cb();
    ipcRenderer.on(PROJECT_WINDOW_CHANNELS.PROJECT_INVENTORY_CHANGED, handler);
    return () => ipcRenderer.removeListener(PROJECT_WINDOW_CHANNELS.PROJECT_INVENTORY_CHANGED, handler);
  },
  connectors: (request: unknown): Promise<unknown> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.CONNECTORS, request),
  // The one window that manages every project's Web Hub. Both the toolbar button and a Web tab
  // click go here; the hub borrows the selected project's pages, so nothing reloads.
  webHub: (request: WebHubRequest): Promise<WebHubState> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.WEBHUB, request),
  onWebHubEvent: (cb: (state: WebHubState) => void) => {
    const handler = (_e: unknown, state: WebHubState): void => cb(state);
    ipcRenderer.on(PROJECT_WINDOW_CHANNELS.WEBHUB_EVENT, handler);
    return () => ipcRenderer.removeListener(PROJECT_WINDOW_CHANNELS.WEBHUB_EVENT, handler);
  },
  // The manager's pinned Web tab, still used for docking a project's Web Hub into this window.
  projectWeb: (request: ProjectWebRequest): Promise<ProjectWebState> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_WEB, request),
  onProjectWebEvent: (cb: (event: ProjectWebEvent) => void) => {
    const handler = (_e: unknown, event: ProjectWebEvent): void => cb(event);
    ipcRenderer.on(PROJECT_WINDOW_CHANNELS.PROJECT_WEB_EVENT, handler);
    return () => ipcRenderer.removeListener(PROJECT_WINDOW_CHANNELS.PROJECT_WEB_EVENT, handler);
  },
  answerProjectOpenPicker: (payload: ProjectOpenPickerAnswerPayload) =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_OPEN_PICKER_ANSWER, payload),
  // Rename/remove asks the picker modal drives on a row. `confirmed` rides the remove
  // request — the modal's inline confirmation is the answer, and
  // `answerProjectRemove` exists only for the test/probe seam that answers explicitly.
  renameProject: (request: { projectId: string; name: string }): Promise<ProjectRenameResult> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_RENAME, request),
  setProjectAppearance: (request: ProjectAppearanceRequest): Promise<ProjectAppearanceResult> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_SET_APPEARANCE, request),
  removeProject: (request: ProjectRemoveRequest): Promise<ProjectRemoveResult> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_REMOVE, request),
  answerProjectRemove: (payload: { projectId: string; confirmed: boolean }): Promise<ProjectRemoveResult> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_REMOVE_ANSWER, payload),
  getInitialState: () => ipcRenderer.invoke('antifan:sidebar:get-initial-state'),
  startTerminal: (cwd?: string) => ipcRenderer.invoke('antifan:terminal:start', cwd),
  sendTerminalInput: (input: string) => ipcRenderer.invoke('antifan:terminal:input', input),
  sendTerminalInputTo: (id: string, input: string) => ipcRenderer.send('antifan:terminal:input-session', { id, input }),
  restartTerminal: (cwd?: string) => ipcRenderer.invoke('antifan:terminal:restart', cwd),
  killTerminal: () => ipcRenderer.invoke('antifan:terminal:kill'),
  resizeTerminal: (cols: number, rows: number) => ipcRenderer.invoke('antifan:terminal:resize', { cols, rows }),
  resizeTerminalTo: (id: string, cols: number, rows: number) => ipcRenderer.invoke('antifan:terminal:resize-session', { id, cols, rows }),
  newTerminal: (cwd?: string) => ipcRenderer.invoke('antifan:terminal:new-session', cwd),
  // Mint a terminal bound to one real folder and nothing else: no capsule switch, no cwd
  // re-point, no other window touched. `folder` skips the chooser — the manager's per-group
  // mint and its header button differ only in who picked the directory.
  newTerminalInFolder: (folder?: string): Promise<TerminalNewInFolderResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.NEW_IN_FOLDER, folder ? { folder } : {}),
  // The picker's folder choice without the picker: Main resolves the directory to the
  // project that owns it or creates one, exactly as its folder chooser would.
  openProjectFromFolder: (folder: string): Promise<ProjectOpenResult> =>
    ipcRenderer.invoke(PROJECT_WINDOW_CHANNELS.PROJECT_OPEN, { folder }),
  // Open a folder's declared Space. The first call may answer NEEDS_CONFIRM with the exact
  // commands; the confirming call echoes the hash it was shown.
  openSpace: (folder: string, confirmHash?: string): Promise<SpaceOpenResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.SPACE_OPEN, confirmHash ? { folder, confirmHash } : { folder }),
  // Scaffold `.antifan/space.json` from the folder's current terminals and tabs (never overwrites).
  createSpaceManifest: (folder: string): Promise<SpaceInitResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.SPACE_INIT, { folder }),
  // The splits the Space around a base terminal declares for it (read fresh from space.json).
  getSpaceSplits: (sessionId: string): Promise<SpaceSplitsInfo> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.SPACE_SPLITS_INFO, { sessionId }),
  // Open those splits under that base. NEEDS_CONFIRM works exactly as for `openSpace`.
  openSpaceSplits: (sessionId: string, confirmHash?: string): Promise<SpaceOpenResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.SPACE_OPEN_SPLITS, confirmHash ? { sessionId, confirmHash } : { sessionId }),
  splitTerminal: (parentId: string, options?: string | { cwd?: string; cols?: number; rows?: number }) => {
    const payload = typeof options === 'string' ? { parentId, cwd: options } : { parentId, ...(options || {}) };
    return ipcRenderer.invoke('antifan:terminal:split-session', payload);
  },
  unsplitTerminal: (parentId: string) => ipcRenderer.invoke('antifan:terminal:unsplit-session', parentId),
  listTerminals: () => ipcRenderer.invoke('antifan:terminal:list-sessions'),
  switchTerminal: (id: string) => ipcRenderer.invoke('antifan:terminal:switch-session', id),
  renameTerminal: (id: string, name: string) => ipcRenderer.invoke('antifan:terminal:rename-session', { id, name }),
  reorderTerminals: (orderIds: string[]) => ipcRenderer.invoke('antifan:terminal:reorder-sessions', orderIds),
  sleepTerminal: (id: string) => ipcRenderer.invoke(TERMINAL_CHANNELS.SLEEP_SESSION, id),
  setTerminalRole: (id: string, role: 'sync' | null, opts?: { acknowledgeDuplicate?: boolean }) => ipcRenderer.invoke(TERMINAL_CHANNELS.SET_ROLE, { id, role, acknowledgeDuplicate: opts?.acknowledgeDuplicate === true }),
  wakeTerminal: (id: string) => ipcRenderer.invoke(TERMINAL_CHANNELS.WAKE_SESSION, id),
  setCategory: (id: string, category?: string) => ipcRenderer.invoke(TERMINAL_CHANNELS.SET_CATEGORY, { id, category }),
  closeTerminal: (id: string) => ipcRenderer.invoke('antifan:terminal:close-session', id),
  listCapsules: () => ipcRenderer.invoke('antifan:capsule:list'),
  pickWorkspaceFolder: (sessionId?: string) => ipcRenderer.invoke('antifan:capsule:pick-folder', { sessionId }),
  createCapsule: (name: string, workspacePath: string) => ipcRenderer.invoke('antifan:capsule:create', { name, workspacePath }),
  switchCapsule: (id: string, sessionId?: string) => ipcRenderer.invoke('antifan:capsule:switch', { capsuleId: id, sessionId }),
  capsuleGetBrief: (capsuleId: string): Promise<CapsuleBriefResult> =>
    ipcRenderer.invoke('antifan:capsule:get-brief', { capsuleId }),
  capsuleSetBrief: (capsuleId: string, brief: CapsuleBrief | null): Promise<CapsuleBriefResult> =>
    ipcRenderer.invoke('antifan:capsule:set-brief', { capsuleId, brief }),
  // Hand one terminal to the window that owns the target project. Distinct from `switchCapsule`,
  // which re-points the whole calling window: this moves one session out of the window it is in.
  // Main decides whether the caller may (the shared manager may) and answers with a refusal
  // reason when it may not, so the renderer never has to guess an outcome.
  assignTerminalProject: (sessionId: string, projectId: string) =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.ASSIGN_PROJECT, { sessionId, projectId }),
  // Mark a base terminal as a Leader (or clear it). Only this gesture can make a terminal a Leader:
  // Main answers with the flag now in force, or a refusal reason.
  setTerminalLeader: (sessionId: string, leader: boolean): Promise<TerminalLeaderSetResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.LEADER_SET, { sessionId, leader }),
  // The Worker board's job rows per Leader id (read-only; Main reads the Leader job ledger).
  getLeaderJobs: (): Promise<Record<string, unknown[]>> => ipcRenderer.invoke(TERMINAL_CHANNELS.LEADER_JOBS),
  // Restart the app in place (force): Main confirms with the owner, relaunches, then force-quits.
  restartAntiFan: (): Promise<{ ok: boolean; cancelled?: boolean; restarting?: boolean }> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.APP_RESTART_FORCE),
  // Local Automation Runner IPC surface (Terminal Manager "Automations" tab).
  automationList: (query?: { enabled?: boolean }) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.LIST, query),
  automationGet: (id: string) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.GET, { id }),
  automationCreate: (input: AutomationCreateIpcRequest) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.CREATE, input),
  automationUpdate: (id: string, patch: AutomationUpdateIpcRequest['patch']) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.UPDATE, { id, patch }),
  automationRemove: (id: string) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.REMOVE, { id }),
  automationSetEnabled: (id: string, enabled: boolean) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.SET_ENABLED, { id, enabled }),
  automationRunNow: (id: string, options?: { withPrecheck?: boolean }) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.RUN_NOW, { id, withPrecheck: options?.withPrecheck === true }),
  automationRuns: (query?: AutomationRunsIpcQuery) =>
    ipcRenderer.invoke(AUTOMATION_CHANNELS.RUNS, query ?? {}),
  // Custom Folder Groups, Bulk Register & Safe Capsule CRUD
  listFolderGroups: (): Promise<{ ok: boolean; groups: FolderGroup[] }> =>
    ipcRenderer.invoke(FOLDER_GROUP_CHANNELS.LIST),
  createFolderGroup: (input: { name: string; color?: string }): Promise<{ ok: boolean; group?: FolderGroup; error?: string }> =>
    ipcRenderer.invoke(FOLDER_GROUP_CHANNELS.CREATE, input),
  renameFolderGroup: (groupId: string, name: string): Promise<{ ok: boolean; group?: FolderGroup; error?: string }> =>
    ipcRenderer.invoke(FOLDER_GROUP_CHANNELS.RENAME, { groupId, name }),
  deleteFolderGroup: (groupId: string): Promise<{ ok: boolean; deleted?: boolean; error?: string }> =>
    ipcRenderer.invoke(FOLDER_GROUP_CHANNELS.DELETE, { groupId }),
  setFolderGroupCollapsed: (groupId: string, collapsed: boolean): Promise<{ ok: boolean; group?: FolderGroup; error?: string }> =>
    ipcRenderer.invoke(FOLDER_GROUP_CHANNELS.SET_COLLAPSED, { groupId, collapsed }),
  assignProjectToFolderGroup: (groupId: string | null, memberId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(FOLDER_GROUP_CHANNELS.ASSIGN_PROJECT, { groupId, memberId }),
  scanAndRegisterFolderGroup: (payload?: {
    rootDir?: string;
    groupName?: string;
    groupId?: string;
    dryRun?: boolean;
    maxDepth?: number;
  }): Promise<{
    ok: boolean;
    rootDir?: string;
    group?: FolderGroup;
    candidates?: ScannedProjectCandidate[];
    registeredCount?: number;
    skippedCount?: number;
    canceled?: boolean;
    error?: string;
  }> => ipcRenderer.invoke(FOLDER_GROUP_CHANNELS.SCAN_AND_REGISTER, payload ?? {}),
  renameCapsule: (capsuleId: string, name: string): Promise<{ ok: boolean; capsule?: unknown; error?: string }> =>
    ipcRenderer.invoke(CAPSULE_CRUD_CHANNELS.RENAME, { capsuleId, name }),
  relocateCapsule: (capsuleId: string, newPath?: string): Promise<{ ok: boolean; capsule?: unknown; canceled?: boolean; error?: string }> =>
    ipcRenderer.invoke(CAPSULE_CRUD_CHANNELS.RELOCATE, { capsuleId, newPath }),
  removeCapsule: (capsuleId: string): Promise<{ ok: boolean; removed?: boolean; nextActiveCapsuleId?: string | null; error?: string }> =>
    ipcRenderer.invoke(CAPSULE_CRUD_CHANNELS.REMOVE, { capsuleId }),
  // Git Worktree Manager
  listGitWorktrees: (repoPath: string): Promise<{ ok: boolean; worktrees: GitWorktreeInfo[]; error?: string }> =>
    ipcRenderer.invoke(GIT_WORKTREE_CHANNELS.LIST_WORKTREES, { repoPath }),
  createGitWorktree: (repoPath: string, branchName: string, targetDir?: string): Promise<{ ok: boolean; worktree?: unknown; error?: string }> =>
    ipcRenderer.invoke(GIT_WORKTREE_CHANNELS.CREATE_WORKTREE, { repoPath, branchName, targetDir }),
  removeGitWorktree: (repoPath: string, worktreePath: string, force?: boolean): Promise<{ ok: boolean; removed?: boolean; code?: string; error?: string }> =>
    ipcRenderer.invoke(GIT_WORKTREE_CHANNELS.REMOVE_WORKTREE, { repoPath, worktreePath, force: force === true }),
  // Leader Needs-You 1-Click Approval Cards
  countLeaderNeedsYou: (): Promise<{ ok: boolean; count: number }> =>
    ipcRenderer.invoke(LEADER_NEEDS_YOU_CHANNELS.LIST, 'count'),
  listLeaderNeedsYou: (): Promise<{ ok: boolean; items: LeaderNeedsYouItem[] }> =>
    ipcRenderer.invoke(LEADER_NEEDS_YOU_CHANNELS.LIST),
  answerLeaderNeedsYou: (payload: LeaderNeedsYouAnswerRequest): Promise<{ ok: boolean; delivered?: boolean; error?: string }> =>
    ipcRenderer.invoke(LEADER_NEEDS_YOU_CHANNELS.ANSWER, payload),
  // Desktop notification config & click-to-focus routing.
  getNotificationConfig: (): Promise<{ ok: boolean; config?: DesktopNotificationConfig; message?: string }> =>
    ipcRenderer.invoke(NOTIFICATION_CHANNELS.GET_CONFIG),
  setNotificationConfig: (
    patch: Partial<DesktopNotificationConfig>,
  ): Promise<{ ok: boolean; config?: DesktopNotificationConfig; message?: string }> =>
    ipcRenderer.invoke(NOTIFICATION_CHANNELS.SET_CONFIG, patch),
  onNotificationFocusTarget: (cb: (payload: NotificationFocusTargetPayload) => void) => {
    const handler = (_e: unknown, payload: NotificationFocusTargetPayload) => cb(payload);
    ipcRenderer.on(NOTIFICATION_CHANNELS.FOCUS_TARGET, handler);
    return () => ipcRenderer.removeListener(NOTIFICATION_CHANNELS.FOCUS_TARGET, handler);
  },
  // A terminal's URL belongs to the project that owns the session, never to whichever window has
  // focus when the link handler runs.
  openTerminalLink: (sessionId: string, url: string) =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.OPEN_LINK, { sessionId, url }),
  // The other choice for a terminal link: the user's installed Google Chrome, not an AntiFan tab.
  openLinkInChrome: (url: string): Promise<{ ok: true } | { ok: false; reason: string; message: string }> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.OPEN_LINK_IN_CHROME, { url }),
  openInVSCode: (path?: string) =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.OPEN_IN_VSCODE, path),
  readFilePreview: (filePath: string, sessionId?: string): Promise<ReadFilePreviewResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.READ_FILE_PREVIEW, { filePath, sessionId }),
  openTerminalDocument: (filePath: string, sessionId?: string): Promise<OpenTerminalDocumentResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.OPEN_DOCUMENT, { filePath, sessionId }),
  togglePanel: () => ipcRenderer.invoke('antifan:toolbar:toggle-sidebar'),
  setPanelWidth: (width: number) => ipcRenderer.invoke('antifan:sidebar:set-width', width),
  setTerminalTabPrefs: (prefs: Partial<TerminalTabPrefs>) => ipcRenderer.invoke(TERMINAL_CHANNELS.SET_TAB_PREFS, prefs),
  popoutTerminal: () => ipcRenderer.invoke('antifan:terminal:popout'),
  openNewTerminalWindow: (sessionId?: string) => ipcRenderer.invoke('antifan:terminal:new-window', { sessionId }),
  closeTerminalWindow: () => ipcRenderer.invoke('antifan:terminal:close-window'),
  setActiveTerminalSession: (sessionId: string, splitSessionId?: string) => ipcRenderer.invoke('antifan:terminal:set-active-session', { sessionId, splitSessionId }),
  toggleFullScreen: () => ipcRenderer.invoke('antifan:window:toggle-fullscreen'),
  createTab: (url?: string) => ipcRenderer.invoke('antifan:toolbar:create-tab', url),
  openExternal: (url?: string) => ipcRenderer.invoke('antifan:toolbar:open-external', url),
  getFullBuffer: (sessionId?: string) => ipcRenderer.invoke('antifan:terminal:get-full-buffer', sessionId),
  getTerminalDelta: (sessionId: string, generation: number, fromSeq: number) =>
    ipcRenderer.invoke('antifan:terminal:get-delta', { sessionId, generation, fromSeq }),
  dumpTerminalDiagnostics: () => ipcRenderer.invoke('antifan:terminal:dump-diagnostics'),
  syncTerminalView: (query: { sessionId: string; knownGeneration: number; lastAppliedSeq: number }) =>
    ipcRenderer.invoke('antifan:terminal:sync-view', query),
  ackTerminalChunk: (payload: { rendererInstanceId: string; sessionId: string; generation: number; seq: number; role?: 'DOCK' | 'POPOUT' }) =>
    ipcRenderer.send('antifan:terminal:ack', payload),
  onTerminalData: (cb: (data: TerminalDataPayload) => void) => { const h = (_e: unknown, d: TerminalDataPayload) => cb(d); ipcRenderer.on('antifan:terminal:data', h); return () => ipcRenderer.removeListener('antifan:terminal:data', h); },
  onTerminalActivity: (cb: (data: TerminalDataPayload) => void) => { const h = (_e: unknown, d: TerminalDataPayload) => cb(d); ipcRenderer.on(TERMINAL_CHANNELS.ACTIVITY, h); return () => ipcRenderer.removeListener(TERMINAL_CHANNELS.ACTIVITY, h); },
  onTerminalSession: (cb: (state: unknown) => void) => { const h = (_e: unknown, d: unknown) => cb(d); ipcRenderer.on('antifan:terminal:session', h); return () => ipcRenderer.removeListener('antifan:terminal:session', h); },
  getBridgeStatus: (): Promise<BridgeHealthReport> =>
    ipcRenderer.invoke(BRIDGE_CHANNELS.GET_STATUS),
  onBridgeStatus: (cb: (report: BridgeHealthReport) => void) => {
    const h = (_e: unknown, report: BridgeHealthReport) => cb(report);
    ipcRenderer.on(BRIDGE_CHANNELS.STATUS_CHANGED, h);
    return () => ipcRenderer.removeListener(BRIDGE_CHANNELS.STATUS_CHANGED, h);
  },
  runControl: (terminalSessionId: string, op: RunControlOp, text?: string): Promise<RunControlResult> =>
    ipcRenderer.invoke(TERMINAL_CHANNELS.RUN_CONTROL, { terminalSessionId, op, text }),
  onRunCardState: (cb: (cards: RunCardState[]) => void) => {
    const h = (_e: unknown, cards: RunCardState[]) => cb(cards);
    ipcRenderer.on(TERMINAL_CHANNELS.RUN_STATE, h);
    return () => ipcRenderer.removeListener(TERMINAL_CHANNELS.RUN_STATE, h);
  },
  hostOs: Object.freeze({
    platform: process.platform,
    release: readHostOsRelease(),
  }),
};
contextBridge.exposeInMainWorld('antifanStandalone', api);
