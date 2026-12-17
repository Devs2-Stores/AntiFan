/**
 * AntiFan Browser Desktop — Main Electron Bootstrap Entry Point
 * High-performance, ultra-lightweight Chromium host and Extension Bridge companion.
 */
import './bootstrap/enable-compile-cache';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, ipcMain, protocol, session, nativeTheme, webContents, crashReporter, dialog, powerMonitor, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron';

// Register custom privileged scheme for local workspace preview before app.whenReady()
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'antifan-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      bypassCSP: false,
    },
  },
]);
import { registerPreviewProtocolHandler } from './server/preview-protocol-handler';
import { StorageLocations, DISK_CACHE_BYTES, MEDIA_CACHE_BYTES, rendererProcessLimit } from './config/storage-locations';
import { appendBootIdentity, BOOT_IDENTITY_JOURNAL_FILE } from './config/boot-identity-journal';
import { WorkspaceCapsuleManager, canonicalFolderKey, findReusableCapsule, type WorkspaceCapsule } from './project/workspace-capsule';
import { FolderGroupStore, scanDirectoryForProjects, type FolderGroup, type ScannedProjectCandidate } from './project/folder-groups';
import {
  createGitWorktree,
  listGitWorktrees,
  removeGitWorktree,
} from './project/git-worktree-service';
import { PROJECT_SHOP_BINDINGS_FILE, ProjectRegistry, ProjectShopBindingStore } from './project/project-registry';
import { ensureProjectForWorkspace } from './project/auto-project';
import { listProjectsFromDeps, resolveProjectForUrlFromDeps } from './project/project-routing';
import { ProjectPreferences, PROJECT_PREFERENCES_FILE } from './project/project-preferences';
import { reconcileProjectRecords } from './project/project-reconcile';
import { isUnderLeaderScratchRoot, recoverLeaderWorkerProjects, registerLeaderProjectRemovalPort, registerLeaderPlacementAdoptPort, type LeaderMintedCapsuleRemoval, type LeaderMintedProjectRemoval, type LeaderMintOwner } from './leader/leader-runtime';
import {
  hasValidatedAffiliation,
  parseOwnerKey,
  resolveProjectContext,
  uniqueValidatedClaim,
  type ProjectContextPorts,
  type ValidatedAffiliationCapsule,
} from './project/project-context';
import {
  collectProjectOpenCandidates,
  projectOpenDialogSpec,
  projectOpenChoiceFor,
  projectOpenWireChoice,
  type ProjectOpenCandidate,
  type ProjectOpenChoice,
  type ProjectOpenDialogSpec,
} from './project/project-open-picker';
import { NativeTabHost, collectTabSearchInventory, type HostTabProcessMapping, type SavedTabsDocument, activateTabSearchResult, isUnhostedTerminalWindow, purgeSavedTabsFileForProject, readSavedTabsDocument, writeSavedTabsDocument, savedTabsFilePath, type TabSearchInventoryRow, type TabSearchActivationFailure } from './browser/native-tab-host';
import { getConfiguredPartitionNames, trimOversizedHttpCaches } from './browser/browser-session-partition';
import { PROJECT_WINDOWS_SAVED_TABS_VERSION, backupSavedTabsBeforeMigration, migrateSavedTabsToProjectWindows } from './browser/saved-tabs-migration';
import { createTerminalProjectAdopter, type TerminalAdoptionOutcome } from './project/terminal-project-adopter';
import { LeaderRegistry } from './leader/leader-registry';
import { createLeaderTabAuthority } from './leader/leader-tab-authority';
import { isQuitRequestArgv, quitIdleMinutes, quitRequestMode, quitRequestRestart, singleInstanceLockExitCode } from './browser/single-instance-lock';
import { idleThresholdMs } from './run/idle-attachment-release';
import { currentDesktop, hiddenDesktopBootAction, relaunchOnInteractiveDesktop } from './browser/interactive-desktop';
import { describeChildProcessGone, type LiveTabSummary } from './diagnostics/child-process-gone';
import { ProcessRegistry } from './process/process-registry';
import { applyOwnedPriority, applyServicePriorities, applyTerminalHostPriority } from './process/startup-priority';
import { markWindowClosed, markWindowOpen, openWindowLedgerPath, readOpenWindowLedger, retainOpenWindows } from './browser/open-window-ledger';
import { closeAuxiliaryWindow } from './browser/auxiliary-close';
import { ProjectWindowManager, type OpenIntent } from './browser/project-window-manager';
import { ProjectWindowShell, ownerKey, ownerLabel, resolveRendererAsset, resolvePreloadAsset, type ChromeSurface, type WindowOwner } from './browser/project-window-shell';
import { WebHubWindow } from './browser/webhub-window';
import { installPasskeySupport } from './browser/passkey-electron';
import { TabAuthorityDirectory } from './browser/tab-authority-directory';
import { TabAmbientAuthority } from './browser/tab-ambient-authority';
import {
  PageCloseReservations,
  ProjectCloseCoordinator,
  type ClosePhase,
  type CloseReport,
  type CloseSurface,
  type LiveUseReport,
  type LiveUseRequest,
  type PageCloseOutcome,
  type QuitReport,
  type SurfaceCloseOutcome,
} from './browser/project-close-coordinator';
import {
  collectCloseLiveUse,
  projectLiveUseAttachments,
  ORPHANED_RUN_STATE,
  type CloseLiveUseAffinity,
  type CloseLiveUseAttachmentRecord,
  type CloseLiveUsePort,
  type CloseLiveUseRun,
  type CloseLiveUseTerminalState,
} from './browser/close-live-use';
import {
  presentCloseRefusal,
  type CloseRefusalPresentationPort,
} from './browser/close-refusal-notice';
import { safeSendWebContents } from './browser/web-contents-guard';
import {
  setChromeSenderResolver,
  installChromeIpcOnce,
  listRegisteredChromeChannels,
  type IpcRoute,
  type RoutedSurface,
} from './browser/ipc-router';
import { BridgeServer, DEFAULT_EXTENSION_ALLOWED_DOMAINS, type BridgeMintHostResolver } from './bridge/bridge-server';
import { atomicWriteWithDacl } from './security/windows-acl';
import { redactCredentials } from './diagnostics/redact-credentials';
import { TerminalManager, DEFAULT_TERMINAL_CAPSULE_ID, type SessionSummary } from './browser/terminal-manager';
import { ensureDaemon } from './terminal-daemon/daemon-spawner';
import { DaemonTerminalProxy } from './terminal-daemon/daemon-client';
import { TerminalOutputRouter } from './browser/terminal-output-router';
import { EventEmitter } from 'node:events';
import { buildApplicationMenu, dispatchApplicationMenuShortcut } from './browser/app-menu';
import type { ApplicationMenuOptions } from './browser/app-menu';
import { WindowStateManager } from './browser/window-state';
import { HistoryManager, cleanupStaleChromeHistoryTempDirs } from './browser/history-manager';
import { cleanupStalePidTempFiles, writeFileAtomicBestEffort } from './bridge/atomic-temp-cleanup';
import { pruneNeutralRuntimeAnnotations } from './bridge/annotation-manager';
import { configureBrowserSessionPartition } from './browser/browser-session-partition';
import { pruneDeadStoresAsync } from './browser/dead-store-cleaner';
import { ChromeProfileSyncManager } from './browser/chrome-profile-sync';
import { LocalIpcServer } from './native-messaging/local-ipc-server';
import { installNativeHost, COMPANION_EXTENSION_ID } from './native-messaging/manifest-installer';
import { chromeSessionUserAgent } from './browser/google-auth-identity';
import { ControlPlaneRuntime, resolveArtifactStoreOptionsFromEnv } from './control-plane/control-plane-runtime';
import { RunStateService } from './run/run-state-service';
import { isPidAlive } from './bridge/bridge-health';
import { hasLiveDescendantImage } from './process/process-tree-snapshot';
import type { ExecutionBackend } from './agent/execution-backend';
import { BrowserControlPort, assertApplicationAdmitsWork } from './tools/browser-control-port';
import { AppConnectors } from './connectors/app-connectors';
import { electronConnectors } from './connectors/electron-backend';
import { CockpitPort } from './tools/cockpit-port';
import { CapabilityTransportAdapter } from './tools/capability-transport';
import { listUsableTabsForSession } from './tools/usable-tabs';
import { DeviceManager } from './device/device-manager';
import { IosDeviceAdapter } from './device/ios-device-adapter';
import { describeClosedTabAcrossHosts } from './security/tab-authority';
import type { WebContentsSummary } from './tools/diagnostics-capabilities';
import {
  validateControlPlaneId,
  makeControlPlaneId,
  CapabilityError,
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  CONTROL_PLANE_DEFAULT_WORKSPACE_ID,
  type ProjectRecord,
  type WorkspaceRecord,
} from '../shared/control-plane-contracts';
import {
  CAPSULE_CRUD_CHANNELS,
  FOLDER_GROUP_CHANNELS,
  GIT_WORKTREE_CHANNELS,
  LEADER_NEEDS_YOU_CHANNELS,
  PROJECT_WINDOW_CHANNELS,
  type LeaderNeedsYouAnswerRequest,
  type ProjectOpenListCandidate,
  type ProjectOpenListResult,
  type ProjectStoredStatus,
  type ProjectOpenResult,
  type ProjectRemoveResult,
  type ProjectRenameResult,
  type ProjectAppearanceResult,
  type ProjectTabActivationResult,
  type ProjectTabSearchRow,
  type ProjectTabSearchResult,
  type ProjectTabUnavailableCode,
  type ProjectWindowIdentity,
  type ProjectWindowOwner,
  type RunCardState,
} from '../shared/contracts';
import type { ProjectWebEvent, ProjectWebState } from '../shared/contracts';
import { dockWithIntent, ProjectDockIntent } from './browser/project-dock-intent';
import { ProjectDockStore } from './browser/project-dock-store';
import type { ShellDockRect } from './browser/project-window-shell';
import { assertDeadlineChain } from '../shared/deadline-chain';
import { preparePersistentProfile, ProfileMigrationError, ProfileOwnership, ProfileOwnershipError, type PersistentProfileResult, type ProfileLease } from './browser/profile-ownership';
import { recordBenchmark, startEventLoopDelayMonitor, isBenchmarkEnabled, refusesWindowClose, BENCHMARK_ALLOW_WINDOW_CLOSE_ENV } from './benchmark/telemetry';
import type { ForceCloseWindowResult } from '../shared/contracts';
import type { ActionSequenceParams } from './browser/tab-automation-host';
import {
  recordLifecycleEvent,
  installExitInterceptor,
  installExitRecorder,
  getLifecycleLogPath,
  runBoundedShutdownStep,
  recordLifecycleFailure,
  createHeartbeatLogState,
  shouldJournalHeartbeat,
} from './diagnostics/main-lifecycle-log';
import { pruneOldCrashDumps } from './diagnostics/crash-dump-retention';
import { intakeCrashReports } from './diagnostics/crash-report-intake';
import { startCommitPressureWatch, formatGb, commitPressureStateBody, COMMIT_PRESSURE_STATE_FILE, type CommitReading } from './diagnostics/commit-pressure';
import { startUrgentDiscard, readSystemMemoryLevel, createSoftPhysicalHeadroomAlarm } from './browser/memory-pressure-discard';
import { startDiskPressureWatch, diskPressureStateBody, boundedDirSize, DISK_ALARM_FREE_BYTES, DISK_PRESSURE_STATE_FILE, type DiskVolumeReading } from './diagnostics/disk-pressure';
import { rankTerminalHolders, snapshotProcessMemory, type TerminalMemoryHolder } from './diagnostics/memory-holders';
import {
  BeatLagWindow,
  PerfLedger,
  classifyChromeRendererUrl,
  computeMachineCpuPct,
  extractRendererAndGpuPerf,
  readCpuTotals,
  type ChromeRendererPids,
  type CpuTotals,
  type HotProcessSummary,
} from './diagnostics/perf-ledger';
import {
  DEFAULT_STALL_THRESHOLD_MS,
  DEFAULT_WATCHDOG_INTERVAL_MS,
  HangWatchdog,
  appendHangIncident,
} from './diagnostics/hang-watchdog';
import { IssueRegister } from './session/issue-register';
import { configureAutomationAdapters, getAutomationScheduler, getAutomationStore, stopAutomationScheduler } from './automation/service';
import type { DeliverTerminalPromptRequest, DeliverTerminalPromptResult } from './automation/types';
import { automationSchedulerDisableReason } from './automation/scheduler';
import { startLeaderFleetHost, stopLeaderFleetHost } from './leader/leader-fleet-host';
import { answerLeaderNeedsYou, countLeaderNeedsYou, listLeaderNeedsYou } from './leader/leader-needs-you';
import { getDesktopNotifier, disposeDesktopNotifier } from './notifications/service';
import { resolveNotificationSessionMeta, routeTerminalNotificationClick } from './notifications/session-project';
import { NotificationEventBridge } from './notifications/wiring';
import type { DesktopNotificationTarget } from './notifications/desktop-notifier';
import { NOTIFICATION_CHANNELS } from '../shared/contracts';

// Fail-closed boot guard (`AP-DEADLINE-001`): the request deadline chain must strictly
// increase from the innermost callee bound to the outermost caller bound. A flattened or
// inverted chain lets a caller abandon a request while its callee still admits it, which
// converts a recoverable timeout into an orphaned command. Refuse to boot on an incoherent
// chain instead of serving requests under one. Deliberately above the uncaughtException
// handler: this throw must be fatal, never swallowed into a boot that continues anyway.
assertDeadlineChain();

// Every fatal path below also writes a durable journal line. A launch from Explorer
// or a shortcut has no attached console, so the console.* lines alone are discarded:
// the app used to die without leaving any record of how. Runtime events are queued
// and appended off-thread; only exit/crash paths flush synchronously.
process.on('uncaughtException', (err) => {
  console.error('[antifan uncaughtException]', redactCredentials(err?.stack || String(err)));
  recordLifecycleEvent('uncaughtException', { detail: redactCredentials(err?.stack || String(err)) }, { sync: true });
});

process.on('unhandledRejection', (reason) => {
  console.error('[antifan unhandledRejection]', redactCredentials(String(reason)));
  recordLifecycleEvent('unhandledRejection', { detail: redactCredentials(String(reason)) });
});


export function buildRenderProcessGoneLogRecord(
  wc: Electron.WebContents | null | undefined,
  details: { reason: string; exitCode: number },
): { reason: string; exitCode: number; url?: string } {
  let url = 'unknown';
  try {
    url = wc?.getURL?.() || 'unknown';
  } catch {}
  return {
    reason: details.reason,
    exitCode: details.exitCode,
    url,
  };
}

export function collectLiveTabsForChildProcessGone(hosts: Iterable<NativeTabHost>): LiveTabSummary[] {
  const out: LiveTabSummary[] = [];
  for (const host of hosts) {
    let tabsList: ReturnType<NativeTabHost['getTabList']> = [];
    try {
      tabsList = host.getTabList();
    } catch {
      continue;
    }
    for (const tab of tabsList) {
      out.push({ id: tab.id, url: tab.url });
    }
  }
  return out;
}

app.on('render-process-gone', (_event, webContents, details) => {
  const record = buildRenderProcessGoneLogRecord(webContents, details);
  console.warn('[antifan render-process-gone]', details.reason, 'exitCode:', details.exitCode, 'url:', record.url || 'unknown');
  recordLifecycleEvent('render-process-gone', record);
});

app.on('child-process-gone', (_event, details) => {
  console.warn('[antifan child-process-gone]', details.type, details.reason, 'exitCode:', details.exitCode);
  // The tab directory is built after this listener is installed; a crash before then has no
  // tabs to name, and the journal line must be written either way.
  let liveTabs: LiveTabSummary[] = [];
  try {
    liveTabs = collectLiveTabsForChildProcessGone(tabAuthorities.hosts());
  } catch {
    liveTabs = [];
  }
  recordLifecycleEvent('child-process-gone', { ...describeChildProcessGone(details, liveTabs) });
});

// One interceptor covers every explicit exit — including `app.exit`, which fires no
// before-quit/will-quit event and is therefore invisible to all lifecycle listeners
// below. Recording the call site is what turns "the app vanished" into "the app
// exited here". Installed before any later code can exit.
installExitInterceptor(app, process);
installExitRecorder(process);

// Electron's own crash reporter is enabled so that a fatal native crash leaves a dump with
// metadata inside the app's data directory, instead of only in the machine-wide WER store
// that has to be found by hand. Measured 2026-09-14: pid 20812 died with exception code
// 0xC000041D (STATUS_FATAL_USER_CALLBACK_EXCEPTION) and wrote NO journal line at all,
// because the exception left through a native callback before any handler above could run.
// For that class of death the dump is the only surviving artifact, and this is what makes
// it findable on the next launch. The dump path must be set before the reporter starts.
let crashDumpsDir: string | null = null;
// Earliest boot marker: precedes crash-reporter setup so a process that dies
// before any other lifecycle event still leaves one journal row proving it started.
recordLifecycleEvent('boot.start', { argv0: process.argv[0] ? 'set' : 'unset' });

try {
  crashDumpsDir = path.join(StorageLocations.getRuntimeDir(), 'crashDumps');
  fs.mkdirSync(crashDumpsDir, { recursive: true });
  app.setPath('crashDumps', crashDumpsDir);
  crashReporter.start({
    productName: 'AntiFan Desktop',
    companyName: 'AntiFan',
    submitURL: '',
    uploadToServer: false,
    compress: false,
  });
  const prunedDumps = pruneOldCrashDumps(crashDumpsDir, 3);
  recordLifecycleEvent('crashReporter.enabled', { crashDumps: crashDumpsDir, prunedDumps: prunedDumps.length });
} catch (err) {
  // Never fatal: failing to arm the crash reporter must not stop the app from starting.
  recordLifecycleEvent('crashReporter.failed', { detail: redactCredentials(String(err)) });
}

// Read what earlier deaths left behind BEFORE retention can delete it. The dump is written by a
// native fault that runs no JS handler, so this launch is the first moment the death can be
// named; pruneOldCrashDumps keeps only the newest few, so pruning first would delete an
// unrecorded dump and turn a named death back into silence. The same is true when intake
// itself fails: pruning then would delete dumps that were never read, so retention runs only
// when intake reports it completed. Intake never throws and never blocks startup: it is
// awaited by nothing, and its failures are its own.
try {
  if (crashDumpsDir) {
    const dumpsDir = crashDumpsDir;
    void intakeCrashReports({ crashDumpsDir: dumpsDir })
      .then((intake) => {
        if (!intake.completed) return;
        // Dumps intaken this boot recorded OPEN rows after the constructor's
        // one-shot reconcile ran; re-run the signature pass so a crash whose
        // fix already shipped doesn't sit OPEN for a whole session.
        try { IssueRegister.getInstance().autoReconcileKnownIssues(); } catch {}
        const prunedDumps = pruneOldCrashDumps(dumpsDir, 3);
        if (prunedDumps.length > 0) {
          recordLifecycleEvent('crashReporter.pruned', { prunedDumps: prunedDumps.length });
        }
      })
      .catch(() => undefined);
  }
} catch (err) {
  recordLifecycleEvent('crashReporter.intakeFailed', { detail: redactCredentials(String(err)) });
}

const IS_PROD = process.argv.includes('--production') || process.env.NODE_ENV === 'production';
const IS_DEV = !IS_PROD;
if (process.argv.includes('--mcp-server')) {
  console.error('[antifan] Electron --mcp-server is discontinued. Use the standalone Node MCP proxy (scripts/antifan-omp-mcp.cjs) to connect to a running AntiFan Desktop instance.');
  app.exit(1);
  process.exit(1);
}
const IS_CI = Boolean(process.env.CI && process.env.CI !== 'false' && process.env.CI !== '0');
const HAS_EVAL_FLAG = process.argv.includes('--allow-eval') || process.argv.includes('--mcp-high-risk');
const HAS_EVAL_ENV = process.env.ANTIFAN_ALLOW_EVAL === 'true' || process.env.ANTIFAN_ALLOW_EVAL === '1';
// Require explicit opt-in (ANTIFAN_ALLOW_EVAL=true or --allow-eval/--mcp-high-risk); exclude CI; never default eval-on for win32 prod
const ALLOW_EVAL = !process.env.ANTIFAN_CLOUD_HOSTED && (HAS_EVAL_FLAG || (!IS_CI && HAS_EVAL_ENV));
// Every packaged, shortcut, and development launch owns the same Chromium
// profile. The environment override remains available for isolated tests and
// benchmarks, but launch mode never changes a user's browser identity.
const customUserData = process.env.ANTIFAN_USER_DATA || process.env.ANTIFAN_USER_DATA_DIR;
StorageLocations.ensureDirectories();
if (!process.env.ANTIFAN_CONFIG_DIR) {
  process.env.ANTIFAN_CONFIG_DIR = StorageLocations.getConfigDir();
}
if (!process.env.ANTIFAN_DATA_ROOT) {
  process.env.ANTIFAN_DATA_ROOT = StorageLocations.getDataRoot();
}
let preparedProfile: PersistentProfileResult;
try {
  preparedProfile = preparePersistentProfile({
    appDataPath: app.getPath('appData'),
    appPath: app.getAppPath(),
    customUserData,
    canonicalPath: StorageLocations.getProfileDir(),
  });
} catch (error) {
  if (error instanceof ProfileMigrationError) {
    console.error(`[antifan] ${error.message}`);
  }
  throw error;
}
const persistentUserData = preparedProfile.profilePath;
if (preparedProfile.migratedFrom) {
  console.log(`[antifan] Migrated Chromium profile from ${preparedProfile.migratedFrom} to ${persistentUserData}`);
}
const chromiumCachePath = StorageLocations.getCacheDir();
try { fs.mkdirSync(persistentUserData, { recursive: true }); } catch {}
try { fs.mkdirSync(chromiumCachePath, { recursive: true }); } catch {}
app.setPath('userData', persistentUserData);
app.setPath('sessionData', persistentUserData);
app.setPath('cache', chromiumCachePath);
// No `--disk-cache-dir`: measured at 0 bytes since it was added — the sessions
// that actually serve traffic are partition sessions, and each partition keeps
// its own `Cache` directory under <userData>/Partitions/<name>/Cache, which the
// switch never redirected. That per-partition cache is what the app pays for:
// measured 168–171 MB on the live jar while `--disk-cache-size` was set to
// 128 MB, so the switch is NOT the bound on it — Chromium evicts those backends
// on its own policy. The switches below stay because they do bind the
// default-session caches, and `Profile/Cache` (the default session's HTTP cache,
// stale since tabs moved onto explicit partitions) is reclaimed by the
// housekeeping pass whenever a launch finds it unheld.
app.commandLine.appendSwitch('gpu-cache-dir', StorageLocations.getGpuCacheDir());
app.name = 'AntiFan Browser Desktop';
nativeTheme.themeSource = 'system';

// Configure high-performance Chromium hardware acceleration, memory caps, and security switches
app.commandLine.appendSwitch('enable-smooth-scrolling');
app.commandLine.appendSwitch('enable-accelerated-2d-canvas');
app.commandLine.appendSwitch('enable-accelerated-video-decode');
app.commandLine.appendSwitch('enable-quic');
app.commandLine.appendSwitch('enable-fast-unload');
app.commandLine.appendSwitch('enable-tcp-fast-open');
// Host-scaled cap (storage-locations.rendererProcessLimit): low-spec boxes keep the
// memory-protective 4, wide machines let same-site tabs spread instead of collapsing
// into one renderer whose hot page starves the rest of the app.
app.commandLine.appendSwitch('renderer-process-limit', String(rendererProcessLimit()));
app.commandLine.appendSwitch('process-per-site');
app.commandLine.appendSwitch('disk-cache-size', String(DISK_CACHE_BYTES)); // 128 MB
app.commandLine.appendSwitch('media-cache-size', String(MEDIA_CACHE_BYTES));  // 64 MB
app.commandLine.appendSwitch('disable-gpu-memory-buffer-video-frames');
export const CHROMIUM_ENABLE_FEATURES = [
  'PasswordManager',
  'Autofill',
  'SmoothScrolling',
  'ParallelDownloading',
  'AsyncImageDecoding',
  'EarlyEstablishGpuChannel',
  'EstablishGpuChannelAsync',
] as const;

export function appendChromiumEnableFeatures(
  commandLine: {
    appendSwitch(theSwitch: string, value?: string): void;
    getSwitchValue?(theSwitch: string): string;
  },
  required: readonly string[],
): string {
  const existing = typeof commandLine.getSwitchValue === 'function'
    ? commandLine.getSwitchValue('enable-features')
    : '';
  const existingFeatures = existing
    ? existing.split(',').map((feature) => feature.trim()).filter(Boolean)
    : [];
  const requiredFeatures = required.map((feature) => feature.trim()).filter(Boolean);
  const merged = Array.from(new Set([...existingFeatures, ...requiredFeatures])).join(',');
  commandLine.appendSwitch('enable-features', merged);
  return merged;
}

appendChromiumEnableFeatures(app.commandLine, CHROMIUM_ENABLE_FEATURES);
export function appendChromiumDisableFeatures(
  commandLine: {
    appendSwitch(theSwitch: string, value?: string): void;
    getSwitchValue?(theSwitch: string): string;
  },
  required: readonly string[],
): string {
  const existing = typeof commandLine.getSwitchValue === 'function'
    ? commandLine.getSwitchValue('disable-features')
    : '';
  const existingFeatures = existing
    ? existing.split(',').map((feature) => feature.trim()).filter(Boolean)
    : [];
  const requiredFeatures = required.map((feature) => feature.trim()).filter(Boolean);
  const merged = Array.from(new Set([...existingFeatures, ...requiredFeatures])).join(',');
  commandLine.appendSwitch('disable-features', merged);
  return merged;
}

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// Raise Chromium's default ~16 active WebGL context cap so heavy web tabs do not evict
// xterm WebGL contexts and force terminal panes onto the slower DOM renderer.
app.commandLine.appendSwitch('max-active-webgl-contexts', '128');
// Invariant: covered windows and views stacked beneath another view (parked dock-preferred
// project roots lent beneath Terminal Manager via `holdForAgent`, and background QA tabs held
// by `runWithAttachedTabView`) must keep `document.visibilityState === 'visible'` and receive
// BeginFrames so rAF, CSS transitions (`state_matrix`) and CDP screenshots do not starve.
// Both switches are required on Windows Electron 43: `CalculateNativeWinOcclusion` stops the
// Win32 HWND occlusion tracker from hiding covered/off-screen windows, and
// `disable-backgrounding-occluded-windows` stops Aura/Views occlusion from hiding a pane
// stacked beneath a sibling view. Detached idle background tabs still stay `hidden` (0 rAF)
// via `tab-background-throttling.ts` + view detachment, so `disable-renderer-backgrounding`
// is intentionally omitted.
// Merge `IntensiveWakeUpThrottling` into the same `disable-features` switch (Chromium honors
// only one `disable-features` value; calling `appendSwitch` twice overwrites the first).
appendChromiumDisableFeatures(app.commandLine, [
  'CalculateNativeWinOcclusion',
  'IntensiveWakeUpThrottling',
]);
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
const CHROME_USER_AGENT = chromeSessionUserAgent();
app.userAgentFallback = CHROME_USER_AGENT;

export const projectRegistry = new ProjectRegistry();
let projectWindows: ProjectWindowManager | null = null;
let capsuleManager: WorkspaceCapsuleManager | null = null;
let folderGroupStore: FolderGroupStore | null = null;

function getFolderGroupStore(): FolderGroupStore {
  if (!folderGroupStore) {
    folderGroupStore = FolderGroupStore.forConfigDir(StorageLocations.getConfigDir());
  }
  return folderGroupStore;
}

export { hasValidatedAffiliation, uniqueValidatedClaim, type ValidatedAffiliationCapsule } from './project/project-context';

function mintCapsuleAffiliation(
  registry: ProjectRegistry,
  manager: WorkspaceCapsuleManager | null,
  capsule: WorkspaceCapsule,
  dataRoot: string,
  workspacePath: string,
): { project: ProjectRecord; workspace: WorkspaceRecord } {
  const name = capsule.name.trim() || path.basename(workspacePath) || 'Project';
  const project = registry.createProject(name, dataRoot);
  const workspace = registry.ensureInitialWorkspace(
    project.id,
    makeControlPlaneId('workspace'),
    workspacePath,
    dataRoot,
  );
  if (manager) {
    manager.setAffiliation(capsule.id, { projectId: project.id, workspaceId: workspace.id });
  } else {
    capsule.projectId = project.id;
    capsule.workspaceId = workspace.id;
    capsule.migrationMarker = 'explicit';
  }
  return { project, workspace };
}

function registerValidatedCapsule(
  capsule: ValidatedAffiliationCapsule,
  registry: ProjectRegistry,
  resolvedDataRoot: string,
): { registeredProject: number; registeredWorkspace: number } {
  const projectId = capsule.projectId;
  const workspaceId = capsule.workspaceId;
  const normalizedRoot = capsule.workspacePath && typeof capsule.workspacePath === 'string' && capsule.workspacePath.trim().length > 0
    ? path.resolve(capsule.workspacePath)
    : '';
  const capsuleTimestamp = typeof capsule.updatedAt === 'number' && capsule.updatedAt > 0
    ? capsule.updatedAt
    : (typeof capsule.createdAt === 'number' && capsule.createdAt > 0 ? capsule.createdAt : Date.now());

  let existingProject: ProjectRecord | undefined;
  try {
    existingProject = registry.getProject(projectId);
  } catch {
    existingProject = undefined;
  }

  let registeredProject = 0;
  if (!existingProject) {
    registry.registerProject({
      id: projectId,
      name: capsule.name || `Project-${projectId}`,
      dataRoot: resolvedDataRoot,
      state: 'open',
      createdAt: capsule.createdAt || capsuleTimestamp,
      updatedAt: capsuleTimestamp,
    });
    registeredProject = 1;
  } else if (existingProject.state !== 'open') {
    {
      // Closing is an owner decision (remove, or a registry purge). A capsule
      // re-registration is background bookkeeping and must never resurrect the
      // row — nor re-attach its workspace — or the closed project returns on the
      // next sync. Reopening a real project goes through createProject, which
      // matches the path on an explicit open.
      return { registeredProject, registeredWorkspace: 0 };
    }
  } else {
    const shouldUpdateProject =
      capsuleTimestamp > existingProject.updatedAt && Boolean(capsule.name) && capsule.name !== existingProject.name;
    if (shouldUpdateProject) {
      registry.registerProject({
        ...existingProject,
        name: capsule.name || existingProject.name,
        updatedAt: Math.max(existingProject.updatedAt, capsuleTimestamp),
      });
    }
  }

  let registeredWorkspace = 0;
  const existingWs = registry.findWorkspaceById(workspaceId);
  if (!existingWs) {
    registry.registerWorkspace({
      id: workspaceId,
      projectId,
      rootPath: normalizedRoot,
      state: 'attached',
      createdAt: capsule.createdAt || capsuleTimestamp,
      updatedAt: capsuleTimestamp,
    });
    registeredWorkspace = 1;
  } else {
    const rootMatches = process.platform === 'win32'
      ? existingWs.rootPath.toLowerCase() === normalizedRoot.toLowerCase()
      : existingWs.rootPath === normalizedRoot;

    if (rootMatches && existingWs.projectId === projectId && existingWs.state === 'attached') {
      return { registeredProject, registeredWorkspace };
    }

    if (!rootMatches && existingWs.updatedAt > capsuleTimestamp) {
      return { registeredProject, registeredWorkspace };
    }

    registry.registerWorkspace({
      ...existingWs,
      projectId,
      rootPath: normalizedRoot,
      state: 'attached',
      updatedAt: Math.max(existingWs.updatedAt, capsuleTimestamp),
    });
    registeredWorkspace = 1;
  }

  return { registeredProject, registeredWorkspace };
}

function duplicateKeeperRank(
  capsule: ValidatedAffiliationCapsule,
  existingRootKeys: ReadonlySet<string>,
  existingWsIds: ReadonlySet<string>,
  activeCapsuleId: string,
): number {
  const pathKey = typeof capsule.workspacePath === 'string' && capsule.workspacePath.trim().length > 0
    ? canonicalFolderKey(capsule.workspacePath)
    : '';
  const rootMatch = pathKey.length > 0 && existingRootKeys.has(pathKey);
  const wsIdMatch = existingWsIds.has(capsule.workspaceId);
  if (rootMatch && wsIdMatch) return 4;
  if (rootMatch) return 3;
  if (wsIdMatch) return 2;
  if (capsule.id === activeCapsuleId) return 1;
  return 0;
}

function selectDuplicateProjectKeeper(
  first: ValidatedAffiliationCapsule,
  rest: readonly ValidatedAffiliationCapsule[],
  projectId: string,
  registry: ProjectRegistry,
  activeCapsuleId: string,
): ValidatedAffiliationCapsule {
  let existingWorkspaces: WorkspaceRecord[] = [];
  try {
    existingWorkspaces = registry.listWorkspaces(projectId);
  } catch {
    existingWorkspaces = [];
  }
  const existingRootKeys = new Set<string>();
  const existingWsIds = new Set<string>();
  for (const ws of existingWorkspaces) {
    existingWsIds.add(ws.id);
    if (typeof ws.rootPath === 'string' && ws.rootPath.trim().length > 0) {
      existingRootKeys.add(canonicalFolderKey(ws.rootPath));
    }
  }

  let best = first;
  let bestRank = duplicateKeeperRank(first, existingRootKeys, existingWsIds, activeCapsuleId);
  for (const candidate of rest) {
    const rank = duplicateKeeperRank(candidate, existingRootKeys, existingWsIds, activeCapsuleId);
    if (rank !== bestRank) {
      if (rank > bestRank) {
        best = candidate;
        bestRank = rank;
      }
      continue;
    }
    if (candidate.updatedAt !== best.updatedAt) {
      if (candidate.updatedAt > best.updatedAt) {
        best = candidate;
      }
      continue;
    }
    if (candidate.createdAt !== best.createdAt) {
      if (candidate.createdAt < best.createdAt) {
        best = candidate;
      }
      continue;
    }
    if (candidate.id.localeCompare(best.id) < 0) {
      best = candidate;
    }
  }
  return best;
}

function selectLegacyCapsuleWinner(
  first: WorkspaceCapsule,
  rest: readonly WorkspaceCapsule[],
  activeCapsuleId: string,
): WorkspaceCapsule {
  let best = first;
  for (const candidate of rest) {
    if (candidate.id === activeCapsuleId && best.id !== activeCapsuleId) {
      best = candidate;
      continue;
    }
    if (best.id === activeCapsuleId && candidate.id !== activeCapsuleId) {
      continue;
    }
    if (candidate.updatedAt !== best.updatedAt) {
      if (candidate.updatedAt > best.updatedAt) {
        best = candidate;
      }
      continue;
    }
    if (candidate.createdAt !== best.createdAt) {
      if (candidate.createdAt > best.createdAt) {
        best = candidate;
      }
      continue;
    }
    if (candidate.id.localeCompare(best.id) < 0) {
      best = candidate;
    }
  }
  return best;
}

export function synchronizeCapsulesWithRegistry(
  capsules: WorkspaceCapsuleManager | WorkspaceCapsule[],
  registry: ProjectRegistry,
  dataRoot: string,
): { registeredProjects: number; registeredWorkspaces: number } {
  const manager = Array.isArray(capsules) ? null : capsules;
  const capsuleList = Array.isArray(capsules) ? capsules : capsules.list();
  const activeCapsuleId = manager?.getActive()?.id ?? '';
  const resolvedDataRoot = path.resolve(dataRoot);

  const validatedByProjectId = new Map<string, ValidatedAffiliationCapsule[]>();
  const unaffiliated: WorkspaceCapsule[] = [];

  for (const capsule of capsuleList) {
    if (hasValidatedAffiliation(capsule)) {
      const group = validatedByProjectId.get(capsule.projectId);
      if (group) {
        group.push(capsule);
      } else {
        validatedByProjectId.set(capsule.projectId, [capsule]);
      }
    } else {
      unaffiliated.push(capsule);
    }
  }

  const allProjects = registry.listProjects();
  const openProjectIds = new Set(
    allProjects
      .filter((project) => project.state === 'open' && project.id !== CONTROL_PLANE_DEFAULT_PROJECT_ID)
      .map((project) => project.id),
  );
  const closedProjectIds = new Set(
    allProjects
      .filter((project) => project.state !== 'open')
      .map((project) => project.id),
  );
  const claimedPathKeys = new Set<string>();
  for (const ws of registry.listAllWorkspaces()) {
    // An open project claims its folder only while the workspace is attached;
    // a closed project claims it regardless, because closing detaches the
    // workspace and the folder still belongs to the row the owner closed — a
    // legacy capsule sitting there must never mint a fresh project over it.
    if (openProjectIds.has(ws.projectId)) {
      if (ws.state !== 'attached') continue;
    } else if (!closedProjectIds.has(ws.projectId)) {
      continue;
    }
    if (typeof ws.rootPath === 'string' && ws.rootPath.trim().length > 0) {
      claimedPathKeys.add(canonicalFolderKey(ws.rootPath));
    }
  }

  let registeredProjects = 0;
  let registeredWorkspaces = 0;

  for (const [projectId, group] of validatedByProjectId) {
    const [first, ...rest] = group;
    if (!first) continue;

    if (rest.length === 0) {
      const counts = registerValidatedCapsule(first, registry, resolvedDataRoot);
      registeredProjects += counts.registeredProject;
      registeredWorkspaces += counts.registeredWorkspace;
      if (typeof first.workspacePath === 'string' && first.workspacePath.trim().length > 0) {
        claimedPathKeys.add(canonicalFolderKey(first.workspacePath));
      }
      continue;
    }

    const keeper = selectDuplicateProjectKeeper(first, rest, projectId, registry, activeCapsuleId);
    const keeperCounts = registerValidatedCapsule(keeper, registry, resolvedDataRoot);
    registeredProjects += keeperCounts.registeredProject;
    registeredWorkspaces += keeperCounts.registeredWorkspace;
    if (typeof keeper.workspacePath === 'string' && keeper.workspacePath.trim().length > 0) {
      claimedPathKeys.add(canonicalFolderKey(keeper.workspacePath));
    }

    for (const duplicate of group) {
      if (duplicate.id === keeper.id) continue;
      const normalizedRoot = duplicate.workspacePath && typeof duplicate.workspacePath === 'string' && duplicate.workspacePath.trim().length > 0
        ? path.resolve(duplicate.workspacePath)
        : '';
      const reassigned = mintCapsuleAffiliation(registry, manager, duplicate, resolvedDataRoot, normalizedRoot);
      registeredProjects++;
      registeredWorkspaces++;
      if (normalizedRoot) {
        claimedPathKeys.add(canonicalFolderKey(normalizedRoot));
      }
      console.warn(`[capsule-sync] duplicate projectId=${projectId}: kept capsule=${keeper.id} (${keeper.workspacePath}), reassigned capsule=${duplicate.id} (${duplicate.workspacePath}) to projectId=${reassigned.project.id} workspaceId=${reassigned.workspace.id}`);
    }
  }

  const legacyByPath = new Map<string, WorkspaceCapsule[]>();
  for (const capsule of unaffiliated) {
    if (capsule.migrationMarker === 'explicit') continue;
    if (typeof capsule.workspacePath !== 'string' || capsule.workspacePath.trim().length === 0) continue;
    const pathKey = canonicalFolderKey(capsule.workspacePath);
    if (claimedPathKeys.has(pathKey)) continue;
    const group = legacyByPath.get(pathKey);
    if (group) {
      group.push(capsule);
    } else {
      legacyByPath.set(pathKey, [capsule]);
    }
  }

  for (const [pathKey, candidates] of legacyByPath) {
    const [first, ...rest] = candidates;
    if (!first) continue;
    const winner = selectLegacyCapsuleWinner(first, rest, activeCapsuleId);
    const normalizedRoot = path.resolve(winner.workspacePath);
    mintCapsuleAffiliation(registry, manager, winner, resolvedDataRoot, normalizedRoot);
    registeredProjects++;
    registeredWorkspaces++;
    claimedPathKeys.add(pathKey);
  }

  return { registeredProjects, registeredWorkspaces };
}
/**
 * The shell this process opened for itself at launch. It is a convenience pointer
 * for launch-time sequencing (first paint, control-plane warm-up), never a routing
 * authority: every request resolves through the window directory below.
 */
let bootstrapShell: ProjectWindowShell | null = null;
/**
 * Shared services resolve a tab or a sender to its owning project window through
 * this directory. There is deliberately no "first window's host" here: a request
 * that cannot name the window it means is refused rather than served by whichever
 * window happened to be created first.
 */
const tabAuthorities = new TabAuthorityDirectory();
/** Whether an agent still holds a terminal; see `TabAuthorityDirectory.agentHoldsTerminal`. */
function agentHoldsTerminal(terminalId: string): boolean {
  const tm = TerminalManager.getInstance();
  return tabAuthorities.agentHoldsTerminal(terminalId, tm.sessionOwnerKey(terminalId), (id) => {
    const row = tm.getSession(id);
    return Boolean(row && row.state !== 'closed' && row.state !== 'exited');
  });
}
/**
 * Tab→host routing with the dead-binding degrade contract: an explicit id no live
 * host owns degrades per seam (never the ambient host's answer), an absent id is the
 * only input the ambient host answers, and every refusal carries a typed code.
 * `capsules` is read lazily — capsuleManager is only assigned during boot.
 */
const tabAmbient = new TabAmbientAuthority({
  directory: tabAuthorities,
  lookupAffiliation: id => capsuleManager?.lookupAffiliation(id),
  journal: recordLifecycleEvent,
});

/**
 * The registry's projects as a user knows them. The control plane's default lease is a lease
 * identity the runtime registers so it has somewhere to stand before any project exists; it is
 * not a project, owns no window and is never listed, offered, restored or adopted into.
 */
function listRegisteredProjects(): ProjectRecord[] {
  return projectRegistry.listProjects().filter((project) => project.id !== CONTROL_PLANE_DEFAULT_PROJECT_ID);
}
/** This app's own surfaces: a launch URL pointing at one is not a page to restore. */
const LOCAL_SURFACE_HOSTS = ['localhost:20128', 'localhost:20129', 'localhost:20130'];

/** A launch-time http(s) argument, when the caller supplied one. */
function launchUrlArgument(argv: readonly string[] = process.argv): string | undefined {
  return argv.find(
    (arg) => (arg.startsWith('http://') || arg.startsWith('https://')) && !LOCAL_SURFACE_HOSTS.some((local) => arg.includes(local)),
  );
}

/** Set once this process has handed its launch URL to the window that opened for it. */
let launchUrlConsumed = false;

/**
 * The launch URL, for the window this process launched for and no other.
 *
 * A launch argument describes the process start, not every window: taking it again for a
 * window opened minutes later would inject a tab for a URL the user passed at launch, in a
 * window that never asked for it.
 */
function consumeLaunchUrlArgument(): string | undefined {
  if (launchUrlConsumed) return undefined;
  const url = launchUrlArgument();
  if (!url) return undefined;
  launchUrlConsumed = true;
  return url;
}

/**
 * Test-only shells merged into the live-shell answer. `node --test` runs never reach
 * `createWindow()` (the Electron stub leaves `app.whenReady()` pending), so paths that
 * distinguish "a window is live" from "its host resolved" could never see the first
 * half. Module export only — unreachable from IPC, MCP or any renderer surface.
 */
const testingShells = new Set<ProjectWindowShell>();

/**
 * Register a shell-like as live (and, when given, its host) so `liveShellFor` /
 * `hostForOwnerKey` answer the same way they would for a real window. Omit the host to
 * model a live window whose host could not be resolved — the state removal must treat
 * as fail-closed rather than as "no window, nothing live to purge under". Returns the
 * unregister the test must run.
 */
export function installShellForTesting(shell: ProjectWindowShell, host?: NativeTabHost): () => void {
  testingShells.add(shell);
  if (host) tabAuthorities.register(shell, host);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    testingShells.delete(shell);
    if (host) tabAuthorities.unregister(shell);
  };
}

/** Live project shells, in the directory's registration order. */
function liveProjectShells(): ProjectWindowShell[] {
  const shells = projectWindows?.listShells() ?? [];
  for (const shell of testingShells) {
    if (!shell.window.isDestroyed()) shells.push(shell);
  }
  return shells;
}

/** The shell whose native window this is, or undefined when no shell owns it. */
function shellForBrowserWindow(window: Electron.BrowserWindow | null | undefined): ProjectWindowShell | undefined {
  if (!window || window.isDestroyed()) return undefined;
  return liveProjectShells().find((shell) => shell.window === window);
}

/** The live shell behind an owner key, or undefined when no window carries it. */
function liveShellFor(ownerKeyValue: string): ProjectWindowShell | undefined {
  return liveProjectShells().find((shell) => ownerKey(shell.owner) === ownerKeyValue);
}

/** Shells whose first-paint presentation is armed and has not run yet (at most 300 ms). */
const shellsAwaitingFirstPaint = new WeakSet<ProjectWindowShell>();

/**
 * Whether a person can see this shell, or is about to: shown (minimized counts — it sits
 * on the taskbar) or armed to show on its first paint. A shell created with `agent` intent is
 * never presented, so a window an agent reopened that way stays off-screen until someone opens it.
 */
function shellIsOnScreen(shell: ProjectWindowShell): boolean {
  const win = shell.window;
  if (!win.isDestroyed() && (win.isVisible() || win.isMinimized() || shellsAwaitingFirstPaint.has(shell))) {
    return true;
  }
  // A project that shows in the Terminal Manager is on screen when the manager is.
  if (isDockPreferred(shell)) {
    const manager = managerShell();
    return Boolean(manager && !manager.window.isDestroyed() && (manager.window.isVisible() || manager.window.isMinimized()));
  }
  return false;
}

/** The icon this build ships, resolved once for every window. */
let cachedAppIconPath: string | null | undefined;

function appIconPath(): string | undefined {
  if (cachedAppIconPath === undefined) {
    cachedAppIconPath = [
      path.join(__dirname, '..', '..', 'assets', 'icon.png'),
      path.join(process.cwd(), 'assets', 'icon.png'),
    ].find((candidate) => fs.existsSync(candidate)) ?? null;
  }
  return cachedAppIconPath ?? undefined;
}

/** Wire-form owner (contracts) to Main's window owner. An invalid id is refused, never repaired. */
function toWindowOwner(owner: ProjectWindowOwner): WindowOwner {
  return owner.kind === 'project'
    ? { kind: 'project', projectId: validateControlPlaneId(owner.projectId, 'project') }
    : { kind: 'unassigned' };
}

/**
 * The validated labels for a window's owner. A project's title and path come from
 * the capsule Main recorded for that project once that record's affiliation
 * validates — never from a page title or a renderer string — and an owner no
 * record describes keeps its stable id as its title with no path, rather than
 * borrowing another project's workspace.
 */
export function resolveWindowRecord(owner: WindowOwner): {
  title: string;
  pathLabel?: string;
  workspacePath?: string;
  capsuleId?: string;
  projectId?: string;
  workspaceId?: string;
} {
  // The shared window is the app's Terminal Manager: its title says so, while the owner key
  // keeps the stable `unassigned` identity everything else is keyed on.
  if (owner.kind !== 'project') return { title: 'Terminal Manager' };

  // Look for unambiguous matching capsule in capsule store
  // A lone validated record speaks for the project; two records claiming one project is
  // ambiguity, not a choice — until they are reconciled, the window shows its stable id and
  // claims no workspace. A lone record with no well-formed workspace id is the record an open
  // refuses (`uniqueValidatedClaim`), so it may not hand a window a path or a capsule tag the
  // registry never registered: such a project is described by the registry fallback below
  // alone, exactly as if no capsule store existed.
  const capsule = uniqueValidatedClaim(capsuleManager?.list() ?? [], owner.projectId);

  // 1. Registry workspace root (first in fallback order)
  let registryWorkspaceRoot: string | undefined;
  let registryWorkspaceId: string | undefined;
  try {
    const wsList = projectRegistry.listWorkspaces(owner.projectId);
    const attached = wsList.find((w) => w.state === 'attached' && w.rootPath && w.rootPath.trim().length > 0);
    if (attached) {
      registryWorkspaceRoot = attached.rootPath;
      registryWorkspaceId = attached.id;
    }
  } catch {}

  // 2. Affiliated capsule root (second in fallback order)
  // There is no third fallback to the process cwd: an owner no record describes keeps its stable
  // id as its title and claims no workspace (see the docblock above), rather than presenting the
  // application's own launch directory as the project's. Callers that need a working directory
  // still fall back on their own (the initial registry seeding below does exactly that).
  const workspacePath = registryWorkspaceRoot || capsule?.workspacePath;

  // Resolve title: capsule-derived label first, registry project name second, stable id fallback
  let title = owner.projectId;
  if (capsule?.name) {
    title = capsule.name;
  } else {
    try {
      const proj = projectRegistry.getProject(owner.projectId);
      if (proj?.name) title = proj.name;
    } catch {}
  }
  // Preference order for workspaceId: explicit capsule workspaceId wins, then registry workspaceId
  const workspaceId = capsule?.workspaceId || registryWorkspaceId;

  return {
    title,
    pathLabel: capsule?.workspacePath || workspacePath,
    workspacePath,
    capsuleId: capsule?.id,
    projectId: owner.projectId,
    workspaceId,
  };
}

/**
 * Whether Main holds a validated record for a project: the boot identity, an open
 * registry project, a capsule-claimed explicit project, or a window already open for it.
 * A renderer-supplied id no record carries is refused rather than opened under a
 * name the renderer invented.
 */
/**
 * Whether a project id names one the Manager/picker lists: a validated record
 * (`isKnownProjectId`) OR a registry record still stored after close — the appearance
 * controls the stored sections render must answer to the same ids the inventory shows.
 */
function isListedProjectId(projectId: string): boolean {
  if (isKnownProjectId(projectId)) return true;
  try {
    return Boolean(projectRegistry.getProject(projectId));
  } catch {
    return false;
  }
}

export function isKnownProjectId(projectId: string): boolean {
  // The control plane's default lease is not a project (see `listRegisteredProjects`).
  if (projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID) return false;
  // Branch A: Registry open (project exists in shared ProjectRegistry and state is 'open')
  try {
    const project = projectRegistry.getProject(projectId);
    if (project.state === 'open') return true;
  } catch {}
  // Branch B: one capsule claims this project and carries a validated affiliation — the same
  // evidence the synchronizer registers from, so an incomplete record (a persisted 'explicit'
  // marker with no workspace id) cannot authorize an open the registry knows nothing about.
  if (uniqueValidatedClaim(capsuleManager?.list() ?? [], projectId)) return true;
  return liveProjectShells().some((shell) => shell.owner.kind === 'project' && shell.owner.projectId === projectId);
}

/**
 * The ports `resolveProjectContext` reads: the live capsule store and the durable registry.
 * Terminal/tab ports stay unset — this resolver only ever answers owner-key and project-id
 * subjects from the two stores.
 */
const projectContextPorts: ProjectContextPorts = {
  capsules: () => capsuleManager?.list() ?? [],
  registry: projectRegistry,
};

/** Resolve transfer ownership from project identity; ambiguous capsule claims never become a capsule-less destination. */
function resolveProjectAssignment(projectId: string): { capsuleId?: string } | undefined {
  if (!isKnownProjectId(projectId)) return undefined;
  const context = resolveProjectContext(projectContextPorts, { kind: 'projectId', projectId });
  if (context.kind !== 'project') return undefined;
  if (context.claim === 'ambiguous' || context.claim === 'invalid') return undefined;
  return context.capsuleId ? { capsuleId: context.capsuleId } : {};
}

/**
 * A terminal click opens in the window that owns that exact session's project, never the focused
 * host. The click is the person's own action, so the page is then brought into view: a project
 * that lives in the Terminal Manager switches the manager to its Web tab (owner Tài, 02/12/2026:
 * "Ấn mở nó ko tự mở vô tab Web"), a detached one raises its own window.
 */
async function openTerminalLinkInOwner(ownerKeyValue: string, url: string): Promise<boolean> {
  if (!ownerKeyValue || typeof url !== 'string' || !url) return false;
  let shell = liveShellFor(ownerKeyValue);
  if (!shell) {
    const parsedOwner = parseOwnerKey(ownerKeyValue);
    // A session stamped `project:X` opens in that project's own window, reopened when it is
    // closed; 'unassigned' keeps its own Terminal Manager shell. Any other key names no window.
    const shellOwner: WindowOwner | null = parsedOwner.kind === 'project'
      ? { kind: 'project', projectId: parsedOwner.projectId }
      : parsedOwner.kind === 'unassigned'
        ? { kind: 'unassigned' }
        : null;
    if (!shellOwner) return false;
    if (shellOwner.kind === 'project' && !isKnownProjectId(shellOwner.projectId)) return false;
    assertApplicationAdmitsWork(closeReservations, 'Open terminal link owner');
    shell = (await ensureProjectWindow(shellOwner, 'user')).shell;
  }
  const host = tabAuthorities.hostForShell(shell);
  if (!host) return false;
  if (!host.canHostTabs()) {
    // The Terminal Manager has no page area: the link opens in the project window the user
    // was last in, or in the project they pick when none is open.
    const projectShell = projectShellForExternalUrl();
    const projectHost = projectShell ? tabAuthorities.hostForShell(projectShell) : undefined;
    if (projectShell && projectHost) return openAndPresent(projectShell, projectHost, url);
    void openUrlInPickedProject(url, BrowserWindow.getFocusedWindow());
    return true;
  }
  return openAndPresent(shell, host, url);
}

function openAndPresent(shell: ProjectWindowShell, host: NativeTabHost, url: string): boolean {
  if (!host.createTab(url)) return false;
  focusShellWindow(shell);
  return true;
}

/**
 * The host a shared service acts on when the call names neither a tab nor a sender —
 * see TabAmbientAuthority.ambientHostOrThrow; refusals are typed TARGET_REQUIRED.
 */
function ambientHostOrThrow(projectId?: string): NativeTabHost {
  return tabAmbient.ambientHostOrThrow(projectId);
}

/**
 * The same host, or null when no window is live — a legitimately empty process rather
 * than an error for callers that only need a window-shaped object for a process-wide
 * derivation.
 */
function sharedServiceHost(): NativeTabHost | null {
  const focused = shellForBrowserWindow(BrowserWindow.getFocusedWindow());
  const shell = focused ?? bootstrapShell ?? liveProjectShells()[0];
  if (shell) {
    const host = tabAuthorities.hostForShell(shell);
    if (host) return host;
  }
  return tabAuthorities.hosts()[0] ?? null;
}

/**
 * A host for a call whose subject is the process, not a window: partition naming,
 * cookie migration, housekeeping, the device-preset catalog. Every live window
 * answers those identically, so any host will do and none is preferred as "the"
 * window; a process with no window has nothing to derive from and refuses.
 */
function sharedServiceHostOrThrow(): NativeTabHost {
  const host = sharedServiceHost();
  if (!host) throw new Error('No project window is live, so no tab host can serve this request');
  return host;
}

/**
 * The project window that owns a tab — see TabAmbientAuthority.hostForTabOrBootstrap.
 * A tab no live window owns refuses TARGET_STALE rather than falling back to the
 * ambient host; only a call carrying no tab id consults it.
 */
function hostForTabOrBootstrap(tabId: string | undefined, projectId?: string): NativeTabHost {
  return tabAmbient.hostForTabOrBootstrap(tabId, projectId);
}
/**
 * The host for a read/recovery seam, or undefined when the named tab is dead — see
 * TabAmbientAuthority.hostForTabOrDegrade. Callers degrade to the value a live host
 * returns for an unknown id.
 */
function hostForTabOrDegrade(tabId: string | undefined, seam: string, projectId?: string): NativeTabHost | undefined {
  return tabAmbient.hostForTabOrDegrade(tabId, seam, projectId);
}
let bridgeServer: BridgeServer | null = null;
let windowStateManager: WindowStateManager | null = null;
let controlPlane: ControlPlaneRuntime | null = null;
let browserPort: BrowserControlPort | null = null;
let cockpitPort: CockpitPort | null = null;
let deviceAdapter: IosDeviceAdapter | null = null;
let terminalDaemonInitialized = false;
/** Hosts already given the control plane; attaching twice would re-run its device query. */
const hostsWithControlPlane = new WeakSet<NativeTabHost>();
let profileLease: ProfileLease | null = null;
let bootSafeStart = false;
let runStateService: RunStateService | null = null;
const executionBackends = new Map<string, ExecutionBackend>();
function resolveRunBackend(backendId: string): ExecutionBackend | undefined {
  return executionBackends.get(backendId);
}
export function registerExecutionBackend(backend: ExecutionBackend): void {
  executionBackends.set(backend.id, backend);
}
let localIpcServer: LocalIpcServer | null = null;
// Identity journal: written BEFORE the lock is requested so a process that loses it still
// leaves a record of the profile it chose. Never allowed to fail the boot.
let bootIdentityJournalPath: string | null = null;
try {
  bootIdentityJournalPath = path.join(StorageLocations.getRuntimeDir(), BOOT_IDENTITY_JOURNAL_FILE);
  appendBootIdentity(bootIdentityJournalPath, {
    pid: process.pid,
    ppid: process.ppid,
    userData: persistentUserData,
    dataRoot: StorageLocations.getDataRoot(),
    bridgePort: null,
    argv: process.argv.slice(1),
    gotLock: null,
  });
} catch {
  bootIdentityJournalPath = null;
}

/**
 * Exits (after relaunching onto the interactive desktop when it can) when the live app booted on
 * a hidden desktop, e.g. launched from an agent sandbox. Returns true when the process is exiting.
 */
function leaveHiddenDesktop(): boolean {
  const desktop = currentDesktop();
  const liveDataRoot =
    path.resolve(StorageLocations.getDataRoot()).toLowerCase() === path.resolve(StorageLocations.resolveDefaultDataRoot()).toLowerCase();
  const action = hiddenDesktopBootAction({ desktop, argv: process.argv, liveDataRoot, quitRequest: quitRequestMode(process.argv) !== null });
  if (action === 'run') return false;
  let relaunchStatus: number | null = null;
  if (action === 'relaunch') {
    app.releaseSingleInstanceLock();
    relaunchStatus = relaunchOnInteractiveDesktop(process.argv, process.cwd());
  }
  recordLifecycleEvent('boot.hidden-desktop', { station: desktop?.station, desktop: desktop?.desktop, action, relaunchStatus }, { sync: true });
  console.error(`[antifan] Booted on hidden desktop ${desktop?.station}\\${desktop?.desktop}; ${action === 'relaunch' ? `relaunched on WinSta0\\Default (status ${relaunchStatus})` : 'not running hidden'}. Exiting.`);
  app.exit(0);
  return true;
}
// Enforce single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (bootIdentityJournalPath) appendBootIdentity(bootIdentityJournalPath, { pid: process.pid, gotLock: gotTheLock });
if (!gotTheLock) {
  const failOnContention = process.env.ANTIFAN_FAIL_ON_LOCK_CONTENTION === '1';
  const exitCode = singleInstanceLockExitCode(gotTheLock, failOnContention);
  console.error(`[antifan] Another instance is already running (${IS_DEV ? 'DEV' : 'PROD'}). Exiting with code ${exitCode}.`);
  app.exit(exitCode ?? 0);
} else if (leaveHiddenDesktop()) {
  // Exiting: the app never runs on a desktop the owner cannot see.
} else {
  app.on('second-instance', (_event, commandLine) => {
    // A second launch is a user action in an already running process: bring the window the
    // user is working in forward and route its URL argument to a window that can show it.
    // A URL opens in the project window focused most recently (never the Terminal Manager,
    // which has no page area); with no project window the user picks the project. A
    // process with no shell ignores the launch instead of resurrecting a global one.
    // A quit request is not a launch: it must be honoured even with no live shell (a process
    // whose windows are all closed is exactly the one a restart script needs to end cleanly).
    if (quitRequestMode(commandLine) === 'force') {
      recordLifecycleEvent('second-instance.quit-request', { mode: 'force', liveShells: liveProjectShells().length });
      requestApplicationQuit('second-instance-force-quit', { force: true });
      return;
    }
    if (isQuitRequestArgv(commandLine)) {
      recordLifecycleEvent('second-instance.quit-request', { mode: 'graceful', liveShells: liveProjectShells().length });
      requestApplicationQuit('second-instance-quit', {
        idleReleaseMinutes: quitIdleMinutes(commandLine),
        restart: quitRequestRestart(commandLine),
      });
      return;
    }
    const shells = liveProjectShells();
    if (shells.length === 0) return;
    const urlArg = launchUrlArgument(commandLine);
    const urlTarget = urlArg ? projectShellForExternalUrl() : undefined;
    const target = urlTarget ?? shellForBrowserWindow(BrowserWindow.getFocusedWindow()) ?? shells[0]!;
    focusShellWindow(target);

    if (!urlArg) return;
    if (urlTarget) {
      try {
        tabAuthorities.hostForShell(urlTarget)?.createTab(urlArg);
      } catch (err) {
        recordLifecycleEvent('launch-url.dropped', { reason: 'tab-refused', detail: redactCredentials(String(err)) });
      }
      return;
    }
    void openUrlInPickedProject(urlArg, target.window);
  });
}

// Benchmark-mode-only telemetry (ANTIFAN_BENCHMARK=1 / --benchmark). Disabled
// in normal startup; emits startup milestones and event-loop delay samples.
const ownsElectronInstance = app.hasSingleInstanceLock();
const benchmarkStopEventLoop = startEventLoopDelayMonitor();
recordBenchmark({ surface: 'startup', name: 'bootstrap' });
/**
 * Process-type aggregation hides which process actually grew: every renderer is
 * reported as `Tab`, so a window-chrome leak and a page-renderer leak look
 * identical. The per-process rows below keep the PID and attach the role of every
 * WebContents living in that process, which is what makes a memory series
 * attributable (chrome view vs a named tab) instead of anonymous.
 *
 * Two Electron behaviours shape this: `WebContentsView`-backed pages report type
 * `window`, the same type as app chrome, and every `file://` view is one site, so
 * the toolbar, the terminal sidebar and the backdrop share a single renderer
 * process. The app views are therefore named by file and joined when they share a
 * process, rather than being resolved to one arbitrary winner.
 */
function collectWebContentsSummaryByRole(): WebContentsSummary {
  const desktopTabIds = new Set<number>();
  const mobileTabIds = new Set<number>();
  const toolbarIds = new Set<number>();
  const terminalIds = new Set<number>();
  const overlayIds = new Set<number>();
  const windowIds = new Set<number>();

  for (const host of tabAuthorities.hosts()) {
    if (typeof host.collectLiveWebContentsRoleIds !== 'function') continue;
    const roleIds = host.collectLiveWebContentsRoleIds();
    for (const id of roleIds.desktopTabIds) desktopTabIds.add(id);
    for (const id of roleIds.mobileTabIds) mobileTabIds.add(id);
    for (const id of roleIds.chromeByRole.toolbar) toolbarIds.add(id);
    for (const id of roleIds.chromeByRole.sidebar) terminalIds.add(id);
    for (const id of roleIds.chromeByRole.frameBackdrop) overlayIds.add(id);
    for (const id of roleIds.chromeByRole.window) windowIds.add(id);
  }
  for (const shell of liveProjectShells()) {
    const safeAdd = (set: Set<number>, wc: Electron.WebContents | null | undefined): void => {
      try {
        if (wc && !wc.isDestroyed()) set.add(wc.id);
      } catch {}
    };
    safeAdd(toolbarIds, shell.toolbarView?.webContents);
    safeAdd(terminalIds, shell.sidebarView?.webContents);
    safeAdd(overlayIds, shell.frameBackdropView?.webContents);
    safeAdd(windowIds, shell.window?.webContents);
  }

  const byType: Record<string, number> = {};
  const byRole: Record<string, number> = {
    'tab-desktop': 0,
    'tab-mobile': 0,
    toolbar: 0,
    overlay: 0,
    terminal: 0,
    window: 0,
    other: 0,
  };
  let total = 0;
  for (const wc of webContents.getAllWebContents()) {
    if (!wc || wc.isDestroyed()) continue;
    total += 1;
    let kind = 'unknown';
    try {
      if (typeof wc.getType === 'function') kind = wc.getType() || 'unknown';
    } catch {}
    byType[kind] = (byType[kind] ?? 0) + 1;

    const id = wc.id;
    let role = 'other';
    if (desktopTabIds.has(id)) role = 'tab-desktop';
    else if (mobileTabIds.has(id)) role = 'tab-mobile';
    else if (toolbarIds.has(id)) role = 'toolbar';
    else if (terminalIds.has(id)) role = 'terminal';
    else if (overlayIds.has(id)) role = 'overlay';
    else if (windowIds.has(id)) role = 'window';
    byRole[role] = (byRole[role] ?? 0) + 1;
  }
  return { total, byType, byRole };
}

export interface LiveWebContentsRoleEntry {
  role: string;
  url: string;
}

export function collectLiveWebContentsRoles(
  hosts: Iterable<NativeTabHost>,
  shells: Iterable<{
    toolbarView?: { webContents?: Electron.WebContents } | null;
    sidebarView?: { webContents?: Electron.WebContents } | null;
    frameBackdropView?: { webContents?: Electron.WebContents } | null;
  }>,
  allWebContents: readonly Electron.WebContents[] = (() => {
    try {
      return webContents.getAllWebContents();
    } catch {
      return [];
    }
  })(),
): Map<number, LiveWebContentsRoleEntry> {
  const collected = new Map<number, { roles: string[]; url: string }>();
  // Every project shell's chrome is a 'window' role. With several windows live the
  // per-process row has to name all of them, not one global window that may already
  // be gone: a closed project must not hide its sibling's renderer from the series.
  const chromeWcIds = new Set<number>();
  for (const shell of shells) {
    for (const view of [shell.toolbarView, shell.sidebarView, shell.frameBackdropView]) {
      const chromeWc = view?.webContents;
      if (chromeWc && !chromeWc.isDestroyed()) chromeWcIds.add(chromeWc.id);
    }
  }
  const push = (wc: Electron.WebContents, label: string) => {
    let pid = 0;
    try {
      pid = wc.getOSProcessId();
    } catch {
      return;
    }
    if (!pid) return;
    const entry = collected.get(pid) ?? { roles: [], url: '' };
    if (!entry.roles.includes(label) && entry.roles.length < 4) entry.roles.push(label);
    if (!entry.url) {
      try {
        entry.url = wc.getURL().slice(0, 160);
      } catch {}
    }
    collected.set(pid, entry);
  };
  for (const host of hosts) {
    for (const tab of host.getTabList()) {
      if (tab.hibernated === true) continue;
      for (const pane of ['desktop', 'mobile'] as const) {
        const wc = host.peekTabWebContents(tab.id, pane);
        if (!wc || wc.isDestroyed()) continue;
        push(wc, `tab:${tab.id.slice(0, 8)}${pane === 'mobile' ? ':mobile' : ''}`);
      }
    }
  }
  for (const wc of allWebContents) {
    if (wc.isDestroyed()) continue;
    if (chromeWcIds.has(wc.id)) {
      push(wc, 'window');
      continue;
    }
    let already = false;
    let pid = 0;
    try {
      pid = wc.getOSProcessId();
      already = pid > 0 && (collected.get(pid)?.roles.length ?? 0) > 0;
    } catch {
      continue;
    }
    if (!pid) continue;
    // A renderer process can host several WebContents (`process-per-site` plus the
    // renderer process limit). A pid already named as a tab page or as the window
    // keeps that name — it is the more specific one. A pid that only carries app
    // chrome views still admits this one, because every `file://` view is one site
    // and the toolbar, the terminal sidebar and the backdrop normally share a single
    // renderer: dropping the later views would label the shared process after
    // whichever view happened to be enumerated first.
    if (already) {
      const existingRoles = collected.get(pid)?.roles ?? [];
      const namedAsTabOrWindow = existingRoles.some((role) => role.startsWith('tab:') || role === 'window');
      if (namedAsTabOrWindow) continue;
    }
    let label = `other:${wc.getType()}`;
    try {
      const rawUrl = wc.getURL();
      const file = path.basename(new URL(rawUrl).pathname).replace(/\.html?$/i, '');
      if (file && file !== 'blank' && !rawUrl.startsWith('data:')) label = `chrome:${file}`;
    } catch {}
    push(wc, label);
  }
  const roles = new Map<number, LiveWebContentsRoleEntry>();
  for (const [pid, entry] of collected) {
    roles.set(pid, {
      role: entry.roles.join('+') || 'unresolved',
      url: entry.url,
    });
  }
  return roles;
}

function describeLiveWebContentsRoles(): Map<number, LiveWebContentsRoleEntry> {
  return collectLiveWebContentsRoles(tabAuthorities.hosts(), liveProjectShells());
}

export function buildHotProcessLogRecord(
  metric: { pid: number; type: string },
  roles: ReadonlyMap<number, LiveWebContentsRoleEntry>,
  cpuPct: number,
  privateMB: number,
): Record<string, unknown> {
  const roleInfo = roles.get(metric.pid);
  const role = roleInfo?.role ?? '';
  return {
    targetPid: metric.pid,
    type: metric.type,
    cpuPct,
    privateMB,
    role,
    url: roleInfo?.url ?? '',
  };
}

/** Samples Electron app metrics per process type; benchmark mode only. */
function recordProcessMetrics(label: string, withPerProcess = false): void {
  if (!isBenchmarkEnabled()) return;
  try {
    const roles = withPerProcess ? describeLiveWebContentsRoles() : null;
    const appMetrics = app.getAppMetrics();
    const byType: Record<string, { processes: number; workingSetKB: number; privateBytesKB: number }> = {};
    for (const metric of appMetrics) {
      const key = metric.type || 'Unknown';
      const agg = byType[key] ?? (byType[key] = { processes: 0, workingSetKB: 0, privateBytesKB: 0 });
      agg.processes += 1;
      agg.workingSetKB += metric.memory?.workingSetSize ?? 0;
      agg.privateBytesKB += metric.memory?.privateBytes ?? 0;
    }
    const breakdown: Record<string, unknown> = {};
    for (const [type, agg] of Object.entries(byType)) breakdown[type] = agg;
    recordBenchmark({
      surface: 'process',
      name: label,
      extra: {
        breakdown,
        processes: roles
          ? appMetrics.map((metric) => ({
              pid: metric.pid,
              type: metric.type,
              workingSetKB: metric.memory?.workingSetSize ?? 0,
              privateBytesKB: metric.memory?.privateBytes ?? 0,
              role: roles.get(metric.pid)?.role ?? '',
              url: roles.get(metric.pid)?.url ?? '',
            }))
          : undefined,
        mainRssKB: process.memoryUsage().rss / 1024,
      },
    });
  } catch {}
}

/**
 * A soak can run for hours; sampling only at first paint and shutdown leaves the
 * growth between them unobserved per process. One sample per minute, benchmark
 * mode only.
 */
const PROCESS_METRICS_INTERVAL_MS = 60_000;
let processMetricsTimer: NodeJS.Timeout | null = null;
function startProcessMetricsSampling(): void {
  if (!isBenchmarkEnabled() || processMetricsTimer) return;
  processMetricsTimer = setInterval(() => recordProcessMetrics('periodic', true), PROCESS_METRICS_INTERVAL_MS);
  processMetricsTimer.unref?.();
}
function stopProcessMetricsSampling(): void {
  if (!processMetricsTimer) return;
  clearInterval(processMetricsTimer);
  processMetricsTimer = null;
}

/**
 * Which page is burning a core, always answered.
 *
 * With dozens of project windows the usual "the app is slow" is one tab: a page that never throttles
 * (video, an animation loop, a runaway dashboard) keeps its renderer busy and, through it, the GPU
 * process every window composites with. Benchmark mode has recorded the pid -> role/url map, but it
 * is off by default, so the one line that identifies the culprit was never there when it mattered.
 * This samples app metrics once a minute and writes a `perf.hotProcess` line per process above the
 * thresholds: a sampled value, no listener, no polling of WebContents.
 *
 * `ProcessMetric.cpu.percentCPUUsage` is normalized to the WHOLE machine (measured with
 * `E:/tmp/af-cpu-scale.cjs`: one core pinned for 3 s on an 8-core box reads 11.2, i.e. 100/8), while
 * every other CPU number this project prints is per core. Comparing the raw value against a 50/40
 * threshold meant "half of the entire machine" and the line never fired for the very tabs that pin a
 * core, so the scale is converted once here and the thresholds keep their documented meaning.
 */
const HOT_PROCESS_INTERVAL_MS = 60_000;
const HOT_PROCESS_IDLE_INTERVAL_MS = 180_000;
const HOT_PROCESS_CPU_PCT = 50;
const HOT_GPU_CPU_PCT = 40;
const HOT_CPU_CORES = Math.max(1, os.cpus().length);
const perfBeatLagWindow = new BeatLagWindow();
let perfLedger: PerfLedger | null = null;
let latestRunStates: RunCardState[] = [];
let hotProcessTimer: NodeJS.Timeout | null = null;
let hotProcessReportingActive = false;

function collectChromeRendererPids(allWc: readonly Electron.WebContents[]): ChromeRendererPids {
  const standalonePids = new Set<number>();
  const toolbarPids = new Set<number>();
  const recordPid = (wc: Electron.WebContents | null | undefined, target: Set<number>): void => {
    if (!wc || wc.isDestroyed()) return;
    try {
      const pid = wc.getOSProcessId();
      if (pid > 0) target.add(pid);
    } catch {}
  };
  try {
    for (const shell of liveProjectShells()) {
      recordPid(shell.sidebarView?.webContents, standalonePids);
      recordPid(shell.toolbarView?.webContents, toolbarPids);
    }
  } catch {}
  for (const wc of allWc) {
    if (wc.isDestroyed()) continue;
    try {
      const kind = classifyChromeRendererUrl(wc.getURL());
      if (kind === 'standalone') recordPid(wc, standalonePids);
      else if (kind === 'toolbar') recordPid(wc, toolbarPids);
    } catch {}
  }
  return { standalonePids, toolbarPids };
}

function sampleTerminalAndWorkerCounts(): {
  terminalSessions: number | null;
  terminalSessionsTotal: number | null;
  leaderWorkers: number | null;
  activeRuns: number | null;
} {
  // Read in-memory RunStateService projection rather than rescanning disk on every minute tick.
  const activeRuns = runStateService ? latestRunStates.filter((r) => r.state === 'running' && !r.stale).length : null;
  try {
    const sessions = TerminalManager.getInstance().listSessions() as SessionSummary[];
    const terminalSessions = sessions.filter((s) => s && s.state === 'running').length;
    const terminalSessionsTotal = sessions.filter((s) => s && s.state !== 'closed').length;
    const leaderRegistry = LeaderRegistry.getInstance();
    const leaderWorkers = sessions.filter(
      (s) => s && s.state === 'running' && typeof s.id === 'string' && leaderRegistry.workerOf(s.id) !== undefined,
    ).length;
    return { terminalSessions, terminalSessionsTotal, leaderWorkers, activeRuns };
  } catch {
    return { terminalSessions: null, terminalSessionsTotal: null, leaderWorkers: null, activeRuns };
  }
}

function areAllBrowserWindowsHiddenOrMinimized(): boolean {
  try {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length === 0) return true;
    return windows.every((win) => win.isDestroyed() || !win.isVisible() || win.isMinimized());
  } catch {
    return false;
  }
}

function startHotProcessReporting(): void {
  if (hotProcessTimer || hotProcessReportingActive) return;
  hotProcessReportingActive = true;
  if (!perfLedger) perfLedger = new PerfLedger();
  let prevCpuTotals: CpuTotals | null = null;
  try {
    prevCpuTotals = readCpuTotals();
  } catch {}

  const scheduleNext = (delayMs: number): void => {
    if (!hotProcessReportingActive) return;
    hotProcessTimer = setTimeout(runTick, delayMs);
    hotProcessTimer.unref?.();
  };

  const runTick = (): void => {
    hotProcessTimer = null;
    if (!hotProcessReportingActive) return;
    const now = Date.now();
    let metrics: Electron.ProcessMetric[] = [];
    try {
      metrics = app.getAppMetrics();
    } catch {}
    const perCore = (metric: Electron.ProcessMetric): number => (metric.cpu?.percentCPUUsage ?? 0) * HOT_CPU_CORES;
    const hot = metrics.filter((m) => {
      const cpu = perCore(m);
      return cpu >= (m.type === 'GPU' ? Math.min(HOT_PROCESS_CPU_PCT, HOT_GPU_CPU_PCT) : HOT_PROCESS_CPU_PCT);
    });
    let hotSummary: HotProcessSummary[] = [];
    if (hot.length > 0) {
      const roles = describeLiveWebContentsRoles();
      const summaries: HotProcessSummary[] = [];
      for (const metric of hot) {
        const cpuPct = Math.round(perCore(metric) * 10) / 10;
        const privateMB = Math.round((metric.memory?.privateBytes ?? 0) / 1024);
        const role = roles.get(metric.pid)?.role ?? '';
        recordLifecycleEvent('perf.hotProcess', buildHotProcessLogRecord(metric, roles, cpuPct, privateMB));
        summaries.push({ pid: metric.pid, type: metric.type, cpuPct, privateMB, role });
      }
      summaries.sort((a, b) => b.cpuPct - a.cpuPct);
      hotSummary = summaries.slice(0, 8);
    }

    let webContentsCount: number | null = null;
    let allWc: Electron.WebContents[] = [];
    try {
      allWc = webContents.getAllWebContents();
      webContentsCount = allWc.filter((wc) => !wc.isDestroyed()).length;
    } catch {}
    const chromePids = collectChromeRendererPids(allWc);

    let tabCount: number | null = null;
    try {
      tabCount = tabAuthorities.hosts().reduce((acc, h) => acc + (typeof h.getTabCount === 'function' ? h.getTabCount() : h.getTabList().length), 0);
    } catch {}

    let machineCpuPct: number | null = null;
    try {
      const currCpuTotals = readCpuTotals();
      machineCpuPct = computeMachineCpuPct(prevCpuTotals, currCpuTotals);
      prevCpuTotals = currCpuTotals;
    } catch {}

    const freeRamMB = Math.round(os.freemem() / (1024 * 1024));
    const totalRamMB = Math.round(os.totalmem() / (1024 * 1024));
    const { terminalSessions, terminalSessionsTotal, leaderWorkers, activeRuns } = sampleTerminalAndWorkerCounts();
    const { gpuCpuPct, gpuPrivateMB, standaloneCpuPct, toolbarCpuPct, chromeSharedProcess } = extractRendererAndGpuPerf(
      metrics,
      HOT_CPU_CORES,
      chromePids,
    );
    const beatLag = perfBeatLagWindow.drain();

    void perfLedger?.append({
      iso: new Date(now).toISOString(),
      ts: now,
      pid: process.pid,
      machineCpuPct,
      cpuCores: HOT_CPU_CORES,
      freeRamMB,
      totalRamMB,
      terminalSessions,
      terminalSessionsTotal,
      leaderWorkers,
      activeRuns,
      webContentsCount,
      tabCount,
      gpuCpuPct,
      gpuPrivateMB,
      standaloneCpuPct,
      toolbarCpuPct,
      chromeSharedProcess,
      beatLagP95Ms: beatLag.p95Ms,
      beatLagMaxMs: beatLag.maxMs,
      beatLagSamples: beatLag.count,
      ...(hotSummary.length > 0 ? { hot: hotSummary } : {}),
    });

    const isIdleWindowState = activeRuns === 0 && areAllBrowserWindowsHiddenOrMinimized();
    scheduleNext(isIdleWindowState ? HOT_PROCESS_IDLE_INTERVAL_MS : HOT_PROCESS_INTERVAL_MS);
  };

  scheduleNext(HOT_PROCESS_INTERVAL_MS);
}

function stopHotProcessReporting(): void {
  hotProcessReportingActive = false;
  if (!hotProcessTimer) return;
  clearTimeout(hotProcessTimer);
  hotProcessTimer = null;
}

/** Per-window wiring outcome. `created` distinguishes a new window from a join. */
interface ProjectWindowRuntime {
  shell: ProjectWindowShell;
  host: NativeTabHost;
  created: boolean;
}

/**
 * Give one window's host the shared services that exist at this moment. Called when
 * a host is created and again when a service it was too early for comes up, so a
 * window opened later is never left without the control plane or the viewport gate.
 */
function attachSharedServices(host: NativeTabHost): void {
  if (controlPlane && !hostsWithControlPlane.has(host)) {
    hostsWithControlPlane.add(host);
    // setControlPlane also re-reads the phone status; the explicit pass after the
    // device surface registers covers hosts that were attached before it existed.
    host.setControlPlane(controlPlane);
  }
  if (browserPort) host.setViewportGate(browserPort.viewportGate);
  // The terminal hand-over needs one fact this host cannot compute for itself: whether the
  // window a row is being moved to currently exists. Main owns that directory, so it is read
  // through this seam — the same shape as the close reservations above — and never by opening
  // a window from the tab host.
  host.setOwnerWindowPresence((ownerKeyValue) => liveShellFor(ownerKeyValue) !== undefined);
  // An `agent:` row is the agent's only while some tab still holds it, and the tab may sit in any
  // window, so the answer is Main's directory-wide one rather than this host's own tabs.
  host.setAgentTerminalHold(agentHoldsTerminal);
  host.setProjectAssignmentResolver(resolveProjectAssignment);
  host.setTerminalLinkOpener(openTerminalLinkInOwner);
  host.setSpaceWindowOpener(openSpaceWindow);
  if (runStateService) {
    host.setRunStateService(runStateService);
  }
  host.setRunBackendResolver(resolveRunBackend);
}

/**
 * The one close-admission table for the whole process, shared by every consumer that can
 * bind a page or admit work onto one (see `setCloseAdmission` on the tab host, the
 * attachment registry, the capability transport and the browser-control port). One
 * instance is what makes a reservation mean something: a page inside an async close
 * window refuses new bindings and new work from every path, and the operations those
 * paths admitted are what the close gate measures instead of guessing.
 */
const closeReservations = new PageCloseReservations();
/** Last close report per owner key, so the live probe can read the shipping path's own words. */
const lastCloseReports = new Map<string, CloseReport>();
/** Last coordinated quit report, for the same reason. */
let lastQuitReport: QuitReport | null = null;

/** The project window that presents this page, or undefined when no live host owns it. */
function ownerKeyOfPage(tabId: string): string | undefined {
  const owner = tabAuthorities.hostForTab(tabId)?.windowOwnerKey();
  return owner && owner.length > 0 ? owner : undefined;
}

/**
 * Destroy exactly one page through the host that presents it. `unknown` is the honest
 * answer for a page no live host claims: there is no terminator to ask, and a close
 * attempt must not read that silence as success.
 */
function closePageInOwningHost(tabId: string, force = false): Promise<PageCloseOutcome> {
  const host = tabAuthorities.hostForTab(tabId);
  if (!host) return Promise.resolve('unknown');
  return host.closePage(tabId, force);
}

/**
 * The auxiliary windows an application quit must also close: one host's terminal windows
 * (the sidebar popout and any extra workbench window). They are not project shells — no
 * project snapshot claims them — but they are the user's own windows, so an orderly quit
 * closes them and honours a veto in one instead of tearing services down underneath it.
 *
 * They are found through the host's own surface lookup, never a window census by title:
 * a webContents a live host answers `terminalPopout` for is a terminal window that host
 * owns. Capture hosts are deliberately absent — they are non-closable capture windows
 * whose views belong to a host, and destroying that host is what destroys them, which the
 * committed shutdown already does.
 */
function terminalWindowCloseSurfaces(): CloseSurface[] {
  const surfaces: CloseSurface[] = [];
  const seen = new Set<number>();
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue;
    let isTerminalWindow = false;
    for (const host of tabAuthorities.hosts()) {
      try {
        if (host.surfaceForWebContents(contents.id) === 'terminalPopout') {
          isTerminalWindow = true;
          break;
        }
      } catch {
        // A host that cannot answer for this webContents is not evidence that it owns it.
      }
    }
    if (!isTerminalWindow) {
      // No live host can answer for a window that outlived its own host's disposal, and the
      // last browser shell closing is exactly when that happens: the process-wide registry
      // is the only remaining answer, so a committed quit still reaches the window instead
      // of leaving it alive behind the gate.
      isTerminalWindow = isUnhostedTerminalWindow(contents.id);
    }
    if (!isTerminalWindow) continue;
    const window = BrowserWindow.fromWebContents(contents);
    if (!window || window.isDestroyed() || seen.has(window.id)) continue;
    seen.add(window.id);
    surfaces.push({
      key: `terminal-window:${window.id}`,
      kind: 'auxiliary',
      visibleMemberIds: () => [],
      closeSelf: () => closeAuxiliaryWindow(window),
    });
  }
  return surfaces;
}

/**
 * Every closable surface, in order: the browser shells the window manager knows, then the
 * auxiliary terminal windows. Counting and closing both come from here, never from
 * `BrowserWindow.getAllWindows()` — a capture host or a terminal window must not be
 * mistaken for a project window, and a project window must not be missed because it is
 * not the first one created.
 */
function listApplicationCloseSurfaces(): CloseSurface[] {
  const shells = projectWindows ? projectWindows.listCloseSurfaces().map(withHostMembers) : [];
  return [...shells, ...terminalWindowCloseSurfaces()];
}

/** The host that presents a shell's pages, by owner key; null once that window is gone. */
function hostForOwnerKey(ownerKeyValue: string): NativeTabHost | null {
  const shell = liveShellFor(ownerKeyValue);
  return shell ? tabAuthorities.hostForShell(shell) ?? null : null;
}

/**
 * The live pages a close attempt must check, reserve and destroy for one browser shell.
 *
 * The member list is read from the hosting tab authority — the same source `ownerOfPage`,
 * the page-close path and the tab directory use — because under-reporting is the dangerous
 * direction: a shell whose members read empty would close while its pages were never
 * busy-checked, never reserved, and never closed. A host that has no pages yet answers with
 * its own (empty) list, and a host that is already gone falls back to the surface's list so
 * the attempt still reports the pages it can no longer ask for.
 */
function withHostMembers(surface: CloseSurface): CloseSurface {
  if (surface.kind !== 'browser') return surface;
  const wrapped: CloseSurface = {
    ...surface,
    visibleMemberIds: () => hostForOwnerKey(surface.key)?.visibleMemberTabIds() ?? surface.visibleMemberIds(),
  };
  // Parking: only `project:` windows persist rows to reopen with, so only their surfaces arm
  // the snapshot. The hook throws when the host is gone — an unparked project close would
  // lose its rows, so the attempt must refuse.
  if (surface.key.startsWith('project:')) {
    wrapped.parkTabsForClose = () => {
      const live = hostForOwnerKey(surface.key);
      if (!live) throw new Error(`no live host for ${surface.key}; its rows cannot be parked`);
      live.parkPersistDataForClose();
    };
    wrapped.releaseParkedTabs = () => {
      try { hostForOwnerKey(surface.key)?.releaseParkedPersistData(); } catch {}
    };
  }
  return wrapped;
}

/** One browser shell, as the close path must see it (see `withHostMembers`). */
function browserCloseSurfaceFor(ownerKeyValue: string): CloseSurface | undefined {
  const surface = projectWindows?.closeSurfaceForOwner(ownerKeyValue);
  return surface ? withHostMembers(surface) : undefined;
}

/**
 * Enumerate every run the control plane knows for close live-use evidence.
 *
 * Runs are stored in the run service. Because the run service's public API indexes runs
 * by project id (`listRuns(projectId: string)`), simply iterating `plane.projects.listProjects()`
 * misses any run whose project was removed from the registry (an orphaned run).
 *
 * Rather than fabricating completeness, we actively detect unverified/orphaned runs:
 * 1. Collect all runs for registered projects.
 * 2. Check active attachments for any runId not enumerated under registered projects.
 * 3. Check the internal run store (if present at runtime) for any run whose projectId is unlisted.
 *
 * If an orphaned run is found (its project is absent from the project registry), its lifecycle
 * cannot be verified or managed through the project UI; it is reported with state 'unknown' so
 * close/quit refuses with `cannotTell` rather than silently folding an orphaned run into idle.
 */
export function enumerateCloseLiveUseRuns(plane: ControlPlaneRuntime): CloseLiveUseRun[] {
  const runs: CloseLiveUseRun[] = [];
  const seenRunIds = new Set<string>();
  const registeredProjectIds = new Set<string>();

  for (const project of plane.projects.listProjects()) {
    registeredProjectIds.add(project.id);
    for (const run of plane.runs.listRuns(project.id)) {
      runs.push({ runId: run.id, state: run.state });
      seenRunIds.add(run.id);
    }
  }

  // Check active attachments for orphaned runs (e.g. project was removed from registry)
  const registry = plane.runs.attachments;
  const now = Date.now();
  for (const attachmentId of registry.getActiveRecordIds()) {
    const record = registry.getRecord(attachmentId);
    if (!record?.runId || seenRunIds.has(record.runId)) continue;
    // The id set retains revoked and expired records for audit. Only a binding that can still
    // dispatch stands for live work: a record that is no longer active cannot be doing any, and
    // treating it as evidence made a dead attachment refuse every quit for the whole retention
    // window.
    if (record.state !== 'active' || (typeof record.expiresAt === 'number' && record.expiresAt <= now)) continue;

    // MCP transport attachments (backendId === 'mcp' or 'omp') mint an attachment with a synthetic runId
    // for authority/lineage but do not run project workflows in RunService.runs. They are NOT orphaned runs.
    if (record.backendId === 'mcp' || record.backendId === 'omp') continue;

    seenRunIds.add(record.runId);

    // This runId is active in attachments but was not listed under registered projects.
    // An orphaned run cannot be verified through registered projects, so its state is reported
    // outside the run vocabulary: the close gate refuses on a state it cannot interpret.
    runs.push({ runId: record.runId, state: ORPHANED_RUN_STATE });
  }

  // Check internal run service map at runtime for any unlisted orphaned runs
  const runStore: unknown = plane.runs;
  if (runStore && typeof runStore === 'object' && 'runs' in runStore) {
    const rawRuns = runStore.runs;
    if (rawRuns instanceof Map) {
      for (const run of rawRuns.values()) {
        if (run && typeof run === 'object' && 'id' in run && typeof run.id === 'string' && !seenRunIds.has(run.id)) {
          seenRunIds.add(run.id);
          const projectId = 'projectId' in run && typeof run.projectId === 'string' ? run.projectId : '';
          const state = 'state' in run && typeof run.state === 'string' ? run.state : ORPHANED_RUN_STATE;
          if (!registeredProjectIds.has(projectId)) {
            runs.push({ runId: run.id, state: ORPHANED_RUN_STATE });
          } else {
            runs.push({ runId: run.id, state });
          }
        }
      }
    }
  }

  return runs;
}

/**
 * The live-use port (see `close-live-use`): raw reads from the owners that decide whether
 * shared work is active. Nothing here interprets the answer — a throw from any of these
 * becomes `unknown` there, and unknown refuses.
 */
const closeLiveUsePort: CloseLiveUsePort = {
  // The admission table itself, not a snapshot: the module composes the process-wide count
  // for an application question and the attributed counts for a shell or page question —
  // per page, and per owner key for work a window's chrome asked for without naming a page —
  // so neither attributed read can be dropped here (a wiring that supplied only the pools
  // answered `idle` under an admitted dispatch).
  admission: () => closeReservations,
  operationCounters: () => {
    if (!browserPort) {
      throw new Error('the browser control port is not initialized');
    }
    return { pools: browserPort.passivePool, waits: browserPort.waitRegistry };
  },
  ledgerInFlight: () => (controlPlane ? controlPlane.ledger.getStats().inFlightCount : null),
  runs: () => {
    const plane = controlPlane;
    if (!plane) {
      throw new Error('the control plane runtime is not initialized');
    }
    return enumerateCloseLiveUseRuns(plane);
  },
  attachments: () => {
    const plane = controlPlane;
    if (!plane) {
      throw new Error('the control plane runtime is not initialized');
    }
    const registry = plane.runs.attachments;
    const records: CloseLiveUseAttachmentRecord[] = [];
    for (const attachmentId of registry.getActiveRecordIds()) {
      const record = registry.getRecord(attachmentId);
      if (!record) continue;
      records.push({
        id: record.id,
        state: record.state,
        expiresAt: record.expiresAt,
        runId: record.runId,
        tabId: record.tabId,
        browserTarget: record.browserTarget ? { tabId: record.browserTarget.tabId } : undefined,
        backendId: record.backendId,
      });
    }
    // Reclaim and lease rules live in the projection (and are tested against it), so this
    // read cannot drift from the evidence module's own contract; `ownerOfPage` supplies the
    // presentation owner a binding on a member page is scoped by.
    return projectLiveUseAttachments(records, Date.now(), (tabId) => ownerKeyOfPage(tabId));
  },
  affinities: () => {
    const affinities: CloseLiveUseAffinity[] = [];
    for (const host of tabAuthorities.hosts()) {
      const owner = host.windowOwnerKey() || undefined;
      for (const [terminalId, info] of Object.entries(host.buildTerminalAffinityMap())) {
        const tabIds = [info.tabId, info.primaryTabId, ...(info.managedTabIds ?? [])].filter(
          (tabId): tabId is string => typeof tabId === 'string' && tabId.length > 0
        );
        affinities.push({ terminalId, status: info.status, tabIds: [...new Set(tabIds)], ...(owner ? { ownerKey: owner } : {}) });
      }
    }
    return affinities;
  },
  isDaemonLeader: (terminalId) =>
    TerminalManager.getInstance() instanceof DaemonTerminalProxy && LeaderRegistry.getInstance().isLeader(terminalId),
  terminalState: (): CloseLiveUseTerminalState => {
    if (process.env.ANTIFAN_USE_TERMINAL_DAEMON !== '0' && !terminalDaemonInitialized) {
      return { available: false, detail: 'the terminal host daemon connection has not settled' };
    }
    const terminal = TerminalManager.getInstance();
    const candidate: unknown = terminal;
    if (!candidate || typeof candidate !== 'object') {
      return { available: false, detail: 'the terminal manager is unavailable' };
    }
    if ('isDisposed' in candidate && candidate.isDisposed === true) {
      return { available: false, detail: 'the terminal manager is disposed' };
    }
    if ('client' in candidate && candidate.client && typeof candidate.client === 'object' && 'connected' in candidate.client) {
      if (candidate.client.connected !== true) {
        return { available: false, detail: 'the terminal host daemon is not connected' };
      }
    } else if (candidate instanceof DaemonTerminalProxy) {
      return { available: false, detail: 'the terminal host daemon is not connected' };
    }
    try {
      const raw = terminal.listSessions();
      if (!Array.isArray(raw)) {
        return { available: false, detail: 'the terminal manager did not return a session list' };
      }
      const sessions = (raw as Array<{ id?: unknown; state?: unknown }>).map((session) => ({
        id: typeof session?.id === 'string' ? session.id : '',
        ...(typeof session?.state === 'string' ? { state: session.state } : {}),
      }));
      return { available: true, sessions };
    } catch (err) {
      return {
        available: false,
        detail: `the terminal session list could not be read: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
};

/**
 * Release every binding whose owner provably cannot come back, before live use is measured.
 *
 * The close gate reads liveness from the attachment registry, so an agent that crashed or
 * exited without ending its session would otherwise leave its page busy until the lease
 * deadline: a refusal whose only stop control is the client that died. The registry's own
 * release is the reachable route — it revokes a record whose `boundPid` is dead and marks
 * one whose deadline passed, the same durable mutation `antifan.cli.endSession` performs —
 * and a binding whose owner is still alive or unreadable keeps holding its page, which is
 * the fail-closed direction.
 *
 * A failed sweep changes nothing about the answer: the measurement below still runs, and an
 * attachment that is still active keeps refusing the close.
 */
async function releaseGoneOwnerBindings(): Promise<void> {
  const registry = controlPlane?.runs.attachments;
  if (!registry) return;
  try {
    const released = await registry.revokeGoneOwnerAttachments();
    if (released.revoked.length > 0 || released.expired.length > 0) {
      recordLifecycleEvent('close-live-use.gone-owner-release', {
        revoked: released.revoked.length,
        expired: released.expired.length,
        retained: released.retained,
      });
    }
  } catch (err) {
    recordLifecycleEvent('close-live-use.gone-owner-release.failed', { detail: String(err) });
  }
}

/**
 * Release the MCP attachments that have been idle for `idleMs` before a clean quit measures
 * live use, so a long-lived client that ran nothing for hours does not hold the quit as busy.
 * Only AntiFan's own record is released: no process is signalled and no tab is closed, and an
 * attachment with a call in flight or recent activity is kept and keeps refusing the quit.
 * One `quit.idle-mcp-release` row per released attachment carries what proves it idle; a failed
 * sweep releases nothing further and the measurement still runs.
 */
async function releaseIdleMcpAttachments(idleMs: number): Promise<void> {
  const plane = controlPlane;
  if (!plane) return;
  try {
    const sweep = await plane.runs.attachments.revokeIdleMcpAttachments({
      idleMs,
      activityOf: (attachmentId) => plane.ledger.getAttachmentActivity(attachmentId),
    });
    for (const release of sweep.released) {
      recordLifecycleEvent('quit.idle-mcp-release', {
        attachmentId: release.attachmentId,
        idleForMs: release.idleForMs,
        thresholdMs: release.thresholdMs,
        backendId: release.backendId,
        ...(release.tabId ? { tabId: release.tabId } : {}),
        ...(release.ownerPid !== undefined ? { ownerPid: release.ownerPid } : {}),
      });
    }
    recordLifecycleEvent('quit.idle-mcp-release.summary', {
      thresholdMs: idleMs,
      released: sweep.released.length,
      retained: sweep.retained.length,
      retainedReasons: sweep.retained.map((r) => `${r.attachmentId}:${r.reason}`).join(','),
    });
  } catch (err) {
    recordLifecycleEvent('quit.idle-mcp-release.failed', { detail: redactCredentials(String(err)) });
  }
}

/**
 * Terminals the terminal host reported closed (`session-closed`, the explicit signal
 * `TerminalManager.closeSession`/`kill` emit and the daemon relays) whose agent sessions have
 * not been released yet. Only this signal proves a terminal gone: a session list that is
 * empty or partial after a daemon reconnect proves nothing, and a sleeping terminal never
 * emits it. A PTY that exits on its own emits nothing and stays with the pid and lease sweep.
 */
const closedTerminalIds = new Set<string>();

/**
 * Release the sessions minted from the terminals reported closed (a worker the Leader or the
 * user closed). The owner pid sweep above cannot do it in time: the MCP proxy holding the
 * binding outlives its shell for a moment and the socket-close release waits out a grace
 * period, while the project window closes itself 600 ms after its terminals stop. Runs left
 * without a live binding end through the same reap. Idempotent: the close gate runs it too,
 * so a measurement taken right after the event sees the released state.
 */
async function releaseClosedTerminalSessions(trigger: 'close-read' | 'terminal-event'): Promise<void> {
  const runs = controlPlane?.runs;
  if (!runs || closedTerminalIds.size === 0) return;
  const ids = new Set(closedTerminalIds);
  try {
    const released = await runs.releaseGoneTerminalSessions((terminalSessionId) => ids.has(terminalSessionId));
    for (const id of ids) closedTerminalIds.delete(id);
    if (released.revoked.length > 0) {
      recordLifecycleEvent('terminal-close.session-release', {
        trigger,
        revoked: released.revoked.length,
        interrupted: released.interrupted.length,
      });
    }
  } catch (err) {
    recordLifecycleEvent('terminal-close.session-release.failed', { trigger, detail: String(err) });
  }
}

/** One authoritative read (see `close-live-use`), classified into idle / busy / unknown. */
async function readLiveUse(request: LiveUseRequest): Promise<LiveUseReport> {
  await releaseGoneOwnerBindings();
  await releaseClosedTerminalSessions('close-read');
  // A run whose owner process is gone can never call endSession again: without
  // this reap it would report 'streaming' to every close/quit question forever.
  try {
    const reaped = controlPlane?.runs.reapGoneOwnerRuns?.();
    if (reaped && reaped.interrupted.length > 0) {
      recordLifecycleEvent('close-live-use.gone-owner-runs', { interrupted: reaped.interrupted.length });
    }
  } catch (err) {
    recordLifecycleEvent('close-live-use.gone-owner-runs.failed', { detail: String(err) });
  }
  return collectCloseLiveUse(request, closeLiveUsePort);
}

/**
 * The one close coordinator for the whole process. Its dependencies are the real system:
 * the windows that exist, the host that owns a page, the live-use owners above, and the
 * existing ordered teardown. The state machine itself is the coordinator's; nothing here
 * re-implements it.
 */
const closeCoordinator = new ProjectCloseCoordinator({
  reservations: closeReservations,
  listSurfaces: () => listApplicationCloseSurfaces(),
  surfaceForOwner: (target) => browserCloseSurfaceFor(target),
  ownerOfPage: (tabId) => ownerKeyOfPage(tabId),
  closePage: (tabId, force) => closePageInOwningHost(tabId, force),
  queryLiveUse: (request) => readLiveUse(request),
  commitShutdown: () => shutdown(),
});

/**
 * The one surface a refused close or quit reaches. It is presentation only: the decision was
 * already made by the coordinator above, and a delivery that fails changes neither the
 * outcome nor the windows (see `close-refusal-notice`).
 *
 * A shell's chrome is addressed through the same guard every other Main→chrome send uses, so
 * a crashed or already-destroyed toolbar answers `false` instead of throwing — that answer is
 * what lets the quit path notice it has no chrome left to explain itself in.
 */
const closeRefusalPresentation: CloseRefusalPresentationPort = {
  // Only a shell someone can see may carry the reason; a hub an agent reopened off-screen
  // would swallow it, and a quit with nothing on screen falls through to the dialog.
  surfaces: () =>
    liveProjectShells().filter(shellIsOnScreen).map((shell) => ({
      ownerKey: ownerKey(shell.owner),
      send: (notice) =>
        safeSendWebContents(shell.toolbarView?.webContents, PROJECT_WINDOW_CHANNELS.CLOSE_REFUSED, notice),
    })),
  // The one focus-affecting step in the path, and only because it is the last one: the user
  // asked to quit, no browser shell survived to show the reason, and a native dialog is the
  // only remaining way to say why the application is still here. It offers no way past the
  // refusal — one acknowledgement button, no force-quit option.
  showDialog: (notice) =>
    dialog
      .showMessageBox({
        type: 'warning',
        title: 'AntiFan could not quit',
        message: notice.summary,
        detail: notice.reasons
          .map((reason) => {
            const scope = reason.tabId === undefined ? '' : ` [${reason.tabId}]`;
            const guidance = reason.controls.map((control) => control.label).join(' ');
            return guidance.length === 0 ? `${reason.detail}${scope}` : `${reason.detail}${scope}\n→ ${guidance}`;
          })
          .join('\n\n'),
        buttons: ['OK'],
      })
      .then(() => undefined),
  journal: recordLifecycleEvent,
};

/** Journal one close outcome and keep it for the probe surface. */
function recordCloseReport(report: CloseReport): void {
  lastCloseReports.set(report.ownerKey, report);
  if (report.disposition === 'closed') {
    recordLifecycleEvent('window-close.closed', {
      owner: report.ownerKey,
      closed: report.closed.length,
      skipped: report.skipped.length,
      failed: report.failed.length,
      lastBrowserShellGone: report.lastBrowserShellGone,
    });
    return;
  }
  recordLifecycleEvent('window-close.incomplete', {
    owner: report.ownerKey,
    haltedBy: report.haltedBy,
    partial: report.partial,
    closed: report.closed.length,
    skipped: report.skipped.length,
    failed: report.failed.length,
    refusals: report.refusals.map((refusal) => refusal.code).join(','),
    refusalDetails: report.refusals.map((refusal) => ({
      code: refusal.code,
      detail: refusal.detail,
      ...(refusal.tabId ? { tabId: refusal.tabId } : {}),
    })),
  });
  console.warn(`[antifan] ${report.summary}`);
  // The shell stayed open, so it is the surface that has to explain itself: the refusal goes
  // to its own chrome and to no other window. A close nobody asked to quit never takes focus.
  presentCloseRefusal(report, 'close', closeRefusalPresentation);
}

/**
 * Route one user close request through the coordinator. The shell already prevented its own
 * native close synchronously, so the decision may take as long as the pages need: the
 * attempt reserves every member page before it awaits anything, and a refusal leaves all of
 * them — and every service — exactly as they were.
 */
function requestShellClose(shell: ProjectWindowShell): void {
  const key = ownerKey(shell.owner);
  closeCoordinator.attemptClose(key, 'user').then(recordCloseReport, (err) => {
    recordLifecycleEvent('window-close.failed', { owner: key, detail: String(err) });
    console.warn(`[antifan] Closing window '${key}' failed:`, err);
  });
}

/**
 * The one application-quit gate. Every entry — an explicit Quit, the last browser shell
 * going away, `window-all-closed` — comes through here, so repeated requests coalesce into
 * the single in-flight attempt instead of racing each other. Services are torn down only
 * after every native closure succeeded; a refusal or a late veto keeps them and releases
 * its reservations, which is what makes a retry work.
 */
function requestApplicationQuit(origin: string, options?: { force?: boolean; restart?: boolean; idleReleaseMinutes?: number | null }): void {
  if (closeCoordinator.hasCommittedShutdown()) return;
  const force = options?.force === true;
  const restart = !force && options?.restart === true;
  recordLifecycleEvent('quit.requested', { origin, force, restart, applicationPhase: closeCoordinator.applicationPhase() });
  const idleMs = force ? null : idleThresholdMs(options?.idleReleaseMinutes);
  const idleRelease = idleMs === null ? Promise.resolve() : releaseIdleMcpAttachments(idleMs);
  idleRelease.then(() => closeCoordinator.attemptQuit({ force, restart })).then(
    (report) => {
      lastQuitReport = report;
      recordLifecycleEvent('quit.outcome', {
        origin,
        force,
        shutdown: report.shutdown,
        phase: report.phase,
        haltedBy: report.haltedBy,
        closedShells: report.closedShells.length,
        survivingShells: report.survivingShells.length,
        auxiliaries: report.auxiliaries.length,
        coalescedRequests: report.coalescedRequests,
        ...(report.refusals.length > 0
          ? {
              refusals: report.refusals.map((refusal) => ({
                code: refusal.code,
                detail: refusal.detail,
                ...(refusal.tabId ? { tabId: refusal.tabId } : {}),
              })),
            }
          : {}),
        ...(report.commitError ? { commitError: report.commitError } : {}),
      });
      if (report.shutdown !== 'committed') {
        console.warn(`[antifan] ${report.summary}`, redactCredentials(report.refusals.map((refusal) => refusal.detail).join(' ')));
        // Shells the attempt closed before the refusal landed stay closed while the process
        // keeps running, so the next boot must not bring them back either.
        updateOpenWindowLedger('reconcile-refused-quit', (filePath) => {
          retainOpenWindows(filePath, liveProjectShells().filter((s) => !s.window.isDestroyed()).map((s) => ownerKey(s.owner)));
        });
        // A refused quit keeps the process, so it must also keep a window to come back to: a
        // hub an agent reopened off-screen holds the very work that refused, and the controls
        // that stop it live in its chrome. It is presented before the notice is delivered, so
        // the reason lands in that chrome rather than in a dialog over an empty screen.
        revealOffScreenShells(origin);
        // A refused quit is the user's own request being refused, and it has to be visible
        // wherever they are looking: every browser shell gets the reason. A halt with no
        // refusal (for example a failed commit) still has a summary worth showing, so the
        // notice is delivered whenever there is something to explain.
        if (report.refusals.length > 0 || report.haltedBy !== null) {
          presentCloseRefusal(report, 'quit', closeRefusalPresentation);
        }
        return;
      }
      // Every native closure succeeded and the ordered teardown resolved, so the quit is
      // the platform's to carry out now: the guarded `before-quit` lets this one through.
      // The last-resort bound is armed first: from here this process has no window left to
      // report anything, and a platform that never delivers the quit would strand it.
      armForceExitWatchdog('committed quit did not end the process within 2000ms');
      app.quit();
    },
    (err) => {
      recordLifecycleEvent('quit.failed', { origin, detail: String(err) });
      console.warn('[antifan] Coordinated quit failed:', err);
    }
  );
}

/**
 * Present every live shell when none is on screen. Only a refused quit calls this: the user
 * closed their last visible window, the process could not end, and an off-screen shell is the
 * only place left that shows what is still running.
 */
function revealOffScreenShells(origin: string): void {
  // The window directory presents only shells it owns; a shell it never registered has no
  // owner record to present through.
  const shells = projectWindows?.listShells() ?? [];
  if (shells.length === 0 || liveProjectShells().some(shellIsOnScreen)) return;
  for (const shell of shells) {
    recordLifecycleEvent('quit.refused.shell-revealed', { origin, owner: ownerKey(shell.owner) });
    void projectWindows?.ensureWindow(shell.owner, 'user');
  }
}

/**
 * A shell the platform destroyed. Unregistering first means a message from its dying
 * renderers can never be routed again, and its host is disposed with the shell, which
 * persists that owner's tabs. Whether the process may now end is not decided here: only the
 * coordinator authorises destruction, so this reports the last-browser-shell fact and asks
 * the same gate for an orderly quit — refused there while shared work is active or unknown,
 * and coalesced with a quit that is already running.
 */
function handleShellClosed(shell: ProjectWindowShell): void {
  if (bootstrapShell === shell) bootstrapShell = null;
  repointBridgeAnchor(shell);
  projectWindows?.notifyShellGone(shell.owner);
  syncManagerWindowTitle();
  schedulePushProjectWebState();
  // Only a close the user made while the application is running ends the window's place in
  // the next boot. A quit closes every shell with the phase already past 'open' (or the
  // shutdown latch set), and those windows are exactly the ones the next boot restores. A
  // Windows logoff/shutdown destroys windows without a quit, so it is excluded the same way.
  if (closeCoordinator.applicationPhase() === 'open' && !isShuttingDown && !osSessionEnding) {
    updateOpenWindowLedger('user-close', (filePath) => markWindowClosed(filePath, ownerKey(shell.owner)));
    journalProjectShellClosedWithLiveTerminals(shell.owner);
    // A closed project window stops being one of the reasons a project is LIVE, so every
    // manager re-reads the inventory instead of pinning a section that is no longer online.
    broadcastProjectInventoryChanged();
  }
  // Electron fires `closed` before `window-all-closed`, so the keep-alive there never
  // gets its turn: a benchmark run that loses its window — to an incidental close, a
  // renderer crash or an OS action — would still shut down here and discard the whole
  // measurement. The run owns its process, so it records the loss and keeps going; a
  // run that finishes windowless is a finding for the report, not a reason to lose it.
  if (refusesWindowClose() && !isShuttingDown) {
    recordLifecycleEvent('window-closed.ignored', { reason: 'benchmark keep-alive' });
    console.warn('[antifan] Benchmark mode: main window closed; the run continues without a window.');
    return;
  }
  const remaining = projectWindows?.browserShellCount() ?? 0;
  // Only a window someone can see keeps the application running. A hub an agent reopened
  // off-screen is still a browser shell, but closing the last visible window is the user
  // ending the session: it must not leave a process with no window to come back to.
  if (remaining > 0 && liveProjectShells().some(shellIsOnScreen)) {
    recordLifecycleEvent('window-closed.siblings-live', { remaining, owner: ownerKey(shell.owner) });
    return;
  }
  recordLifecycleEvent('window-closed.last-browser-shell', {
    owner: ownerKey(shell.owner),
    ...(remaining > 0 ? { offScreenShells: remaining } : {}),
  });
  requestApplicationQuit('last-browser-shell-closed');
}

/**
 * A project shell the user closed while its terminals live on leaves those terminals owned by a
 * project with no window. That is deliberate (the close stays closed) and the mint resolver
 * reopens the shell only when an agent in one of those terminals asks for a tab; the journal
 * line is what lets a later "no window for this project" refusal be traced to the close.
 */
function journalProjectShellClosedWithLiveTerminals(owner: WindowOwner): void {
  if (owner.kind !== 'project') return;
  try {
    const terminal = TerminalManager.getInstance();
    const key = ownerKey(owner);
    let liveTerminals = 0;
    for (const summary of terminal.listSessions()) {
      const sessionId = summary?.id;
      if (typeof sessionId !== 'string' || !sessionId) continue;
      if (summary.state === 'closed') continue;
      if (terminal.sessionOwnerKey(sessionId) === key) liveTerminals += 1;
    }
    if (liveTerminals > 0) {
      recordLifecycleEvent('detached-shell.closed-with-live-terminals', { projectId: owner.projectId, liveTerminals });
    }
  } catch {
    // A journal line must never disturb the close it describes.
  }
}

/** A terminal that closes takes its agent sessions with it: release them as the signal arrives. */
function onTerminalSessionClosed(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || !('id' in payload)) return;
  const id = payload.id;
  if (typeof id !== 'string' || id.length === 0) return;
  closedTerminalIds.add(id);
  void releaseClosedTerminalSessions('terminal-event');
}

/**
 * Per-shell lifecycle. There is no global window: every shell carries its own close request
 * and its own close gate, so what happens to the process is decided by how many browser
 * shells are left rather than by which one happened to be created first.
 */
function attachShellLifecycle(shell: ProjectWindowShell): void {
  // A window enters the ledger the first time a person can see it, not when it is built: a
  // window created for agent work is never presented, and a key written at construction made
  // the next boot put that window on screen although nobody had opened it. Every presenter
  // ends in `show`/`showInactive`, both of which emit `show`; construction is always hidden.
  const markOpen = (): void => updateOpenWindowLedger('open', (filePath) => markWindowOpen(filePath, ownerKey(shell.owner)));
  const presenting = shell.presentingWindow;
  if (presenting.isVisible()) {
    markOpen();
    shell.onShow(() => { notifyLifecycleHeartbeatActive(); });
  } else {
    let marked = false;
    shell.onShow(() => {
      notifyLifecycleHeartbeatActive();
      if (!marked) { marked = true; markOpen(); }
    });
  }
  // Windows only: the OS is ending the session (logoff, restart, shutdown). The windows it
  // destroys next were open at exit, so their ledger keys must survive.
  shell.window.on('session-end', () => { osSessionEnding = true; });
  shell.window.on('restore', () => { notifyLifecycleHeartbeatActive(); });
  shell.onFocus(() => {
    notifyLifecycleHeartbeatActive();
    if (shell.owner.kind === 'project') lastFocusedProjectShell = shell;
  });
  shell.onCloseRequest(() => {
    // A benchmark run owns its windows (see `refusesWindowClose`): an incidental close
    // would end the measurement and destroy the tabs it was measuring, so the request is
    // refused rather than honoured.
    if (refusesWindowClose() && !isShuttingDown) {
      recordLifecycleEvent('window-close.refused', { reason: 'benchmark run owns the window', owner: ownerKey(shell.owner) });
      console.warn(`[antifan] Benchmark mode: window close refused; the run owns it (set ${BENCHMARK_ALLOW_WINDOW_CLOSE_ENV}=1 to override).`);
      return;
    }
    // The shell prevented its own native close before this listener ran (see
    // project-window-shell), so from here the coordinator owns the decision and the
    // attempt's own single-use authorisation is the only gate that may carry it out.
    requestShellClose(shell);
  });
  shell.window.on('closed', () => { handleShellClosed(shell); });
}

/** Set when Windows reports the session is ending; window closes after it are not user closes. */
let osSessionEnding = false;

/**
 * One write to the open-window ledger. A failed write is journaled and never fails the
 * window lifecycle that triggered it: the worst outcome is one wrong window at next boot.
 */
function updateOpenWindowLedger(action: string, update: (filePath: string) => void): void {
  try {
    update(openWindowLedgerPath(savedTabsFilePath()));
  } catch (err) {
    recordLifecycleEvent('open-window-ledger.write-failed', { action, detail: redactCredentials(String(err)) });
  }
}

/**
 * Test-only seams for `ensureProjectWindow`: `node --test` never runs `createWindow` (the
 * Electron stub never resolves `app.whenReady`), so the manager, the placement manager, the
 * capsule store and the host constructor stay null/unreachable. These let a harness stand
 * the same directories up the real wiring would — module-local, unreachable from any IPC
 * surface.
 */
let projectWindowHostFactoryForTesting: ((shell: ProjectWindowShell) => NativeTabHost) | null = null;
export function setProjectWindowHostFactoryForTesting(factory: ((shell: ProjectWindowShell) => NativeTabHost) | null): void {
  projectWindowHostFactoryForTesting = factory;
}
export function setProjectWindowManagerForTesting(manager: ProjectWindowManager | null): void {
  projectWindows = manager;
}
export function setWindowStateManagerForTesting(manager: WindowStateManager | null): void {
  windowStateManager = manager;
}
export function setCapsuleManagerForTesting(manager: WorkspaceCapsuleManager | null): void {
  capsuleManager = manager;
}
/** The OS session-end latch is one-way in production; a harness that emits `session-end` resets it. */
export function resetOsSessionEndingForTesting(): void {
  osSessionEnding = false;
}

/**
 * The window whose host the bridge answers on when a request names no window. It is the
 * first window created and, once that one closes, the next live one (see
 * `repointBridgeAnchor`), so the bridge never keeps serving through a disposed host.
 */
let bridgeAnchorShell: ProjectWindowShell | null = null;

/** The project window the user last focused: the target of a URL that names no project. */
let lastFocusedProjectShell: ProjectWindowShell | null = null;

/**
 * The project window an external URL opens in: the focused one, else the one focused most
 * recently, else the oldest live one. The Terminal Manager is excluded.
 */
function projectShellForExternalUrl(): ProjectWindowShell | undefined {
  const projectShells = liveProjectShells().filter(
    (shell) => shell.owner.kind === 'project' && !shell.window.isDestroyed(),
  );
  const focused = shellForBrowserWindow(BrowserWindow.getFocusedWindow());
  if (focused && projectShells.includes(focused)) return focused;
  if (lastFocusedProjectShell && projectShells.includes(lastFocusedProjectShell)) return lastFocusedProjectShell;
  return projectShells[0];
}

function syncManagerWindowTitle(manager: ProjectWindowShell | undefined = managerShell()): void {
  if (!manager || manager.window.isDestroyed()) return;
  const dockedGuest = liveProjectShells().find(
    (candidate) => candidate.owner.kind === 'project' && candidate.docked && !candidate.window.isDestroyed(),
  );
  manager.window.setTitle?.(dockedGuest ? dockedGuest.title : manager.title);
}

function repointBridgeAnchor(closed: ProjectWindowShell): void {
  if (bridgeAnchorShell !== closed) return;
  bridgeAnchorShell = null;
  const candidates = liveProjectShells().filter(
    (shell) => shell !== closed && !shell.window.isDestroyed() && tabAuthorities.hostForShell(shell),
  );
  const next = candidates.find((shell) => shell.owner.kind === 'project') ?? candidates[0];
  const nextHost = next ? tabAuthorities.hostForShell(next) : undefined;
  if (next && nextHost) {
    bridgeAnchorShell = next;
    bridgeServer?.setTabHost(nextHost);
  }
}

/**
 * The ONLY path that creates a browser shell: one window per project (`project:<id>`) plus the
 * shared Terminal Manager (`unassigned`). A project owner always gets its own window; there is
 * no shared window that presents one project at a time.
 *
 * The startup bootstrap and 'antifan:project:open' both come through here, so a
 * window opened later is wired exactly like the first one: its own NativeTabHost
 * registered with the window directory (which is what makes its tabs routable), its
 * own owner-keyed placement and saved tabs, and its own close gate. A path that
 * created only a shell would leave a window whose tabs nothing could resolve.
 *
 * A creation with user intent is also presented here, on its first paint, because
 * construction never presents. `onFirstPresented` reports that moment to the one caller that
 * measures it; arming the presentation here rather than beside it is what keeps a single
 * presenter per window, and the caller's marker exactly once.
 */
async function ensureProjectWindow(
  owner: WindowOwner,
  intent: OpenIntent,
  options?: { onFirstPresented?: () => void },
): Promise<ProjectWindowRuntime> {
  const manager = projectWindows;
  if (!manager) throw new Error('The project window manager is not up yet');
  const key = ownerKey(owner);

  if (owner.kind === 'project') {
    // New work: a committed quit has already counted every window it intends to end.
    // A join below is not new work, so only the creation path is gated.
    if (!liveShellFor(key)) assertApplicationAdmitsWork(closeReservations, `project window '${key}'`);
    // The capsule->registry evidence is synced BEFORE a shell is minted so a capsule-only
    // project is registered by the time its window resolves its own record.
    if (capsuleManager) {
      synchronizeCapsulesWithRegistry(capsuleManager, projectRegistry, StorageLocations.getControlPlaneDir());
    }
  }

  const shell = await manager.ensureWindow(owner, intent);
  // A join — a duplicate open, or a second caller racing the first — already owns its
  // host. Only the creation path wires one, and it does so with no await between the
  // check and the registration, so two callers cannot both build a host for one shell.
  const existingHost = tabAuthorities.hostForShell(shell);
  if (existingHost) {
    // A window an earlier `agent` call left hidden is surfaced (unfocused) by an `agent-visible`
    // one. A window already shown, minimized, or armed to show is left exactly as it is.
    if (intent === 'agent-visible' && !shellIsOnScreen(shell)) presentShellUnfocused(shell);
    // A person opening a window that is already up (or a restore reaching it) is also "opened":
    // the watcher start is once per window, so a repeat is a no-op.
    if (owner.kind === 'project' && (intent === 'user' || intent === 'restore')) {
      existingHost.armThemeSyncAutostart();
    }
    return { shell, host: existingHost, created: false };
  }

  // A window the user asked for must be shown; the manager only presents a shell it joins, and
  // construction never presents, so a creation with no presenter would leave the window alive,
  // answering its chrome and invisible. `agent` intent is excluded: nothing here may raise a
  // window a caller created for work the user did not request. `agent-visible` and `restore`
  // present unfocused — the window surfaces without stealing focus from where the user is typing.
  if (intent === 'user' || intent === 'restore' || intent === 'agent-visible') {
    presentShellOnFirstPaint(shell, options?.onFirstPresented, intent === 'user' ? 'focused' : 'unfocused');
  }

  const host = projectWindowHostFactoryForTesting?.(shell) ?? new NativeTabHost(shell, capsuleManager || undefined);
  // A host may be a test double, so the presenter is attached through an optional call.
  host.setUnfocusedWindowPresenter?.(() => presentShellUnfocused(shell));
  // A dock-preferred project is shown by the manager only: captures lend it the manager window, never its own.
  shell.setDockLender?.(() => (isDockPreferred(shell) ? managerShell() : undefined));
  host.setStateFlushListener?.(schedulePushProjectWebState);
  // The reservation table, before the host can restore or create a single page: a tab
  // created inside an async close window would otherwise exist for exactly as long as it
  // takes the attempt to destroy its window.
  host.setCloseAdmission(closeReservations);
  host.setOpenTerminalManagerHandler(() => { void openSharedTerminalManagerWindow(); });
  // The header's restart button: the owner's own force restart, confirmed here so one click can
  // never cut running terminals by accident. `app.relaunch` plus the coordinated force quit is
  // the in-app twin of the restart script (which refuses to run as a child of the main process,
  // so the UI cannot reuse it).
  host.setAppRestartHandler(async () => {
    const answer = await dialog.showMessageBox(shell.window, {
      type: 'warning',
      title: 'Khởi động lại AntiFan',
      message: 'Khởi động lại AntiFan (--force)?',
      detail: 'Mọi terminal đang chạy sẽ tắt ngay, không chờ lưu. App tự mở lại với bản build mới nhất trong .compiled.',
      buttons: ['Restart --force', 'Huỷ'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (answer.response !== 0) return { ok: false, cancelled: true };
    recordLifecycleEvent('app.restart.requested', { surface: 'ui', force: true });
    app.relaunch();
    requestApplicationQuit('ui-force-restart', { force: true });
    return { ok: true, restarting: true };
  });
  tabAuthorities.register(shell, host);
  recordBenchmark({ surface: 'startup', name: 'tabHostCtor' });

  // A project window's terminals run in its own verified workspace, established before any
  // tab is restored so restored or minted tabs never see the window under no project.
  if (owner.kind === 'project') applyProjectWorkspace(host, owner);
  // Theme watchers belong to windows a person opened or the boot restored; an `agent` or
  // `agent-visible` creation is work nobody asked to push to a remote.
  if (owner.kind === 'project' && (intent === 'user' || intent === 'restore')) {
    host.armThemeSyncAutostart();
  }

  windowStateManager?.manage(shell.window, key);
  attachShellLifecycle(shell);
  // Restore this owner's tabs immediately so pages start loading and the layout is
  // established. Saved tabs are owner-scoped, so a new window can never inherit another
  // window's pages; the launch URL is consumed once, by a window that can host a page.
  // A window an agent opened gets the tab the agent is about to mint, not a default page; a
  // person opening a window still never sees it empty, and a launch URL is always opened.
  const launchUrl = owner.kind === 'project' ? consumeLaunchUrlArgument() : undefined;
  const useSafeStart = bootSafeStart && (intent === 'user' || intent === 'restore');
  const isAgentOpen = intent === 'agent' || intent === 'agent-visible';
  const isBackgroundOpen = isAgentOpen || intent === 'restore';
  host.restoreTabs(launchUrl, {
    emptyWindowOk: !launchUrl && isAgentOpen,
    safeStart: useSafeStart,
    hibernateDefaultPlaceholder: !launchUrl && isBackgroundOpen,
  });
  recordBenchmark({ surface: 'startup', name: 'tabsRestored' });
  attachSharedServices(host);
  // The bridge answers requests that name no window from one fallback host; the first
  // window created is it until that window closes.
  // A project window is the only place a page can live, so the bridge never anchors on the
  // Terminal Manager while one exists: a project window opened after a manager-only boot takes
  // the anchor over.
  const anchorGone = !bridgeAnchorShell || bridgeAnchorShell.window.isDestroyed();
  if (anchorGone || (owner.kind === 'project' && bridgeAnchorShell!.owner.kind !== 'project')) {
    bridgeAnchorShell = shell;
    bridgeServer?.setTabHost(host);
  }
  recordLifecycleEvent('project-window.created', { owner: key });
  return { shell, host, created: true };
}

/**
 * Point a project window at its own verified record: the terminal workspace affiliation and
 * the initial-workspace seeding. A project with no verified workspace clears the affiliation
 * rather than inheriting another's, and a refused set is cleared too — otherwise terminals
 * minted in this window would run in a directory that is not its project's.
 */
function applyProjectWorkspace(host: NativeTabHost, owner: { kind: 'project'; projectId: string }): void {
  const record = resolveWindowRecord(owner);
  if (record.workspacePath) {
    if (!host.setWindowWorkspaceAffiliation({
      workspacePath: record.workspacePath,
      ...(record.capsuleId ? { capsuleId: record.capsuleId } : {}),
    })) {
      host.setWindowWorkspaceAffiliation(null);
    }
  } else {
    host.setWindowWorkspaceAffiliation(null);
  }
  const targetWorkspaceId = record.workspaceId || projectRegistry.listWorkspaces(owner.projectId)[0]?.id || makeControlPlaneId('workspace');
  const targetWorkspaceRoot = record.workspacePath || process.cwd();
  projectRegistry.ensureInitialWorkspace(owner.projectId, targetWorkspaceId, targetWorkspaceRoot, StorageLocations.getControlPlaneDir());
}

/** Focus a shell's window, unminimizing it first — the shared "user asked to see this" tail. */
function focusShellWindow(shell: ProjectWindowShell): void {
  if (isDockPreferred(shell)) { void revealDockedProject(shell, true); return; }
  if (shell.window.isDestroyed()) return;
  if (shell.window.isMinimized()) shell.window.restore();
  shell.window.show();
  shell.window.focus();
}

/** Per-window boot-restore latency budget, in milliseconds. */
const PROJECT_WINDOW_RESTORE_BUDGET_MS = 500;

/** The per-project verdict a boot restore lands on, for tests and the journal. */
export interface ProjectWindowRestoreOutcome {
  projectId: string;
  status: 'restored' | 'skipped' | 'failed';
  created?: boolean;
  durationMs?: number;
  overBudget?: boolean;
  reason?: string;
  detail?: string;
}

/**
 * The project windows to bring up at boot, in order: `ANTIFAN_PROJECT_ID` first when the
 * environment names a project Main knows (that is what the variable means now — the project
 * whose window opens first; it never selects another project's window and an unknown id only
 * changes the control plane's lease), then the windows open at the last exit. Ids Main no
 * longer knows are left out: a window is never resurrected for a project nothing describes.
 */
export function bootProjectWindowIds(openAtLastExit: readonly string[], requestedProjectId: string | undefined): string[] {
  const ids: string[] = [];
  const add = (projectId: string | undefined): void => {
    if (!projectId || ids.includes(projectId)) return;
    if (!isKnownProjectId(projectId)) return;
    ids.push(projectId);
  };
  if (process.env.ANTIFAN_PROJECT_ID) add(requestedProjectId);
  for (const projectId of openAtLastExit) add(projectId);
  return ids;
}

/** The windows a boot opens: the startup window, then the project windows restored behind it. */
export interface BootWindowPlan {
  bootOwner: WindowOwner;
  restoreProjectIds: string[];
}

/**
 * Boot restores at most this many project windows behind the startup window. Each restored
 * window is a full renderer (measured ~300 MB RSS), so a large last-exit set would spend most
 * of the machine's RAM before anything is used. The remaining projects stay as sidebar rows
 * and reopen on click with their saved tabs.
 */
export const MAX_BOOT_RESTORE_WINDOWS = 2;

/**
 * The startup window is the first project window that was open at the last exit; the rest are
 * restored behind it, capped at `MAX_BOOT_RESTORE_WINDOWS`. With no project to reopen the
 * startup window is the shared Terminal Manager alone — there is no project window to fall
 * back to.
 */
export function planBootWindows(openAtLastExit: readonly string[], requestedProjectId: string | undefined): BootWindowPlan {
  const [first, ...rest] = bootProjectWindowIds(openAtLastExit, requestedProjectId);
  if (!first) return { bootOwner: { kind: 'unassigned' }, restoreProjectIds: [] };
  return {
    bootOwner: { kind: 'project', projectId: first },
    restoreProjectIds: rest.slice(0, MAX_BOOT_RESTORE_WINDOWS),
  };
}

/**
 * The boot leg that reopens project windows. Per project, in order and sequentially, with
 * the 'restore' intent: `showInactive` presentation, zero focus steals from this leg. One
 * project's failure is caught, journaled and the loop continues: a corrupt or refusing
 * record must not starve the windows behind it.
 */
export async function restoreProjectWindows(projectIds: readonly string[]): Promise<ProjectWindowRestoreOutcome[]> {
  const outcomes: ProjectWindowRestoreOutcome[] = [];
  for (const projectId of projectIds) {
    if (!isKnownProjectId(projectId)) {
      recordLifecycleEvent('project-window-restore.skipped', { projectId });
      outcomes.push({ projectId, status: 'skipped', reason: 'unknown-project' });
      continue;
    }
    const startedAt = performance.now();
    try {
      const { created } = await ensureProjectWindow({ kind: 'project', projectId }, 'restore');
      const durationMs = Math.round(performance.now() - startedAt);
      const overBudget = durationMs > PROJECT_WINDOW_RESTORE_BUDGET_MS;
      if (overBudget) {
        console.warn(`[antifan] project window restore for '${projectId}' took ${durationMs}ms (budget ${PROJECT_WINDOW_RESTORE_BUDGET_MS}ms)`);
      }
      recordLifecycleEvent('project-window-restore.shell', { projectId, created, durationMs, overBudget });
      outcomes.push({ projectId, status: 'restored', created, durationMs, overBudget });
    } catch (err) {
      const durationMs = Math.round(performance.now() - startedAt);
      const detail = redactCredentials(String(err));
      recordLifecycleEvent('project-window-restore.failed', { projectId, durationMs, detail });
      outcomes.push({ projectId, status: 'failed', durationMs, detail });
    }
  }
  return outcomes;
}

/**
 * The boot leg that brings the shared Terminal Manager back when it was open at the last exit
 * `openAtLastExit` is the ledger snapshot (`null` when it was never written or is unreadable,
 * which restores nothing: there is no evidence it was open). Returns whether `open` ran.
 */
export async function restoreTerminalManagerIfOpenAtLastExit(
  openAtLastExit: ReadonlySet<string> | null,
  open: (intent: 'restore') => Promise<unknown>,
): Promise<boolean> {
  if (!openAtLastExit?.has(ownerKey({ kind: 'unassigned' }))) return false;
  await open('restore');
  return true;
}

/** What the boot's saved-tabs migration decided, for the journal and for tests. */
export interface SavedTabsMigrationBootOutcome {
  /** Project windows to reopen at startup, in order. */
  openProjectIds: string[];
  migrated: boolean;
  persisted: boolean;
  backupPath: string | null;
  unplacedTabIds: string[];
}

/**
 * Move `saved-tabs.json` from the shared-window layout to one record per project window, once,
 * before any window restores its own record. The document is backed up before its first
 * rewrite and is rewritten only when every tab has a home: with unplaced tabs the old file is
 * kept as it is, the ids are journaled loudly, and the next boot tries again. The Terminal
 * Manager window hosts no browser tabs, so it is never a home for a tab. A row stamped with a
 * project the registry holds (open or closed) goes to that project's record; a row with no
 * such project goes to an open one (see `migrateSavedTabsToProjectWindows`).
 */
export async function runSavedTabsMigrationAtBoot(): Promise<SavedTabsMigrationBootOutcome> {
  const filePath = savedTabsFilePath();
  const openWindowKeys = readOpenWindowLedger(openWindowLedgerPath(filePath));
  const registered = listRegisteredProjects();
  const knownProjectIds = new Set(registered.filter((project) => project.state === 'open').map((project) => project.id));
  const registeredProjectIds = new Set(registered.map((project) => project.id));
  const options = { knownProjectIds, registeredProjectIds, unassignedHostsTabs: false, openWindowKeys };
  const unmigrated = (openProjectIds: string[]): SavedTabsMigrationBootOutcome => (
    { openProjectIds, migrated: false, persisted: false, backupPath: null, unplacedTabIds: [] }
  );
  try {
    const document = readSavedTabsDocument(filePath);
    if (!document) {
      // Nothing on disk to move; the ledger still says which windows were open.
      const none = migrateSavedTabsToProjectWindows(
        { version: PROJECT_WINDOWS_SAVED_TABS_VERSION, owners: {}, updatedAt: 0 } as unknown as SavedTabsDocument,
        options,
      );
      return unmigrated(none.openProjectIds);
    }
    const result = migrateSavedTabsToProjectWindows(document, options);
    if (!result.migrated) return unmigrated(result.openProjectIds);
    if (result.unplacedTabIds.length > 0) {
      // The old file stays exactly as it is: a tab with no home is never dropped or hidden.
      recordLifecycleEvent('saved-tabs-migration.blocked', { unplacedTabIds: result.unplacedTabIds });
      console.error(`[antifan] saved-tabs migration BLOCKED: ${result.unplacedTabIds.length} tab(s) have no project window to live in: ${result.unplacedTabIds.join(', ')}`);
      return { ...unmigrated(result.openProjectIds), migrated: true, unplacedTabIds: result.unplacedTabIds };
    }
    const backupPath = backupSavedTabsBeforeMigration(filePath);
    await writeSavedTabsDocument(filePath, result.doc);
    recordLifecycleEvent('saved-tabs-migration.done', {
      movedTabs: result.movedTabs.length,
      openProjects: result.openProjectIds.length,
      backup: backupPath ?? '',
    });
    return { openProjectIds: result.openProjectIds, migrated: true, persisted: true, backupPath, unplacedTabIds: [] };
  } catch (err) {
    // A failing migration never fails the boot: nothing is rewritten, the windows restore
    // from the records they already have, and the next boot tries again.
    recordLifecycleEvent('saved-tabs-migration.failed', { detail: redactCredentials(String(err)) });
    console.error('[antifan] saved-tabs migration failed:', err);
    const ledgerProjects = Array.from(openWindowKeys ?? [])
      .filter((key) => key.startsWith('project:'))
      .map((key) => key.slice('project:'.length));
    return unmigrated(ledgerProjects);
  }
}

/**
 * Live terminals the detached daemon kept across a GUI restart may still carry the owner key
 * of the retired shared window (`web`) or of the placeholder project the control plane's
 * default lease used to be. Neither names a window any more. Each such row loses the stamp:
 * it is re-homed onto the Terminal Manager's own key, which no project claims, and project
 * adoption then decides where it lives from its folder. The daemon owns those rows, so the
 * on-read sanitization in TerminalManager never sees them. A refusal for one row (closed,
 * disposed) is journaled and never blocks the boot.
 */
async function releaseRetiredHubTerminals(
  terminal: TerminalManager,
  isLiveProject: (projectId: string) => boolean,
): Promise<void> {
  let summaries: unknown[];
  try {
    summaries = terminal.listSessions();
  } catch (err) {
    recordLifecycleEvent('terminal-retired-hub.failed', { detail: redactCredentials(String(err)) });
    return;
  }
  if (!Array.isArray(summaries)) return;
  const retired = new Set(['web', `project:${CONTROL_PLANE_DEFAULT_PROJECT_ID}`]);
  const isRetiredKey = (key: string): boolean => {
    if (retired.has(key)) return true;
    // A session restored from a file can name a project the registry no longer holds (a retired
    // workspace, a hand-minted id). Left alone it would paint a group with no project behind it,
    // so it is released like the retired hub keys above; project adoption re-files it by folder.
    if (!key.startsWith('project:')) return false;
    const projectId = key.slice('project:'.length);
    return Boolean(projectId) && !isLiveProject(projectId);
  };
  let released = 0;
  let refused = 0;
  for (const summary of summaries) {
    if (!summary || typeof summary !== 'object' || !('id' in summary)) continue;
    const sessionId = summary.id;
    if (typeof sessionId !== 'string' || !sessionId) continue;
    const current = terminal.sessionOwnerKey(sessionId);
    if (typeof current !== 'string' || !isRetiredKey(current)) continue;
    try {
      const transferred = await Promise.resolve(
        terminal.transferSessionOwner(sessionId, ownerKey({ kind: 'unassigned' }), terminal.sessionCapsuleId(sessionId)),
      );
      if (transferred) released += 1; else refused += 1;
    } catch (err) {
      refused += 1;
      recordLifecycleEvent('terminal-retired-hub.failed', { sessionId, detail: redactCredentials(String(err)) });
    }
  }
  if (released > 0 || refused > 0) {
    recordLifecycleEvent('terminal-retired-hub.done', { released, refused });
  }
}

/** The folder every project lives under; a terminal started here or above it is never turned into a project. */
const TERMINAL_ADOPTION_WORK_ROOT = 'E:\\Work';

/**
 * The adopter the control plane calls for a terminal that no project claims: the project is
 * decided from the folder the PTY was started in and stamped once on its owner key (see
 * `createTerminalProjectAdopter`). A folder inside the work root that no project covers becomes
 * a project of its own, through the same adoption rules the folder chooser uses.
 */
function createTerminalAdopter(terminal: TerminalManager): (terminalSessionId: string) => Promise<TerminalAdoptionOutcome | undefined> {
  return createTerminalProjectAdopter({
    sessionCwd: async (terminalSessionId) => {
      const session = await Promise.resolve(terminal.getSession(terminalSessionId));
      return session && typeof session === 'object' && 'cwd' in session && typeof session.cwd === 'string'
        ? session.cwd
        : undefined;
    },
    sessionOwnerKey: (terminalSessionId) => terminal.sessionOwnerKey(terminalSessionId),
    knownProjects: () => listRegisteredProjects()
      .filter((project) => project.state === 'open')
      .map((project) => ({
        projectId: project.id,
        workspacePaths: projectRegistry.listWorkspaces(project.id).filter((w) => w.state === 'attached').map((w) => w.rootPath),
      })),
    projectForFolder: (folder) => {
      const resolved = fs.realpathSync(folder);
      if (!fs.statSync(resolved).isDirectory()) throw new Error('not a directory');
      const outcome = projectIdForResolvedFolder(resolved);
      if ('projectId' in outcome) return { projectId: outcome.projectId };
      throw new Error(outcome.result.status === 'FAILED' ? outcome.result.reason : outcome.result.status);
    },
    capsuleIdForProject: (projectId) => resolveWindowRecord({ kind: 'project', projectId }).capsuleId,
    stampOwner: (terminalSessionId, ownerKeyValue, capsuleId) =>
      Promise.resolve(terminal.transferSessionOwner(terminalSessionId, ownerKeyValue, capsuleId)).then((moved) => {
        // A recorded Leader worker follows the re-attribution so a later dispatch reads the new owner.
        if (moved === true) LeaderRegistry.getInstance().syncWorkerOwnerKey(terminalSessionId, ownerKeyValue);
        return moved;
      }),
    workRoot: TERMINAL_ADOPTION_WORK_ROOT,
    homeDir: os.homedir(),
    journal: recordLifecycleEvent,
  });
}

/**
 * The dependency surface `createBridgeMintHostResolver` reads per call — the same
 * seams the inline resolver consulted, named so a test can pin the full routing
 * truth table without booting the app.
 */
export interface BridgeMintResolverDeps {
  /** The host that owns a live tab, or null when no live window does. */
  hostForTab(tabId: string): NativeTabHost | null;
  /** The host behind a shell's owner key, or null once that window is gone. */
  hostForOwnerKey(ownerKeyValue: string): NativeTabHost | null;
  /** The session's stamped capsule, or undefined when it never carried one. */
  sessionCapsuleId(terminalSessionId: string): string | undefined;
  /** The session's owning window/project key, or undefined when unclaimed. */
  sessionOwnerKey(terminalSessionId: string): string | undefined;
  /** True while `capsuleId` names a capsule the store currently holds. */
  capsuleExists(capsuleId: string): boolean;
  /** The project's own validated capsule claim — the mint's pinning evidence. */
  projectCapsuleId(projectId: string): string | undefined;
  /** The project a live capsule belongs to, or undefined when the capsule claims none. */
  capsuleProjectId(capsuleId: string): string | undefined;
  /**
   * Reopens a project's window without taking focus and returns its host. `null` when the
   * project is not one Main knows or admission refuses it; may throw when the window cannot
   * be built. A window that is already live answers with its own host.
   */
  ensureProjectHost(projectId: string): Promise<NativeTabHost | null>;
  /**
   * The host a request answers on when it names no terminal and no project: the one window
   * that can be named without guessing. Throws a typed `TARGET_REQUIRED` when several
   * windows could answer, so a mint never lands in whichever window was created first.
   */
  ambientHost(): NativeTabHost;
}

type ProjectHostReopen =
  | { readonly host: NativeTabHost }
  | { readonly failure: 'not-admitted' | 'restore-failed'; readonly cause?: string };

/**
 * One reopen attempt for a project whose window is gone. Never throws: a failing reopen is a
 * refusal reason, not a different error class for the agent to decode.
 */
async function reopenProjectHostOnce(deps: BridgeMintResolverDeps, projectId: string): Promise<ProjectHostReopen> {
  try {
    const host = await deps.ensureProjectHost(projectId);
    return host ? { host } : { failure: 'not-admitted' };
  } catch (err) {
    return { failure: 'restore-failed', cause: err instanceof Error ? err.message : String(err) };
  }
}

/** The `details` a refusal carries when a reopen was attempted and did not produce a host. */
function reopenFailureDetails(failure: ProjectHostReopen | undefined): Record<string, string> {
  if (!failure || 'host' in failure) return {};
  return {
    reason: failure.failure,
    recovery: 'Mở lại project này từ Project Picker rồi gọi lại.',
    ...(failure.cause ? { cause: failure.cause } : {}),
  };
}

/**
 * Build the bridge's mint-host resolver: where an agent tab mint lands. Routing
 * rules, in order:
 *
 * - `boundTabId` names a live tab → that tab's own host and capsule (rebinds and
 *   attributed provisions stay with the tab they name, on whichever window owns
 *   it).
 * - `terminalSessionId` → the terminal's owner key decides the host. A
 *   `project:<id>`-owned session routes to that project's window, reopened once
 *   (unfocused) when it is closed, and REFUSES (`TERMINAL_SCOPE_UNRESOLVED`)
 *   when the window cannot be reopened (`details.reason` and `details.recovery`
 *   say why). Malformed owner keys and project claims with no owning window refuse
 *   rather than borrowing the ambient window — the incident anchor that landed in
 *   another project's window and died with it. A terminal that names no project
 *   (an agent-held one) answers on the ambient window.
 * - `projectId` → the validated claim mints on that project's window (reopened once
 *   when closed) and refuses typed when it cannot be reopened.
 * - No claim → the ambient window, which refuses `TARGET_REQUIRED` when it is
 *   ambiguous.
 * - A `boundTabId` that is gone, with no other claim → `undefined`: reopening a
 *   window would only host the bridge's TAB_NOT_FOUND refusal.
 */
export function createBridgeMintHostResolver(deps: BridgeMintResolverDeps): BridgeMintHostResolver {
  return async (opts) => {
    if (opts.boundTabId) {
      const tabHost = deps.hostForTab(opts.boundTabId);
      if (tabHost) {
        const tabCapsuleId = tabHost.getTabCapsuleId(opts.boundTabId);
        const tabProjectId = tabCapsuleId ? deps.capsuleProjectId(tabCapsuleId) : undefined;
        return { host: tabHost, capsuleId: tabCapsuleId, ...(tabProjectId ? { projectId: tabProjectId } : {}) };
      }
    }
    if (opts.terminalSessionId) {
      let capsuleId: string | undefined;
      const stamped = deps.sessionCapsuleId(opts.terminalSessionId);
      // 'default' is the daemon's unattributed sentinel and a stale id no live capsule
      // carries: neither may pin a tab under a workspace it does not belong to.
      if (stamped && stamped !== DEFAULT_TERMINAL_CAPSULE_ID && deps.capsuleExists(stamped)) {
        capsuleId = stamped;
      }
      const ownerKeyValue = deps.sessionOwnerKey(opts.terminalSessionId);
      const parsed = parseOwnerKey(ownerKeyValue);
      const claimedProjectId = parsed.kind === 'project' ? parsed.projectId : undefined;
      const projectClaim = claimedProjectId !== undefined || parsed.kind === 'malformed';
      // A stamp that no live capsule carries falls back to the project's own
      // validated capsule — the same claim evidence the synchronizer registers from.
      if (!capsuleId && claimedProjectId) {
        capsuleId = deps.projectCapsuleId(claimedProjectId);
      }
      // Only a project claim names a window to mint on: the Terminal Manager hosts no
      // browser tabs, and an agent-held terminal's key names no window at all.
      let host: NativeTabHost | undefined = claimedProjectId && ownerKeyValue ? deps.hostForOwnerKey(ownerKeyValue) ?? undefined : undefined;
      // A project whose window is gone while one of its terminals is alive and asking for a
      // tab: reopen that window (unfocused) once instead of refusing a request the project
      // itself made. Admission lives in the dependency, never here.
      let reopen: ProjectHostReopen | undefined;
      if (!host && claimedProjectId) {
        reopen = await reopenProjectHostOnce(deps, claimedProjectId);
        if ('host' in reopen) host = reopen.host;
      }
      if (projectClaim && !host) {
        // Fail closed: minting into a host the claim does not own is exactly how the
        // incident anchor landed in another project's window and died with it.
        throw new CapabilityError(
          'TERMINAL_SCOPE_UNRESOLVED',
          `TERMINAL_SCOPE_UNRESOLVED: Terminal '${opts.terminalSessionId}' is claimed by a project, but no window owns that claim; ` +
            'refusing to mint its agent tab into the ambient window.',
          {
            terminalSessionId: opts.terminalSessionId,
            ownerKey: ownerKeyValue,
            ...(claimedProjectId ? { projectId: claimedProjectId } : {}),
            ...reopenFailureDetails(reopen),
          },
        );
      }
      // The stamp follows the claim the tab is pinned under: the terminal's own project
      // when it names one, else the project its capsule belongs to.
      const mintProjectId = claimedProjectId ?? (capsuleId ? deps.capsuleProjectId(capsuleId) : undefined);
      const projectStamp = mintProjectId ? { projectId: mintProjectId } : {};
      return { host: host ?? deps.ambientHost(), capsuleId, ...projectStamp };
    }
    if (opts.projectId) {
      // Only a validated claim may pin a capsule; the project's own window is the only
      // window its tab may land on.
      const assignment = deps.projectCapsuleId(opts.projectId);
      const projectHost = deps.hostForOwnerKey(ownerKey({ kind: 'project', projectId: opts.projectId }));
      if (projectHost) return { host: projectHost, capsuleId: assignment, projectId: opts.projectId };
      const reopen = await reopenProjectHostOnce(deps, opts.projectId);
      if ('host' in reopen) return { host: reopen.host, capsuleId: assignment, projectId: opts.projectId };
      throw new CapabilityError(
        'TERMINAL_SCOPE_UNRESOLVED',
        `TERMINAL_SCOPE_UNRESOLVED: Project '${opts.projectId}' owns no live window and none could be opened; ` +
          'refusing to mint an agent tab into another window.',
        { projectId: opts.projectId, ...reopenFailureDetails(reopen) },
      );
    }
    if (opts.boundTabId) return undefined;
    return { host: deps.ambientHost() };
  };
}

export interface EnsureProjectTabHostDeps {
  isKnownProjectId(projectId: string): boolean;
  hasProjectHost(projectId: string): boolean;
  /** Opens the project's window; `visible` shows it unfocused, otherwise it stays off-screen. Resolves whether it was created. */
  openProjectWindow(projectId: string, visible: boolean): Promise<boolean>;
  journal(event: string, fields: Record<string, unknown>): void;
}

/**
 * The window a project's agent tab lands on is opened before `createTab` runs, because
 * creation itself is synchronous and a project with no live window would refuse with
 * TARGET_REQUIRED. The window is shown (unfocused) only when the call is real web work
 * (`visible`); a blank tab never raises a window, and a project that already has a host is
 * left alone. An unknown project is refused rather than guessed at.
 */
export function createEnsureProjectTabHost(
  deps: EnsureProjectTabHostDeps,
): (projectId: string, options?: { visible?: boolean }) => Promise<void> {
  return async (projectId, options) => {
    if (!deps.isKnownProjectId(projectId)) {
      throw new CapabilityError(
        'TARGET_REQUIRED',
        `Project '${projectId}' is not a known project, so no window can be opened for its tab`,
        {
          projectId,
          recovery: 'Open the project in AntiFan, or start the session from a terminal assigned to a project, then retry.',
        },
      );
    }
    const visible = options?.visible === true;
    if (!visible && deps.hasProjectHost(projectId)) return;
    const created = await deps.openProjectWindow(projectId, visible);
    if (created) {
      deps.journal(visible ? 'project-window.opened-for-agent' : 'project-window.reopened-off-screen', { projectId, reason: 'agent-tab-create' });
    }
  };
}

/**
 * The option bag every application-menu surface shares: the installed native menu,
 * and the `before-input-event` dispatcher that covers the shell windows whose
 * native menubar was retired (see `ProjectWindowShell.stripMenuBar`). Building it
 * once keeps the menu's clicks and the keyboard chords pointed at the same
 * Main-owned entries.
 */
function applicationMenuOptions(): ApplicationMenuOptions {
  return {
    resolveHostForWindow: (window) => {
      const shell = shellForBrowserWindow(window);
      // The manager window shows a docked project's Web Hub: menu commands act on that host.
      const target = (shell && window ? liveProjectShells().find((guest) => guest.docked && guest.presentingWindow === window) : undefined) ?? shell;
      return target ? tabAuthorities.hostForShell(target) ?? null : null;
    },
    // The menu is the one project entry a project window has: the sidebar chip is the
    // other, and both ask the same Main function, so neither can drift from the other's
    // validation.
    openProjectPicker: (window) => { void openProjectWindow({}, window); },
    // The manager window has no chrome entry by design, so the menu is its only door.
    openSharedTerminalManager: () => { void openSharedTerminalManagerWindow(); },
  };
}

/**
 * Install the one application menu. Commands resolve their window per click through
 * the directory (`resolveHostForWindow`), so the global accelerators act on the window
 * the user is actually in, and a window no shell describes refuses instead of silently
 * acting on another one.
 */
function installApplicationMenu(): void {
  const attachTo = bootstrapShell?.window ?? liveProjectShells()[0]?.window;
  if (!attachTo || attachTo.isDestroyed()) return;
  const options = applicationMenuOptions();
  Menu.setApplicationMenu(buildApplicationMenu(attachTo, null, options));
  // `Menu.setApplicationMenu` re-applies a native menubar to EVERY live window,
  // re-arming the crash surface `ProjectWindowShell` retired at construction:
  // `electron::MenuBar` arms `last_focused_view_tracker_` on Alt release and the
  // tracker survives view reparenting until a MenuBar::RestoreFocus call feeds
  // the stale view to `SetFocusedViewWithReason`'s ContainsView CHECK. Strip it
  // back off every shell right now; the global object stays installed so
  // `Menu.getApplicationMenu()` and non-shell auxiliary windows keep theirs.
  if (process.platform !== 'darwin') {
    for (const shell of liveProjectShells()) shell.stripMenuBar();
  }
  installMenulessAcceleratorDispatch(options);
}

let menulessAcceleratorDispatchInstalled = false;

/**
 * Route the menubar's chord set through `before-input-event` for every webContents
 * a shell owns. Native accelerators die with the menubar; without this the strip
 * would cost the window Ctrl+T/W/R/F5/F12/Alt+arrows and the rest. Resolution runs
 * through `resolveSender` — chrome views, tab panes, terminal popouts — so a key
 * pressed in a window always commands that window's host, matching what the menu's
 * `focusedWindow` did. Devtools contents are skipped: devtools owns its own key
 * surface and the menubar accelerators never applied to it either.
 */
function installMenulessAcceleratorDispatch(options: ApplicationMenuOptions): void {
  if (menulessAcceleratorDispatchInstalled) return;
  menulessAcceleratorDispatchInstalled = true;
  const attached = new WeakSet<Electron.WebContents>();
  const attach = (contents: Electron.WebContents): void => {
    if (attached.has(contents) || contents.isDestroyed()) return;
    attached.add(contents);
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const routed = tabAuthorities.resolveSender(contents.id);
      if (!routed || routed.surface === 'devtools') return;
      let window: Electron.BrowserWindow | null = null;
      try {
        window = BrowserWindow.fromWebContents(contents);
      } catch {}
      if (dispatchApplicationMenuShortcut(input, { host: routed.host, window, sender: contents, options })) {
        event.preventDefault();
      }
    });
  };
  app.on('web-contents-created', (_event, contents) => attach(contents));
  // web-contents-created only hears FUTURE contents: the bootstrap shell and its
  // restored tabs were born earlier in this very createWindow call, so the sweep
  // below is what covers them — the WeakSet keeps the two paths from doubling up.
  for (const contents of webContents.getAllWebContents()) attach(contents);
}

/**
 * Present one shell as soon as its renderer paints, with a bounded fallback so a slow first
 * paint cannot leave a window the user asked for invisible. Construction never presents, so
 * this is the only thing that can show a window Main created after boot: without it a window
 * would exist, answer its chrome, and never be seen.
 *
 * `presentation` picks the mode: 'focused' for an explicit user action, 'unfocused' for a
 * `restore`-intent creation — the window surfaces via `showInactive` (visible, placement
 * applied, focus untouched) so a boot-restored fleet can never steal focus. `onFirstPaint`
 * reports the moment this call is what showed the window, which is how the bootstrap marks
 * its startup measurement exactly once instead of arming a second presenter for the same
 * window.
 */
function presentShellOnFirstPaint(
  shell: ProjectWindowShell,
  onFirstPaint?: () => void,
  presentation: 'focused' | 'unfocused' = 'focused',
): void {
  if (isDockPreferred(shell)) { void revealDockedProject(shell, presentation === 'focused'); return; }
  const placement = windowStateManager?.getValidBounds(ownerKey(shell.owner));
  let fallbackTimer: NodeJS.Timeout | null = null;
  const present = (): void => {
    shellsAwaitingFirstPaint.delete(shell);
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (shell.window.isDestroyed() || shell.window.isVisible()) return;
    if (placement?.isMaximized) {
      shell.window.maximize();
    } else if (typeof placement?.x !== 'number' || typeof placement?.y !== 'number') {
      shell.window.center();
    }
    if (presentation === 'unfocused') shell.window.showInactive();
    else shell.window.show();
    if (presentation === 'focused') shell.window.focus();
    onFirstPaint?.();
  };
  shellsAwaitingFirstPaint.add(shell);
  shell.window.once('ready-to-show', present);
  shell.window.once('closed', () => {
    shellsAwaitingFirstPaint.delete(shell);
    if (!fallbackTimer) return;
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  });
  fallbackTimer = setTimeout(present, 300);
}

/**
 * Surface a shell without taking focus: restore a minimized window, apply its saved
 * placement (maximize/center), then `showInactive`. The manager's `presentShellInactive`
 * join path and the boot restore's live-shell join share this — a `restore` presentation
 * must never move focus off the window the user is already inside.
 */
function presentShellUnfocused(shell: ProjectWindowShell): void {
  if (isDockPreferred(shell)) { void revealDockedProject(shell, false); return; }
  if (shell.window.isDestroyed()) return;
  const placement = windowStateManager?.getValidBounds(ownerKey(shell.owner));
  if (placement?.isMaximized) shell.window.maximize();
  else if (typeof placement?.x !== 'number' || typeof placement?.y !== 'number') shell.window.center();
  // showInactive un-minimizes without activation; restore() activates the window on Windows
  // (measured by test/e2e/host-window-minimize-probe.cjs), so it only backs up a window that
  // showInactive left minimized.
  shell.window.showInactive();
  if (shell.window.isMinimized()) shell.window.restore();
}

/** Surfaces a project-window channel serves: the toolbar control and the sidebar's own. */
const PROJECT_WINDOW_ROUTE_SURFACES: readonly RoutedSurface[] = ['toolbar', 'sidebar'];

/**
 * Surfaces that may ask Main to open a project.
 *
 * The toolbar and the sidebar ask for the user's next project. A terminal window asks for
 * the project it is about to hand a session to: opening or focusing that window is the
 * first step of moving a terminal, and it is the shared manager window — a
 * `terminalPopout` — where unclaimed sessions are listed and moved from. Refusing that
 * surface left the manager's own action failing against the router, so the move could
 * never start. Every other cross-window channel keeps the narrower list.
 */
const PROJECT_OPEN_ROUTE_SURFACES: readonly RoutedSurface[] = ['toolbar', 'sidebar', 'terminalPopout'];

/**
 * Surfaces that may host the renderer picker: both chrome views of a shell and the
 * standalone workbench windows (popout and extra terminal windows). The answer channel
 * serves exactly these because the push can only ever reach one of them.
 */
const PROJECT_PICKER_ROUTE_SURFACES: readonly RoutedSurface[] = ['toolbar', 'sidebar', 'terminalPopout'];

/**
 * Main's own label for an owner key: the window's validated record, the same source the
 * window's title and its identity message use. The host labels a project owner by its id,
 * which is the right stable key for persistence but not what a user searches against —
 * the search list must name a window the way that window names itself.
 */
function projectLabelFor(ownerKeyValue: string): string | undefined {
  const shell = liveShellFor(ownerKeyValue);
  return shell ? resolveWindowRecord(shell.owner).title : undefined;
}

/** One inventory row as the renderer's contract sees it. Main asserts liveness only for rows built from live tabs. */
function toProjectSearchRow(row: TabSearchInventoryRow): ProjectTabSearchRow {
  const label = projectLabelFor(row.ownerKey);
  return {
    tabId: row.tabId,
    title: row.title,
    url: row.url,
    ownerLabel: label ?? row.ownerLabel,
    ...(row.projectPath ? { pathLabel: row.projectPath } : {}),
    live: true,
  };
}

/** Why an exact activation was refused, in the contract's vocabulary. */
function activationFailureCode(reason: TabSearchActivationFailure, tabId: string): ProjectTabUnavailableCode {
  if (reason === 'OWNER_CHANGED') return 'OWNER_UNRESOLVED';
  return tabId && tabAuthorities.hostForTab(tabId)?.hasExactTab(tabId) ? 'TAB_NOT_VISIBLE' : 'TAB_CLOSED';
}

/**
 * The inventory the project picker offers: the registry's open projects plus the identities
 * Main already knows without a record — the boot project and every project a window owns.
 * A closed record and an id nothing describes are both left out, because either one would be
 * refused by the open below and a button that cannot work is worse than no button.
 */
/**
 * Live project windows whose registry row is still open. A window whose row closed is a ghost:
 * its tabs were slept on close and its sidebar row must disappear with the row, so a live shell
 * alone no longer resurrects it. An id the registry never held keeps its window (boot identity).
 */
function liveProjectIdsWithOpenRows(): string[] {
  const stateById = new Map(listRegisteredProjects().map((project) => [project.id, project.state]));
  return liveProjectShells()
    .map((shell) => (shell.owner.kind === 'project' ? shell.owner.projectId : ''))
    .filter((projectId) => projectId.length > 0 && (stateById.get(projectId) || 'open') === 'open');
}

function projectOpenCandidates(): ProjectOpenCandidate[] {
  // A project is offered when the registry holds it open or one of its windows is live. The
  // control plane's default lease is neither a window nor a project and is never offered.
  const liveProjectIds = liveProjectIdsWithOpenRows();
  return collectProjectOpenCandidates({
    registryProjects: listRegisteredProjects(),
    knownProjectIds: liveProjectIds,
    describe: (projectId) => {
      const record = resolveWindowRecord({ kind: 'project', projectId });
      return { title: record.title, ...(record.pathLabel ? { pathLabel: record.pathLabel } : {}) };
    },
  });
}

/** How long a pushed picker request may wait for its answer before the native dialog takes over. */
const PROJECT_PICKER_WAIT_MS = 120_000;

interface PendingProjectPicker {
  senderId: number;
  /** The inventory pushed with the request, so a later answer is validated against it, never re-derived. */
  spec: ProjectOpenDialogSpec;
  resolve: (choice: ProjectOpenChoice | null) => void;
  timer: NodeJS.Timeout;
}

/**
 * Requests Main pushed and is still waiting on, keyed by requestId. An answer that names
 * no live entry — a duplicate, a replay, or a stale id — is ignored rather than settled
 * against a different pick.
 */
const pendingProjectPickers = new Map<string, PendingProjectPicker>();
let projectPickerRequestSeq = 0;

/** The standalone renderer bundle a popout/new terminal window loads, resolved the way the host resolves it. */
function standaloneRendererPagePath(): string {
  const bundled = path.join(__dirname, '..', 'renderer', 'standalone.html');
  if (fs.existsSync(bundled)) return bundled;
  return path.join(process.cwd(), 'src', 'renderer', 'standalone.html');
}

/**
 * Whether a webContents is showing the terminal workbench page — the one renderer outside
 * a shell's chrome views that can host the project picker. Page identity is checked the
 * same way `chromeSurfaceFor` checks chrome views: a view navigated elsewhere keeps its
 * preload, so the URL is what proves which surface the user is looking at.
 */
function isStandaloneRendererContents(contents: Electron.WebContents | null | undefined): boolean {
  if (!contents || contents.isDestroyed()) return false;
  try {
    if (typeof contents.isLoading === 'function' && contents.isLoading()) return false;
    const frameUrl = contents.mainFrame?.url || contents.getURL();
    if (!frameUrl.startsWith('file:')) return false;
    const loaded = path.resolve(fileURLToPath(frameUrl));
    const expected = path.resolve(standaloneRendererPagePath());
    return process.platform === 'win32' ? loaded.toLowerCase() === expected.toLowerCase() : loaded === expected;
  } catch {
    return false;
  }
}

/**
 * The webContents that can host the in-window picker for one parent window, and the shell
 * that owns it. A shell parent is hosted by its toolbar: the toolbar already floats overlays
 * (tab search, menus) over the page, so choosing a project neither opens nor resizes the
 * terminal sidebar. A non-shell parent is hosted only when its own page is the standalone
 * workbench (a terminal popout or workbench window). Any other parent yields nothing and the
 * caller falls back to the native dialog.
 */
function projectPickerHostFor(
  parent: BrowserWindow | null,
): { contents: Electron.WebContents; shell: ProjectWindowShell | null } | null {
  if (!parent || parent.isDestroyed()) return null;
  const shell = shellForBrowserWindow(parent) ?? null;
  if (shell) {
    // Terminal-only shells collapse the toolbar to a 0x0 pane (availableWidth 0), so the
    // picker would paint invisibly there — host it in the always-visible sidebar instead.
    const view = shell.isTerminalOnly() ? shell.sidebarView : shell.toolbarView;
    const contents = view?.webContents;
    if (!contents || contents.isDestroyed() || contents.isLoading()) return null;
    const surface = shell.chromeSurfaceFor(contents.id);
    return surface === 'toolbar' || surface === 'sidebar' ? { contents, shell } : null;
  }
  const contents = parent.webContents;
  return isStandaloneRendererContents(contents) ? { contents, shell: null } : null;
}

/**
 * The shell behind a chrome webContents, for the `isCurrent` marker on `PROJECT_LIST`:
 * the sender's own host is resolved through the authority directory, then reversed to the
 * shell that host presents. A contents no live window owns has no current project.
 */
function shellForPickerContents(sender: Electron.WebContents | undefined): ProjectWindowShell | undefined {
  if (!sender || sender.isDestroyed()) return undefined;
  const routed = tabAuthorities.resolveSender(sender.id);
  if (!routed) return undefined;
  return liveProjectShells().find((shell) => tabAuthorities.hostForShell(shell) === routed.host);
}

/**
 * Reconcile the stored inventory - every open registry record plus the projects a window
 * owns that the registry does not hold - into LIVE / DEAD / STALE. A closed record is a
 * project the user removed; nothing can act on it (rename, remove and open all answer
 * UNKNOWN_PROJECT), so it is not listed. An open record whose folder vanished is the STALE
 * row the Manager must be able to show. LIVE wins over a missing path.
 */
export function projectStoredStatuses(): ProjectStoredStatus[] {
  const liveWindowProjectIds = new Set(
    liveProjectShells()
      .map((shell) => (shell.owner.kind === 'project' ? shell.owner.projectId : ''))
      .filter((projectId) => projectId.length > 0),
  );
  const registryProjects = listRegisteredProjects();
  const allWorkspaces = projectRegistry.listAllWorkspaces();
  // A closed record is a project the user removed: every action on it answers
  // UNKNOWN_PROJECT, so listing it would paint a section nothing can act on.
  const ids = new Set<string>(registryProjects.filter((project) => project.state === 'open').map((project) => project.id));
  for (const id of liveProjectIdsWithOpenRows()) ids.add(id);
  const liveSessionProjectIds = new Set<string>();
  const registeredProjects = new Map(registryProjects.map((project) => [project.id, project]));
  // A project is live when a terminal session belongs to it (the `projectTerminalSessions`
  // leg) or its own window is open (`liveWindowProjectIds`, handed to the reconciler below).
  const stored = Array.from(ids).map((id) => {
    const record = resolveWindowRecord({ kind: 'project', projectId: id });
    if (projectTerminalSessions(id).open.length > 0) {
      liveSessionProjectIds.add(id);
    }
    // A closed project detaches its workspace, so the record's path may be blank; the
    // registry still remembers the root the project was closed at.
    const registered = allWorkspaces
      .filter((w) => w.projectId === id)
      .sort((a, b) => (a.state === b.state ? 0 : a.state === 'attached' ? -1 : 1))[0];
    return {
      id,
      name: record.title || registeredProjects.get(id)?.name || id,
      workspacePath: record.workspacePath || registered?.rootPath || '',
    };
  });
  const reconciled = reconcileProjectRecords({
    stored: stored.map(({ id, workspacePath }) => ({ id, workspacePath })),
    liveSessionProjectIds,
    liveWindowProjectIds,
    pathExists: (candidatePath) => {
      try {
        return fs.existsSync(candidatePath);
      } catch {
        return false;
      }
    },
  });
  const byId = new Map(stored.map((entry) => [entry.id, entry]));
  return reconciled.map((entry) => ({
    projectId: entry.id,
    name: byId.get(entry.id)?.name ?? entry.id,
    workspacePath: byId.get(entry.id)?.workspacePath ?? '',
    status: entry.status,
    statusReason: entry.reason,
    ...projectAppearanceOf(entry.id),
  }));
}

/** Every live window re-reads the project list: one moved (opened, renamed, recoloured, removed). */
async function openWorkspaceWebTab(project: ProjectRecord, workspace: WorkspaceRecord): Promise<boolean> {
  try {
    const owner = { kind: 'project', projectId: project.id } as const;
    const runtime = await ensureProjectWindow(owner, 'agent');
    runtime.host.createTab(undefined, true, { plane: 'agent' });
    recordLifecycleEvent('project-intake.open-tab', { projectId: project.id, workspaceId: workspace.id });
    return true;
  } catch (error) {
    recordLifecycleEvent('project-intake.open-tab.failed', { projectId: project.id, detail: String(error) });
    return false;
  }
}

let projectInventoryBroadcastTimer: NodeJS.Timeout | null = null;

/**
 * Registrations arrive in bursts (a project opened, a capsule re-synced, several windows
 * renamed). Broadcasting per change rebuilt the whole inventory in every renderer, so coalesce
 * bursts into one trailing push.
 */
function scheduleProjectInventoryBroadcast(): void {
  if (projectInventoryBroadcastTimer) return;
  projectInventoryBroadcastTimer = setTimeout(() => {
    projectInventoryBroadcastTimer = null;
    broadcastProjectInventoryChanged();
  }, 250);
}

function broadcastProjectInventoryChanged(): void {
  for (const host of tabAuthorities.hosts()) {
    try {
      host.notifyProjectInventoryChanged();
    } catch (err) {
      console.warn('[project] inventory push failed:', err);
    }
  }
}

/**
 * The inventory `PROJECT_LIST` answers with: `candidates` are the projects the picker may
 * act on (Main's own picker list, with `isCurrent`), `stored` is the separate reconciled
 * view of every stored record for display.
 */
export function projectOpenListFor(sender: Electron.WebContents | undefined): ProjectOpenListResult {
  const shell = shellForPickerContents(sender);
  // "Current" is the project the asking window is the window of.
  const currentProjectId = shell && shell.owner.kind === 'project' ? shell.owner.projectId : '';
  return {
    candidates: projectOpenCandidates().map((candidate) => {
      const record = resolveWindowRecord({ kind: 'project', projectId: candidate.projectId });
      return {
        projectId: candidate.projectId,
        name: record.title || candidate.title,
        workspacePath: record.workspacePath || record.pathLabel || '',
        canAssignTerminal: resolveProjectAssignment(candidate.projectId) !== undefined,
        ...(record.capsuleId ? { capsuleId: record.capsuleId } : {}),
        ...projectAppearanceOf(candidate.projectId),
        ...(candidate.projectId === currentProjectId ? { isCurrent: true } : {}),
      };
    }),
    stored: projectStoredStatuses(),
  };
}

/**
 * The terminal sessions Main can prove belong to a project: stamped with that
 * window's owner key, or attributed to the project's own capsule. `live` is the
 * subset a removal would interrupt — running sessions plus sleeping ones that can
 * wake into work again; an exited shell is the only one provably not interrupted.
 */
function projectTerminalSessions(projectId: string): { live: string[]; open: string[] } {
  const live: string[] = [];
  const open: string[] = [];
  let manager: TerminalManager;
  try {
    manager = TerminalManager.getInstance();
  } catch {
    return { live, open };
  }
  const capsuleId = resolveWindowRecord({ kind: 'project', projectId }).capsuleId;
  const projectOwnerKey = `project:${projectId}`;
  for (const summary of manager.listSessions()) {
    const sessionId = summary?.id;
    if (typeof sessionId !== 'string' || !sessionId) continue;
    if (manager.sessionOwnerKey(sessionId) !== projectOwnerKey && (!capsuleId || manager.sessionCapsuleId(sessionId) !== capsuleId)) continue;
    if (summary.state === 'closed') continue;
    open.push(sessionId);
    if (summary.state === 'running' || summary.state === 'sleeping' || typeof summary.splitOf === 'string') {
      live.push(sessionId);
    }
  }
  return { live, open };
}

/**
 * Rename a project through its durable name record: the capsule store first — it is
 * the authority `resolveWindowRecord` reads and the next boot's synchronization
 * re-registers from — then the registry record, which seeds the same field when no
 * capsule claims the id. A live shell owning the project is retitled in place and
 * its chrome re-pushed, so the window's chip answers with the new name immediately.
 * The id is revalidated against Main's own inventory: a renderer echo of a forged id
 * is refused before any record moves.
 */
export function renameProjectEntry(payload: unknown): ProjectRenameResult {
  const projectId = payload && typeof payload === 'object' && 'projectId' in payload && typeof payload.projectId === 'string'
    ? payload.projectId.trim()
    : '';
  const name = payload && typeof payload === 'object' && 'name' in payload && typeof payload.name === 'string'
    ? payload.name.trim()
    : '';
  let validatedId: string;
  try {
    validatedId = validateControlPlaneId(projectId, 'project');
  } catch {
    return { status: 'FAILED', projectId, reason: 'INVALID_PROJECT_ID' };
  }
  if (!name) {
    return { status: 'FAILED', projectId: validatedId, reason: 'EMPTY_NAME' };
  }
  if (!isKnownProjectId(validatedId)) {
    return { status: 'UNKNOWN_PROJECT', projectId: validatedId };
  }
  const record = resolveWindowRecord({ kind: 'project', projectId: validatedId });
  let renamed = false;
  if (record.capsuleId && capsuleManager) {
    try {
      capsuleManager.rename(record.capsuleId, name);
      renamed = true;
    } catch (err) {
      return { status: 'FAILED', projectId: validatedId, reason: redactCredentials(String(err)) };
    }
  }
  // The registry carries the same name for capsule-less projects and mirrors it for
  // claimed ones. `getProject` throws on an absent record — the known-id check above
  // already admitted the project, so the throw here means the capsule is the only
  // name store and its rename alone is the durable change.
  try {
    const project = projectRegistry.getProject(validatedId);
    if (project.name !== name) {
      projectRegistry.registerProject({ ...project, name, updatedAt: Date.now() });
    }
    renamed = true;
  } catch {
    // No registry record: the capsule rename decides.
  }
  if (!renamed) {
    return { status: 'FAILED', projectId: validatedId, reason: 'NO_NAME_RECORD' };
  }

  const shell = liveShellFor(`project:${validatedId}`);
  if (shell) {
    shell.retitle(name);
    if (shell.docked) syncManagerWindowTitle();
    tabAuthorities.hostForShell(shell)?.broadcastState();
  }
  recordLifecycleEvent('project-renamed', { projectId: validatedId });
  broadcastProjectInventoryChanged();
  return { status: 'RENAMED', projectId: validatedId, name };
}

/** Colour/star of a project as the registry holds them, spread into list candidates. */
function projectAppearanceOf(projectId: string): { color?: string; starred?: boolean } {
  try {
    const project = projectRegistry.getProject(projectId);
    return {
      ...(project.color ? { color: project.color } : {}),
      ...(project.starred ? { starred: true } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Set a project's colour and/or star. The registry validates and persists (its store is the
 * durable authority), so a refusal - bad colour, cap reached, unwritable file - leaves the
 * record exactly as it was and nothing is reported as saved.
 */
export function setProjectAppearanceEntry(payload: unknown): ProjectAppearanceResult {
  const body = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  let validatedId: string;
  try {
    validatedId = validateControlPlaneId(projectId, 'project');
  } catch {
    return { status: 'FAILED', projectId, reason: 'INVALID_PROJECT_ID' };
  }
  if (!isListedProjectId(validatedId)) {
    return { status: 'UNKNOWN_PROJECT', projectId: validatedId };
  }
  const patch: { color?: string | null; starred?: boolean } = {};
  if (body.color !== undefined) {
    if (body.color !== null && typeof body.color !== 'string') {
      return { status: 'FAILED', projectId: validatedId, reason: 'APPEARANCE_REFUSED' };
    }
    patch.color = body.color;
  }
  if (body.starred !== undefined) {
    if (typeof body.starred !== 'boolean') {
      return { status: 'FAILED', projectId: validatedId, reason: 'APPEARANCE_REFUSED' };
    }
    patch.starred = body.starred;
  }
  if (patch.color === undefined && patch.starred === undefined) {
    return { status: 'FAILED', projectId: validatedId, reason: 'EMPTY_PATCH' };
  }
  const record = projectRegistry.setProjectAppearance(validatedId, patch);
  if (!record) {
    return { status: 'FAILED', projectId: validatedId, reason: 'APPEARANCE_REFUSED' };
  }
  recordLifecycleEvent('project-appearance-set', { projectId: validatedId });
  broadcastProjectInventoryChanged();
  return {
    status: 'UPDATED',
    projectId: validatedId,
    ...(record.color ? { color: record.color } : {}),
    ...(record.starred ? { starred: true } : {}),
  };
}

/**
 * A sidebar row outlives its registry record through the capsules that claim it: every start
 * registers a project for each capsule carrying an affiliation, and mints one for each legacy
 * capsule on an unclaimed folder. Withdrawing both claims — the affiliation on the project's
 * own capsules, the legacy mint right on any capsule sitting on its folders — is what keeps a
 * pruned row gone. Capsule records survive: name, path, state and brief are untouched.
 */
function clearCapsuleAffiliationForProject(projectId: string, workspacePaths: readonly string[]): boolean {
  if (!capsuleManager) return false;
  const folderKeys = new Set(
    workspacePaths
      .filter((folder): folder is string => typeof folder === 'string' && folder.trim().length > 0)
      .map((folder) => canonicalFolderKey(folder)),
  );
  let cleared = 0;
  for (const capsule of capsuleManager.list()) {
    try {
      if (capsule.projectId === projectId) {
        capsuleManager.clearAffiliation(capsule.id);
        cleared++;
      } else if (!capsule.projectId && capsule.migrationMarker !== 'explicit'
        && typeof capsule.workspacePath === 'string' && folderKeys.has(canonicalFolderKey(capsule.workspacePath))) {
        capsuleManager.suppressLegacyMint(capsule.id);
      }
    } catch (err) {
      recordLifecycleEvent('project-prune.affiliation-failed', { projectId, capsuleId: capsule.id, detail: String(err) });
    }
  }
  return cleared > 0;
}

/**
 * Remove a project from the manager list. Removal never deletes a byte: the project
 * record closes, the capsule's affiliation clears (the capsule itself — name, path,
 * brief — survives for a later re-open), and the owning window, when one is live, is
 * shut through the same close gate a user close goes through so its unload vetoes
 * still apply. Live terminals gate the whole path behind `confirmed`: the modal
 * quotes `liveSessions` on the `CONFIRM_REQUIRED` answer, and only the confirmed ask
 * tears sessions down — first the window, then whatever the manager still lists for
 * the project, so no PTY outlives its project.
 */
export async function removeProjectEntry(payload: unknown): Promise<ProjectRemoveResult> {
  const projectId = payload && typeof payload === 'object' && 'projectId' in payload && typeof payload.projectId === 'string'
    ? payload.projectId.trim()
    : '';
  const confirmed = payload && typeof payload === 'object' && 'confirmed' in payload && payload.confirmed === true;
  let validatedId: string;
  try {
    validatedId = validateControlPlaneId(projectId, 'project');
  } catch {
    return { status: 'FAILED', projectId, reason: 'INVALID_PROJECT_ID' };
  }
  if (!isKnownProjectId(validatedId)) {
    return { status: 'UNKNOWN_PROJECT', projectId: validatedId };
  }

  const sessions = projectTerminalSessions(validatedId);
  if (sessions.live.length > 0 && !confirmed) {
    return { status: 'CONFIRM_REQUIRED', projectId: validatedId, liveSessions: sessions.live.length };
  }

  // The project's own window goes first, before any purge: it is closed through the
  // coordinator and only a settled 'closed' disposition may continue — the report lands
  // post-dispose, i.e. after the dying host's final synchronous persistSync re-wrote its
  // owner record. Purging before that write completes would let the record be re-added
  // after the file was cleaned. A veto or a failed close refuses the whole removal: the
  // shell stays alive and no purge runs.
  const projectShell = liveShellFor(ownerKey({ kind: 'project', projectId: validatedId }));
  if (projectShell && !projectShell.window.isDestroyed()) {
    let report: CloseReport;
    try {
      report = await closeCoordinator.attemptClose(ownerKey(projectShell.owner), 'user');
    } catch (err) {
      recordLifecycleEvent('project-remove.failed', { projectId: validatedId, detail: String(err) });
      return { status: 'FAILED', projectId: validatedId, reason: redactCredentials(String(err)) };
    }
    recordCloseReport(report);
    if (report.disposition !== 'closed') {
      recordLifecycleEvent('project-remove.refused', {
        projectId: validatedId,
        haltedBy: report.haltedBy ?? 'retained',
      });
      return { status: 'CLOSE_REFUSED', projectId: validatedId, reason: 'project window close refused' };
    }
  }

  // The window's persisted record leaves with the project, or the next boot would resurrect
  // its tabs: the purge is a host-free read-modify-write of the saved-tabs file.
  try {
    await purgeSavedTabsFileForProject(savedTabsFilePath(), validatedId);
  } catch (err) {
    recordLifecycleEvent('project-remove.failed', { projectId: validatedId, detail: String(err) });
    return { status: 'FAILED', projectId: validatedId, reason: redactCredentials(String(err)) };
  }

  // Sessions are released only after the window is gone (or never existed): a failed
  // close must not leave the project stripped of terminals it still shows.
  let manager: TerminalManager | null = null;
  try {
    manager = TerminalManager.getInstance();
  } catch {
    manager = null;
  }
  if (manager && sessions.open.length > 0) {
    await Promise.all(sessions.open.map((sessionId) => manager!.closeSession(sessionId).catch(() => false)));
  }

  // The appearance belongs to the list entry. It must still be durable for the removal to
  // count: a failure here is reported, never swallowed. Tabs and sessions are already
  // closed, so a retry repairs registry state.
  if (!projectRegistry.forgetProjectAppearance(validatedId)) {
    recordLifecycleEvent('project-remove.appearance-failed', { projectId: validatedId });
    return { status: 'FAILED', projectId: validatedId, reason: 'APPEARANCE_NOT_CLEARED' };
  }
  try {
    projectRegistry.closeProject(validatedId);
  } catch {
    // A project with no registry record still exists by capsule or window: the
    // affiliation clear below is what removes it from the next inventory.
  }
  const record = resolveWindowRecord({ kind: 'project', projectId: validatedId });
  if (record.capsuleId && capsuleManager) {
    try {
      capsuleManager.clearAffiliation(record.capsuleId);
    } catch (err) {
      recordLifecycleEvent('project-remove.affiliation-failed', { projectId: validatedId, detail: String(err) });
    }
    try {
      LeaderRegistry.getInstance().clearMinted(record.capsuleId);
    } catch {
      // Best-effort cleanup of stale minted placement tracking when a project is removed.
    }
  }
  recordLifecycleEvent('project-removed', { projectId: validatedId });
  broadcastProjectInventoryChanged();
  return { status: 'REMOVED', projectId: validatedId };
}

/**
 * The host half of a Leader's `terminal.close { removeMintedProject: true }`: remove the project that the
 * Leader's own worker placement created, and nothing else.
 *
 * It re-derives every safety fact from the live capsule store instead of trusting the caller's record:
 * the capsule's folder must be inside a Leader scratch folder; it must carry a validated project
 * affiliation (a capsule that never became a project has nothing to remove); it must be the one capsule
 * claiming that project; and every folder the project attaches must be scratch too. A project a person
 * has since taken up is left alone: one with a window on screen, saved tabs, or a colour or star the
 * user chose. Removal goes through `removeProjectEntry` without consent, so a project that still has live
 * terminals is refused (`CONFIRM_REQUIRED`), never torn down. Anything the registry or the saved-tabs file
 * cannot answer refuses the removal rather than assuming the project is unused.
 */
export async function removeLeaderMintedProject(capsuleId: string, mintedProjectId?: string): Promise<LeaderMintedProjectRemoval> {
  if (!capsuleManager) return { status: 'FAILED', reason: 'CAPSULE_STORE_UNAVAILABLE' };
  let capsule: WorkspaceCapsule;
  try {
    capsule = capsuleManager.get(capsuleId);
  } catch {
    return { status: 'NO_PROJECT', reason: 'UNKNOWN_CAPSULE' };
  }
  // A project this placement itself minted (the minted record names this capsule's project) may be
  // removed outside the scratch allowlist; an adopted pre-existing project keeps the protection.
  const placementMinted = Boolean(mintedProjectId) && capsule.projectId === mintedProjectId;
  if (!placementMinted && !isUnderLeaderScratchRoot(capsule.workspacePath)) return { status: 'REFUSED', reason: 'OUTSIDE_SCRATCH_ALLOWLIST' };
  if (!hasValidatedAffiliation(capsule)) return { status: 'NO_PROJECT', reason: 'CAPSULE_HAS_NO_PROJECT' };
  const projectId = capsule.projectId;
  if (uniqueValidatedClaim(capsuleManager.list(), projectId)?.id !== capsule.id) {
    return { status: 'REFUSED', reason: 'PROJECT_NOT_EXCLUSIVE', projectId };
  }
  let workspaces: WorkspaceRecord[];
  try {
    workspaces = projectRegistry.listWorkspaces(projectId);
  } catch (err) {
    recordLifecycleEvent('project-remove.minted-refused', { projectId, reason: 'WORKSPACES_UNREADABLE', detail: String(err) });
    return { status: 'REFUSED', reason: 'WORKSPACES_UNREADABLE', projectId };
  }
  for (const workspace of workspaces) {
    if (!placementMinted && workspace.state === 'attached' && workspace.rootPath && !isUnderLeaderScratchRoot(workspace.rootPath)) {
      return { status: 'REFUSED', reason: 'PROJECT_ATTACHES_NON_SCRATCH_FOLDER', projectId };
    }
  }
  const projectShell = liveShellFor(ownerKey({ kind: 'project', projectId }));
  if (projectShell && shellIsOnScreen(projectShell)) return { status: 'REFUSED', reason: 'PROJECT_WINDOW_OPEN', projectId };
  let chosenAppearance = false;
  try {
    const record = projectRegistry.getProject(projectId);
    chosenAppearance = Boolean(record.color) || record.starred === true;
  } catch {
    // A project known only through its capsule has no registry record, so nothing was customised on it.
  }
  if (chosenAppearance) return { status: 'REFUSED', reason: 'PROJECT_CUSTOMIZED', projectId };
  if ((capsule.shopBindings?.length ?? 0) > 0) return { status: 'REFUSED', reason: 'PROJECT_HAS_SHOP_BINDINGS', projectId };
  let shopBindingsCount = 0;
  try {
    shopBindingsCount = projectRegistry.getShopBindings(projectId).length;
  } catch (err) {
    recordLifecycleEvent('project-remove.minted-refused', { projectId, reason: 'SHOP_BINDINGS_UNREADABLE', detail: String(err) });
    return { status: 'REFUSED', reason: 'SHOP_BINDINGS_UNREADABLE', projectId };
  }
  if (shopBindingsCount > 0) return { status: 'REFUSED', reason: 'PROJECT_HAS_SHOP_BINDINGS', projectId };
  const savedTabs = savedTabsFilePath();
  const savedDocument = readSavedTabsDocument(savedTabs);
  if (!savedDocument && fs.existsSync(savedTabs)) return { status: 'REFUSED', reason: 'SAVED_TABS_UNREADABLE', projectId };
  if ((savedDocument?.owners[ownerKey({ kind: 'project', projectId })]?.tabs?.length ?? 0) > 0) {
    return { status: 'REFUSED', reason: 'PROJECT_HAS_SAVED_TABS', projectId };
  }
  const result = await removeProjectEntry({ projectId });
  switch (result.status) {
    case 'REMOVED':
      return { status: 'REMOVED', projectId };
    case 'CONFIRM_REQUIRED':
      return { status: 'REFUSED', reason: 'LIVE_TERMINALS_IN_PROJECT', projectId, liveSessions: result.liveSessions };
    case 'UNKNOWN_PROJECT':
      return { status: 'NO_PROJECT', reason: 'PROJECT_NOT_LISTED', projectId };
    case 'CLOSE_REFUSED':
      return { status: 'REFUSED', reason: result.reason, projectId };
    case 'FAILED':
      return { status: 'FAILED', reason: result.reason, projectId };
  }
}

/**
 * The host half of a Leader's `terminal.close { removeMintedProject: true }` for a capsule the placement
 * minted that never became a project: remove the capsule record, and nothing else (the folder on disk is
 * never touched, and no scratch allowlist applies: a capsule no project claims holds no project data).
 *
 * A capsule that carries a project or workspace id is `NOT_ORPHAN` and goes the project way. Every other
 * safety fact is re-derived here from the live stores, and each one that cannot be proven refuses with its
 * own code, so the record stays for the next close in that folder: the Leader that is closing the worker
 * must be the one that minted the capsule; the capsule is not the active one, sits in no open window
 * (window affiliation or live tab), keeps no saved browser or terminal tab (its own state, or the saved-tabs
 * file) and no brief or Chrome profile a person chose; and no other terminal, open or sleeping, is still
 * attributed to it. A store Main cannot read refuses instead of being assumed empty.
 */
export async function removeLeaderMintedCapsule(request: { capsuleId: string; mintedBy: LeaderMintOwner }): Promise<LeaderMintedCapsuleRemoval> {
  const { capsuleId } = request;
  if (!capsuleManager) return { status: 'FAILED', reason: 'CAPSULE_STORE_UNAVAILABLE', capsuleId };
  let capsule: WorkspaceCapsule;
  try {
    capsule = capsuleManager.get(capsuleId);
  } catch {
    return { status: 'NOT_ORPHAN' };
  }
  if (capsule.projectId || capsule.workspaceId) return { status: 'NOT_ORPHAN' };
  const refuse = (reason: string): LeaderMintedCapsuleRemoval => {
    recordLifecycleEvent('capsule-remove.minted-refused', { capsuleId, reason });
    return { status: 'REFUSED', reason, capsuleId };
  };
  if (capsule.migrationMarker === 'explicit') return refuse('CAPSULE_WAS_EXPLICIT_PROJECT');
  if ((capsule.shopBindings?.length ?? 0) > 0) return refuse('CAPSULE_HAS_SHOP_BINDINGS');
  if (request.mintedBy === 'other') return refuse('MINTED_BY_ANOTHER_LEADER');
  if (request.mintedBy === 'unknown') return refuse('MINT_OWNER_UNKNOWN');
  if (capsuleManager.getActive()?.id === capsuleId) return refuse('CAPSULE_IS_ACTIVE');
  if (capsule.state.browserTabs.length > 0) return refuse('CAPSULE_HAS_SAVED_BROWSER_TABS');
  if (capsule.state.terminalTabs.length > 0) return refuse('CAPSULE_HAS_SAVED_TERMINAL_TABS');
  if (capsule.brief) return refuse('CAPSULE_HAS_BRIEF');
  if (capsule.state.chromeProfileId) return refuse('CAPSULE_HAS_CHROME_PROFILE');
  const savedTabs = savedTabsFilePath();
  const savedDocument = readSavedTabsDocument(savedTabs);
  if (!savedDocument && fs.existsSync(savedTabs)) return refuse('SAVED_TABS_UNREADABLE');
  for (const record of Object.values(savedDocument?.owners ?? {})) {
    if (record?.tabs?.some((tab) => tab?.capsuleId === capsuleId)) return refuse('CAPSULE_HAS_SAVED_TABS');
  }
  try {
    for (const host of tabAuthorities.hosts()) {
      if (host.getWindowWorkspaceAffiliation()?.capsuleId === capsuleId) return refuse('CAPSULE_IN_OPEN_WINDOW');
      if (host.getTabList().some((tab) => host.getTabCapsuleId(tab.id) === capsuleId)) return refuse('CAPSULE_IN_OPEN_WINDOW');
    }
  } catch (err) {
    recordLifecycleEvent('capsule-remove.minted-refused', { capsuleId, reason: 'WINDOWS_UNREADABLE', detail: String(err) });
    return { status: 'REFUSED', reason: 'WINDOWS_UNREADABLE', capsuleId };
  }
  try {
    const terminals = TerminalManager.getInstance();
    for (const summary of terminals.listSessions()) {
      const sessionId = summary?.id;
      if (typeof sessionId !== 'string' || !sessionId || summary.state === 'closed') continue;
      if (terminals.sessionCapsuleId(sessionId) === capsuleId) return refuse('CAPSULE_HAS_OTHER_TERMINALS');
    }
  } catch (err) {
    recordLifecycleEvent('capsule-remove.minted-refused', { capsuleId, reason: 'TERMINALS_UNREADABLE', detail: String(err) });
    return { status: 'REFUSED', reason: 'TERMINALS_UNREADABLE', capsuleId };
  }
  try {
    capsuleManager.remove(capsuleId);
  } catch (err) {
    recordLifecycleEvent('capsule-remove.failed', { capsuleId, detail: String(err) });
    return { status: 'FAILED', reason: redactCredentials(String(err)), capsuleId };
  }
  recordLifecycleEvent('capsule-removed', { capsuleId });
  for (const host of tabAuthorities.hosts()) {
    try {
      host.reapOrphanBlankTabs?.({ deadCapsuleIds: new Set([capsuleId]) });
    } catch {}
  }
  broadcastProjectInventoryChanged();
  return { status: 'REMOVED_CAPSULE', capsuleId };
}

registerLeaderProjectRemovalPort({
  removeMintedProject: ({ capsuleId, mintedProjectId }) => removeLeaderMintedProject(capsuleId, mintedProjectId),
  removeMintedCapsule: (request) => removeLeaderMintedCapsule(request),
});

/**
 * The modal's explicit answer to a `CONFIRM_REQUIRED` ask. `confirmed: true` is the
 * only consent this channel forwards — anything else never reaches the remove path,
 * which is what a dismissal means.
 */
function answerProjectRemove(payload: unknown): Promise<ProjectRemoveResult> {
  const confirmed = payload && typeof payload === 'object' && 'confirmed' in payload && payload.confirmed === true;
  if (!confirmed) {
    return Promise.resolve({ status: 'FAILED', projectId: '', reason: 'REMOVE_NOT_CONFIRMED' });
  }
  return removeProjectEntry(payload);
}


/**
 * An answer arriving on `PROJECT_OPEN_PICKER_ANSWER`. It settles the pending request only
 * when the requestId is one Main is still waiting on and the answering webContents is the
 * exact one the request was pushed to — a stale requestId or a sender that was never asked
 * changes nothing. Returns whether the answer was accepted, for the invoker's result.
 */
function acceptProjectPickerAnswer(
  sender: Electron.WebContents | undefined,
  payload: unknown,
): 'ACCEPTED' | 'IGNORED' {
  const requestId = payload && typeof payload === 'object' && 'requestId' in payload && typeof payload.requestId === 'string'
    ? payload.requestId
    : '';
  const pending = requestId ? pendingProjectPickers.get(requestId) : undefined;
  if (!pending || !sender || sender.id !== pending.senderId) return 'IGNORED';
  const choice = payload && typeof payload === 'object' && 'choice' in payload ? payload.choice : undefined;
  pendingProjectPickers.delete(requestId);
  clearTimeout(pending.timer);
  pending.resolve(projectOpenWireChoice(pending.spec, choice));
  return 'ACCEPTED';
}

/**
 * Ask a renderer to host the picker for one request and wait for its answer — bounded, so a
 * dead or stuck chrome cannot strand the open request behind it. `null` is the timeout or a
 * refused send, both of which read the same way to the caller: the renderer could not host
 * this pick and the native dialog is the answer instead.
 */
function awaitProjectPickerAnswer(
  spec: ProjectOpenDialogSpec,
  contents: Electron.WebContents,
): Promise<ProjectOpenChoice | null> {
  const requestId = `pick-${Date.now().toString(36)}-${++projectPickerRequestSeq}`;
  const { promise, resolve } = Promise.withResolvers<ProjectOpenChoice | null>();
  const timer = setTimeout(() => {
    pendingProjectPickers.delete(requestId);
    recordLifecycleEvent('project-open.picker-timeout', { requestId });
    resolve(null);
  }, PROJECT_PICKER_WAIT_MS);
  pendingProjectPickers.set(requestId, { senderId: contents.id, spec, resolve, timer });
  if (!safeSendWebContents(contents, PROJECT_WINDOW_CHANNELS.PROJECT_OPEN_PICKER, { requestId })) {
    pendingProjectPickers.delete(requestId);
    clearTimeout(timer);
    resolve(null);
  }
  return promise;
}

/** The choice an answer produced, mapped into the pick the open path already understands. */
function pickFromChoice(choice: ProjectOpenChoice): ProjectOpenPick {
  if (choice.kind === 'folder') {
    recordLifecycleEvent('project-open.folder', {});
    return { kind: 'folder' };
  }
  return choice.kind === 'project'
    ? { kind: 'picked', projectId: choice.projectId }
    : { kind: 'cancelled' };
}


/**
 * The outcome of Main's picker: a project the user chose, their request to choose a folder
 * instead, or a dialog they dismissed. There is no "nothing to offer" case: the folder action is
 * on the dialog whatever the inventory holds, so a build that knows no project still has a real
 * answer, and a dialog nobody could answer usefully is not a state Main can reach.
 */
type ProjectOpenPick =
  | { kind: 'picked'; projectId: string }
  | { kind: 'folder' }
  | { kind: 'cancelled' };

/**
 * Main's project-opening surface for the window that asked: the in-window picker first,
 * the native dialog wherever no renderer can host it. Both answer the same spec — an id
 * from Main's own inventory, the folder chooser, or a dismissal — so the open path that
 * follows validates nothing it did not build itself, whichever surface answered.
 *
 * The renderer path is preferred when the asking window's chrome is live: the native
 * dialog renders every candidate as one button row (and drops `detail` on Windows), which
 * is cramped and illegible next to a real list. The native dialog stays the answer when
 * there is no such renderer, when the surface rejects the push, or when the bounded wait
 * expires — a push a chrome ignored must not leave the user with nothing.
 *
 * The spec always exists (`projectOpenDialogSpec`), which is why the folder action is
 * offered even with an empty inventory: opening one of the user's own folders is a real
 * answer to "open a project", and a dialog whose only other button was dismissal would be
 * a dead end.
 */
async function pickProjectToOpen(parent: BrowserWindow | null): Promise<ProjectOpenPick> {
  const spec = projectOpenDialogSpec(projectOpenCandidates());
  const host = projectPickerHostFor(parent);
  if (host) {
    const choice = await awaitProjectPickerAnswer(spec, host.contents);
    if (choice !== null) {
      recordLifecycleEvent('project-open.picker-answered', {});
      return pickFromChoice(choice);
    }
    // Fell through: the surface refused the push or never answered in time. The native
    // dialog is the same question asked again on the surface that always answers.
    recordLifecycleEvent('project-open.picker-fallback', {});
  }
  const options = {
    type: 'question' as const,
    title: spec.message,
    message: spec.message,
    detail: spec.detail,
    buttons: spec.buttons,
    defaultId: spec.defaultId,
    cancelId: spec.cancelId,
    noLink: true,
  };
  // Focus the asking window first: a click delivered while the window had no focus only
  // activates the window, which is why the first click on a button seemed to do nothing.
  if (parent && !parent.isDestroyed()) {
    if (parent.isMinimized()) parent.restore();
    parent.focus();
  }
  // A dialog with no parent cannot be attached to one: the unparented overload is the only
  // legal call, and it is also what a window-less Main (a probe seam) has to use.
  const answer = parent && !parent.isDestroyed()
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return pickFromChoice(projectOpenChoiceFor(spec, answer.response));
}

/**
 * Resolve the folder the user chooses into the project that opens there.
 *
 * A folder Main already registered as an attached workspace is adopted, never duplicated: the
 * registry is the identity of record, and a second project for one directory would leave two
 * windows whose terminals share a working directory but not a close gate. Two attached
 * workspaces on one root is ambiguity, not a choice, and is refused rather than tie-broken —
 * those rules live in `projectIdForResolvedFolder`, which this resolves the pick into and
 * every non-dialog folder open shares.
 *
 * The chosen path is resolved through the filesystem exactly as the capsule routes resolve theirs:
 * a workspace is a filesystem anchor for PTY cwd and preview containment, so the anchor has to be
 * the directory itself, never a symlink a later containment check would compare against.
 */
async function resolveProjectFromFolder(
  parent: BrowserWindow | null,
): Promise<{ projectId: string } | { result: ProjectOpenResult }> {
  // The chooser opens where the user already works when the asking window is a project's own;
  // otherwise it is omitted, which leaves the platform's own last-used directory in charge.
  const askingShell = shellForBrowserWindow(parent);
  // Normalised: the Windows chooser drops a forward-slash `defaultPath` without a word.
  const askingWorkspacePath = askingShell?.owner.kind === 'project'
    ? resolveWindowRecord(askingShell.owner).workspacePath
    : undefined;
  const defaultPath = askingWorkspacePath ? path.normalize(askingWorkspacePath) : undefined;
  const options: OpenDialogOptions = {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Chọn thư mục dự án',
    ...(defaultPath ? { defaultPath } : {}),
  };
  // A folder chooser with no parent cannot be attached to one: the unparented overload is the only
  // legal call, and it is also what a window-less Main (a probe seam) has to use.
  const answer = parent && !parent.isDestroyed()
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  const chosen = answer.canceled ? '' : answer.filePaths?.[0] ?? '';
  if (!chosen) return { result: { status: 'CANCELLED' } };

  let resolved = '';
  try {
    resolved = fs.realpathSync(chosen);
    if (!fs.statSync(resolved).isDirectory()) resolved = '';
  } catch {
    resolved = '';
  }
  if (!resolved) return { result: { status: 'FAILED', reason: 'PROJECT_FOLDER_INVALID' } };

  return projectIdForResolvedFolder(resolved);
}

/**
 * The project id one already-resolved directory opens to: the attached workspace's project,
 * or a project minted for the folder — and it is *already resolved*, because every caller
 * (the folder chooser, a `{folder}` open payload, a later space-open that names a root) has
 * to reach the same identity through the same adoption rules rather than grow its own copy
 * of them.
 *
 * A folder Main already registered as an attached workspace is adopted, never duplicated: the
 * registry is the identity of record, and a second project for one directory would leave two
 * windows whose terminals share a working directory but not a close gate. Two attached
 * workspaces on one root is ambiguity, not a choice, and is refused rather than tie-broken.
 *
 * A folder no record describes becomes a project of its own. Its durability is the capsule
 * affiliation and nothing else: `workspace-capsules.json` is what the next boot's
 * `synchronizeCapsulesWithRegistry` re-registers the project from, so the affiliation has to land
 * before this reports success — and without the capsule manager no affiliation can be written, so
 * such a project would vanish at the next boot and take the window's identity with it. That is why
 * a missing manager refuses before any record moves, rather than creating what cannot persist.
 */
function projectIdForResolvedFolder(
  resolved: string,
): { projectId: string } | { result: ProjectOpenResult } {
  const attached = projectRegistry.findWorkspacesByRoot(resolved);
  if (attached.length > 1) {
    return { result: { status: 'FAILED', reason: 'AMBIGUOUS_PROJECT_FOLDER' } };
  }
  if (attached.length === 1) {
    // Bound to a local: the length check above is what proves the element exists, and rereading the
    // array through its index would make the type checker ask again for what this line already knows.
    const adopted = attached[0];
    if (adopted) {
      recordLifecycleEvent('project-open.folder-adopted', { projectId: adopted.projectId });
      return { projectId: adopted.projectId };
    }
  }

  // The chooser's caller can keep the user waiting as long as a dialog stays open, so the
  // admission is re-read now and the mutation below follows it with no await in between: a
  // quit that committed meanwhile would otherwise end with a project — and a window —
  // created after it counted the windows it intends to end. The wrap is not for tidiness: a
  // rejection here would surface as a dead click, while every refusal, the admission
  // included, becomes the same FAILED envelope the caller reads.
  try {
    assertApplicationAdmitsWork(closeReservations, 'open project from folder');
    // Bound once: the manager has to be the same instance for both calls below, and a manager that
    // is absent is absent before the first record moves rather than after.
    const manager = capsuleManager;
    if (!manager) {
      return { result: { status: 'FAILED', reason: 'PROJECT_FOLDER_INVALID' } };
    }
    const dataRoot = StorageLocations.getControlPlaneDir();
    // An existing capsule for this folder is reused, not duplicated. A workspace directory is what
    // the user recognises, and the capsule carries what they have built up in it — its saved zoom,
    // sidebar width and device preset. Minting a second capsule for a folder that already has one
    // is how one directory becomes nine rows that each claim to be its own workspace.
    const reusable = findReusableCapsule(manager.list(), resolved, manager.getActive()?.id ?? '');
    const name = reusable && reusable.name.trim() ? reusable.name.trim() : path.basename(resolved) || 'Project';
    const capsule = reusable ?? manager.create(name, resolved);
    const { project, workspace } = mintCapsuleAffiliation(projectRegistry, manager, capsule, dataRoot, resolved);
    recordLifecycleEvent(reusable ? 'project-open.folder-reused' : 'project-open.folder-created', {
      projectId: project.id,
      workspaceId: workspace.id,
      capsuleId: capsule.id,
    });
    return { projectId: project.id };
  } catch (err) {
    recordLifecycleEvent('project-open.folder-failed', { detail: redactCredentials(String(err)) });
    return { result: { status: 'FAILED', reason: 'PROJECT_FOLDER_INVALID' } };
  }
}

/**
 * The window a chrome message came from, for a dialog that has to be modal to it. A probe
 * seam dispatches routes with no event at all, so an absent sender is an ordinary null
 * rather than an error.
 */
function senderWindowFor(event: unknown): BrowserWindow | null {
  const sender = event && typeof event === 'object' && 'sender' in event
    ? (event as { sender?: unknown }).sender
    : undefined;
  if (!sender || typeof sender !== 'object') return null;
  try {
    return BrowserWindow.fromWebContents(sender as Parameters<typeof BrowserWindow.fromWebContents>[0]);
  } catch {
    return null;
  }
}

/** Sender scope only: a chrome may force its own shell, never a renderer-named owner. */
function shellForWindow(window: BrowserWindow | null): ProjectWindowShell | null {
  if (!window || window.isDestroyed()) return null;
  for (const shell of liveProjectShells()) {
    if (shell.window === window) return shell;
  }
  return null;
}
/** Probe seam: route tests can answer the destructive confirmation without driving a dialog. */
let forceCloseConfirmationForProbe:
  | ((shell: { ownerKey: string; title: string }) => Promise<boolean>)
  | null = null;

/** Explicit user confirmation is the only authorization a destructive force close accepts. */
async function forceCloseWindowForSender(event: unknown): Promise<ForceCloseWindowResult> {
  const shell = shellForWindow(senderWindowFor(event));
  if (!shell || shell.window.isDestroyed()) return { status: 'FAILED', reason: 'WINDOW_NOT_FOUND' };
  const key = ownerKey(shell.owner);
  const confirmed = forceCloseConfirmationForProbe
    ? await forceCloseConfirmationForProbe({ ownerKey: key, title: shell.title })
    : (await dialog.showMessageBox(shell.presentingWindow, {
        type: 'warning',
        title: 'Bắt buộc đóng cửa sổ?',
        message: `Bắt buộc đóng cửa sổ ${shell.title}?`,
        detail: 'Các trang chưa lưu và công việc Agent đang chạy trong cửa sổ này sẽ bị hủy.',
        buttons: ['Hủy', 'Bắt buộc đóng'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })).response === 1;
  if (!confirmed) return { status: 'CANCELLED' };
  const report = await closeCoordinator.forceClose(key);
  if (report.disposition === 'closed' || report.surface?.outcome === 'closed') {
    recordCloseReport(report);
    recordLifecycleEvent('window-close.force-closed', { owner: key });
    return { status: 'CLOSED' };
  }
  recordLifecycleEvent('window-close.force-failed', { owner: key, detail: report.summary });
  return { status: 'FAILED', reason: report.summary };
}

/**
 * Open or present one project window on a user's explicit request. The payload may name the
 * project, but the decision to open rests on Main's own records: a project no capsule, open
 * window or boot identity carries is refused rather than opened under a name a renderer
 * invented. A request that names no project at all asks Main to present its own picker —
 * the renderer never guesses which project the user meant, and a cancelled picker stays
 * cancelled rather than opening something the user did not choose.
 *
 * The picker may answer with a folder instead of an id. That answer is resolved into a project id
 * here and the open then continues below unchanged, so a folder open and an id open end in the
 * same validation and the same window factory rather than in two paths that could drift apart.
 * The payload may also name a `folder` instead of a `projectId`: the directory is resolved
 * through the filesystem, adopted or minted by `projectIdForResolvedFolder` exactly as the
 * picker's folder answer is, and the open continues with the id that came back.
 */
async function openProjectWindow(payload: unknown, parent?: BrowserWindow | null): Promise<ProjectOpenResult> {
  let requested = payload && typeof payload === 'object' && 'projectId' in payload && typeof payload.projectId === 'string'
    ? payload.projectId.trim()
    : '';
  if (!requested) {
    // An explicit folder answers the question the picker's chooser would have asked: resolve
    // the directory to its project (adopt or mint) and continue into the same open below.
    const folder = payload && typeof payload === 'object' && 'folder' in payload && typeof payload.folder === 'string'
      ? payload.folder.trim()
      : '';
    if (folder) {
      // Same filesystem boundary the chooser's answer crosses: the anchor is the directory
      // itself, never an alias a later containment check would compare against.
      let resolved = '';
      try {
        resolved = fs.realpathSync(folder);
        if (!fs.statSync(resolved).isDirectory()) resolved = '';
      } catch {
        resolved = '';
      }
      if (!resolved) return { status: 'FAILED', reason: 'PROJECT_FOLDER_INVALID' };
      const fromFolder = projectIdForResolvedFolder(resolved);
      if ('result' in fromFolder) return fromFolder.result;
      requested = fromFolder.projectId;
    }
  }
  if (!requested) {
    recordLifecycleEvent('project-open.without-target', {});
    // One parent for both dialogs: the folder chooser belongs to the window whose picker the user
    // just answered, not to whatever window happens to be focused by the time it opens.
    const pickerParent = parent ?? BrowserWindow.getFocusedWindow();
    // `pickFolder` skips the candidate picker entirely: the "+" menu's "Mở dự án…" is the
    // request to open a NEW project from a directory, so the folder chooser is the answer —
    // the stored-inventory picker stays for the app-menu entry and the Ctrl+Shift+O route.
    const pickFolder = payload && typeof payload === 'object' && 'pickFolder' in payload && payload.pickFolder === true;
    if (pickFolder) {
      const fromFolder = await resolveProjectFromFolder(pickerParent);
      if ('result' in fromFolder) return fromFolder.result;
      requested = fromFolder.projectId;
    } else {
      const picked = await pickProjectToOpen(pickerParent);
      if (picked.kind === 'cancelled') return { status: 'CANCELLED' };
      if (picked.kind === 'folder') {
        const fromFolder = await resolveProjectFromFolder(pickerParent);
        if ('result' in fromFolder) return fromFolder.result;
        requested = fromFolder.projectId;
      } else {
        recordLifecycleEvent('project-open.picked', { projectId: picked.projectId });
        requested = picked.projectId;
      }
    }
  }
  let projectId: string;
  try {
    projectId = validateControlPlaneId(requested, 'project');
  } catch {
    return { status: 'FAILED', reason: 'INVALID_PROJECT_ID' };
  }
  if (!isKnownProjectId(projectId)) {
    return { status: 'FAILED', projectId, reason: 'UNKNOWN_PROJECT' };
  }
  try {
    // Opening a shell is new work: a committed quit has already counted and passed every
    // window it intends to end, so admitting one now would leave it alive outside the
    // teardown. Raised inside the try so the refusal is the same FAILED envelope every
    // other refusal uses, not a rejected invoke.
    assertApplicationAdmitsWork(closeReservations, 'Open project window');
    // Opening a project opens (or focuses) that project's own window; OPENED means the window
    // was just created, FOCUSED means the user joined the one already live.
    const { created } = await ensureProjectWindow({ kind: 'project', projectId }, 'user');
    recordLifecycleEvent('project-open', { projectId, created });
    // A folder pick may just have created or adopted the project: every manager lists it now.
    broadcastProjectInventoryChanged();
    return created ? { status: 'OPENED', projectId } : { status: 'FOCUSED', projectId };
  } catch (err) {
    recordLifecycleEvent('project-open.failed', { projectId, detail: String(err) });
    return { status: 'FAILED', projectId, reason: redactCredentials(String(err)) };
  }
}

/**
 * Deliver an external URL when no project window is live: ask the user which project it
 * belongs to (the same picker "Open project" uses), then open it in that project's window.
 * A dismissed picker or a failed open drops the URL, journaled, instead of parking it in a
 * window that cannot show a page. The URL itself is never journaled (it may carry credentials).
 */
async function openUrlInPickedProject(url: string, parent: BrowserWindow | null): Promise<void> {
  const result = await openProjectWindow({}, parent);
  if (result.status !== 'OPENED' && result.status !== 'FOCUSED') {
    recordLifecycleEvent('launch-url.dropped', {
      reason: result.status === 'CANCELLED' ? 'project-picker-dismissed' : 'project-open-failed',
      ...(result.status === 'FAILED' ? { detail: result.reason } : {}),
    });
    return;
  }
  const shell = liveShellFor(ownerKey({ kind: 'project', projectId: result.projectId }));
  const host = shell ? tabAuthorities.hostForShell(shell) : undefined;
  if (!host) {
    recordLifecycleEvent('launch-url.dropped', { reason: 'project-window-closed', projectId: result.projectId });
    return;
  }
  try {
    host.createTab(url);
    recordLifecycleEvent('launch-url.delivered', { projectId: result.projectId });
  } catch (err) {
    recordLifecycleEvent('launch-url.dropped', { reason: 'tab-refused', projectId: result.projectId, detail: redactCredentials(String(err)) });
  }
}

/**
 * The window a Space opens into: the project that owns the folder (adopted or created exactly as a
 * folder open does, no dialog), its window presented, and the host plus owner key its shells and
 * tabs belong to. The folder is already a realpath the route validated.
 */
async function openSpaceWindow(
  realFolder: string,
): Promise<{ ok: true; host: NativeTabHost; ownerKey: string } | { ok: false; message: string }> {
  const opened = await openProjectWindow({ folder: realFolder });
  if (opened.status !== 'OPENED' && opened.status !== 'FOCUSED') {
    return { ok: false, message: opened.status === 'FAILED' ? opened.reason : 'Project window was not opened' };
  }
  // The opened project lives in its own window: its owner key resolves that window's host.
  const key = ownerKey({ kind: 'project', projectId: opened.projectId });
  const host = hostForOwnerKey(key);
  if (!host) return { ok: false, message: 'The project window closed before its Space could open' };
  return { ok: true, host, ownerKey: key };
}

/**
 * Present the one shared-terminal-manager window: the Unassigned shell whose sidebar lists every
 * project's terminals and where a row is filed under another capsule.
 *
 * It is created through `ensureProjectWindow` like every other window — the same factory the
 * bootstrap and `antifan:project:open` use — so its host joins the window directory, its placement
 is its own owner-keyed record, and the close gate counts it. Callers are the application menu
 entry plus the renderer's "open a terminal window" routes (`POPOUT`/`NEW_WINDOW`), which
 delegate here through each host's `openTerminalManager` — there is exactly one such window. The
 boot passes 'restore' when the window was open at the last exit: presented unfocused, like every
 other boot-restored shell.
 */
async function openSharedTerminalManagerWindow(intent: 'user' | 'restore' = 'user'): Promise<void> {
  try {
    // New work, treated exactly as `openProjectWindow` treats it: a committed quit has already
    // counted every window it intends to end, so admitting one now would leave it alive outside
    // the teardown.
    assertApplicationAdmitsWork(closeReservations, 'Open shared terminal manager window');
    const { created } = await ensureProjectWindow({ kind: 'unassigned' }, intent);
    recordLifecycleEvent('terminal-manager-open', { created, intent });
  } catch (err) {
    recordLifecycleEvent('terminal-manager-open.failed', { detail: redactCredentials(String(err)) });
  }
}

// --- Web Hub docked into the Terminal Manager (issue AntiFan#8) ---------------------------------

let projectDockStore: ProjectDockStore | null = null;
/** A project whose Web tab the manager is asked to select once it exists; delivered once, with the next state. */
let pendingWebSelect: string | undefined;
/** The project the manager currently wants docked: late completions of earlier requests are dropped. */
const dockIntent = new ProjectDockIntent();
let dockStorePruned = false;
let projectWebPushTimer: NodeJS.Timeout | null = null;

function dockStore(): ProjectDockStore {
  if (!projectDockStore) {
    const configDir = StorageLocations.getConfigDir();
    projectDockStore = new ProjectDockStore(path.join(configDir, 'project-web-detached.json'));
    // The retired opt-in list: docked is the default now, so the old file says nothing. Best effort:
    // a locked leftover must never stop a window from being presented.
    try { fs.rmSync(path.join(configDir, 'project-dock.json'), { force: true }); } catch { /* left for next boot */ }
  }
  return projectDockStore;
}

/**
 * The one window that manages every project's Web Hub. Created on first use: a person who never
 * opens it pays nothing, and a build without the page still starts.
 */
let webHubWindow: WebHubWindow | null = null;

function projectNameForHub(projectId: string): string {
  try {
    return projectRegistry.getProject(projectId).name || projectId;
  } catch {
    return projectId;
  }
}

function webHubProjects(): Array<{ projectId: string; name: string; tabCount: number }> {
  const out: Array<{ projectId: string; name: string; tabCount: number }> = [];
  const stateById = new Map(listRegisteredProjects().map((project) => [project.id, project.state]));
  for (const project of listRegisteredProjects()) {
    if ((stateById.get(project.id) || 'open') !== 'open') continue;
    const shell = liveShellFor(ownerKey({ kind: 'project', projectId: project.id }));
    const host = shell ? tabAuthorities.hostForShell(shell) : undefined;
    out.push({
      projectId: project.id,
      name: projectNameForHub(project.id),
      tabCount: host ? host.getTabList().length : 0,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function ensureWebHubWindow(): WebHubWindow {
  if (!webHubWindow) {
    webHubWindow = new WebHubWindow({
      listProjects: webHubProjects,
      liveShell: (projectId) => liveShellFor(ownerKey({ kind: 'project', projectId })),
      ensureShell: async (projectId) => {
        if (!isKnownProjectId(projectId)) return undefined;
        const opened = await ensureProjectWindow({ kind: 'project', projectId }, 'user');
        return opened.shell;
      },
      manage: (win, key) => windowStateManager?.manage(win, key),
      onStateChanged: (state) => {
        for (const shell of liveProjectShells()) {
          const contents = shell.sidebarView?.webContents;
          if (contents && !contents.isDestroyed()) safeSendWebContents(contents, PROJECT_WINDOW_CHANNELS.WEBHUB_EVENT, state);
        }
      },
    });
  }
  return webHubWindow;
}

function managerShell(): ProjectWindowShell | undefined {
  return liveShellFor(ownerKey({ kind: 'unassigned' }));
}

/** Whether this project's Web Hub lives in the Terminal Manager: every project, unless the person detached it. */
function isDockPreferred(shell: ProjectWindowShell): boolean {
  if (shell.owner.kind !== 'project') return false;
  // The Web tab in use counts even before the preference is persisted: a docked shell, or one being docked right now.
  return shell.docked || dockIntent.isWanted(shell.owner.projectId) || dockStore().isDocked(shell.owner.projectId);
}

/** Consumes the one-shot `select`: it is delivered with the state that carries it, never replayed. */
function projectWebState(): ProjectWebState {
  const ids = new Set<string>(dockStore().detached());
  for (const shell of liveProjectShells()) if (shell.owner.kind === 'project') ids.add(shell.owner.projectId);
  const stateById = new Map(listRegisteredProjects().map((project) => [project.id, project.state]));
  const projects: ProjectWebState['projects'] = {};
  for (const projectId of ids) {
    // Same ghost rule as the sidebar: a closed row's hub keeps no manager web tab.
    if ((stateById.get(projectId) || 'open') !== 'open') continue;
    const shell = liveShellFor(ownerKey({ kind: 'project', projectId }));
    const host = shell ? tabAuthorities.hostForShell(shell) : undefined;
    const tabs = host ? host.getTabList() : [];
    projects[projectId] = {
      docked: dockStore().isDocked(projectId),
      tabCount: tabs.length,
      live: Boolean(shell),
      awakeCount: tabs.filter((tab) => tab.hibernated !== true).length,
    };
  }
  const select = pendingWebSelect;
  pendingWebSelect = undefined;
  return select ? { projects, select } : { projects };
}

function pushProjectWebEvent(event: ProjectWebEvent): void {
  const contents = managerShell()?.sidebarView?.webContents;
  if (contents && !contents.isDestroyed()) safeSendWebContents(contents, PROJECT_WINDOW_CHANNELS.PROJECT_WEB_EVENT, event);
}

/** Tell the manager the per-project tab counts changed; coalesced to one push per 250 ms. */
function schedulePushProjectWebState(): void {
  webHubWindow?.pushState();
  if (projectWebPushTimer) return;
  projectWebPushTimer = setTimeout(() => {
    projectWebPushTimer = null;
    const contents = managerShell()?.sidebarView?.webContents;
    if (!contents || contents.isDestroyed()) return;
    pushProjectWebEvent({ kind: 'state', ...projectWebState() });
  }, 250);
  projectWebPushTimer.unref?.();
}

/**
 * Show a docked project where it lives: the Terminal Manager. Only an explicit user action
 * (`focus`) raises the manager and moves its selection to the project's Web tab; every other
 * path surfaces it inactive so work an agent or a boot restore triggers never steals focus.
 */
async function revealDockedProject(shell: ProjectWindowShell, focus: boolean): Promise<void> {
  if (shell.owner.kind !== 'project') return;
  const projectId = shell.owner.projectId;
  const manager = managerShell();
  if (manager && !manager.window.isDestroyed()) {
    if (focus) {
      focusShellWindow(manager);
      pushProjectWebEvent({ kind: 'select', projectId });
    } else if (!manager.window.isVisible() || manager.window.isMinimized()) {
      presentShellUnfocused(manager);
    }
    return;
  }
  if (focus) pendingWebSelect = projectId;
  await openSharedTerminalManagerWindow(focus ? 'user' : 'restore');
}

/**
 * The manager's one channel for its pinned Web tab. Only the manager's own renderer may drive
 * it: it moves another shell's views into the manager window.
 */
async function handleProjectWeb(event: unknown, request: unknown): Promise<ProjectWebState> {
  const manager = managerShell();
  const sender = event && typeof event === 'object' && 'sender' in event ? event.sender : undefined;
  if (!manager || !sender || sender !== manager.sidebarView?.webContents) return { projects: {} };
  if (!request || typeof request !== 'object' || !('op' in request)) return projectWebState();
  const op = request.op;
  const projectId = 'projectId' in request && typeof request.projectId === 'string' ? request.projectId : '';
  const rect = 'rect' in request && request.rect && typeof request.rect === 'object' ? request.rect as ShellDockRect : undefined;
  try {
    if (op === 'state') {
      if (!dockStorePruned) { dockStorePruned = true; dockStore().prune(isKnownProjectId); }
    } else if (op === 'overlay') {
      const active = 'active' in request && request.active === true;
      manager.setManagerOverlayActive(active);
      if (active && manager.window.isFocused() && manager.sidebarView && !manager.sidebarView.webContents.isDestroyed()) {
        manager.sidebarView.webContents.focus();
      }
      return { projects: {} };
    } else if (op === 'rect') {
      // Synchronous and cheap (fires while the window is dragged): it only moves a slot that is
      // already docked and still wanted, and never creates a window.
      const docked = projectId && dockIntent.isWanted(projectId) ? liveShellFor(ownerKey({ kind: 'project', projectId })) : undefined;
      if (docked?.docked && rect) docked.dockInto(manager, rect);
      return { projects: {} };
    } else if (op === 'dock') {
      if (!projectId || !isKnownProjectId(projectId) || !rect) return projectWebState();
      const owner = { kind: 'project', projectId } as const;
      assertApplicationAdmitsWork(closeReservations, 'Dock project web hub');
      // Recorded before the window is created: any agent action racing the creation must already see this project as docked, not surface its own window.
      if (dockStore().set(projectId, true)) recordLifecycleEvent('project-web.docked', { projectId });
      await dockWithIntent(dockIntent, projectId, () => ensureProjectWindow(owner, 'user-dock'), ({ shell }) => {
        if (manager.window.isDestroyed()) return;
        // One Web Hub is shown at a time: the previous one goes back to its own (hidden) window.
        for (const other of liveProjectShells()) if (other !== shell && other.docked) other.undock();
        if (!shell.docked && shell.window.isVisible()) shell.window.hide();
        if (!shell.dockInto(manager, rect)) return;
        syncManagerWindowTitle(manager);
        manager.setManagerOverlayActive(false);
        if (pendingWebSelect === projectId) pendingWebSelect = undefined;
        updateOpenWindowLedger('open', (filePath) => markWindowOpen(filePath, ownerKey(owner)));
        // The person just chose this tab: keys go to its page, not to the terminal that had focus.
        if (manager.window.isFocused()) tabAuthorities.hostForShell(shell)?.getTabWebContents()?.focus();
      });
    } else if ((op === 'hide' || op === 'detach') && projectId) {
      dockIntent.clear(projectId);
      if (pendingWebSelect === projectId) pendingWebSelect = undefined;
      manager.setManagerOverlayActive(false);
      const shell = liveShellFor(ownerKey({ kind: 'project', projectId }));
      const wasDocked = Boolean(shell?.docked);
      shell?.undock();
      syncManagerWindowTitle(manager);
      // The page owned native focus: hand it back so typing reaches the terminal again.
      if (wasDocked && manager.window.isFocused() && !manager.sidebarView.webContents.isDestroyed()) manager.sidebarView.webContents.focus();
      if (op === 'detach') {
        dockStore().set(projectId, false);
        recordLifecycleEvent('project-web.detached', { projectId });
        // A project with no window yet opens one: its Web tabs live there, and a detach that
        // only moved nothing would leave the pages nowhere on screen.
        if (!shell && isKnownProjectId(projectId)) {
          const opened = await ensureProjectWindow({ kind: 'project', projectId }, 'user');
          focusShellWindow(opened.shell);
        } else if (shell) {
          focusShellWindow(shell);
        }
      }
    }
  } catch (err) {
    recordLifecycleEvent('project-web.failed', { op: String(op), detail: redactCredentials(String(err)) });
  }
  return projectWebState();
}

/** The user-visible inventory every window can search. Listing has no side effects at all. */
function searchProjectTabs(payload: unknown): ProjectTabSearchResult {
  const query = payload && typeof payload === 'object' && 'query' in payload && typeof payload.query === 'string'
    ? payload.query
    : '';
  return { status: 'OK', rows: collectTabSearchInventory(tabAuthorities.hosts(), query).map(toProjectSearchRow) };
}

/**
 * Present one exact tab, wherever it lives. The owner the user selected is re-derived
 * from Main's own inventory in the same tick as the lookup and revalidated by the
 * activation below: validation, selection and presentation happen with no await between
 * them, so a result that went stale cannot be retargeted to another tab and is reported
 * unavailable instead. Nothing here changes an attachment: a user's visual activation
 * never rotates agent authority.
 */
function activateProjectTab(payload: unknown): ProjectTabActivationResult {
  const tabId = payload && typeof payload === 'object' && 'tabId' in payload && typeof payload.tabId === 'string'
    ? payload.tabId
    : '';
  const hosts = tabAuthorities.hosts();
  const expectedOwnerKey = collectTabSearchInventory(hosts, '').find((row) => row.tabId === tabId)?.ownerKey ?? '';
  const activation = activateTabSearchResult(hosts, { tabId, expectedOwnerKey });
  if (!activation.ok) {
    return {
      status: 'UNAVAILABLE',
      tabId,
      reasonCode: activationFailureCode(activation.reason, tabId),
      reason: activation.reason,
    };
  }
  const activationHost = tabAuthorities.hostForTab(tabId);
  const activationShell = activationHost
    ? liveProjectShells().find((shell) => tabAuthorities.hostForShell(shell) === activationHost)
    : undefined;
  if (activationShell && !activationShell.window.isDestroyed()) {
    if (isDockPreferred(activationShell)) {
      void revealDockedProject(activationShell, true);
    } else {
      if (activationShell.window.isMinimized()) activationShell.window.restore();
      activationShell.window.show();
      activationShell.window.focus();
    }
  }
  recordLifecycleEvent('tab-search.activated', { tabId, ownerKey: activation.ownerKey });
  return { status: 'ACTIVATED', tabId };
}

// --- Desktop Notifications (#5) ---------------------------------------------------------------
let notificationBridge: NotificationEventBridge | null = null;

function isNotificationTargetFocused(target?: DesktopNotificationTarget): boolean {
  const focusedWin = BrowserWindow.getFocusedWindow();
  if (!focusedWin || focusedWin.isDestroyed() || focusedWin.isMinimized() || !focusedWin.isVisible()) {
    return false;
  }
  const focusedShell = shellForBrowserWindow(focusedWin);
  if (!focusedShell) return false;
  const focusedHost = tabAuthorities.hostForShell(focusedShell);
  if (!target) return true;

  if (target.kind === 'tab' && target.tabId) {
    return Boolean(focusedHost && focusedHost.hasTab(target.tabId) && focusedHost.getActiveTabId() === target.tabId);
  }
  if (target.kind === 'project' && target.projectId) {
    return focusedShell.owner.kind === 'project' && focusedShell.owner.projectId === target.projectId;
  }
  if (target.kind === 'terminal' && target.terminalSessionId) {
    const activeId = focusedHost?.windowActiveSessionId() || TerminalManager.getInstance().getActiveSessionId();
    if (activeId === target.terminalSessionId) return true;
    const session = TerminalManager.getInstance().getSession(target.terminalSessionId);
    if (session?.splitOf && activeId === session.splitOf) return true;
    return false;
  }
  // Automations panel is normally behind a tab in Terminal Manager: do not suppress unless explicitly visible.
  return false;
}

function sendNotificationFocusToShell(shell: ProjectWindowShell, target: DesktopNotificationTarget): void {
  const contents = shell.sidebarView?.webContents;
  if (contents && !contents.isDestroyed()) {
    safeSendWebContents(contents, NOTIFICATION_CHANNELS.FOCUS_TARGET, target);
  }
}

function focusNotificationTarget(target?: DesktopNotificationTarget): void {
  if (!target) {
    const fallback = managerShell() ?? liveProjectShells()[0];
    if (fallback && !fallback.window.isDestroyed()) focusShellWindow(fallback);
    return;
  }
  if (target.kind === 'tab' && target.tabId) {
    activateProjectTab({ tabId: target.tabId });
    return;
  }
  if (target.kind === 'project' && target.projectId) {
    const shell = liveShellFor(ownerKey({ kind: 'project', projectId: target.projectId }));
    if (shell && !shell.window.isDestroyed()) {
      focusShellWindow(shell);
      return;
    }
  }
  if (target.kind === 'automations') {
    const manager = managerShell();
    if (manager && !manager.window.isDestroyed()) {
      focusShellWindow(manager);
      sendNotificationFocusToShell(manager, target);
    } else {
      void openSharedTerminalManagerWindow('user').then(() => {
        const opened = managerShell();
        if (opened && !opened.window.isDestroyed()) sendNotificationFocusToShell(opened, target);
      });
    }
    return;
  }
  if (target.kind === 'terminal' && target.terminalSessionId) {
    const tm = TerminalManager.getInstance();
    const routed = routeTerminalNotificationClick(
      {
        focusProject: (projectId) => {
          const shell = liveShellFor(ownerKey({ kind: 'project', projectId }));
          if (!shell || shell.window.isDestroyed() || isDockPreferred(shell)) return false;
          focusShellWindow(shell);
          return true;
        },
        focusManager: () => {
          const manager = managerShell();
          if (!manager || manager.window.isDestroyed()) return false;
          focusShellWindow(manager);
          return true;
        },
        activateTerminal: (id) => {
          try { tm.switchSession(id); } catch {}
        },
        notifyRenderer: (t) => {
          const projectShell = t.projectId ? liveShellFor(ownerKey({ kind: 'project', projectId: t.projectId })) : undefined;
          const shell = projectShell && !projectShell.window.isDestroyed() && !isDockPreferred(projectShell) ? projectShell : managerShell();
          if (shell && !shell.window.isDestroyed()) sendNotificationFocusToShell(shell, t);
        },
      },
      { ...target, terminalSessionId: target.terminalSessionId },
    );
    recordLifecycleEvent('notification.click', {
      kind: target.kind,
      projectId: target.projectId,
      terminalSessionId: target.terminalSessionId,
      routed,
    });
    if (!routed) {
      void openSharedTerminalManagerWindow('user').then(() => {
        const opened = managerShell();
        if (opened && !opened.window.isDestroyed()) {
          try { tm.switchSession(target.terminalSessionId!); } catch {}
          sendNotificationFocusToShell(opened, target);
        }
      });
    }
  }
}

function initDesktopNotifications(): void {
  const notifier = getDesktopNotifier({
    isTargetFocused: isNotificationTargetFocused,
    onNotificationClick: (target) => focusNotificationTarget(target),
  });
  notifier.setFocusResolver(isNotificationTargetFocused);
  notifier.setClickHandler((target) => focusNotificationTarget(target));

  const tm = TerminalManager.getInstance();
  notificationBridge = new NotificationEventBridge({
    notifier,
    resolveSessionMeta: (terminalSessionId) =>
      resolveNotificationSessionMeta(
        {
          sessionName: (id) => tm.getSession(id)?.name,
          projectIdForSession: (id) => {
            const shell = managerShell() ?? liveProjectShells()[0];
            const host = shell ? tabAuthorities.hostForShell(shell) : undefined;
            if (host) return host.projectIdForSession(id);
            const parsed = parseOwnerKey(tm.sessionOwnerKey(id) ?? '');
            return parsed.kind === 'project' ? parsed.projectId : undefined;
          },
          projectName: (projectId) => projectRegistry.getProject(projectId)?.name,
        },
        terminalSessionId,
      ),
    resolveAutomationName: (automationId) => {
      try {
        return getAutomationStore().get(automationId)?.name;
      } catch {
        return undefined;
      }
    },
  });

  if (latestRunStates.length > 0) {
    notificationBridge.handleRunCards(latestRunStates);
  }
}

function stopDesktopNotifications(): void {
  notificationBridge = null;
  disposeDesktopNotifier();
}

function asPlainRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

async function deliverAutomationTerminalPrompt(
  req: DeliverTerminalPromptRequest,
): Promise<DeliverTerminalPromptResult> {
  const prompt = typeof req?.prompt === 'string' ? req.prompt.trim() : '';
  if (!prompt) {
    return { delivered: false, detail: 'Prompt is empty' };
  }

  let tm: TerminalManager;
  try {
    tm = TerminalManager.getInstance();
  } catch (err) {
    return { delivered: false, detail: err instanceof Error ? err.message : String(err) };
  }

  const allSessions = (tm.listSessions(false) as SessionSummary[]).filter(
    (s) => s && s.state !== 'closed' && s.state !== 'exited',
  );
  if (allSessions.length === 0) {
    return { delivered: false, detail: 'No live or sleeping terminal sessions available' };
  }

  const rankSession = (s: SessionSummary): number =>
    (s.active ? 4 : 0) + (s.state === 'running' ? 2 : s.state === 'sleeping' ? 1 : 0);

  const pickBest = (candidates: SessionSummary[]): SessionSummary | undefined => {
    if (candidates.length === 0) return undefined;
    return [...candidates].sort((a, b) => rankSession(b) - rankSession(a))[0];
  };

  const sessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : '';
  const projectId = typeof req.projectId === 'string' ? req.projectId.trim() : '';
  const labelMatch = typeof req.labelMatch === 'string' ? req.labelMatch.trim().toLowerCase() : '';

  let target: SessionSummary | undefined;
  if (sessionId) {
    target = allSessions.find((s) => s.id === sessionId);
  }
  if (!target && projectId) {
    const capsuleList = capsuleManager?.list() ?? [];
    const projectOwnerKey = `project:${projectId}`;
    const byProject = allSessions.filter((s) => {
      if (s.ownerKey === projectOwnerKey) return true;
      if (s.capsuleId) {
        const cap = capsuleList.find((c) => c.id === s.capsuleId);
        if (cap?.projectId === projectId) return true;
      }
      return false;
    });
    target = pickBest(byProject);
  }
  if (!target && labelMatch) {
    const byLabel = allSessions.filter((s) => {
      const haystack = `${s.name || ''}\n${s.category || ''}\n${s.cwd || ''}`.toLowerCase();
      return haystack.includes(labelMatch);
    });
    target = pickBest(byLabel);
  }

  if (!target) {
    return {
      delivered: false,
      detail: `No matching terminal session found (sessionId=${sessionId || '-'}, projectId=${projectId || '-'}, labelMatch=${labelMatch || '-'})`,
    };
  }

  if (target.state === 'sleeping') {
    const woken = tm.wakeSession(target.id);
    if (!woken) {
      return { delivered: false, sessionId: target.id, detail: `Failed to wake sleeping session ${target.id}` };
    }
  }

  const payloadText = `${prompt.replace(/\r?\n$/, '')}\r`;
  const written = tm.writeTo(target.id, payloadText);
  return {
    delivered: written,
    sessionId: target.id,
    detail: written ? `Delivered prompt to ${target.id}` : `Terminal PTY write refused for ${target.id}`,
  };
}

async function handleScanAndRegisterFolderGroup(
  rawPayload: unknown,
  parentWin: BrowserWindow | null,
): Promise<{
  ok: boolean;
  rootDir?: string;
  group?: FolderGroup;
  candidates?: ScannedProjectCandidate[];
  registeredCount?: number;
  skippedCount?: number;
  canceled?: boolean;
  error?: string;
}> {
  try {
    const payload = asPlainRecord(rawPayload);
    let rootDir = typeof payload.rootDir === 'string' ? payload.rootDir.trim() : '';
    if (!rootDir) {
      const dialogOpts: OpenDialogOptions = {
        properties: ['openDirectory'],
        title: 'Chọn thư mục gốc để quét dự án',
      };
      const picked = parentWin
        ? await dialog.showOpenDialog(parentWin, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
      if (picked.canceled || picked.filePaths.length === 0) {
        return { ok: true, canceled: true };
      }
      rootDir = picked.filePaths[0] ?? '';
    }

    const maxDepth = typeof payload.maxDepth === 'number' && Number.isFinite(payload.maxDepth)
      ? payload.maxDepth
      : undefined;
    const dryRun = payload.dryRun === true;

    const existingCapsules = capsuleManager?.list() ?? [];
    const existingPaths: string[] = [];
    const existingNames: string[] = [];
    for (const c of existingCapsules) {
      if (c.workspacePath) existingPaths.push(c.workspacePath);
      if (c.name) existingNames.push(c.name);
    }
    for (const ws of projectRegistry.listAllWorkspaces()) {
      if (ws.rootPath) existingPaths.push(ws.rootPath);
    }

    const scan = scanDirectoryForProjects(rootDir, {
      maxDepth,
      existingPaths,
      existingNames,
    });

    if (dryRun) {
      const skippedCount = scan.projects.filter((c) => c.alreadyRegistered).length;
      return {
        ok: true,
        rootDir: scan.rootDir,
        candidates: scan.projects,
        registeredCount: 0,
        skippedCount,
      };
    }

    if (!capsuleManager) {
      return { ok: false, error: 'Capsule store is not initialized yet' };
    }

    const store = getFolderGroupStore();
    const requestedGroupId = typeof payload.groupId === 'string' ? payload.groupId.trim() : '';
    const requestedGroupName = typeof payload.groupName === 'string' ? payload.groupName.trim() : '';

    let targetGroup: FolderGroup | undefined;
    if (requestedGroupId) {
      targetGroup = store.getGroup(requestedGroupId);
      if (!targetGroup) {
        return { ok: false, error: `Folder group not found: ${requestedGroupId}` };
      }
    } else {
      const groupTitle = requestedGroupName || path.basename(scan.rootDir) || 'Scanned Projects';
      const existingByName = store
        .listGroups()
        .find((g) => g.name.toLowerCase() === groupTitle.toLowerCase());
      targetGroup = existingByName ?? store.createGroup({ name: groupTitle });
    }

    const createdCapsuleIds: string[] = [];
    const matchedCapsuleIds: string[] = [];
    let registeredCount = 0;
    let skippedCount = 0;

    for (const candidate of scan.projects) {
      if (candidate.alreadyRegistered) {
        skippedCount += 1;
        const found = capsuleManager
          .list()
          .find((c) => canonicalFolderKey(c.workspacePath) === candidate.canonicalKey);
        if (found) matchedCapsuleIds.push(found.id);
        continue;
      }
      const created = capsuleManager.create(candidate.name, candidate.path);
      createdCapsuleIds.push(created.id);
      registeredCount += 1;
    }

    if (registeredCount > 0) {
      synchronizeCapsulesWithRegistry(capsuleManager, projectRegistry, StorageLocations.getControlPlaneDir());
    }

    const memberIds: string[] = [];
    for (const cid of [...createdCapsuleIds, ...matchedCapsuleIds]) {
      const latest = capsuleManager.get(cid);
      if (!latest) continue;
      memberIds.push(latest.projectId || latest.id);
    }

    const updatedGroup =
      memberIds.length > 0
        ? store.assignProjectsToGroup(targetGroup.id, memberIds)
        : targetGroup;

    if (registeredCount > 0) {
      broadcastProjectInventoryChanged();
    }

    return {
      ok: true,
      rootDir: scan.rootDir,
      group: updatedGroup,
      candidates: scan.projects,
      registeredCount,
      skippedCount,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function handleRelocateCapsule(
  rawPayload: unknown,
  parentWin: BrowserWindow | null,
): Promise<{ ok: boolean; capsule?: WorkspaceCapsule; canceled?: boolean; error?: string }> {
  try {
    if (!capsuleManager) return { ok: false, error: 'Capsule store is not initialized yet' };
    const payload = asPlainRecord(rawPayload);
    const capsuleId = typeof payload.capsuleId === 'string' ? payload.capsuleId.trim() : '';
    if (!capsuleId) return { ok: false, error: 'capsuleId is required' };

    let newPath = typeof payload.newPath === 'string' ? payload.newPath.trim() : '';
    if (!newPath) {
      const dialogOpts: OpenDialogOptions = {
        properties: ['openDirectory'],
        title: 'Chọn thư mục mới cho dự án',
      };
      const picked = parentWin
        ? await dialog.showOpenDialog(parentWin, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
      if (picked.canceled || picked.filePaths.length === 0) {
        return { ok: true, canceled: true };
      }
      newPath = picked.filePaths[0] ?? '';
    }

    const updated = capsuleManager.relocateCapsule(capsuleId, newPath);
    broadcastProjectInventoryChanged();
    return { ok: true, capsule: updated };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The cross-window chrome entrypoints: they resolve their target per message — the
 * sender is authorized as a live chrome surface, then the window directory is asked
 * for the inventory, the exact tab, or the project window — which is what makes a
 * second project window legal. They ride the same declarative table as every other
 * chrome channel rather than a second registration path of their own.
 *
 * Exported for the live probe (`scripts/probe-project-windows.cjs`), which drives these
 * routes through the router's own dispatch seam: that seam shares the authorization path
 * of the registered handlers, so the probe cannot bypass the sender or surface gate.
 */
export const PROJECT_WINDOW_ROUTES: readonly IpcRoute[] = [
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_OPEN,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, event, args) => openProjectWindow(args[0], senderWindowFor(event)),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_LIST,
    surface: PROJECT_PICKER_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, event) => projectOpenListFor(event?.sender),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_OPEN_PICKER_ANSWER,
    surface: PROJECT_PICKER_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, event, args) => acceptProjectPickerAnswer(event?.sender, args[0]),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.FORCE_CLOSE_WINDOW,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, event) => forceCloseWindowForSender(event),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_RENAME,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => renameProjectEntry(args[0]),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_REMOVE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => removeProjectEntry(args[0]),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_SET_APPEARANCE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => setProjectAppearanceEntry(args[0]),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_REMOVE_ANSWER,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => answerProjectRemove(args[0]),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.TABS_SEARCH,
    surface: PROJECT_WINDOW_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => searchProjectTabs(args[0]),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.TABS_SEARCH_ACTIVATE,
    surface: PROJECT_WINDOW_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => activateProjectTab(args[0]),
  },
  {
    channel: PROJECT_WINDOW_CHANNELS.PROJECT_WEB,
    surface: ['sidebar'],
    kind: 'handle',
    run: (_target, event, args) => handleProjectWeb(event, args[0]),
  },
  // Custom Folder Groups & Bulk Register
  {
    channel: FOLDER_GROUP_CHANNELS.LIST,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: () => {
      try {
        return { ok: true, groups: getFolderGroupStore().listGroups() };
      } catch {
        return { ok: false, groups: [] };
      }
    },
  },
  {
    channel: FOLDER_GROUP_CHANNELS.CREATE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const name = typeof input.name === 'string' ? input.name : '';
        const color = typeof input.color === 'string' ? input.color : undefined;
        const group = getFolderGroupStore().createGroup({ name, color });
        return { ok: true, group };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: FOLDER_GROUP_CHANNELS.RENAME,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const groupId = typeof input.groupId === 'string' ? input.groupId : '';
        const name = typeof input.name === 'string' ? input.name : '';
        const group = getFolderGroupStore().renameGroup(groupId, name);
        return { ok: true, group };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: FOLDER_GROUP_CHANNELS.DELETE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const groupId = typeof input.groupId === 'string' ? input.groupId : '';
        const deleted = getFolderGroupStore().deleteGroup(groupId);
        return { ok: true, deleted };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: FOLDER_GROUP_CHANNELS.SET_COLLAPSED,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const groupId = typeof input.groupId === 'string' ? input.groupId : '';
        const collapsed = Boolean(input.collapsed);
        const group = getFolderGroupStore().setGroupCollapsed(groupId, collapsed);
        return { ok: true, group };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: FOLDER_GROUP_CHANNELS.ASSIGN_PROJECT,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const groupId = typeof input.groupId === 'string' && input.groupId.trim() ? input.groupId.trim() : null;
        const memberId = typeof input.memberId === 'string' ? input.memberId : '';
        const store = getFolderGroupStore();
        if (groupId === null) {
          store.removeProjectFromGroup(memberId);
        } else {
          store.assignProjectToGroup(groupId, memberId);
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: FOLDER_GROUP_CHANNELS.SCAN_AND_REGISTER,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, event, args) => handleScanAndRegisterFolderGroup(args[0], senderWindowFor(event)),
  },
  // Safe Capsule CRUD
  {
    channel: CAPSULE_CRUD_CHANNELS.RENAME,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => {
      try {
        if (!capsuleManager) return { ok: false, error: 'Capsule store is not initialized yet' };
        const input = asPlainRecord(args[0]);
        const capsuleId = typeof input.capsuleId === 'string' ? input.capsuleId.trim() : '';
        const name = typeof input.name === 'string' ? input.name : '';
        const updated = capsuleManager.renameCapsule(capsuleId, name);
        if (updated.projectId) {
          const shell = liveShellFor(`project:${updated.projectId}`);
          if (shell) {
            shell.retitle(updated.name);
            if (shell.docked) syncManagerWindowTitle();
            tabAuthorities.hostForShell(shell)?.broadcastState();
          }
        }
        broadcastProjectInventoryChanged();
        return { ok: true, capsule: updated };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: CAPSULE_CRUD_CHANNELS.RELOCATE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, event, args) => handleRelocateCapsule(args[0], senderWindowFor(event)),
  },
  {
    channel: CAPSULE_CRUD_CHANNELS.REMOVE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => {
      try {
        if (!capsuleManager) return { ok: false, error: 'Capsule store is not initialized yet' };
        const input = asPlainRecord(args[0]);
        const capsuleId = typeof input.capsuleId === 'string' ? input.capsuleId.trim() : '';
        const result = capsuleManager.removeCapsule(capsuleId);
        try {
          const store = getFolderGroupStore();
          store.removeProjectFromGroup(capsuleId);
          if (result.closedProjectId) {
            store.removeProjectFromGroup(result.closedProjectId);
          }
        } catch {
          // Best-effort group membership cleanup.
        }
        broadcastProjectInventoryChanged();
        return {
          ok: true,
          removed: true,
          nextActiveCapsuleId: result.nextActiveCapsuleId || null,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  // Git Worktrees Manager (pure async git worktree operations)
  {
    channel: GIT_WORKTREE_CHANNELS.LIST_WORKTREES,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: async (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const repoPath = typeof input.repoPath === 'string' ? input.repoPath : '';
        const worktrees = await listGitWorktrees(repoPath);
        return { ok: true, worktrees };
      } catch (err) {
        return { ok: false, worktrees: [], error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: GIT_WORKTREE_CHANNELS.CREATE_WORKTREE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: async (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const repoPath = typeof input.repoPath === 'string' ? input.repoPath : '';
        const branchName = typeof input.branchName === 'string' ? input.branchName : '';
        const targetDir = typeof input.targetDir === 'string' ? input.targetDir : undefined;
        const result = await createGitWorktree(repoPath, branchName, targetDir);
        if (!result.ok) {
          return { ok: false, error: result.error || 'Failed to create git worktree' };
        }
        return { ok: true, worktree: result };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  {
    channel: GIT_WORKTREE_CHANNELS.REMOVE_WORKTREE,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: async (_target, _event, args) => {
      try {
        const input = asPlainRecord(args[0]);
        const repoPath = typeof input.repoPath === 'string' ? input.repoPath : '';
        const worktreePath = typeof input.worktreePath === 'string' ? input.worktreePath : '';
        const force = input.force === true;
        const result = await removeGitWorktree(repoPath, worktreePath, { force });
        return {
          ok: result.ok,
          removed: result.ok,
          ...(result.code ? { code: result.code } : {}),
          ...(result.error ? { error: result.error } : {}),
        };
      } catch (err) {
        return { ok: false, removed: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  },
  // Leader Needs-You 1-Click Approval Cards
  {
    channel: LEADER_NEEDS_YOU_CHANNELS.LIST,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => args[0] === 'count' ? countLeaderNeedsYou() : listLeaderNeedsYou(),
  },
  {
    channel: LEADER_NEEDS_YOU_CHANNELS.ANSWER,
    surface: PROJECT_OPEN_ROUTE_SURFACES,
    kind: 'handle',
    run: (_target, _event, args) => answerLeaderNeedsYou(args[0] as LeaderNeedsYouAnswerRequest),
  },
];

/**
 * Register the chrome table once for the whole process: the host's channels and these
 * cross-window entrypoints, installed together. The host's own install is then the
 * documented no-op (see ipc-router), which is what makes the second project window
 * legal. A table that did not land would leave the entrypoints answering nothing, so
 * the ledger is checked here rather than assumed.
 */
let appConnectors: AppConnectors | undefined;
function connectorManager(): AppConnectors {
  const configDir = StorageLocations.getConfigDir();
  return appConnectors ??= new AppConnectors(configDir, electronConnectors(projectNameForHub, { configDir }));
}

/**
 * The Web Hub channel is not a chrome route: its window is not a project shell, so the chrome
 * sender resolver would refuse it. It is admitted here by webContents identity — the hub page
 * itself, or a sidebar of a live shell — and nowhere else.
 */
let webHubIpcReady = false;

function installWebHubIpc(): void {
  if (webHubIpcReady) return;
  webHubIpcReady = true;
  ipcMain.handle(PROJECT_WINDOW_CHANNELS.CONNECTORS, (event, request: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame || tabAuthorities.resolveSender(event.sender.id)?.surface !== 'sidebar') {
      throw new Error('Connector settings require the Terminal Manager');
    }
    return connectorManager().admin(request);
  });
  ipcMain.handle(PROJECT_WINDOW_CHANNELS.WEBHUB, (event, request: unknown) => {
    const senderId = event.sender.id;
    const hub = ensureWebHubWindow();
    const fromHub = hub.webContentsId === senderId;
    const fromSidebar = !fromHub && tabAuthorities.resolveSender(senderId)?.surface === 'sidebar';
    if (!fromHub && !fromSidebar) {
      throw new Error(`Refused ${PROJECT_WINDOW_CHANNELS.WEBHUB}: sender ${senderId} is not the Web Hub or a sidebar`);
    }
    return hub.handle(request as Parameters<WebHubWindow['handle']>[0]);
  });
}

function installProjectWindowChromeRoutes(): void {
  installChromeIpcOnce([...NativeTabHost.CHROME_ROUTES, ...PROJECT_WINDOW_ROUTES]);
  const registered = listRegisteredChromeChannels();
  const missing = PROJECT_WINDOW_ROUTES.map((route) => route.channel).filter((channel) => !registered.includes(channel));
  if (missing.length > 0) {
    throw new Error(`Project-window chrome channels were not registered: ${missing.join(', ')}`);
  }
}

let powerResurfaceRegistered = false;

async function createWindow(): Promise<void> {
  windowStateManager = new WindowStateManager(StorageLocations.getConfigDir(), 1360, 880);

  // The control plane's default lease identity. It keys the control plane before any window is
  // admitted and is resolved (and validated) once. `ANTIFAN_PROJECT_ID`, when it names a project
  // Main knows, is also that project's window to open first at startup; it never selects a window
  // other than that project's own, and an unknown id changes the lease only.
  const projectId = validateControlPlaneId(process.env.ANTIFAN_PROJECT_ID || CONTROL_PLANE_DEFAULT_PROJECT_ID, 'project');

  projectWindows = new ProjectWindowManager({
    // Labels come from Main's validated records, never from a renderer or a page:
    // the shell's title is the project identity, and the path label is what
    // disambiguates two projects that share a name. Placement is resolved for THIS
    // owner, so each window opens where its own project was last left.
    createShell: (shellOwner) => {
      // The manager defers this callback to a microtask, so the admission the request was
      // checked against can already be reserved by a quit that committed in between. This is
      // the point of creation and nothing below awaits, so the refusal is read here rather
      // than only where the request arrived.
      assertApplicationAdmitsWork(closeReservations, 'Create project window');
      const record = resolveWindowRecord(shellOwner);
      const placement = windowStateManager?.getValidBounds(ownerKey(shellOwner));
      return new ProjectWindowShell(
        {
          owner: shellOwner,
          title: record.title,
          pathLabel: record.pathLabel,
          icon: appIconPath(),
          bounds: {
            x: placement?.x,
            y: placement?.y,
            width: placement?.width ?? 1360,
            height: placement?.height ?? 880,
          },
          minWidth: 700,
          minHeight: 500,
          backgroundColor: '#080c14',
          // First paint stays the presenter's job (see `presentShellOnFirstPaint`): showing
          // at construction would skip the ready-to-show path and its benchmark marker.
          show: false,
        },
        { isOpen: false, width: 380 },
      );
    },
    presentShell: (shell) => {
      if (shell.window.isDestroyed()) return;
      // A project whose Web tab lives in the manager is presented there; its own window stays hidden.
      if (isDockPreferred(shell)) { void revealDockedProject(shell, true); return; }
      // Position is per owner: presenting a project restores THAT project's saved
      // maximized/positioned state, never the state of the window created first.
      const placement = windowStateManager?.getValidBounds(ownerKey(shell.owner));
      if (placement?.isMaximized) shell.window.maximize();
      else if (typeof placement?.x !== 'number' || typeof placement?.y !== 'number') shell.window.center();
      shell.window.show();
      shell.window.focus();
    },
    // The `restore` join path: same per-owner placement, `showInactive` — a shell
    // the boot leg surfaces must never take focus from the window the user is in.
    presentShellInactive: (shell) => presentShellUnfocused(shell),
    // A partial close — some of a window's tabs, not the window — leaves the surviving
    // pages in a layout still sized for the tabs that went away. The host owns its tab
    // layout, so the restore is delegated to it; a host that refuses is recorded rather
    // than silently leaving the strip mis-laid out.
    restoreShellLayout: (shell, survivingTabIds) => {
      const host = tabAuthorities.hostForShell(shell);
      if (!host) return;
      if (!host.restoreSurvivingLayout(survivingTabIds)) {
        recordLifecycleEvent('window-layout.restore-failed', { owner: ownerKey(shell.owner), surviving: survivingTabIds.length });
      }
    },
    // Unregister before the shell's own teardown: a removed window must never be
    // resolvable from a stale mapping, and its host must stop touching views that are
    // about to be destroyed. Host disposal is also what persists this owner's tabs.
    onShellDisposed: (shell) => {
      const host = tabAuthorities.hostForShell(shell);
      tabAuthorities.unregister(shell);
      try {
        host?.dispose();
      } catch (err) {
        console.error('[antifan] Failed to dispose a closed window host:', err);
      }
    },
  });

  // Chrome IPC is registered once for the whole process (see ipc-router): this
  // resolver is how a message finds its window, and it is recomputed per message
  // so a destroyed renderer can never be served from a stale mapping. It must be in
  // place before the install below, which is the one install the process performs.
  setChromeSenderResolver((webContents) => tabAuthorities.resolveSender(webContents.id));
  // The chrome table is installed here, before any host exists, because the install is
  // once per process and it carries both halves: the host's per-window channels and the
  // cross-window entrypoints this file owns. A host constructed first would install the
  // half that does not include the project-opening and search channels.
  installProjectWindowChromeRoutes();
  installWebHubIpc();
  // Passkey requests from tab pages: the owner may answer them with an AntiFan passkey.
  installPasskeySupport({
    tabWindowFor: (sender) => {
      for (const host of tabAuthorities.hosts()) {
        const found = host.findTabByWebContents(sender);
        if (found) return tabAuthorities.shellForTab(found.tabId)?.window ?? null;
      }
      return null;
    },
  });

  // Bring up or re-attach to the detached terminal host daemon so GUI restarts
  // never kill live agent sessions or shell processes.
  if (process.env.ANTIFAN_USE_TERMINAL_DAEMON !== '0') {
    try {
      const spawnResult = await ensureDaemon();
      if (spawnResult.failures?.length) {
        // A host that came up via `detached` on Windows is the GUI's descendant: a tree kill of the
        // GUI takes every live terminal with it. Say so, with the reason the escape failed.
        recordLifecycleEvent('terminal-daemon.fallback', { mode: spawnResult.mode, failures: spawnResult.failures.join(' | ') });
        console.warn(`[index] Terminal Host Daemon spawn fell back (mode=${spawnResult.mode}): ${spawnResult.failures.join(' | ')}`);
      }
      if (spawnResult.handle) {
        const proxy = new DaemonTerminalProxy({
          port: spawnResult.handle.port,
          token: spawnResult.handle.token,
        }, {
          // Re-attach if the recorded process is still alive; only a dead recorded PID
          // authorizes ensureDaemon to spawn a replacement from the reconnect path.
          respawn: () => ensureDaemon({ onlyIfDead: true }),
        });
        await proxy.connect();
        TerminalManager.setInstance(proxy as unknown as TerminalManager);
        void applyTerminalHostPriority(proxy, spawnResult.handle.pid);
        console.log(`[index] Terminal Host Daemon connected (mode=${spawnResult.mode}, pid=${spawnResult.handle.pid}, port=${spawnResult.handle.port})`);
      } else {
        recordLifecycleEvent('terminal-daemon.fallback', { reason: spawnResult.reason || 'unknown' });
        console.warn(`[index] Terminal Host Daemon unavailable (${spawnResult.reason || 'unknown'}); falling back to in-process TerminalManager`);
      }
    } catch (err) {
      recordLifecycleFailure('terminal-daemon.init-failed', err);
    } finally {
      terminalDaemonInitialized = true;
    }
  } else {
    terminalDaemonInitialized = true;
  }

  // Canonical single TerminalManager / DaemonTerminalProxy instance shared across
  // UI IPC, Bridge, NativeTabHost, control-plane capabilities, and theme transactions.
  const terminalManager = TerminalManager.getInstance();
  // Only the keys that name no window at all are retired here: the registry is still empty at this
  // point (capsules sync into it further down), so "not registered" says nothing about a project
  // yet. Unknown project ids are retired after that sync, when the registry can answer.
  await releaseRetiredHubTerminals(terminalManager, () => true);
  const adoptTerminalProject = createTerminalAdopter(terminalManager);
  // Eager attribution for a Leader's freshly placed worker (terminal.create): run the same adoption
  // decision the lazy bridge adopter uses, so the worker is filed under a project immediately and a
  // later dispatch is not refused for an unassigned owner. A NEW project minted here is recorded so
  // close-worker can remove exactly it; an adopted ancestor project is never marked removable.
  registerLeaderPlacementAdoptPort({
    adoptTerminal: async ({ sessionId }) => {
      const outcome = await adoptTerminalProject(sessionId);
      if (!outcome) return {};
      if (outcome.source === 'create') scheduleProjectInventoryBroadcast();
      return {
        ownerKey: `project:${outcome.projectId}`,
        capsuleId: terminalManager.sessionCapsuleId(sessionId),
        ...(outcome.source === 'create' ? { mintedProjectId: outcome.projectId } : {}),
      };
    },
  });

  // One `data` listener for the whole process: the router owns the
  // sessionId→host map and hands each chunk to the windows that present it,
  // replacing the per-host listener+filter fan-out.
  TerminalOutputRouter.getInstance().attach(terminalManager as unknown as EventEmitter);
  terminalManager.on('session-closed', onTerminalSessionClosed);

  const workspaceId = validateControlPlaneId(process.env.ANTIFAN_WORKSPACE_ID || CONTROL_PLANE_DEFAULT_WORKSPACE_ID, 'workspace');
  /**
   * Measured affiliation of a tab: the capsule it was created under, read off the live host rather
   * than the capsule ledger (which holds entries no runtime path writes). Shared by the control
   * plane's terminal-origin gate and the browser port, so both refuse a foreign bound tab on the
   * same evidence instead of two copies that can drift apart.
   */
  // A bound id no live host owns measures undefined — never the ambient host's guess,
  // so a dead binding cannot inherit the first window's project.
  const measuredTabAffiliation = (tabId: string): { projectId?: string; workspaceId?: string; capsuleId?: string } | undefined =>
    tabAmbient.measuredTabAffiliation(tabId);

  // A Leader has full authority over the web tabs of the projects its workers live in, as it has over
  // their terminals: a worker-owned tab or any tab measuring into a worker's project is its to drive.
  const leaderTabAuthority = createLeaderTabAuthority({
    isLeader: (terminalId) => LeaderRegistry.getInstance().isLeader(terminalId),
    workersOf: (leaderId) => LeaderRegistry.getInstance().workersOf(leaderId),
    tabOwnerTerminals: (tabId) => tabAuthorities.hostForTab(tabId)?.getTerminalsOwningTab(tabId) ?? [],
    tabProjectId: (tabId) => measuredTabAffiliation(tabId)?.projectId,
    terminalProjectId: (terminalId) => {
      const ownerKey = terminalManager.sessionOwnerKey(terminalId);
      if (typeof ownerKey === 'string' && ownerKey.startsWith('project:')) return ownerKey.slice('project:'.length) || undefined;
      const capsuleId = terminalManager.sessionCapsuleId(terminalId);
      return capsuleId ? capsuleManager?.list().find((c) => c.id === capsuleId)?.projectId : undefined;
    },
  });

  controlPlane = new ControlPlaneRuntime({
    projectId,
    workspaceId,
    dataRoot: StorageLocations.getControlPlaneDir(),
    allowEval: ALLOW_EVAL,
    terminal: terminalManager,
    projects: projectRegistry,
    getAllWebContentsSummary: () => collectWebContentsSummaryByRole(),
    // Terminal scope for attachment-bound calls: an agent reaches only the split panes of the
    // terminal it runs in. The tab's own terminal (the host's per-tab record) names that terminal
    // and the control plane joins it with the attachment's origin terminal. Without this the control
    // plane had no terminal scope at all and every attachment shared one terminal namespace.
    terminalAuthority: {
      tabHomeTerminal: (tabId) => hostForTabOrDegrade(tabId, 'terminalAuthority.tabHomeTerminal')?.getTabHomeTerminalSession(tabId),
      tabAffiliation: (tabId) => {
        const host = hostForTabOrDegrade(tabId, 'terminalAuthority.tabAffiliation');
        if (!host || !host.hasTab(tabId)) {
          return { live: false };
        }
        return {
          live: true,
          capsuleId: host.getTabCapsuleId(tabId),
        };
      },
    },
    artifactStoreOptions: resolveArtifactStoreOptionsFromEnv(),
    getAutomationTabId: () => {
      for (const h of tabAuthorities.hosts()) {
        const id = h.getAutomationTabId();
        if (id) return id;
      }
      return null;
    },
    getDocumentGeneration: (tabId) => hostForTabOrDegrade(tabId, 'controlPlane.getDocumentGeneration')?.getDocumentGeneration(tabId) ?? 1,
    getOpenJsDialog: (tabId) => hostForTabOrDegrade(tabId, 'controlPlane.getOpenJsDialog')?.getOpenJsDialog(tabId),
    isTabAllowed: (primaryTabId, requestedTabId) =>
      (hostForTabOrDegrade(primaryTabId, 'controlPlane.isTabAllowed')?.isTabAllowedForPrimary(primaryTabId, requestedTabId) ?? false)
      || leaderTabAuthority.leaderDrivesViaPrimary(primaryTabId, requestedTabId),
    describeTabOwnership: (boundTabId, targetTabId) => hostForTabOrDegrade(boundTabId, 'controlPlane.describeTabOwnership')?.describeTabOwnership(boundTabId, targetTabId),
    listUsableTabs: (boundTabId) => listUsableTabsForSession(boundTabId, {
      sourceForTab: (id) => {
        const host = hostForTabOrDegrade(id, 'controlPlane.listUsableTabs');
        if (!host) return undefined;
        return {
          managedTabIds: (bound) => host.getManagedTabIdsForBoundTab(bound),
          isLive: (tabId) => host.hasTab(tabId),
          isAllowed: (bound, tabId) => host.isTabAllowedForPrimary(bound, tabId) || leaderTabAuthority.leaderDrivesViaPrimary(bound, tabId),
          urlOf: (tabId) => host.getTabUrl(tabId),
        };
      },
      failoverOf: (staleTabId) => {
        for (const host of tabAuthorities.hosts()) {
          const survivor = host.getFailoverTargetTab(staleTabId);
          if (survivor) return survivor;
        }
        return undefined;
      },
    }),
    isTabSplit: (tabId) => hostForTabOrDegrade(tabId, 'controlPlane.isTabSplit')?.isTabSplit(tabId),
    resolveTabId: (id) => {
      if (!id) return undefined;
      for (const host of tabAuthorities.hosts()) {
        const resolved = host.resolveTargetTabId(id);
        if (resolved) return resolved;
      }
      return undefined;
    },
    resolveFailoverTabId: (staleTabId) => {
      if (!staleTabId) return undefined;
      for (const host of tabAuthorities.hosts()) {
        const target = host.getFailoverTargetTab(staleTabId);
        if (target) return target;
      }
      return undefined;
    },
    describeClosedTab: (tabId) => describeClosedTabAcrossHosts(tabId, tabAuthorities.hosts()),
    releaseSessionTab: (sessionId, tabId) => (hostForTabOrDegrade(tabId, 'controlPlane.releaseSessionTab')?.releaseSessionTab(sessionId, tabId) ?? false),
    releaseSessionTabPool: (sessionId) => {
      let anyReleased = false;
      for (const host of tabAuthorities.hosts()) {
        if (host.releaseSessionTabPool(sessionId)) anyReleased = true;
      }
      return anyReleased;
    },
    reapIdleBlankTabIfOrphan: (tabId) => (tabAuthorities.hostForTab(tabId)?.reapIdleBlankTabIfOrphan(tabId) ?? false),
    onOwnerGoneRevoked: (record) => {
      const targetTabId = record.tabId || record.browserTarget?.tabId;
      if (!targetTabId) return;
      const host = tabAuthorities.hostForTab(targetTabId);
      if (!host) return;
      host.noteTabAttachmentOwnerDead(targetTabId);
    },
    wasWokenFromHibernation: (tabId) => tabAuthorities.hostForTab(tabId)?.isTabWokenFromHibernation(tabId) ?? false,
    wakeHibernatedTab: (tabId) => {
      const host = tabAuthorities.hostForTab(tabId);
      return host?.isTabHibernated(tabId) ? host.ensureTabReady(tabId) : undefined;
    },
    clearHibernationWakeFlag: (tabId) => {
      tabAuthorities.hostForTab(tabId)?.clearTabHibernationWakeFlag(tabId);
    },
    getBrowserDiagnostics: () => {
      const hosts = tabAuthorities.hosts();
      const tabs = {
        total: 0,
        awake: 0,
        hibernated: 0,
        attached: 0,
        hidden: 0,
        ephemeral: 0,
        splitMode: 0,
        liveMobilePanes: 0,
        placeholderDefault: 0,
      };
      const networkBuffer = {
        tabCount: 0,
        entryCount: 0,
        maxEntriesPerTab: 0,
        attachedTargetCount: 0,
        inflightRequestCount: 0,
        estimatedBytes: 0,
      };
      const tabProcesses: HostTabProcessMapping[] = [];
      const activePartitions = new Set<string>();
      for (const h of hosts) {
        if (typeof h.getDiagnosticsMemorySnapshot !== 'function') continue;
        const snap = h.getDiagnosticsMemorySnapshot();
        tabs.total += snap.tabs.total;
        tabs.awake += snap.tabs.awake;
        tabs.hibernated += snap.tabs.hibernated;
        tabs.attached += snap.tabs.attached;
        tabs.hidden += snap.tabs.hidden;
        tabs.ephemeral += snap.tabs.ephemeral;
        tabs.splitMode += snap.tabs.splitMode;
        tabs.liveMobilePanes += snap.tabs.liveMobilePanes;
        tabs.placeholderDefault += snap.tabs.placeholderDefault;
        networkBuffer.tabCount += snap.networkBuffer.tabCount;
        networkBuffer.entryCount += snap.networkBuffer.entryCount;
        networkBuffer.maxEntriesPerTab = Math.max(networkBuffer.maxEntriesPerTab, snap.networkBuffer.maxEntriesPerTab);
        networkBuffer.attachedTargetCount += snap.networkBuffer.attachedTargetCount;
        networkBuffer.inflightRequestCount += snap.networkBuffer.inflightRequestCount;
        networkBuffer.estimatedBytes += snap.networkBuffer.estimatedBytes ?? 0;
        for (const tp of snap.tabProcesses) tabProcesses.push(tp);
        for (const p of snap.partitions) activePartitions.add(p);
      }
      const configuredPartitions = getConfiguredPartitionNames();
      return {
        windowCount: hosts.length,
        tabs,
        networkBuffer,
        partitions: {
          activeTabCount: activePartitions.size,
          activeTabNames: Array.from(activePartitions),
          configuredCount: configuredPartitions.length,
        },
        tabProcesses,
      };
    },
    // Terminal-origin MCP authority is minted under, and re-measured against, the terminal's
    // measured scope — never the caller's cwd. Capsule-exact first: the terminal's own workspace
    // capsule names one workspace even when its project holds several. A row with no capsule, or one
    // whose affiliation is incomplete, declines here on purpose, so the runtime's owner-key fallback
    // and its fail-closed TERMINAL_SCOPE_UNRESOLVED stay the reachable paths rather than being
    // short-circuited by a guess.
    resolveTerminalProjectScope: (terminalSessionId: string) => {
      const capsuleId = terminalManager.sessionCapsuleId(terminalSessionId);
      if (!capsuleId) return undefined;
      const capsule = capsuleManager?.list().find((c) => c.id === capsuleId);
      if (!capsule?.projectId || !capsule.workspaceId) return undefined;
      return { projectId: capsule.projectId, workspaceId: capsule.workspaceId };
    },
    // A bound tab that provably belongs to another project than the attachment is refused with
    // POLICY_DENIED, so the runtime gates on the same measured affiliation the browser port uses.
    resolveTabAffiliation: measuredTabAffiliation,
    leaderDrivesTab: leaderTabAuthority.leaderDrivesTab,
    // A terminal with no project is given one once, from the folder its shell runs in, before
    // the control plane measures it; see `adoptTerminalProject`.
    adoptTerminalProject,
  });

  // Synchronize capsule affiliations into the shared ProjectRegistry before opening any window
  if (capsuleManager) {
    synchronizeCapsulesWithRegistry(capsuleManager, projectRegistry, StorageLocations.getControlPlaneDir());
  }
  // Now that the registry can answer, a restored terminal whose project no longer exists loses its
  // stamp: it painted a group with no project behind it, and adoption re-files it by folder.
  await releaseRetiredHubTerminals(terminalManager, (projectId) => {
    try {
      projectRegistry.getProject(projectId);
      return true;
    } catch {
      return false;
    }
  });
  // Only a populated registry can distinguish a containing project from a new folder.
  if (capsuleManager) await recoverLeaderWorkerProjects(terminalManager.listSessions());
  // Saved tabs move to their project windows once, before any window restores its own record.
  const openProjectIdsAtBoot = (await runSavedTabsMigrationAtBoot()).openProjectIds;
  runStateService = new RunStateService({
    runsDir: path.join(StorageLocations.getRuntimeDir(), 'runs'),
    lookupSession: (terminalSessionId) => {
      const session = terminalManager.getSession(terminalSessionId);
      if (!session) return undefined;
      const ownerKey = terminalManager.sessionOwnerKey(session.id);
      const rawSession = session as unknown as { shellPid?: unknown; pty?: { pid?: unknown } };
      const shellPid =
        typeof rawSession.shellPid === 'number'
          ? rawSession.shellPid
          : (typeof rawSession.pty?.pid === 'number' ? rawSession.pty.pid : undefined);
      return {
        id: session.id,
        owner: ownerKey,
        ownerKey,
        capsuleId: terminalManager.sessionCapsuleId(session.id),
        ...(shellPid !== undefined ? { shellPid } : {}),
        ...(typeof ownerKey === 'string' && ownerKey.startsWith('agent:') ? { agentHeld: agentHoldsTerminal(session.id) } : {}),
      };
    },
    isAgyAliveForSession: (_terminalSessionId, pid, session) => {
      if (pid > 0 && isPidAlive(pid)) return true;
      if (typeof session?.shellPid === 'number' && session.shellPid > 0) {
        return hasLiveDescendantImage(session.shellPid, 'agy.exe');
      }
      return false;
    },
    listSessions: () =>
      terminalManager.listSessions().map((s) => {
        const ownerKey = terminalManager.sessionOwnerKey(s.id);
        return {
          id: s.id,
          owner: ownerKey,
          ownerKey,
          capsuleId: terminalManager.sessionCapsuleId(s.id),
        };
      }),
    lookupCapsule: (terminalSessionId) => terminalManager.sessionCapsuleId(terminalSessionId),
    lookupCapsuleBrief: (capsuleId) => {
      const brief = capsuleManager?.getBrief(capsuleId);
      if (!brief || !brief.ok || !brief.brief) return undefined;
      return { brief: brief.brief, updatedAt: Date.now() };
    },
    lookupAttachment: (terminalSessionId) => {
      if (!controlPlane) return undefined;
      const registry = controlPlane.runs.attachments;
      for (const id of registry.getActiveRecordIds()) {
        const rec = registry.getRecord(id);
        if (rec && rec.originTerminalSessionId === terminalSessionId) {
          return {
            runId: rec.runId,
            attemptId: rec.attemptId,
            backendId: rec.backendId,
          };
        }
      }
      return undefined;
    },
  });
  runStateService.start();
  // Reuse RunStateService's background projection so the 1-minute perf ledger avoids duplicate disk reads.
  runStateService.setMaxListeners(Math.max(runStateService.getMaxListeners(), 50));
  runStateService.on('change', (runs: RunCardState[]) => {
    latestRunStates = Array.isArray(runs) ? runs : [];
    notificationBridge?.handleRunCards(latestRunStates);
  });
  for (const host of tabAuthorities.hosts()) {
    host.setRunStateService(runStateService);
  }

  // Waking from sleep or unlocking the screen can leave a window's presented tab white
  // (renderer alive, surface gone). One process-wide listener asks every window to
  // re-present; each host skips itself when hidden, minimized or showing nothing. Registered
  // once per process: `createWindow` can run again on `activate`.
  if (!powerResurfaceRegistered) {
    powerResurfaceRegistered = true;
    const resurfaceAllWindows = (trigger: 'resume' | 'unlock-screen'): void => {
      for (const host of tabAuthorities.hosts()) {
        try { host.resurfacePresentedView(trigger); } catch {}
      }
    };
    powerMonitor.on('suspend', () => {
      mainHangWatchdog?.notifySystemSuspend();
    });
    powerMonitor.on('resume', () => {
      mainHangWatchdog?.notifySystemResume();
      resurfaceAllWindows('resume');
    });
    powerMonitor.on('unlock-screen', () => resurfaceAllWindows('unlock-screen'));
  }

  // Every window — this one and every later one — goes through the same factory. The startup
  // window is also presented by it (see `presentShellOnFirstPaint`), so the user sees chrome as
  // soon as the renderer paints instead of waiting for the ~4s ledger/attachments replay — and
  // the measurement of that moment is armed with the presentation itself, never by a second
  // presenter racing it for the same window. It is the first project window that was open at
  // the last exit, or the Terminal Manager when none was.
  const { bootOwner, restoreProjectIds } = planBootWindows(openProjectIdsAtBoot, projectId);
  const { shell, host: bootstrapHost } = await ensureProjectWindow(bootOwner, 'user', {
    onFirstPresented: () => {
      recordBenchmark({ surface: 'startup', name: 'firstVisible' });
      recordProcessMetrics('afterFirstVisible');
      startProcessMetricsSampling();
    },
  });
  bootstrapShell = shell;
  recordBenchmark({ surface: 'startup', name: 'windowCtor' });

  // Set Top Menubar (File, Edit, Selection, View, Go, Run, Terminal, Help)
  installApplicationMenu();

  // Finish control-plane init (async relative to the window show above; the
  // renderer already painted and is interactive). The ledger/attachment replay
  // is CPU-bound JSON.parse+sha256 per frame — on populated profiles it
  // saturates the main thread for seconds. Start it only after the window is
  // visible (or a bounded fallback) so first paint is never queued behind it.
  const initDone = Promise.withResolvers<void>();
  let initStarted = false;
  const startControlPlaneInit = () => {
    if (initStarted) return;
    initStarted = true;
    controlPlane!.initialize().then(initDone.resolve, initDone.reject);
  };
  if (shell.window.isVisible()) {
    setTimeout(startControlPlaneInit, 0);
  } else {
    shell.window.once('ready-to-show', () => setTimeout(startControlPlaneInit, 0));
    setTimeout(startControlPlaneInit, 1500);
  }
  await initDone.promise;
  void controlPlane.runs.attachments.revokeGoneOwnerAttachments().catch(() => {});
  controlPlane.startOwnerLivenessSweep(60_000);
  startLifecycleHeartbeat();
  startMainHangWatchdog();
  startHotProcessReporting();
  applyServicePriorities(() => app.getAppMetrics());
  if (httpCacheTrimTimer) clearInterval(httpCacheTrimTimer);
  httpCacheTrimTimer = setInterval(() => {
    const trimOptions = os.freemem() < 3072 * 1024 * 1024
      ? { maxCacheBytesPerPartition: 96 * 1024 * 1024, concurrency: 4 }
      : { concurrency: 4 };
    void trimOversizedHttpCaches(trimOptions).catch(() => {});
  }, 15 * 60_000);
  httpCacheTrimTimer.unref?.();
  startCommitPressureAlarm();
  const softPhysicalHeadroomAlarmed = createSoftPhysicalHeadroomAlarm();
  startUrgentDiscard({
    now: () => Date.now(),
    memoryLevel: () => readSystemMemoryLevel(),
    commitAlarmed: () => {
      const headroom = softPhysicalHeadroomAlarmed();
      return commitPressureAlarmed || headroom;
    },
    hosts: () => tabAuthorities.hosts(),
    record: (event, fields) => recordLifecycleEvent(event, fields),
  });
  startDiskPressureAlarm();
  if (deferredHousekeepingTimer) clearTimeout(deferredHousekeepingTimer);
  deferredHousekeepingTimer = setTimeout(() => {
    deferredHousekeepingTimer = null;
    try { pruneNeutralRuntimeAnnotations(StorageLocations.getRuntimeDir()); } catch {}
    try { cleanupStaleChromeHistoryTempDirs(); } catch {}
  }, 15_000);
  deferredHousekeepingTimer.unref?.();
  initDesktopNotifications();
  configureAutomationAdapters({
    deliverTerminalPrompt: deliverAutomationTerminalPrompt,
  });
  const automationDisableReason = automationSchedulerDisableReason();
  if (!automationDisableReason) {
    getAutomationScheduler({
      onRunRecorded: (record) => {
        recordLifecycleEvent('automation.run', {
          automationId: record.automationId,
          status: record.status,
          trigger: record.trigger,
          durationMs: record.durationMs,
        });
        notificationBridge?.handleAutomationRun(record);
      },
      onError: (message, err) => {
        console.warn(`[automation-scheduler] ${message}`, err);
      },
    }).start();
  } else {
    console.log(`[automation-scheduler] Disabled at boot (${automationDisableReason})`);
    recordLifecycleEvent('automation.scheduler.disabled', { reason: automationDisableReason });
  }
  // The Leader's watcher used to be an OMP service the Leader had to start by hand; forgetting it is how
  // a pane sat at NEEDS_INPUT unnoticed. Hosted here, it starts with the app and closes done workers
  // after a grace period. Same off-switch as the scheduler: a benchmark boot spawns no children.
  if (!automationDisableReason) {
    startLeaderFleetHost({
      hasLeaderSession: (id) => terminalManager.getSession(id) !== undefined,
      // A job whose Leader pane is gone cannot be woken and must not be silent (terminal-1852, 03/12/2026):
      // the ledger row stays in main.log so the owner can re-dispatch or close it.
      onOrphanJobs: (jobs) => {
        if (jobs.length === 0) return;
        recordLifecycleEvent('leader.fleet.orphanJobs', {
          count: jobs.length,
          jobs: jobs.slice(0, 20).map((job) => ({ job: job.job, leader: job.leader ?? null, state: job.state ?? 'open' })),
        });
      },
      // A busy Leader defers its wake events; the watcher's wake-state file is the only place that
      // backlog is visible, so a lane explanation of "why is my Leader silent" exists in main.log.
      onBacklog: (rows) => {
        if (rows.length === 0) return;
        recordLifecycleEvent('leader.fleet.backlog', {
          count: rows.length,
          leaders: rows.slice(0, 20).map((row) => ({
            leader: row.leader,
            pending: row.pending,
            reason: row.reason,
            action: row.action,
            openJobs: row.openJobs,
          })),
        });
      },
      // Main's own view of each Leader pane, written for the opt-in autonomy ledger only once that ledger
      // asked for it (`<dataRoot>/leader/autonomy/observe-main`). Evidence for its reader, never a command.
      paneObservation: {
        session: (id) => {
          const session = terminalManager.getSession(id);
          return session
            ? { ownerKey: terminalManager.sessionOwnerKey(id), shellPid: session.pty?.pid, state: session.state }
            : undefined;
        },
        workspaces: (projectId) => projectRegistry.listWorkspaces(projectId).map((workspace) => workspace.rootPath),
      },
    });
  }
  // The bootstrap host got everything that existed when it was built; the control plane
  // only exists now, so this is where it (and the phone status behind it) reaches the
  // window. Later windows get both from the same helper (see `attachSharedServices`).
  attachSharedServices(bootstrapHost);

  // Project windows that were open at the last exit come back after the control plane is
  // attached, sequentially and unfocused ('restore' intent: zero focus steals from this leg).
  // The first one was already opened above as the startup window. The open-window ledger as
  // the last process left it also decides whether the Terminal Manager comes back.
  const openAtLastExit = readOpenWindowLedger(openWindowLedgerPath(savedTabsFilePath()));
  try {
    await restoreProjectWindows(restoreProjectIds);
  } finally {
    bootSafeStart = false;
  }
  await restoreTerminalManagerIfOpenAtLastExit(openAtLastExit, (intent) => openSharedTerminalManagerWindow(intent));

  // A launch URL no project window consumed (the process booted with only the Terminal
  // Manager) follows the same rule as a second launch: the user picks the project it opens in.
  const unplacedLaunchUrl = consumeLaunchUrlArgument();
  if (unplacedLaunchUrl) void openUrlInPickedProject(unplacedLaunchUrl, shell.window);

  // One reservation table for both seams, installed before either can serve a request:
  // the registry refuses a mint, a rebind or an adoption onto a page a close attempt has
  // reserved (a binding that arrived during unload would be destroyed with the page), and
  // the transport refuses dispatch whose admitted operation the gate could not measure.
  controlPlane.runs.attachments.setCloseAdmission(closeReservations);
  controlPlane.runs.attachments.setTabUrlResolver((tabId) => {
    const url = hostForTabOrDegrade(tabId, 'attachments.getTabUrl')?.getTabUrl(tabId);
    return typeof url === 'string' && url.trim().length > 0 ? url.trim() : undefined;
  });
  controlPlane.transport.setCloseAdmission(closeReservations);
  const readFreshShopBindings = () =>
    projectRegistry.hasShopBindingStore()
      ? projectRegistry.listAllShopBindings()
      : ProjectShopBindingStore.forFile(path.join(StorageLocations.getConfigDir(), PROJECT_SHOP_BINDINGS_FILE)).listAll();
  const browserPortLocal = new BrowserControlPort({
    hasTab: (tabId) => Boolean(tabId && tabAuthorities.hostForTab(tabId) !== undefined),
    resolveTargetTabId: (tabId) => {
      if (!tabId) return undefined;
      for (const host of tabAuthorities.hosts()) {
        const resolved = host.resolveTargetTabId(tabId);
        if (resolved) return resolved;
      }
      return undefined;
    },
    adoptChildTab: (primaryOrBoundTabId, childTabId) => hostForTabOrBootstrap(primaryOrBoundTabId).adoptChildTabForBoundTab(primaryOrBoundTabId, childTabId),
    getManagedTabIds: (primaryOrBoundTabId) => hostForTabOrDegrade(primaryOrBoundTabId, 'port.getManagedTabIds')?.getManagedTabIdsForBoundTab(primaryOrBoundTabId) ?? new Set(),
    noteAgentTabActivity: (tabId) => {
      if (!tabId) return;
      tabAuthorities.hostForTab(tabId)?.noteAgentTabActivity(tabId);
    },
    isTabAllowed: (primaryOrBoundTabId, requestedTabId) =>
      (hostForTabOrDegrade(primaryOrBoundTabId, 'port.isTabAllowed')?.isTabAllowedForPrimary(primaryOrBoundTabId, requestedTabId) ?? false)
      || leaderTabAuthority.leaderDrivesViaPrimary(primaryOrBoundTabId, requestedTabId),
    describeTabOwnership: (boundTabId, targetTabId) => hostForTabOrDegrade(boundTabId, 'port.describeTabOwnership')?.describeTabOwnership(boundTabId, targetTabId),
    isTabSplit: (tabId) => hostForTabOrDegrade(tabId, 'port.isTabSplit')?.isTabSplit(tabId),
    getTabList: () => tabAuthorities.hosts().flatMap((h) => h.getTabList()),
    getTabUrl: (tabId) => tabAuthorities.hostForTab(tabId)?.getTabUrl(tabId) ?? '',
    getProjectName: (projectId) => projectRegistry.getProject(projectId)?.name,
    getSessionTabList: (boundTabId) => hostForTabOrDegrade(boundTabId, 'port.getSessionTabList')?.getSessionTabRecords(boundTabId) ?? [],
    getFailoverTargetTab: (tabId) => {
      if (!tabId) return undefined;
      for (const host of tabAuthorities.hosts()) {
        const target = host.getFailoverTargetTab(tabId);
        if (target) return target;
      }
      return undefined;
    },
    getBrowserEpoch: () => tabAuthorities.hosts().reduce((max, h) => Math.max(max, h.getBrowserEpoch()), 1),
    // Diagnostic only: the port labels a tab "active" in its render-surface snapshot
    // with this. Active-ness is a property of a tab's OWN window and this dependency
    // takes no tab id, so with several windows live the only honest answer is "unknown"
    // ('') — never whichever window was created first. The automation-target owner is
    // unambiguous and answers for real.
    getActiveTabId: () => {
      const hosts = tabAuthorities.hosts();
      const automationHost = hosts.find((h) => h.getAutomationTabId() != null);
      if (automationHost) {
        return automationHost.getActiveTabId() ?? '';
      }
      if (hosts.length === 1) {
        return hosts[0]!.getActiveTabId() ?? '';
      }
      return '';
    },
    getAutomationTabId: () => {
      for (const h of tabAuthorities.hosts()) {
        const id = h.getAutomationTabId();
        if (id) return id;
      }
      return null;
    },
    setAutomationTabId: (tabId) => {
      for (const h of tabAuthorities.hosts()) {
        if (tabId && h.hasTab(tabId)) {
          h.setAutomationTabId(tabId);
        } else {
          h.setAutomationTabId(undefined);
        }
      }
    },
    resolveTabAffiliation: measuredTabAffiliation,
    leaderDrivesTab: leaderTabAuthority.leaderDrivesTab,
    createTab: (url, activate = false, options) => {
      // `anchorTabId` selects the window and `projectId` picks the project a window-less call lands on;
      // an anchored creation also forwards `projectId` so a hub window stamps the capsule's project
      // rather than whichever project it is presenting.
      const { anchorTabId, projectId, ...hostOptions } = options ?? {};
      const host = tabAmbient.hostForNewTab(anchorTabId, projectId);
      return host.createTab(url, activate, projectId ? { ...hostOptions, projectId } : hostOptions);
    },
    ensureProjectTabHost: createEnsureProjectTabHost({
      isKnownProjectId,
      hasProjectHost: (projectId) => tabAuthorities.hostForProject(projectId) !== undefined,
      openProjectWindow: async (projectId, visible) =>
        (await ensureProjectWindow({ kind: 'project', projectId }, visible ? 'agent-visible' : 'agent')).created,
      journal: recordLifecycleEvent,
    }),
    listProjects: (query) =>
      listProjectsFromDeps(
        {
          registry: projectRegistry,
          capsules: () => capsuleManager?.list() ?? [],
          hosts: () => tabAuthorities.hosts(),
          hostForProject: (pid) => tabAuthorities.hostForProject(pid),
          listAllShopBindings: readFreshShopBindings,
          isKnownProjectId,
        },
        query,
      ),
    resolveProjectForWorkspace: async (workspacePath) => {
      if (!capsuleManager) return null;
      return ensureProjectForWorkspace(
        {
          registry: projectRegistry,
          capsules: capsuleManager,
          dataRoot: StorageLocations.getControlPlaneDir(),
        },
        workspacePath,
      );
    },
    resolveProjectForUrl: (url) =>
      resolveProjectForUrlFromDeps(url, {
        listAllShopBindings: readFreshShopBindings,
        isKnownProjectId,
      }),
    // Real web work (a tab on a real URL, a navigation) shows the window that holds the tab
    // without taking focus; a window already on screen is left exactly as it is.
    surfaceTabWindow: (tabId) => {
      const shell = tabAuthorities.shellForTab(tabId);
      if (shell && !shellIsOnScreen(shell)) presentShellUnfocused(shell);
    },
    getHostWindowPresentation: (tabId) => hostForTabOrDegrade(tabId, 'port.getHostWindowPresentation')?.getHostWindowPresentation(tabId),
    restoreHostWindowUnfocused: (tabId) => hostForTabOrDegrade(tabId, 'port.restoreHostWindowUnfocused')?.restoreHostWindowUnfocused(tabId) ?? { restored: false },
    closeTab: (tabId, source) => hostForTabOrBootstrap(tabId).closeTab(tabId, source),
    switchTab: (tabId, opts) => hostForTabOrBootstrap(tabId).switchTab(tabId, opts),
    trySwitchTab: (tabId, opts) => hostForTabOrBootstrap(tabId).trySwitchTab(tabId, opts),
    navigate: (tabId, url) => hostForTabOrBootstrap(tabId).navigateAndWait(tabId, url),
    navigateAndWait: (tabId, url, timeoutMs) => hostForTabOrBootstrap(tabId).navigateAndWait(tabId, url, timeoutMs),
    // The failure record is per-host: route the lookup to the tab's own window or
    // a genuine NAVIGATION_* miss serializes as TARGET_STALE (the retired blanket
    // code) because the composite itself keeps no record map.
    getLastNavigationFailure: (tabId) => hostForTabOrBootstrap(tabId).getLastNavigationFailure(tabId),
    getRedirectChain: (tabId) => hostForTabOrBootstrap(tabId).getRedirectChain(tabId),
    reload: (tabId: string, options?: { ownedReloadToken?: string }) => hostForTabOrBootstrap(tabId).reloadAndWait(tabId, undefined, options),
    reloadAndWait: (tabId: string, timeoutMs?: number, options?: { ownedReloadToken?: string }) => hostForTabOrBootstrap(tabId).reloadAndWait(tabId, timeoutMs, options),
    getTabDebugger: (tabId: string) => {
      const wc = hostForTabOrBootstrap(tabId).getTabWebContents(tabId, 'desktop');
      return wc && !wc.isDestroyed() ? wc.debugger : undefined;
    },
    getDom: (selector, tabId, paneId) => hostForTabOrBootstrap(tabId).getDom(selector, tabId, paneId),
    captureScreenshot: (rect, tabId, paneId, options) => hostForTabOrBootstrap(tabId).captureScreenshot(rect as Electron.Rectangle | undefined, tabId, paneId, options),
    captureVerificationScreenshot: (rect, tabId, paneId, options) => hostForTabOrBootstrap(tabId).captureVerificationScreenshot(rect as Electron.Rectangle | undefined, tabId, paneId, options),
    drainTarget: (tabId, paneId, timeoutMs) => hostForTabOrBootstrap(tabId).drainTarget(tabId, paneId, timeoutMs),
    readRenderSurface: (tabId, paneId, timeoutMs) => hostForTabOrBootstrap(tabId).readRenderSurface(tabId, paneId, timeoutMs),
    reapplyTabGeometry: (tabId, paneId, before) => hostForTabOrBootstrap(tabId).reapplyTabGeometry(tabId, paneId, before),
    evalJs: (expression, tabId, paneId, userGesture, timeoutMs) => hostForTabOrBootstrap(tabId).evalJs(expression, tabId, paneId, userGesture, timeoutMs),
    evalJsInFrame: (expression, frameUrl, tabId, paneId, userGesture, timeoutMs) => hostForTabOrBootstrap(tabId).evalJsInFrame(expression, frameUrl, tabId, paneId, userGesture, timeoutMs),
    getNetworkTracker: () => ({
      isAttached: (tabId, paneId) => hostForTabOrBootstrap(tabId).getNetworkTracker().isAttached(tabId, paneId),
      ensureAttached: async (tabId, paneId) => {
        const host = hostForTabOrBootstrap(tabId);
        const wc = host.getTabWebContents(tabId, paneId as 'desktop' | 'mobile' | undefined);
        if (!wc || wc.isDestroyed()) return;
        await host.getNetworkTracker().ensureAttached(tabId, (paneId as 'desktop' | 'mobile' | undefined) ?? 'desktop', wc, () => wc.getURL());
      },
      awaitQuiescence: (tabId, paneId, options, signal) => hostForTabOrBootstrap(tabId).getNetworkTracker().awaitQuiescence(tabId, paneId, options, signal),
      getInflightSnapshot: (tabId, paneId) => hostForTabOrBootstrap(tabId).getNetworkTracker().getInflightSnapshot?.(tabId, paneId) ?? [],
    }),
    getDiagnostics: (tabId, level) => hostForTabOrBootstrap(tabId).getDiagnostics(tabId, level),
    runResponsiveCheck: (params) => {
      const tabId = typeof params === 'object' && params ? params.tabId : undefined;
      const host = hostForTabOrBootstrap(tabId);
      return host.runResponsiveCheck(params);
    },
    agentTrajectory: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentTrajectory(params);
    },
    dispatchAgentAction: (action, params) => {
      const tabId = typeof params === 'object' && params && 'tabId' in params && typeof params.tabId === 'string' ? params.tabId : undefined;
      const host = hostForTabOrBootstrap(tabId);
      return host.dispatchAgentAction(action, params as unknown as Parameters<NativeTabHost['dispatchAgentAction']>[1]);
    },
    setControl: (params) => hostForTabOrBootstrap(params.tabId).setControl(params),
    getNetworkLog: (tabId, filters) => hostForTabOrBootstrap(tabId).getNetworkLog(tabId, filters),
    agentMove: (args) => {
      const host = hostForTabOrBootstrap(args.tabId);
      return host.agentMove(args);
    },
    getOpenJsDialog: (tabId, paneId) => hostForTabOrDegrade(tabId, 'port.getOpenJsDialog')?.getOpenJsDialog(tabId, paneId),
    answerJsDialog: (tabId, paneId, accept) => hostForTabOrBootstrap(tabId).answerJsDialog(tabId, paneId, accept),
    agentClick: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentClick(params);
    },
    agentType: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentType(params);
    },
    agentScroll: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentScroll(params);
    },
    agentHover: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentHover(params);
    },
    agentHighlight: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentHighlight(params);
    },
    agentClear: (tabId, paneId) => hostForTabOrBootstrap(tabId).agentClear(tabId, paneId),
    agentDrag: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentDrag(params);
    },
    isTrackerIsolationActive: (tabId, paneId) => hostForTabOrBootstrap(tabId).isTrackerIsolationActive(tabId, paneId),
    setTrackerIsolation: (tabId, paneId, active) => (active
      ? hostForTabOrBootstrap(tabId).beginTrackerIsolation(tabId, paneId).then((receipt) => ({ active: receipt.active, reason: receipt.degradedReason }))
      // `active` means "isolation is still applied to this target", matching
      // `isTrackerIsolationActive`. A failed rollback leaves the blocklist in
      // place, so reporting `active: false` here would tell the QA workflow and
      // the port that a tab which is still blocked was released cleanly.
      : hostForTabOrBootstrap(tabId).endTrackerIsolation(tabId, paneId).then((receipt) => (receipt.released
        ? { active: false, reason: receipt.reason }
        : { active: true, reason: receipt.reason }))),
    // Forward every filter the port contract declares: dropping selector/viewportOnly here
    // silently turned a scoped snapshot into a whole-document one.
    agentSnapshot: (tabId, paneId, selector, viewportOnly) => hostForTabOrBootstrap(tabId).agentSnapshot(tabId, paneId, selector, viewportOnly),
    agentFind: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.agentFind(params);
    },
    sendKeyboardPress: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.sendKeyboardPress(params);
    },
    setViewportSize: (options) => {
      const host = hostForTabOrBootstrap(options.tabId);
      return host.setViewportSize(options);
    },
    isScrollbarsHidden: (tabId) => hostForTabOrDegrade(tabId, 'port.isScrollbarsHidden')?.isScrollbarsHidden(tabId),
    getMutationSamples: (tabId) => hostForTabOrDegrade(tabId, 'port.getMutationSamples')?.getMutationSamples(tabId) ?? [],
    setDevicePreset: (tabId, presetId) => hostForTabOrBootstrap(tabId).setDevicePreset(tabId, presetId),
    getDevicePresets: () => sharedServiceHostOrThrow().getDevicePresets(),
    setZoom: (tabId, zoomFactor) => hostForTabOrBootstrap(tabId).setZoom(tabId, zoomFactor),
    // The inspector is a per-window overlay and this dependency names no window: the
    // window an agent authority is pinned to answers for itself, a single-window process
    // is unambiguous, and anything else refuses instead of toggling the inspector in
    // whichever window happened to be created first.
    toggleInspect: () => ambientHostOrThrow().toggleInspect(),
    toggleSplitReview: (tabId, enabled) => hostForTabOrBootstrap(tabId).toggleSplitReview(tabId, enabled),
    isCurrentTarget: (target) => {
      if (!target?.tabId) return false;
      const host = tabAuthorities.hostForTab(target.tabId);
      return host ? host.isCurrentTarget(target) : false;
    },
    clearAllAgentWorking: () => {
      for (const host of tabAuthorities.hosts()) {
        host.clearAllAgentWorking();
      }
    },
    getDocumentGeneration: (tabId) => hostForTabOrDegrade(tabId, 'port.getDocumentGeneration')?.getDocumentGeneration(tabId) ?? 1,
    bumpDocumentGeneration: (tabId) => hostForTabOrBootstrap(tabId).bumpDocumentGeneration(tabId),
    getMutationRevision: (tabId) => hostForTabOrBootstrap(tabId).getMutationRevision(tabId),
    bumpMutationRevision: (tabId) => hostForTabOrBootstrap(tabId).bumpMutationRevision(tabId),
    grantOwnedDomWriteTokens: (tabId, paneId, tokens, timeoutMs) =>
      hostForTabOrBootstrap(tabId).grantOwnedDomWriteTokens(tabId, paneId, tokens, timeoutMs),
    revokeOwnedDomWriteTokens: (tabId, paneId, tokens, timeoutMs) =>
      hostForTabOrBootstrap(tabId).revokeOwnedDomWriteTokens(tabId, paneId, tokens, timeoutMs),
    flushDomMutations: (tabId, paneId, timeoutMs) =>
      hostForTabOrBootstrap(tabId).flushDomMutations(tabId, paneId, timeoutMs),
    noteVisualActivity: (tabId, at) => hostForTabOrBootstrap(tabId).noteVisualActivity(tabId, at),
    uploadFileInput: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.uploadFileInput(params);
    },
    dropFiles: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.dropFiles(params);
    },
    executeActionSequence: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.executeActionSequence(params as ActionSequenceParams);
    },
    inspectStyles: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.inspectStyles(params);
    },
    inspectRegion: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.inspectRegion(params);
    },
    inspectFont: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.inspectFont(params);
    },
    getLighthouseTabContext: (tabId) => hostForTabOrBootstrap(tabId).getLighthouseTabContext(tabId),
    getMatchedStylesForNode: (params) => {
      const host = hostForTabOrBootstrap(params.tabId);
      return host.getMatchedStylesForNode(params);
    },
    resolveSemanticRefDescriptor: (tabId, paneId, ref) => hostForTabOrBootstrap(tabId).resolveSemanticRefDescriptor(tabId, paneId, ref),
    withPaintingSurface: (tabId, paneId, action, options) => hostForTabOrBootstrap(tabId).withPaintingSurface(tabId, paneId, action, options),
    holdPageNavigation: (tabId, paneId) => hostForTabOrBootstrap(tabId).holdPageNavigation(tabId, paneId),
    settleTabEmulation: (tabId) => hostForTabOrBootstrap(tabId).settleTabEmulation(tabId),
    resolveTabWorkspace: (tabId, tabUrl) => hostForTabOrBootstrap(tabId).resolveTabWorkspace(tabId, tabUrl),
    getProjectStorefrontOrigin: (scope) => {
      for (const host of tabAuthorities.hosts()) {
        const origin = host.getProjectStorefrontOrigin(scope);
        if (origin) return origin;
      }
      return undefined;
    },
  }, controlPlane.artifacts, connectorManager());
  // Published for windows opened later: `attachSharedServices` hands this same port's
  // viewport gate to every host it builds, so a new window is never left ungated.
  browserPort = browserPortLocal;
  // Same reservation table as every other consumer: the port's background pools and wait
  // registry refuse work for a page under close, and register the work they admit, so a
  // close can never destroy a page out from under an operation it did not see.
  browserPortLocal.setCloseAdmission(closeReservations);
  recordBenchmark({ surface: 'startup', name: 'browserPortReady' });
  for (const host of tabAuthorities.hosts()) {
    host.setViewportGate(browserPortLocal.viewportGate);
  }
  // The QA cockpit seam: same tab-authority routing as the browser port, so a
  // bound tab id always lands on its owning host and a dead id degrades to a
  // refusal instead of drifting to the ambient window.
  const cockpitPortLocal = new CockpitPort({
    hasTab: (tabId) => Boolean(tabId && tabAuthorities.hostForTab(tabId) !== undefined),
    getTabUrl: (tabId) => hostForTabOrDegrade(tabId, 'cockpit.getTabUrl')?.getTabUrl(tabId) ?? '',
    resolveTabWorkspaceRoot: (tabId, tabUrl) => hostForTabOrDegrade(tabId, 'cockpit.resolveTabWorkspaceRoot')?.resolveTabWorkspace(tabId, tabUrl) ?? '',
    navigateAndWait: (tabId, url, timeoutMs) => hostForTabOrBootstrap(tabId).navigateAndWait(tabId, url, timeoutMs),
    runThemeQa: (tabId, options) => hostForTabOrBootstrap(tabId).runThemeQa(tabId, options),
    getThemeQaState: (tabId) => hostForTabOrBootstrap(tabId).getThemeQaState(tabId),
    publishThemeQaState: (tabId, report) => hostForTabOrBootstrap(tabId).publishThemeQaState(tabId, report),
    checklistLoad: (tabId, input) => hostForTabOrBootstrap(tabId).themeChecklistLoad(input),
    checklistMutate: (tabId, input) => hostForTabOrBootstrap(tabId).themeChecklistMutate(input),
    checklistSave: (tabId, input) => hostForTabOrBootstrap(tabId).themeChecklistSave(input),
  });
  cockpitPort = cockpitPortLocal;
  controlPlane.registerBrowser(browserPortLocal, cockpitPortLocal);
  recordBenchmark({ surface: 'startup', name: 'browserRegistered' });

  // Tier-2 reality gate: the physical phone is registered as a peer adapter beside the browser port,
  // never inside it. Its lifecycle (attachment epoch + automation session generation) is independent
  // of tab/document generation, and it stages evidence into the same artifact store.
  const deviceManager = new DeviceManager({
    projectId: controlPlane.getLease().projectId,
    workspaceId: controlPlane.getLease().workspaceId || '',
    runtimeId: controlPlane.getLease().runtimeId,
  });
  const deviceAdapterLocal = new IosDeviceAdapter({ devices: deviceManager, artifacts: controlPlane.artifacts });
  deviceAdapter = deviceAdapterLocal;
  controlPlane.registerDevice(deviceAdapterLocal, deviceManager);
  recordBenchmark({ surface: 'startup', name: 'deviceRegistered' });
  // `setControlPlane` above ran before the device surface existed, so its status query correctly saw an
  // unregistered adapter. Now that the port is live, re-read and push the real state instead of letting
  // the toolbar wait for its next poll tick to stop showing "not registered yet".
  for (const host of tabAuthorities.hosts()) {
    host.refreshPhoneStatus();
  }

  const capabilityTransport = controlPlane.transport;

  // One-time migration of legacy capsule partitions to the unified profile
  // partitions (persist:capsule-* -> persist:profile-*). Marker-gated and
  // local-only; never touches a Chrome profile.
  //
  // The reclaim pass below is chained behind this promise, never run beside it:
  // reading a partition opens its cookie database, which holds the partition
  // directory open for the life of the process, so a reclaim racing the read
  // either fails on a locked directory or — worse — deletes the very store the
  // migration is copying from. Chained, the reclaim sees a settled disk: the
  // stores the migration just read are deferred to the next launch, and by then
  // the done marker makes the migration a no-op, so nothing holds them.
  const legacyMigration = bootstrapHost
    .migrateLegacyCapsuleToProfile()
    .then((res) => {
      if (res.migrated > 0) {
        console.log(`[antifan] Migrated ${res.migrated} cookies from legacy capsule partitions to profile partitions`);
      }
    })
    .catch((err) => recordLifecycleFailure('capsule-profile-migration.failed', err));

  /** Reclaims Chromium state nothing can reach, once the migration has settled. */
  const reclaimDeadStores = async () => {
    // Runs after the tab list exists so every live partition vetoes its own
    // deletion; dry-run plan first so the exact inventory is
    // journaled before a single byte is removed.
    try {
      const host = sharedServiceHostOrThrow();
      await ChromeProfileSyncManager.getInstance().prewarmProfilesAsync().catch(() => []);
      const derivableProfiles: string[] = [];
      try {
        for (const profile of ChromeProfileSyncManager.getInstance().getAvailableProfiles()) {
          if (!profile?.id) continue;
          derivableProfiles.push(host.getSharedProfilePartition('clean', false, profile.id));
          derivableProfiles.push(host.getSharedProfilePartition('native', false, profile.id));
        }
      } catch (err) {
        console.warn('[antifan] Chrome profile enumeration for housekeeping failed:', err);
      }
      const cleanupTargets = {
        profileDir: persistentUserData,
        configDir: StorageLocations.getConfigDir(),
        livePartitions: [...tabAuthorities.hosts().flatMap((h) => h.getLivePartitionNames()), ...derivableProfiles],
      };
      const applied = await pruneDeadStoresAsync({
        ...cleanupTargets,
        onPlanned: (planned) => recordLifecycleEvent('housekeeping.deadStores.planned', { ...planned }),
      });
      recordLifecycleEvent('housekeeping.deadStores.applied', { ...applied });
      if (applied.deletedPartitions.length > 0 || applied.deletedFiles.length > 0) {
        console.log(
          `[antifan] Reclaimed ${(applied.reclaimedBytes / (1024 * 1024)).toFixed(1)} MB: ` +
          `${applied.deletedPartitions.length} dead partitions, ${applied.deletedFiles.length} orphan files` +
          (applied.skippedPartitions.length > 0 ? ` (${applied.skippedPartitions.length} skipped: live)` : '') +
          (applied.deferredPaths.length > 0 ? ` (${applied.deferredPaths.length} deferred: in use)` : '')
        );
      }
    } catch (err) {
      console.warn('[antifan] Dead-store housekeeping failed:', err);
    }
  };
  void legacyMigration.then(reclaimDeadStores);
  // Start Bridge Server + Native Messaging IPC past first paint. The
  // BridgeServer constructor pays synchronous icacls/powershell DACL spawns
  // (~4s on Windows) for the pairing queue, and start() pays more for
  // bridge-info persistence — all main-thread work that stalled window
  // creation. Neither the bridge socket nor the IPC pipe is needed before the
  // user interacts; both come up ~1.5s after first paint.
  const startBridgeAndIpc = async () => {
    // Fail-closed against a quit racing the 1.5s deferral: never construct or
    // keep a listener alive after shutdown began.
    if (isShuttingDown) return;
    const host = bootstrapHost;
    const plane = controlPlane!;
    bridgeServer = new BridgeServer(
      host,
      Number(process.env.ANTIFAN_BRIDGE_PORT) || (IS_PROD ? 20129 : 20130),
      IS_DEV,
      capabilityTransport,
      () => {
        const lease = plane.getLease();
        // Dual-Plane Runtime Isolation: bind the agent's authority to a dedicated
        // automation tab, never the user's active foreground tab. This prevents any
        // MCP/CLI session bootstrapping without an explicit target from latching onto
        // and hijacking the user's working tab.
        // No window is "the" window. An unbound authority is pinned to an automation tab only
        // while exactly one project window is live; with several the call has to name its window
        // (startSession / rebind), and with none there is nothing to pin.
        const projectHosts = liveProjectShells()
          .filter((candidate) => candidate.owner.kind === 'project')
          .map((candidate) => tabAuthorities.hostForShell(candidate))
          .filter((candidateHost): candidateHost is NativeTabHost => candidateHost !== undefined);
        const soleHost = projectHosts.length === 1 ? projectHosts[0] : undefined;
        const automationTarget = soleHost?.getAutomationTarget() as
          | { tabId: string; url?: string; documentGeneration?: number }
          | undefined;
        const targetTabId = automationTarget?.tabId;
        if (!soleHost || !targetTabId) {
          // Unbound authority: no ambient fallback. Agent sessions must explicitly
          // provision a target via antifan.cli.startSession, which creates a dedicated
          // background agent tab. Return undefined so unbound tools fail-closed instead
          // of capturing the user's active tab.
          return { lease, projectId, workspaceId, browserTarget: undefined };
        }
        return {
          lease,
          projectId,
          workspaceId,
          browserTarget: {
            projectId,
            workspaceId,
            runtimeId: lease.runtimeId,
            tabId: targetTabId,
            browserEpoch: 1,
            documentGeneration:
              typeof soleHost.getDocumentGeneration === 'function'
                ? soleHost.getDocumentGeneration(targetTabId)
                : 1,
            url: automationTarget?.url,
          },
        };
      },
      plane.runs.attachments,
      '127.0.0.1',
      plane
    );
    bridgeServer.setControlPlane(plane);
    bridgeServer.setCloseAdmission(closeReservations);
    // Mint routing: a terminal's agent anchor must be created on the window that owns
    // the terminal and stamped with the terminal's own capsule — never the bootstrap
    // host or the process-wide ambient capsule. A `project:<id>` claim routes to the
    // project's own window, reopened off-screen when it is closed (a session start is not web
    // work; `tabs.create`/`navigate` on a real URL surface it), and is
    // refused (typed) when no window can own it. See `createBridgeMintHostResolver`.
    bridgeServer.setMintHostResolver(createBridgeMintHostResolver({
      hostForTab: (tabId) => tabAuthorities.hostForTab(tabId) ?? null,
      hostForOwnerKey: (ownerKeyValue) => hostForOwnerKey(ownerKeyValue),
      sessionCapsuleId: (terminalSessionId) => terminalManager.sessionCapsuleId(terminalSessionId),
      sessionOwnerKey: (terminalSessionId) => terminalManager.sessionOwnerKey(terminalSessionId),
      capsuleExists: (capsuleId) => capsuleManager?.list().some((c) => c.id === capsuleId) === true,
      projectCapsuleId: (projectId) => resolveProjectAssignment(projectId)?.capsuleId,
      capsuleProjectId: (capsuleId) => capsuleManager?.list().find((c) => c.id === capsuleId)?.projectId || undefined,
      ensureProjectHost: async (projectId) => {
        if (!isKnownProjectId(projectId)) return null;
        const { host, created } = await ensureProjectWindow({ kind: 'project', projectId }, 'agent');
        if (created) recordLifecycleEvent('project-window.reopened-off-screen', { projectId, reason: 'agent-mint' });
        return host;
      },
      ambientHost: () => ambientHostOrThrow(),
    }));
    // Direct-RPC tab ops (switch/close/getDOM/capture/evalJS/navigate/reload/goBack/
    // goForward) act on the window's host that owns the resolved tab — not the
    // bootstrap host. Without this seam a minted tab living on a second window is
    // unreachable via RPC (TARGET_CLOSED on the wrong host, foreign-window
    // getActiveTabId defaults). This is the same authority index the mint resolver
    // consults.
    bridgeServer.setTabHostResolver((tabId) => tabAuthorities.hostForTab(tabId));
    // A pairing client that runs in a folder no project owns yet asks for its project here:
    // mint/reopen the capsule, then surface that project's window. This callback only acts on
    // the folder it is handed and never on the app's active window.
    bridgeServer.setWorkspaceBootstrap(async (cwd) => {
      if (isShuttingDown) return null;
      if (!capsuleManager) await app.whenReady();
      if (isShuttingDown || !capsuleManager) return null;
      const resolved = await ensureProjectForWorkspace(
        {
          registry: projectRegistry,
          capsules: capsuleManager,
          dataRoot: StorageLocations.getControlPlaneDir(),
        },
        cwd,
      );
      if (!resolved) return null;
      if (!isKnownProjectId(resolved.projectId)) return resolved;
      try {
        await ensureProjectWindow({ kind: 'project', projectId: resolved.projectId }, 'agent-visible');
      } catch (err) {
        console.warn(
          '[antifan] project window for a bootstrapped session did not open:',
          err instanceof Error ? err.message : String(err),
        );
      }
      return resolved;
    });
    bridgeServer.setAgentTerminalHold(agentHoldsTerminal);
    recordBenchmark({ surface: 'startup', name: 'bridgeCtor' });
    const bridgePort = await bridgeServer.start();
    recordBenchmark({ surface: 'startup', name: 'bridgeStarted' });
    // Terminals spawned by this instance carry this instance's own endpoint identity.
    TerminalManager.getInstance().setBridgeEndpoint({ port: bridgePort, host: '127.0.0.1', pid: process.pid });

    // Windows Native Messaging Local IPC Server — re-check shutdown: the
    // bridge start above awaited, and a quit may have landed meanwhile.
    if (process.platform === 'win32' && !isShuttingDown) {
      try {
        localIpcServer = new LocalIpcServer();
        await localIpcServer.start(bridgePort, () => {
          const activeCapsule = capsuleManager?.getActive();
          const activeCapsuleId = activeCapsule ? activeCapsule.id : undefined;
          const activePartition = sharedServiceHostOrThrow().getSharedProfilePartition('clean');
          const allowedDomains = new Set<string>(DEFAULT_EXTENSION_ALLOWED_DOMAINS);
          for (const host of tabAuthorities.hosts()) {
            for (const tab of host.getTabList()) {
              if (!tab?.url) continue;
              try {
                const parsed = new URL(tab.url);
                if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
                const hostName = parsed.hostname.toLowerCase().trim();
                if (
                  hostName &&
                  !hostName.includes('*') &&
                  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/i.test(hostName)
                ) {
                  allowedDomains.add(hostName);
                }
              } catch {}
            }
          }
          const grant = bridgeServer!.issueExtensionGrant(activePartition, Array.from(allowedDomains));
          return {
            token: grant.grantToken,
            port: bridgePort,
            activeCapsuleId,
            activePartition,
          };
        }, StorageLocations.getRuntimeDir());
        console.log(`[antifan] Native Messaging Local IPC Server listening at ${localIpcServer.getSocketPath()}`);

        // Auto-register Chrome/Edge/Brave native messaging manifest on Windows
        installNativeHost(COMPANION_EXTENSION_ID).catch((err) => {
          console.warn('[antifan] Native messaging manifest registration notice:', err?.message || err);
        });
      } catch (err) {
        recordLifecycleFailure('native-messaging.start-failed', err);
      }
    }
  };
  setTimeout(() => {
    startBridgeAndIpc().catch((err) => recordLifecycleFailure('bridge-startup.failed', err));
  }, 1500);
}

app.whenReady().then(async () => {
  if (!ownsElectronInstance) return;
  recordBenchmark({ surface: 'startup', name: 'ready' });
  // Reap helper processes (spawnOwned / core-health / leader-fleet-host) that a crashed predecessor left behind. The
  // terminal daemon-host and its PTYs are excluded by owner (NEVER_SWEEP_OWNERS): they outlive main on purpose. Runs
  // before any child of this boot registers, because the marker file is rewritten from the live set on the first
  // registration. A new spawnOwned owner must be named here, or its orphans are skipped forever.
  await ProcessRegistry.getInstance()
    .sweepOrphans({ owners: ['core-health', 'spawn-owned', 'leader-fleet-host'] })
    .then((report) => recordLifecycleEvent('boot.processSweep', { ...report, errors: report.errors.length }))
    .catch((err: unknown) => recordLifecycleEvent('boot.processSweep.error', { detail: String(err) }));
  try {
    profileLease = new ProfileOwnership().acquire(persistentUserData);
    // Journal the predecessor's verdict from `priorRecovery`, the snapshot taken
    // before acquire() overwrote the marker: `recovery.cleanShutdown` is this
    // boot's own state (always false here), so reading it would log a permanent
    // lie about the previous run.
    recordLifecycleEvent('boot.profile', {
      leasePid: profileLease.info.pid,
      leaseStartedAt: profileLease.info.startedAt,
      prevCleanShutdown: profileLease.priorRecovery.cleanShutdown,
      prevLastCleanShutdownAt: profileLease.priorRecovery.lastCleanShutdownAt,
      prevStartedAt: profileLease.priorRecovery.startedAt,
      prevSafeStartRecommended: profileLease.priorRecovery.safeStartRecommended,
      lifecycleLog: getLifecycleLogPath(),
    });
    bootSafeStart = !profileLease.priorRecovery.cleanShutdown;
    if (bootSafeStart) {
      console.warn('[antifan] Previous shutdown was unclean; restoring the active tab only (safe start).');
    }
  } catch (error) {
    if (error instanceof ProfileOwnershipError) {
      console.error(`[antifan] Profile is already owned: ${error.message}`);
    } else {
      console.error('[antifan] Failed to acquire profile ownership:', error);
    }
    app.exit(0);
    return;
  }
  applyOwnedPriority('main', process.pid);
  // Configure default session policies cleanly without global header tampering
  configureBrowserSessionPartition('', 'clean');
  // Colour/star are durable per-project state the registry owns: attach before the first
  // capsule sync so every registration reads the store back.
  projectRegistry.attachAppearanceStore(new ProjectPreferences(path.join(StorageLocations.getConfigDir(), PROJECT_PREFERENCES_FILE)));
  const capsuleStoragePath = path.join(StorageLocations.getConfigDir(), 'workspace-capsules.json');
  capsuleManager = new WorkspaceCapsuleManager({
    filePath: capsuleStoragePath,
    affiliationAuthority: { projectRegistry },
    compactOnLoad: true,
    onCompacted: (summary) => recordLifecycleEvent('capsules.compacted', { ...summary }),
  });
  if (!capsuleManager.getActive()) {
    const defaultDir = fs.existsSync('E:/Work') ? 'E:/Work' : (fs.existsSync('E:\\Work') ? 'E:\\Work' : process.cwd());
    capsuleManager.create('Default Workspace', defaultDir);
  }
  synchronizeCapsulesWithRegistry(capsuleManager, projectRegistry, StorageLocations.getControlPlaneDir());
  folderGroupStore = FolderGroupStore.forConfigDir(StorageLocations.getConfigDir());
  registerPreviewProtocolHandler(capsuleManager);
  await createWindow();
  recordBenchmark({ surface: 'startup', name: 'windowCreated' });

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createWindow();
    }
  });
}).catch((error) => {
  const detail = error?.stack || String(error);
  console.error('[antifan startup failed]', redactCredentials(detail));
  // Synchronous: app.exit follows at once, and an Explorer launch has no console to read.
  recordLifecycleEvent('startup.failed', { detail }, { sync: true });
  app.exit(1);
});

export const LIFECYCLE_HEARTBEAT_MS = 5000;
export const LIFECYCLE_HEARTBEAT_IDLE_MS = 30_000;

export interface LifecycleHeartbeatController {
  start(): void;
  stop(): void;
  notifyWindowActive(): void;
  currentIntervalMs(): number;
}

export function createLifecycleHeartbeatController(options: {
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  isIdle: () => boolean;
  onBeat: (meta: { nowMs: number; lagMs: number; intervalMs: number; idle: boolean }) => void;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, ms: number) => NodeJS.Timeout;
  clearTimeoutFn?: (handle: NodeJS.Timeout) => void;
}): LifecycleHeartbeatController {
  const activeMs = options.activeIntervalMs ?? LIFECYCLE_HEARTBEAT_MS;
  const idleMs = options.idleIntervalMs ?? LIFECYCLE_HEARTBEAT_IDLE_MS;
  const nowFn = options.now ?? Date.now;
  const scheduleTimeout = options.setTimeoutFn ?? setTimeout;
  const cancelTimeout = options.clearTimeoutFn ?? clearTimeout;

  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let scheduledAt = 0;
  let scheduledDelayMs = activeMs;

  const scheduleNext = (delayMs: number, atMs: number): void => {
    if (!running) return;
    if (timer) {
      cancelTimeout(timer);
      timer = null;
    }
    scheduledAt = atMs;
    scheduledDelayMs = delayMs;
    timer = scheduleTimeout(() => {
      timer = null;
      if (!running) return;
      runBeat(true);
    }, delayMs);
    timer.unref?.();
  };

  const runBeat = (scheduled: boolean): void => {
    const nowMs = nowFn();
    const lagMs = scheduled ? nowMs - scheduledAt - scheduledDelayMs : 0;
    const idle = options.isIdle();
    const nextIntervalMs = idle ? idleMs : activeMs;
    options.onBeat({ nowMs, lagMs, intervalMs: scheduledDelayMs, idle });
    scheduleNext(nextIntervalMs, nowMs);
  };

  return {
    start(): void {
      if (running) return;
      running = true;
      runBeat(false);
    },
    stop(): void {
      running = false;
      if (timer) {
        cancelTimeout(timer);
        timer = null;
      }
    },
    notifyWindowActive(): void {
      if (!running) return;
      if (scheduledDelayMs <= activeMs) return;
      scheduleNext(activeMs, nowFn());
    },
    currentIntervalMs(): number {
      return scheduledDelayMs;
    },
  };
}

let lifecycleHeartbeatController: LifecycleHeartbeatController | null = null;
let lifecycleHeartbeatFocusHooked = false;
let mainHangWatchdog: HangWatchdog | null = null;

function notifyLifecycleHeartbeatActive(): void {
  lifecycleHeartbeatController?.notifyWindowActive();
}

function hasActiveAutomationOrAgentLease(): boolean {
  if (latestRunStates.some((r) => r.state === 'running' && !r.stale)) return true;
  try {
    if (controlPlane && controlPlane.runs.attachments.getActiveRecordIds().size > 0) return true;
  } catch {}
  try {
    for (const host of tabAuthorities.hosts()) {
      if (host.getAutomationTabId()) return true;
    }
  } catch {}
  return false;
}

/**
 * Absolute-epoch heartbeat. The next boot bounds the death window from the last beat
 * instead of inferring one: a journal that stops mid-run with no shutdown.step line
 * means the process was ended from outside, while a stop immediately after a step
 * names the step it was inside. Every line carries `ts` in epoch milliseconds so the
 * gap is computable without guessing a timezone.
 *
 * When every BrowserWindow is hidden/minimized and no automation or agent lease is
 * active, cadence relaxes from 5s to 30s to avoid waking `webContents.getAllWebContents()`
 * while idle; focusing or showing any window immediately restores the 5s cadence.
 */
function startLifecycleHeartbeat(): void {
  if (lifecycleHeartbeatController) return;
  const heartbeatLogState = createHeartbeatLogState();
  let hasPrevBeat = false;
  lifecycleHeartbeatController = createLifecycleHeartbeatController({
    activeIntervalMs: LIFECYCLE_HEARTBEAT_MS,
    idleIntervalMs: LIFECYCLE_HEARTBEAT_IDLE_MS,
    isIdle: () => areAllBrowserWindowsHiddenOrMinimized() && !hasActiveAutomationOrAgentLease(),
    onBeat: ({ nowMs, lagMs }) => {
      if (hasPrevBeat) {
        perfBeatLagWindow.record(lagMs);
      }
      hasPrevBeat = true;
      let tabCount: number | null = null;
      let webContentsCount: number | null = null;
      try {
        const hosts = tabAuthorities.hosts();
        tabCount = hosts.length > 0 ? hosts.reduce((acc, h) => acc + (typeof h.getTabCount === 'function' ? h.getTabCount() : h.getTabList().length), 0) : null;
      } catch {}
      try { webContentsCount = webContents.getAllWebContents().length; } catch {}
      const journalDecision = shouldJournalHeartbeat(heartbeatLogState, {
        nowMs,
        lagMs,
        tabCount,
        webContentsCount,
      });
      if (!journalDecision.emit) return;
      const memory = process.memoryUsage();
      recordLifecycleEvent('heartbeat', {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        tabCount,
        webContentsCount,
        beatLagMs: lagMs,
        ...(journalDecision.suppressedBeats > 0 ? { suppressedBeats: journalDecision.suppressedBeats } : {}),
      });
    },
  });
  if (!lifecycleHeartbeatFocusHooked) {
    lifecycleHeartbeatFocusHooked = true;
    app.on('browser-window-focus', () => {
      notifyLifecycleHeartbeatActive();
    });
  }
  lifecycleHeartbeatController.start();
}

function startMainHangWatchdog(): void {
  if (mainHangWatchdog) return;
  const diagDir = path.join(StorageLocations.getRuntimeDir(), 'perf');
  mainHangWatchdog = new HangWatchdog({
    intervalMs: DEFAULT_WATCHDOG_INTERVAL_MS,
    thresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    maxIncidents: 64,
    sample: () => {
      const mem = process.memoryUsage();
      let rendererProcesses = 0;
      try {
        rendererProcesses = app.getAppMetrics().filter((m) => m.type === 'Tab').length;
      } catch {}
      const { leaderWorkers } = sampleTerminalAndWorkerCounts();
      const rawResources = typeof process.getActiveResourcesInfo === 'function'
        ? process.getActiveResourcesInfo()
        : [];
      const activeResourceKinds: Record<string, number> = {};
      for (const kind of rawResources) {
        activeResourceKinds[kind] = (activeResourceKinds[kind] ?? 0) + 1;
      }
      return {
        rssMb: Math.round(mem.rss / (1024 * 1024)),
        heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
        activeResources: rawResources.length,
        activeResourceKinds,
        rendererProcesses,
        agentProcessCount: leaderWorkers ?? 0,
      };
    },
    onIncident: (incident) => {
      appendHangIncident(diagDir, incident);
      recordLifecycleEvent('main.hang', {
        gapMs: incident.gapMs,
        stalledMs: incident.stalledMs,
        thresholdMs: incident.thresholdMs,
        rssMb: incident.sample?.rssMb ?? null,
        rendererProcesses: incident.sample?.rendererProcesses ?? null,
      });
    },
    onSleepGap: (gap) => {
      recordLifecycleEvent('main.sleepGap', {
        gapMs: gap.gapMs,
        reason: gap.reason,
      });
    },
  });
  mainHangWatchdog.start();
}

/** How many terminals the commit warning names: enough to pick from, short enough to read. */
const COMMIT_ALARM_HOLDERS = 5;
/**
 * Longest the warning waits for the process table. Under commit exhaustion a PowerShell probe has
 * taken over 15 s (daemon-spawner.ts), so past this the warning shows without the list.
 */
const COMMIT_ALARM_HOLDERS_DEADLINE_MS = 5_000;

/**
 * The running terminals holding the most private memory, read from the process table when the
 * alarm fires; null when the table could not be read in time. Each shell's whole tree counts, so an
 * agent terminal carries its `omp.exe` and whatever that agent started.
 */
async function terminalMemoryHolders(): Promise<TerminalMemoryHolder[] | null> {
  const { promise: deadline, resolve: expire } = Promise.withResolvers<null>();
  const timer = setTimeout(() => expire(null), COMMIT_ALARM_HOLDERS_DEADLINE_MS);
  const rows = await Promise.race([snapshotProcessMemory(COMMIT_ALARM_HOLDERS_DEADLINE_MS).catch(() => null), deadline]);
  clearTimeout(timer);
  if (!rows) return null;
  const sessions = TerminalManager.getInstance().listSessions() as SessionSummary[];
  const roots = sessions.flatMap((s) => (s.state === 'running' && typeof s.shellPid === 'number'
    ? [{ id: s.id, name: s.name, shellPid: s.shellPid }]
    : []));
  return rankTerminalHolders(rows, roots, COMMIT_ALARM_HOLDERS);
}

/**
 * Warns while the user can still act when Windows is about to run out of commit: the terminal
 * daemon holding every shell is often the process an exhausted system ends (see commit-pressure.ts).
 * The warning names the terminals worth closing, largest first.
 */
function startCommitPressureAlarm(): void {
  try {
    cleanupStalePidTempFiles([path.join(StorageLocations.getRuntimeDir(), COMMIT_PRESSURE_STATE_FILE)]);
  } catch {}
  const detail = (r: CommitReading) => ({
    chargeBytes: r.chargeBytes,
    limitBytes: r.limitBytes,
    maxLimitBytes: r.maxLimitBytes,
    headroomBytes: r.headroomBytes,
  });
  const showAlarm = async (r: CommitReading): Promise<void> => {
    const holders = await terminalMemoryHolders();
    recordLifecycleEvent('commitPressure.holders', {
      readable: holders !== null,
      holders: (holders ?? []).map((h) => ({ id: h.id, privateBytes: h.privateBytes, agents: h.agents, processes: h.processes })),
    });
    const list = (holders ?? []).map((h) => `• ${h.name} (${h.id}): ${formatGb(h.privateBytes)}${h.agents > 0 ? `, ${h.agents} omp.exe` : ''}`);
    await dialog.showMessageBox({
      type: 'warning',
      title: 'AntiFan — Máy sắp hết bộ nhớ',
      message: `Windows đã cấp ${formatGb(r.chargeBytes)} trên tối đa ${formatGb(r.maxLimitBytes)} bộ nhớ (RAM + pagefile).`,
      detail: 'Khi hết hẳn, Windows sẽ tắt một tiến trình bất kỳ; nếu đó là tiến trình giữ terminal thì mọi phiên terminal mất theo. '
        + (list.length > 0
          ? `Terminal giữ nhiều bộ nhớ nhất (cả cây tiến trình):\n${list.join('\n')}\n\nHãy đóng bớt các phiên này, job Whisper/python hoặc tab nặng ngay bây giờ.`
          : 'Hãy đóng bớt phiên agent, job Whisper/python hoặc tab nặng ngay bây giờ.'),
      buttons: ['Đã hiểu'],
    });
  };
  startCommitPressureWatch({
    readMemory: () => process.getSystemMemoryInfo(),
    onAlarm: (r) => {
      recordLifecycleEvent('commitPressure.alarm', detail(r));
      console.warn(`[index] system commit nearly exhausted: ${formatGb(r.chargeBytes)} of ${formatGb(r.maxLimitBytes)}`);
      showAlarm(r).catch(() => {});
    },
    onClear: (r) => recordLifecycleEvent('commitPressure.clear', detail(r)),
    onUnavailable: (reason) => recordLifecycleEvent('commitPressure.unavailable', { reason }),
    onSample: (reading, alarmed) => {
      commitPressureAlarmed = alarmed;
      publishCommitPressure(reading, alarmed);
    },
  });
}

/** The commit alarm's state at the last reading; memory pressure frees hidden pages while it holds. */
let commitPressureAlarmed = false;
let commitPressureWriteInFlight = false;
/**
 * Leaves the latest reading where processes outside Main can read it (a Leader's dispatch refuses
 * to start another agent session while headroom is under the floor). A write never throws into the
 * sampler, and a sample arriving while the previous write is still going is skipped: the next one
 * comes 10 s later.
 */
function publishCommitPressure(reading: CommitReading, alarmed: boolean): void {
  if (commitPressureWriteInFlight) return;
  commitPressureWriteInFlight = true;
  const file = path.join(StorageLocations.getRuntimeDir(), COMMIT_PRESSURE_STATE_FILE);
  void writeFileAtomicBestEffort(file, commitPressureStateBody(reading, alarmed, Date.now()))
    .finally(() => { commitPressureWriteInFlight = false; });
}

/** Stores AntiFan itself grows on the data drive, measured when a disk alarm is shown. */
const DISK_ALARM_STORES = ['baselines', 'Profile', 'runtime'] as const;
const DISK_ALARM_WALK_MAX_ENTRIES = 200_000;
const DISK_ALARM_WALK_MAX_MS = 4_000;

let stopDiskPressureWatch: (() => void) | null = null;
let deferredHousekeepingTimer: NodeJS.Timeout | null = null;
let httpCacheTrimTimer: NodeJS.Timeout | null = null;
/**
 * Warns while the owner can still act when a volume the app, the workspace, the temp dir or the
 * system pagefile live on is nearly full. Nothing is deleted: the stores listed hold QA evidence,
 * so the notice only says where the space went. The dialog shows once per raised alarm (the
 * hysteresis latch) and runs outside the sampling loop.
 */
function startDiskPressureAlarm(): void {
  try {
    cleanupStalePidTempFiles([path.join(StorageLocations.getRuntimeDir(), DISK_PRESSURE_STATE_FILE)]);
  } catch {}
  const dataRoot = StorageLocations.getDataRoot();
  const systemDrive = `${process.env.SystemDrive || 'C:'}\\`;
  const dirs = [dataRoot, path.dirname(path.resolve(dataRoot)), os.tmpdir(), ...(process.platform === 'win32' ? [systemDrive] : [])];
  const showAlarm = async (v: { path: string; freeBytes: number }): Promise<void> => {
    const sizes = await Promise.all(DISK_ALARM_STORES.map(async (name) => ({
      name,
      size: await boundedDirSize(path.join(dataRoot, name), { maxEntries: DISK_ALARM_WALK_MAX_ENTRIES, maxMs: DISK_ALARM_WALK_MAX_MS }),
    })));
    recordLifecycleEvent('diskPressure.stores', { volume: v.path, stores: sizes.map((s) => ({ name: s.name, bytes: s.size.bytes, capped: s.size.capped })) });
    const list = sizes.map((s) => `• ${path.join(dataRoot, s.name)}: ${s.size.capped ? 'ít nhất ' : ''}${formatGb(s.size.bytes)}`);
    await dialog.showMessageBox({
      type: 'warning',
      title: 'AntiFan — Ổ đĩa sắp đầy',
      message: `Ổ ${v.path} chỉ còn ${formatGb(v.freeBytes)} trống (ngưỡng cảnh báo ${formatGb(DISK_ALARM_FREE_BYTES)}).`,
      detail: 'Khi ổ đầy hẳn, mọi thao tác ghi (log, ảnh baseline, phiên agent, pagefile của Windows) sẽ lỗi và Windows có thể tắt tiến trình bất kỳ. '
        + `Các kho dữ liệu của AntiFan:\n${list.join('\n')}\n\nAntiFan không tự xóa gì vì các kho này chứa bằng chứng QA; hãy dọn các thư mục khác trên ổ này hoặc quyết định kho nào được xóa.`,
      buttons: ['Đã hiểu'],
    });
  };
  stopDiskPressureWatch = startDiskPressureWatch({
    dirs,
    onAlarm: (v) => {
      recordLifecycleEvent('diskPressure.alarm', { volume: v.path, freeBytes: v.freeBytes, floorBytes: DISK_ALARM_FREE_BYTES });
      console.warn(`[index] disk nearly full: ${v.path} has ${formatGb(v.freeBytes)} free`);
      showAlarm(v).catch(() => {});
    },
    onClear: (v) => recordLifecycleEvent('diskPressure.clear', { volume: v.path, freeBytes: v.freeBytes }),
    onSample: publishDiskPressure,
  });
}

let diskPressureWriteInFlight = false;
/** Same temp-file-and-rename publication as the commit reading, with the same in-flight skip. */
function publishDiskPressure(volumes: DiskVolumeReading[]): void {
  if (diskPressureWriteInFlight || volumes.length === 0) return;
  diskPressureWriteInFlight = true;
  const file = path.join(StorageLocations.getRuntimeDir(), DISK_PRESSURE_STATE_FILE);
  void writeFileAtomicBestEffort(file, diskPressureStateBody(Date.now(), volumes))
    .finally(() => { diskPressureWriteInFlight = false; });
}

let shutdownPromise: Promise<void> | null = null;
/**
 * Bound on one teardown step. The committed shutdown is awaited by the quit path before
 * `app.quit()`, so a step that never settles would hang the quit instead of ending it; the
 * deadline is generous enough for a real profile flush and far below a hang, so only a
 * stuck native call hits it. The signal path keeps its own, tighter 2000ms bound on the
 * whole sequence.
 */
const SHUTDOWN_STEP_DEADLINE_MS = 5_000;
/**
 * The ordered, once-only teardown. It is reached through the close coordinator's committed
 * shutdown (`commitShutdown`) — only after every native closure of an application attempt
 * succeeded — or through the forced signal path, which admits it is not graceful. The
 * coordinator owns the decision to tear services down; this owns the order it happens in.
 * Nothing here may end the application: the caller that committed the shutdown quits it.
 */
function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  // Before the first await: concurrent keep-alive checks must see a teardown in progress,
  // and nothing may start a new close while the services underneath are being disposed.
  isShuttingDown = true;
  // A hang anywhere inside it means the app never quits at all. Journaling every step is
  // what makes "a graceful quit that hung" distinguishable from "a process killed from
  // outside".
  recordLifecycleEvent('shutdown.begin', { lifecycleLog: getLifecycleLogPath() });
  const attempt = (async () => {
    const step = async (name: string, run: () => unknown): Promise<void> => {
      // Bounded: this sequence is awaited before `app.quit()`, so a native call that hangs
      // must not be able to keep the process alive forever. A step that exceeds the
      // deadline is journaled as `shutdown.step.timeout` and skipped; the ordered steps
      // after it still run, and the quit still happens.
      await runBoundedShutdownStep(name, SHUTDOWN_STEP_DEADLINE_MS, run, recordLifecycleEvent);
    };
    // First step, deliberately: if any later step hangs, these frames are already
    // terminal, so the next boot's replay cannot claim their outcome was never written.
    await step('ledger.settleInFlight', async () => {
      const settlement = await controlPlane?.ledger.settleInFlightForShutdown('graceful shutdown');
      if (settlement && settlement.pending > 0) {
        recordLifecycleEvent('ledger.settleInFlight', { ...settlement });
      }
    });
    await step('terminal.persistSync', () => TerminalManager.getInstance().persistSync());
    await step('history.persistSync', () => HistoryManager.getInstance().persistSync());
    await step('housekeeping.cleanup', () => {
      if (deferredHousekeepingTimer) {
        clearTimeout(deferredHousekeepingTimer);
        deferredHousekeepingTimer = null;
      }
      if (httpCacheTrimTimer) {
        clearInterval(httpCacheTrimTimer);
        httpCacheTrimTimer = null;
      }
      if (lifecycleHeartbeatController) {
        lifecycleHeartbeatController.stop();
        lifecycleHeartbeatController = null;
      }
      if (mainHangWatchdog) {
        mainHangWatchdog.stop();
        mainHangWatchdog = null;
      }
      controlPlane?.stopOwnerLivenessSweep();
      controlPlane?.artifacts.dispose();
      cleanupStaleChromeHistoryTempDirs();
    });
    await step('tabHost.flushAllSessions', async () => {
      await Promise.all(tabAuthorities.hosts().map((h) => h.flushAllSessions()));
    });
    await step('cookies.flushStore', () => session.defaultSession.cookies.flushStore());
    await step('tabHost.dispose', () => {
      for (const h of tabAuthorities.hosts()) h.dispose();
    });
    await step('runStateService.dispose', () => {
      runStateService?.dispose();
    });
    await step('bridgeServer.dispose', () => bridgeServer?.dispose());
    await step('localIpcServer.close', () => localIpcServer?.close());
    await step('terminal.dispose', () => TerminalManager.getInstance().dispose());
    await step('automationScheduler.stop', () => stopAutomationScheduler());
    await step('desktopNotifications.dispose', () => stopDesktopNotifications());
    stopDiskPressureWatch?.();
    stopDiskPressureWatch = null;
    try {
      profileLease?.markCleanShutdown();
      profileLease?.release();
      profileLease = null;
      recordLifecycleEvent('shutdown.clean', {});
    } catch (err) {
      recordLifecycleEvent('shutdown.markCleanShutdown.failed', { detail: String(err) });
    }
  })();
  shutdownPromise = attempt;
  // A failed teardown stays retryable. The quit gate re-runs the ordered sequence after a
  // failure (its report is refused, not cached), and a memoized rejection would answer every
  // later attempt with that same failure while the services underneath stayed half disposed —
  // a process that can never quit. The flags go back to "not shutting down" so a retry starts
  // from the top; the steps above already journaled which one threw.
  attempt.catch((err) => {
    recordLifecycleEvent('shutdown.failed', { detail: String(err) });
    if (shutdownPromise === attempt) {
      shutdownPromise = null;
      isShuttingDown = false;
    }
  });
  return attempt;
}

app.on('window-all-closed', () => {
  recordLifecycleEvent('window-all-closed', {});
  // Reached only when a window was destroyed despite the close guard (e.g. a renderer crash took
  // it). Quitting there would discard the run's whole artifact, so the benchmark keeps the process
  // alive and records the fact loudly instead — a run with no window is a finding, not a reason to
  // lose the measurement.
  if (refusesWindowClose()) {
    recordLifecycleEvent('window-all-closed.ignored', { reason: 'benchmark keep-alive' });
    console.warn('[antifan] Benchmark mode: window-all-closed ignored; the run continues without a window.');
    return;
  }
  // No `app.quit()` of its own: this is the same application gate as an explicit Quit, so a
  // refusal here leaves the process — and everything the user is still working in — exactly as
  // it was. Electron does not emit this event during `app.quit()`, so the guarded entries stay
  // the last browser shell going away (`handleShellClosed`) and `before-quit`.
  requestApplicationQuit('window-all-closed');
});

let isShuttingDown = false;
// Set by the `will-quit` listener below: the platform delivered the quit. The force-exit
// watchdog exists for a platform that never delivers it, so a delivered event disarms the kill.
let willQuitDelivered = false;
app.on('before-quit', (event) => {
  const committed = closeCoordinator.hasCommittedShutdown();
  recordLifecycleEvent('before-quit', { committed, applicationPhase: closeCoordinator.applicationPhase() });
  // A committed teardown is this process quitting itself: letting the event through is what
  // actually ends it, and by then every window that could veto it was already closed through
  // the coordinator, so the platform's own close pass has nothing left to destroy.
  if (committed) return;
  // Synchronously, before anything awaits: an unprevented `before-quit` starts closing every
  // window on its own, which is exactly the destruction the gate exists to decide. A repeated
  // Quit coalesces into the attempt already running rather than racing it.
  event.preventDefault();
  requestApplicationQuit('before-quit');
});
app.on('will-quit', () => {
  willQuitDelivered = true;
  controlPlane?.stopOwnerLivenessSweep();
  recordLifecycleEvent('will-quit', { committed: closeCoordinator.hasCommittedShutdown() });
  // Synchronous and idempotent, deliberately: the committed teardown already flushed and
  // disposed everything, so there is no asynchronous work left for a guarded re-entry to
  // await. It stays as the last line of defence for an exit that reached the platform
  // without an orderly teardown (an OS-initiated quit).
  bridgeServer?.dispose();
  stopAutomationScheduler();
  stopLeaderFleetHost();
  stopDesktopNotifications();
  for (const h of tabAuthorities.hosts()) {
    h.dispose();
  }
  profileLease?.release();
  profileLease = null;
  benchmarkStopEventLoop?.();
  recordBenchmark({ surface: 'startup', name: 'shutdown' });
  stopProcessMetricsSampling();
  stopHotProcessReporting();
  recordProcessMetrics('atShutdown', true);
});

/**
 * Arm the last-resort exit for a shutdown that has already committed to ending this process.
 * Nothing is left to decide by then: the only remaining failure is a platform that never
 * delivers the quit, which would leave the process alive with no window and no feedback. The
 * timer is unref'd so it can never be the thing holding the event loop open.
 *
 * A delivered `will-quit` falsifies that premise, so the watchdog yields to it: the platform is
 * not stuck, it asked, and a listener vetoed the quit — which is how a vetoed quit is supposed
 * to work. Killing the process there would discard state the veto exists to protect, and it
 * would journal `shutdown.forceExit` for a teardown that was, in fact, graceful.
 */
function armForceExitWatchdog(reason: string): NodeJS.Timeout {
  const forceTimer = setTimeout(() => {
    if (willQuitDelivered) return;
    // A silent exit: no clean marker is written, because shutdown() never reached it.
    recordLifecycleEvent('shutdown.forceExit', { code: 1, reason });
    process.exit(1);
  }, 2000);
  forceTimer.unref?.();
  return forceTimer;
}

let isSignalExiting = false;
function handleSignal(signal: NodeJS.Signals): void {
  recordLifecycleEvent('signal', { signal, alreadyExiting: isSignalExiting });
  if (isSignalExiting) return;
  isSignalExiting = true;
  isShuttingDown = true;
  const forceTimer = armForceExitWatchdog('shutdown did not finish within 2000ms');
  shutdown().finally(() => {
    clearTimeout(forceTimer);
    recordLifecycleEvent('shutdown.complete', { code: 0 });
    process.exit(0);
  });
}

process.on('SIGINT', handleSignal);
process.on('SIGTERM', handleSignal);

/** One window as the live probe sees it: presentation, authority and tabs together. */
export interface ProjectWindowProbeEntry {
  ownerKey: string;
  owner: WindowOwner;
  title: string;
  pathLabel?: string;
  windowId: number;
  visible: boolean;
  focused: boolean;
  hostOwnerKey: string;
  hostOwnerLabel: string;
  tabIds: string[];
  activeTabId: string;
  identity: ProjectWindowIdentity;
  terminalCwd: string;
  terminalCwdSource: string;
}

/** A window's authority and tabs, or the empty projection when it has no host yet. */
function describeShellForProbe(shell: ProjectWindowShell): ProjectWindowProbeEntry {
  const host = tabAuthorities.hostForShell(shell);
  const terminal = host
    ? host.resolveTerminalCreationTarget()
    : { cwd: '', source: 'no-host' };
  return {
    ownerKey: ownerKey(shell.owner),
    owner: shell.owner,
    title: shell.title,
    ...(shell.pathLabel ? { pathLabel: shell.pathLabel } : {}),
    windowId: shell.window.id,
    visible: shell.presentingWindow.isVisible(),
    focused: shell.presentingWindow.isFocused(),
    hostOwnerKey: host?.windowOwnerKey() ?? '',
    hostOwnerLabel: host?.windowOwnerLabel() ?? '',
    tabIds: host?.getTabList().map((tab) => tab.id) ?? [],
    activeTabId: host?.getActiveTabId() ?? '',
    identity: host?.projectWindowIdentity() ?? {
      owner: shell.owner,
      title: shell.title,
      ...(shell.pathLabel ? { pathLabel: shell.pathLabel } : {}),
    },
    terminalCwd: terminal.cwd,
    terminalCwdSource: terminal.source,
  };
}

/**
 * Live-process inspection seam for the multi-window probe
 * (`scripts/probe-project-windows.cjs`). Every function drives the shipping path — the
 * same factory, the same directory, the same close gate — so the probe's evidence is
 * this process's real behaviour rather than a second implementation of it that could
 * pass while the app fails.
 */
export const projectWindowAuthority = {
  /** Windows the process currently owns, as the quit gate counts them. */
  browserShellCount(): number {
    return projectWindows?.browserShellCount() ?? 0;
  },
  /** Chrome channels registered in this process, from the router's own ledger. */
  registeredChromeChannels(): readonly string[] {
    return listRegisteredChromeChannels();
  },
  snapshot(): ProjectWindowProbeEntry[] {
    return liveProjectShells().map(describeShellForProbe);
  },
  /** Open or join a project window through the one factory, exactly as a user request does. */
  async ensureProjectWindow(owner: ProjectWindowOwner, intent: OpenIntent): Promise<ProjectWindowProbeEntry> {
    const { shell } = await ensureProjectWindow(toWindowOwner(owner), intent);
    return describeShellForProbe(shell);
  },
  /**
   * Ask a window to close the way a user does — a native close request. The shell
   * request handler (see `attachShellLifecycle`) routes it through the close coordinator,
   * which is the shipping path: no privileged shutdown, no bypass of the admission gate.
   */
  requestClose(ownerKeyValue: string): boolean {
    const shell = liveShellFor(ownerKeyValue);
    if (!shell || shell.window.isDestroyed()) return false;
    shell.window.close();
    return true;
  },
  /**
   * The coordinator's own close path, for the cases the probe cannot reach with a native
   * close request: a Quit that arrives while a run is queued, or a shell the platform
   * destroyed. Same entrypoint the shipping listeners call.
   */
  attemptClose(ownerKeyValue: string, intent: 'user' | 'quit'): Promise<CloseReport> {
    return closeCoordinator.attemptClose(ownerKeyValue, intent).then(
      (report) => {
        recordCloseReport(report);
        return report;
      },
      (err) => {
        recordLifecycleEvent('window-close.failed', { owner: ownerKeyValue, detail: String(err) });
        throw err;
      },
    );
  },
  /** Probe seam for explicit destructive close; same coordinator state machine IPC uses. */
  forceClose(ownerKeyValue: string): Promise<CloseReport> {
    return closeCoordinator.forceClose(ownerKeyValue);
  },
  /** The real sender-scoped route, with the confirmation answer supplied by the probe. */
  async forceCloseFromChrome(sender: unknown): Promise<ForceCloseWindowResult> {
    return forceCloseWindowForSender({ sender });
  },
  /** Drive the application quit gate exactly as `before-quit` and the last shell close do. */
  requestQuit(origin: string): void {
    requestApplicationQuit(origin);
  },
  /** The application attempt's state: `open` until admission is reserved, `closed` once committed. */
  applicationPhase(): ClosePhase {
    return closeCoordinator.applicationPhase();
  },
  /** The coordinator's admission snapshot: what a close currently reserves, and what it measures. */
  reservations(): { reservedTabIds: readonly string[]; reservedCount: number; inFlightOperations: number; applicationReserved: boolean } {
    const snapshot = closeReservations.snapshot();
    return { ...snapshot, reservedCount: snapshot.reservedTabIds.length };
  },
  /** Modal confirmation seam, injectable only for deterministic live-force probes. */
  setForceCloseConfirmationForProbe(callback: ((shell: { ownerKey: string; title: string }) => Promise<boolean>) | null): void {
    forceCloseConfirmationForProbe = callback;
  },
  /** The live-use port, so tests and the probe can query the exact snapshot wiring. */
  closeLiveUsePort(): CloseLiveUsePort {
    return closeLiveUsePort;
  },
  /**
   * The live control plane, so a probe can drive the shipping owners of shared work — a
   * run in a non-terminal state, an attachment binding a page — and then watch the quit
   * gate judge them. Nothing here fabricates state: every call below goes to the same
   * services the shipping paths use.
   */
  controlPlane(): ControlPlaneRuntime | null {
    return controlPlane;
  },
  /** The last coordinated quit report, or null while no quit has been attempted. */
  lastQuitReport(): QuitReport | null {
    return lastQuitReport;
  },
  /** The last close report the coordinator produced for an owner. */
  lastCloseReport(ownerKeyValue: string): CloseReport | null {
    return lastCloseReports.get(ownerKeyValue) ?? null;
  },
  /** The native window behind an owner key, so a probe can watch its events. */
  windowFor(ownerKeyValue: string): Electron.BrowserWindow | null {
    return liveShellFor(ownerKeyValue)?.window ?? null;
  },
  /**
   * The shell behind an owner key, so a probe can drive that window's own chrome surfaces
   * (toolbar, sidebar) the way its renderers do. One live window per owner key.
   */
  shellFor(ownerKeyValue: string): ProjectWindowShell | null {
    return liveShellFor(ownerKeyValue) ?? null;
  },
  /** The host that owns a tab right now, or null when no live window does. */
  hostForTab(tabId: string): NativeTabHost | null {
    return tabAuthorities.hostForTab(tabId) ?? null;
  },
  /** The host behind an owner key, or null when that window is not open. */
  hostForOwner(ownerKeyValue: string): NativeTabHost | null {
    const shell = liveShellFor(ownerKeyValue);
    return shell ? tabAuthorities.hostForShell(shell) ?? null : null;
  },
  /** Shared ProjectRegistry projection */
  projectRegistry(): ProjectRegistry {
    return projectRegistry;
  },
  /** Run capsule-registry synchronization on demand */
  synchronizeCapsulesWithRegistry(): { registeredProjects: number; registeredWorkspaces: number } {
    if (!capsuleManager) return { registeredProjects: 0, registeredWorkspaces: 0 };
    return synchronizeCapsulesWithRegistry(capsuleManager, projectRegistry, StorageLocations.getControlPlaneDir());
  },
};

export function handleProjectWebForTesting(event: unknown, request: unknown): Promise<ProjectWebState> {
  return handleProjectWeb(event, request);
}

export function getBridgeAnchorOwnerKeyForTesting(): string | null {
  return bridgeAnchorShell && !bridgeAnchorShell.window.isDestroyed() ? ownerKey(bridgeAnchorShell.owner) : null;
}

export function resetProjectWebForTesting(): void {
  bridgeAnchorShell = null;
  lastFocusedProjectShell = null;
  pendingWebSelect = undefined;
  dockStorePruned = false;
  projectDockStore = null;
  if (projectWebPushTimer) {
    clearTimeout(projectWebPushTimer);
    projectWebPushTimer = null;
  }
  for (const shell of liveProjectShells()) {
    dockIntent.clear(shell.owner.kind === 'project' ? shell.owner.projectId : '');
  }
}

