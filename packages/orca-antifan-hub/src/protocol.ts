export type BridgeHealth = 'listening' | 'degraded' | 'down' | 'unknown';

export interface BridgeTabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
  ephemeral?: boolean;
  projectId?: string | null;
  cookieJar?: string | null;
  muted?: boolean;
}

export interface BridgeStatusSummary {
  alive: boolean;
  health: BridgeHealth;
  port: number | null;
  host: string | null;
  pid: number | null;
  isDev: boolean;
  activeTabId: string | null;
  tabCount: number;
  inspecting: boolean;
  mode: 'pairing' | 'direct-token' | 'offline';
  error?: string | null;
}

export interface MatchedAntiFanProject {
  projectId: string;
  workspaceId: string;
  capsuleId: string;
  capsuleName: string;
  workspacePath: string;
  matchedVia: 'prefix' | 'worktree';
  currentOrcaTarget: string | null;
}

export interface WorkspaceAgentSummary {
  terminalId: string | null;
  title: string | null;
  agent: string | null;
  state: 'working' | 'blocked' | 'waiting' | 'done';
  stateStartedAt: number;
  sessionId?: string | null;
}

export interface WebHubSettings {
  enforceDefaultBrowser: boolean;
  autoInjectEnv: boolean;
  webHubDataRoot: string;
  webHubAppRoot: string;
}

export interface WebHubStateSnapshot {
  updatedAt: number;
  workspace: {
    workspaceId: string | null;
    displayName: string | null;
    branch: string | null;
    path: string | null;
  };
  settings: WebHubSettings;
  bridge: BridgeStatusSummary;
  tabs: BridgeTabInfo[];
  tabsError: string | null;
  recentUrls: string[];
  matchedProject: MatchedAntiFanProject | null;
  agents: WorkspaceAgentSummary[];
  unlockedSessionsCount: number;
}

export interface WebHubOpenUrlResult {
  ok: boolean;
  url?: string;
  tabId?: string | null;
  error?: string;
  state: WebHubStateSnapshot;
}

export interface WebHubLaunchResult {
  ok: boolean;
  alreadyRunning?: boolean;
  launched?: boolean;
  pid?: number | null;
  message: string;
  state: WebHubStateSnapshot;
}

export interface WebHubSwitchTabResult {
  ok: boolean;
  tabId: string;
  error?: string;
  state: WebHubStateSnapshot;
}

export interface WebHubReloadTabResult {
  ok: boolean;
  tabId?: string | null;
  error?: string;
  state: WebHubStateSnapshot;
}

export interface WebHubTogglePickerResult {
  ok: boolean;
  inspecting?: boolean;
  error?: string;
  state: WebHubStateSnapshot;
}

export interface WebHubBindTargetResult {
  ok: boolean;
  projectId: string;
  target?: string;
  message?: string;
  syncMode?: 'bridge' | 'file-offline' | 'file-fallback';
  error?: string;
  state: WebHubStateSnapshot;
}

export interface WebHubClearTargetResult {
  ok: boolean;
  projectId: string;
  message?: string;
  syncMode?: 'bridge' | 'file-offline' | 'file-fallback';
  error?: string;
  state: WebHubStateSnapshot;
}

declare module 'orca' {
  interface PluginRequests {
    'webhub.getState': {
      input: { refreshTabs?: boolean } | undefined;
      output: WebHubStateSnapshot;
    };
    'webhub.openUrl': {
      input: { url: string; activate?: boolean };
      output: WebHubOpenUrlResult;
    };
    'webhub.launch': {
      input: { force?: boolean } | undefined;
      output: WebHubLaunchResult;
    };
    'webhub.switchTab': {
      input: { tabId: string };
      output: WebHubSwitchTabResult;
    };
    'webhub.reloadTab': {
      input: { tabId?: string } | undefined;
      output: WebHubReloadTabResult;
    };
    'webhub.togglePicker': {
      input: undefined;
      output: WebHubTogglePickerResult;
    };
    'webhub.bindOrcaTarget': {
      input: { projectId: string; target: string };
      output: WebHubBindTargetResult;
    };
    'webhub.clearOrcaTarget': {
      input: { projectId: string };
      output: WebHubClearTargetResult;
    };
  }

  interface PluginPanelEvents {
    'webhub.state': WebHubStateSnapshot;
  }
}
