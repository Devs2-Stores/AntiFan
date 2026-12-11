const api = window.antifanStandalone;
const container = document.getElementById('terminal');
const mainPane = document.getElementById('terminal-main');
const tabsEl = document.getElementById('terminalTabs');
// Sidebar layout: the sidebar lists projects only and this strip, above the terminal, holds
// the selected project's terminals as tabs. A tab search falls back to rows in the sidebar.
const tabStripEl = document.getElementById('terminalTabStrip');
<<<<<<< HEAD
const standaloneRoot = document.querySelector('.standalone');
const tabsSidebarResizer = document.getElementById('tabsSidebarResizer');
const toggleAnimationsBtn = document.getElementById('btnToggleAnimations');
const projectSelectTrigger = document.getElementById('projectSelectTrigger');
const projectSelectDot = document.getElementById('projectSelectDot');
const projectSelectLabel = document.getElementById('projectSelectLabel');
const projectSelectCount = document.getElementById('projectSelectCount');
const projectSelectPathHint = document.getElementById('projectSelectPathHint');
const projectTriggerColorInput = document.getElementById('projectTriggerColorInput');
const projectSelectPopover = document.getElementById('projectSelectPopover') || document.querySelector('.controls');
const projectSelectBackdrop = document.getElementById('projectSelectBackdrop');
let projectSelectOpen = false;
let colorPickerPending = false;
let colorPickerPendingTimer = null;

function markColorPickerPending() {
  colorPickerPending = true;
  clearTimeout(colorPickerPendingTimer);
  colorPickerPendingTimer = setTimeout(() => {
    colorPickerPending = false;
    colorPickerPendingTimer = null;
  }, 2500);
}

/** Project whose Web tab is selected and docked. */
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
const standaloneRoot = document.querySelector('.standalone');
const tabsSidebarResizer = document.getElementById('tabsSidebarResizer');
const toggleAnimationsBtn = document.getElementById('btnToggleAnimations');

/** Project whose Web tab is selected and docked. */
=======
/** True while renderTabs places tab wraps in the strip instead of the sidebar. */
let tabStripActive = false;
/** A project picked in the sidebar that has no terminal to activate; dropped once the active tab moves. */
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
let stripSelectedGroupKey = '';
let stripSelectedAtActiveId = '';
/** Strip group key -> the tab last active in it, so returning to a project reopens that tab. */
const stripLastActiveByGroup = new Map();
/** Groups drawn by the last render, by key, for header clicks. */
let stripGroupsByKey = new Map();
/** Key of the group the strip shows, as of the last render (marks its sidebar header). */
let stripShownGroupKey = '';
/** Project whose Web tab is selected ('' = a terminal tab is shown), and the terminal active then. */
let webSelectedProjectId = '';
let webSelectedAtActiveId = '';
/** Project whose Web Hub Main currently has docked over the terminal area. */
let webDockedProjectId = '';
/** projectId -> { docked, tabCount } as last reported by Main. */
let webStateByProject = {};
let webTabBtn = null;
let webDetachBtn = null;
let webRectFrame = 0;

/** Visit every live tab wrap, in the sidebar or the strip. */
function forEachTabWrap(visit) {
  if (tabsEl) tabsEl.querySelectorAll('.terminal-tab-wrap').forEach(visit);
  if (tabStripEl) tabStripEl.querySelectorAll('.terminal-tab-wrap').forEach(visit);
}

function hasAnyTabWrap() {
  return Boolean(tabsEl?.querySelector('.terminal-tab-wrap') || tabStripEl?.querySelector('.terminal-tab-wrap'));
}

function queryTabWrap(sessionId) {
  const selector = `.terminal-tab-wrap[data-session-id="${sessionId}"]`;
  return tabsEl?.querySelector(selector) || tabStripEl?.querySelector(selector) || null;
}
const contextMenu = document.getElementById('tabContextMenu');

// `mode=popout` windows are gone: the Terminal Manager is the one terminal window, so
// every "own window" entry opens it instead of spawning a renderer variant. The flag is
// still read so a webContents that identifies as a popout cannot mint Space buttons whose
// route only admits the sidebar surface.
const urlParams = new URLSearchParams(window.location.search);
const isPopoutMode = urlParams.get('mode') === 'popout';
if (isPopoutMode) {
  document.body.classList.add('popout-mode');
}

// ---------------------------------------------------------------------------
// Shell scope: one window, one project, one workspace.
//
// Main decides which project this shell shows and which workspace its terminals
// belong to. This renderer only paints that decision, and it passes the workspace back
// explicitly when it creates a terminal: leaving the cwd implicit lets the main process
// fall back to its one global "current workspace", which is how a terminal started in
// window B lands in window A's project after focus moves.
//
// Precedence is deliberately staged. `projectWindow` is the shell-scoped projection;
// `workspacePath`/`activeWorkspace` are the older per-surface fields Main already sends.
// Neither is guessed here — an absent identity simply draws nothing.
// ---------------------------------------------------------------------------
const shellScope = {
  ownerKind: '',      // 'project' | 'unassigned' | '' while Main has not described the shell
  projectId: '',
  title: '',
  pathLabel: '',
  workspacePath: '',
};
let shellScopeChip = null;
let shellScopeTitleEl = null;
// The `+` menu is built after the header logic runs; its `const`s are unreadable until then.
let newMenuBuilt = false;

/**
 * Read the identity and workspace Main reported for this shell into `shellScope` and
 * repaint the header chip. Unrecognized shapes leave the shell scope unset rather than
 * half-populated from fields that were not meant to carry it.
 */
function applyShellScope(source) {
  const state = source && typeof source === 'object' ? source : null;
  const identity = state && state.projectWindow && typeof state.projectWindow === 'object' ? state.projectWindow : null;
  const owner = identity && identity.owner && typeof identity.owner === 'object' ? identity.owner : null;

  shellScope.ownerKind = '';
  shellScope.projectId = '';
  shellScope.title = '';
  shellScope.pathLabel = '';
  if (owner && owner.kind === 'project' && typeof owner.projectId === 'string' && owner.projectId) {
    shellScope.ownerKind = 'project';
    shellScope.projectId = owner.projectId;
    shellScope.title = typeof identity.title === 'string' ? identity.title : '';
    shellScope.pathLabel = typeof identity.pathLabel === 'string' ? identity.pathLabel : '';
  } else if (owner && owner.kind === 'unassigned') {
    shellScope.ownerKind = 'unassigned';
    shellScope.title = typeof identity.title === 'string' ? identity.title : '';
    shellScope.pathLabel = typeof identity.pathLabel === 'string' ? identity.pathLabel : '';
  }

  const scopedWorkspace = identity && typeof identity.workspacePath === 'string' && identity.workspacePath
    ? identity.workspacePath
    : '';
  const legacyWorkspace = typeof state?.workspacePath === 'string' && state.workspacePath
    ? state.workspacePath
    : (typeof state?.activeWorkspace === 'string' ? state.activeWorkspace : '');
  shellScope.workspacePath = scopedWorkspace || legacyWorkspace;

  renderShellScopeChip();
  refreshManagerHubButtons();

  // A manager shell presents terminals from many capsules and labels them by capsule, so it
  // needs the id→name index before it can name what it is showing. The picker refreshes
  // these labels when opened; project shells do not need the cross-project label map.
  if (isSharedManagerShell()) {
    void ensureCapsuleIndex().then((changed) => {
      if (changed && typeof renderTabs === 'function') renderTabs();
    });
    void ensureProjectAppearance().then((changed) => {
      if (changed && typeof renderTabs === 'function') renderTabs();
    });
  }
  if (typeof renderForMeLockUi === 'function') renderForMeLockUi();
}

/**
 * What the header chip shows for a described shell. The decision lives in one place because
 * it is what makes "Open Project" reachable at all: a project window is the only window this
 * build boots, so a chip that offered the action only in an Unassigned shell — a shell no
 * launch path creates — would leave the action unreachable in every window the user can have.
 *
 * Only the described/un-described distinction matters here. Which project to open is never
 * this renderer's decision: the request carries no id, and Main answers with its own picker.
 */
function shellScopeActionPlan(scope) {
  const described = Boolean(scope && scope.ownerKind);
  // The shared manager belongs to no single project, so a label there would only say
  // "everything"; the chip exists to name one project.
  return { chipVisible: described && scope.ownerKind !== 'unassigned', openProjectVisible: described };
}

/**
 * The header chip is a read-only label: it names what this window shows (its project, or
 * "Tất cả dự án" for the shared manager). It carries no action - "Mở dự án…" lives in the
 * strip's `+` menu next to the other create actions, so a user finds every "add something"
 * control in one place.
 */
function renderShellScopeChip() {
  const heading = document.querySelector('header .heading') || document.querySelector('.standalone header');
  if (!heading) return;
  if (!shellScopeChip) {
    shellScopeChip = document.createElement('div');
    shellScopeChip.id = 'shellScopeChip';
    shellScopeChip.className = 'shell-scope-chip';
    shellScopeChip.setAttribute('role', 'group');
    shellScopeChip.setAttribute('aria-label', 'Dự án của cửa sổ này');
    shellScopeChip.setAttribute('style', 'display:flex;align-items:center;margin-left:10px;height:20px;max-width:230px;padding:0 9px;border-radius:10px;background:rgba(148,163,184,0.10);font-size:11px;color:#cbd5e1;overflow:hidden;white-space:nowrap;');
    shellScopeTitleEl = document.createElement('span');
    shellScopeTitleEl.id = 'shellScopeTitle';
    shellScopeTitleEl.setAttribute('style', 'font-weight:600;overflow:hidden;text-overflow:ellipsis;');
    shellScopeChip.appendChild(shellScopeTitleEl);
    heading.appendChild(shellScopeChip);
  }

  const plan = shellScopeActionPlan(shellScope);
  if (!plan.chipVisible) {
    // Either Main has not described this shell (showing "Unassigned" would be this renderer
    // naming a state it cannot see) or it is the shared manager, which needs no label.
    shellScopeChip.style.display = 'none';
    shellScopeChip.removeAttribute('title');
    if (newMenuBuilt) {
      btnOpenProject.style.display = plan.openProjectVisible ? 'flex' : 'none';
      syncNewMenuToggle();
    }
    return;
  }

  const title = shellScope.title || (shellScope.ownerKind === 'project' ? shellScope.projectId : 'Unassigned');
  shellScopeChip.style.display = 'flex';
  shellScopeChip.classList.remove('unassigned');
  shellScopeChip.title = shellScope.pathLabel ? `${title} — ${shellScope.pathLabel}` : title;
  shellScopeTitleEl.textContent = title;
  if (newMenuBuilt) {
    btnOpenProject.style.display = plan.openProjectVisible ? 'flex' : 'none';
    syncNewMenuToggle();
  }
}

/**
 * The explicit user intention to open a project. It never carries a project id: which
 * project the user meant is Main's answer to give, and a renderer that sent its own window's
 * id would turn "open another project" into "focus the one I am already in". The outcome is
 * reported from what Main answers, never inferred from the click.
 *
 * The "+" menu's "Mở dự án…" means "open a project by its folder", so `pickFolder: true`
 * asks Main to go straight to the native folder chooser. The stored-inventory picker stays
 * reachable from the app-menu "Mở dự án…" (Ctrl+Shift+O), which is the route that names an
 * existing project.
 */
async function openProjectFromScope() {
  if (!api?.openProject) {
    reportShellScope('preload thiếu openProject', true);
    return;
  }
  try {
    const result = await api.openProject(undefined, { pickFolder: true });
    const status = result && typeof result === 'object' ? result.status : '';
    if (status === 'OPENED') reportShellScope(`Đã mở ${result.projectId}`, false);
    else if (status === 'FOCUSED') reportShellScope(`Đã chuyển tới ${result.projectId}`, false);
    else if (status === 'FAILED') reportShellScope(projectOpenFailureText(result.reason), true);
    // CANCELLED needs no message: the user closed the picker themselves.
  } catch (err) {
    reportShellScope(err instanceof Error ? err.message : String(err), true);
  }
}

/**
 * A refusal in the user's language. Main answers with the machine reason it recorded, which
 * is the right value on the wire and the wrong thing to show next to a button, so the codes
 * this surface can cause are named here and anything else is shown verbatim rather than
 * replaced by a guess.
 */
function projectOpenFailureText(reason) {
  if (reason === 'PROJECT_FOLDER_INVALID') return 'Thư mục không hợp lệ hoặc không truy cập được';
  if (reason === 'AMBIGUOUS_PROJECT_FOLDER') return 'Nhiều dự án cùng dùng thư mục này';
  if (reason === 'UNKNOWN_PROJECT') return 'Dự án này không còn tồn tại';
  if (reason === 'INVALID_PROJECT_ID') return 'Mã dự án không hợp lệ';
  return typeof reason === 'string' && reason ? reason : 'không rõ nguyên nhân';
}

/**
 * Report the last Open Project outcome through the panel's own notice. The chip is hidden
 * for a shell Main has not described, so an outcome painted there could be invisible; the
 * notice exists whatever the header knows.
 */
function reportShellScope(message, isError) {
  showTerminalNotice(message, isError ? 'error' : 'success');
}

let terminalNoticeEl = null;
let terminalNoticeTimer = null;

/**
 * Box treatment shared by every notice tone; only the three colour declarations differ, so a
 * notice that moves from "opening…" to a refusal repaints instead of keeping the colour of
 * the step before it. Inline like the chip's own container: the notice must be readable even
 * when the stylesheet that ships with the panel is not what painted this shell.
 */
const TERMINAL_NOTICE_BASE_STYLE = 'position:fixed;top:10px;right:12px;z-index:60;max-width:min(440px,70%);'
  + 'padding:8px 10px;border-radius:8px;font-size:11px;line-height:1.35;'
  + 'box-shadow:0 6px 18px rgba(0,0,0,0.35);display:none;pointer-events:none;word-break:break-word;';

/** A refusal (the default), a completed move, and a step still in flight. */
const TERMINAL_NOTICE_TONES = {
  error: 'border:1px solid rgba(248,113,113,0.55);background:rgba(69,10,10,0.94);color:#fecaca;',
  success: 'border:1px solid rgba(74,222,128,0.5);background:rgba(6,45,26,0.94);color:#bbf7d0;',
  info: 'border:1px solid rgba(148,163,184,0.5);background:rgba(15,23,42,0.94);color:#cbd5e1;',
};

/**
 * Show a terminal-command outcome inside the panel the command was issued from.
 *
 * The shell chip is not a usable surface for this: Main hides it outright for a shell whose owner
 * it has not described (`renderShellScopeChip`), so a refusal reported there can be painted into an
 * element the user cannot see. This notice is created on demand in the panel itself, so it exists
 * whether or not the header knows what the shell belongs to.
 */
function showTerminalNotice(message, tone) {
  if (!terminalNoticeEl) {
    terminalNoticeEl = document.createElement('div');
    terminalNoticeEl.id = 'terminalNotice';
    terminalNoticeEl.setAttribute('role', 'status');
    document.body.appendChild(terminalNoticeEl);
  }
  const toneStyle = TERMINAL_NOTICE_TONES[tone] || TERMINAL_NOTICE_TONES.error;
  terminalNoticeEl.setAttribute('style', TERMINAL_NOTICE_BASE_STYLE + toneStyle);
  terminalNoticeEl.textContent = message;
  terminalNoticeEl.style.display = 'block';
  clearTimeout(terminalNoticeTimer);
  terminalNoticeTimer = setTimeout(() => {
    if (terminalNoticeEl) terminalNoticeEl.style.display = 'none';
  }, 8000);
}

let bridgeHealthChipEl = null;
let bridgeHealthBannerEl = null;
let bridgePollInterval = null;
let bridgeStatusUnsubscribe = null;
const BRIDGE_DISMISSED_KEY = 'antifan.bridgeHealth.dismissed';

const BRIDGE_CHIP_BASE_STYLE =
  'display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer;user-select:none;font-family:inherit;line-height:1.2;';

const BRIDGE_CHIP_TONES = {
  listening: 'border:1px solid rgba(74,222,128,0.5);background:rgba(6,45,26,0.94);color:#bbf7d0;',
  degraded: 'border:1px solid rgba(251,191,36,0.55);background:rgba(69,45,10,0.94);color:#fef08a;',
  down: 'border:1px solid rgba(248,113,113,0.55);background:rgba(69,10,10,0.94);color:#fecaca;',
};

/**
 * Creates and updates the bridge health chip in header .header-actions.
 * Always rendered (including listening), carrying port + client count in tooltip,
 * showing lastFailure.code when degraded/down, clicking re-invokes getBridgeStatus.
 */
function renderBridgeChip(report) {
  if (!report || typeof report !== 'object') return;

  const headerActions = document.querySelector('header .header-actions') || document.querySelector('.header-actions');
  if (!headerActions) return;

  if (!bridgeHealthChipEl) {
    bridgeHealthChipEl = headerActions.querySelector('#bridgeHealthChip');
    if (!bridgeHealthChipEl) {
      bridgeHealthChipEl = document.createElement('button');
      bridgeHealthChipEl.id = 'bridgeHealthChip';
      bridgeHealthChipEl.setAttribute('type', 'button');
      bridgeHealthChipEl.className = 'bridge-health-chip';
      bridgeHealthChipEl.textContent = '● Bridge';
    }
  }
  bridgeHealthChipEl.onclick = () => {
    void refreshBridgeStatus();
  };

  // Prepend into header .header-actions: exactly one instance, at the beginning
  if (headerActions.firstChild !== bridgeHealthChipEl) {
    headerActions.insertBefore(bridgeHealthChipEl, headerActions.firstChild);
  }

  // Tones
  let chipTone = BRIDGE_CHIP_TONES.listening;
  if (report.state === 'down') {
    chipTone = BRIDGE_CHIP_TONES.down;
  } else if (report.state === 'degraded' || (report.clientFailures && report.clientFailures.count > 0)) {
    chipTone = BRIDGE_CHIP_TONES.degraded;
  }
  bridgeHealthChipEl.setAttribute('style', BRIDGE_CHIP_BASE_STYLE + chipTone);

  // Tooltip carries port + client count, shows lastFailure.code when degraded/down
  const port = typeof report.port === 'number' ? report.port : (report.port || 0);
  const clientCount = typeof report.clientCount === 'number' ? report.clientCount : (report.clientCount || 0);
  let tooltip = `Port: ${port}, Clients: ${clientCount}`;
  const failureCode = report.lastFailure?.code || report.reasonCode;
  if (report.state !== 'listening' && failureCode) {
    tooltip += ` (${failureCode})`;
  }
  bridgeHealthChipEl.title = tooltip;
  bridgeHealthChipEl.setAttribute('title', tooltip);
  bridgeHealthChipEl.textContent = '● Bridge';
}

/**
 * Signature rule: `state | lastFailure.code | hasClientFailures` (no timestamps).
 */
function getBridgeDismissSignature(report) {
  const state = report?.state || '';
  const code = report?.lastFailure?.code || report?.reasonCode || '';
  const hasClientFailures = Boolean(report?.clientFailures && report.clientFailures.count > 0);
  return `${state}|${code}|${hasClientFailures}`;
}

/**
 * Maintains exactly one #bridgeHealthBanner as the first child of main.standalone with role="alert".
 * Shown only while report.state !== 'listening' || report.clientFailures.count > 0.
 * Recovery to listening removes banner and clears stored signature.
 */
function renderBridgeBanner(report) {
  if (!report || typeof report !== 'object') return;

  const main = document.querySelector('main.standalone') || document.querySelector('.standalone');
  if (!main) return;

  // Listening with no client failures in the recency window is the healthy
  // state: any banner from an earlier condition is removed and its dismissal
  // cleared so a future outage surfaces fresh.
  const isHealthy =
    report.state === 'listening' && !(report.clientFailures && report.clientFailures.count > 0);
  if (isHealthy) {
    if (bridgeHealthBannerEl) {
      bridgeHealthBannerEl.remove();
      bridgeHealthBannerEl = null;
    }
    const existing = main.querySelector('#bridgeHealthBanner');
    if (existing) existing.remove();
    try {
      window.localStorage?.removeItem(BRIDGE_DISMISSED_KEY);
    } catch {}
    return;
  }

  // Dismissal check
  const signature = getBridgeDismissSignature(report);
  let dismissed = null;
  try {
    dismissed = window.localStorage?.getItem(BRIDGE_DISMISSED_KEY);
  } catch {}

  if (dismissed === signature) {
    // Dismissed signature stays dismissed across pushes of the same condition
    if (bridgeHealthBannerEl) {
      bridgeHealthBannerEl.remove();
      bridgeHealthBannerEl = null;
    }
    const existing = main.querySelector('#bridgeHealthBanner');
    if (existing) existing.remove();
    return;
  }

  // Determine branch message
  let message = '';
  let bannerClass = '';
  if (report.state === 'down') {
    const code = report.reasonCode || report.lastFailure?.code || 'UNKNOWN';
    message = `Bridge MCP không hoạt động — agent không thể điều khiển trình duyệt (${code})`;
    bannerClass = 'bridge-banner-down';
  } else if (report.state === 'degraded') {
    const code = report.lastFailure?.code || report.reasonCode || 'UNKNOWN';
    message = `Bridge MCP đang suy giảm — ${code}`;
    bannerClass = 'bridge-banner-degraded';
  } else if (report.clientFailures && report.clientFailures.count > 0) {
    const count = report.clientFailures.count;
    const sessionId = report.clientFailures.latest?.terminalSessionId;
    message = sessionId
      ? `${count} MCP client kết nối thất bại trong 2 phút qua — server vẫn đang lắng nghe (${sessionId})`
      : `${count} MCP client kết nối thất bại trong 2 phút qua — server vẫn đang lắng nghe`;
    bannerClass = 'bridge-banner-client-failures';
  }

  if (!bridgeHealthBannerEl) {
    bridgeHealthBannerEl = main.querySelector('#bridgeHealthBanner');
    if (!bridgeHealthBannerEl) {
      bridgeHealthBannerEl = document.createElement('div');
      bridgeHealthBannerEl.id = 'bridgeHealthBanner';
    }
  }
  bridgeHealthBannerEl.setAttribute('role', 'alert');

  bridgeHealthBannerEl.className = `bridge-health-banner ${bannerClass}`;

  // Content
  let textSpan = bridgeHealthBannerEl.querySelector('.bridge-health-banner-text');
  if (!textSpan) {
    textSpan = document.createElement('span');
    textSpan.className = 'bridge-health-banner-text';
    bridgeHealthBannerEl.appendChild(textSpan);
  }
  textSpan.textContent = message;

  let closeBtn = bridgeHealthBannerEl.querySelector('.bridge-health-banner-close');
  if (!closeBtn) {
    closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'bridge-health-banner-close';
    closeBtn.setAttribute('aria-label', 'Đóng thông báo');
    closeBtn.textContent = '✕';
    bridgeHealthBannerEl.appendChild(closeBtn);
  }
  closeBtn.onclick = () => {
    try {
      window.localStorage?.setItem(BRIDGE_DISMISSED_KEY, signature);
    } catch {}
    if (bridgeHealthBannerEl) {
      bridgeHealthBannerEl.remove();
      bridgeHealthBannerEl = null;
    }
  };
  // Inserted once as first child of main.standalone
  if (main.firstChild !== bridgeHealthBannerEl) {
    main.insertBefore(bridgeHealthBannerEl, main.firstChild);
  }
}

/**
 * Re-invokes getBridgeStatus and paints chip & banner.
 */
async function refreshBridgeStatus() {
  if (typeof api?.getBridgeStatus !== 'function') return;
  try {
    const report = await api.getBridgeStatus();
    if (report && typeof report === 'object') {
      renderBridgeChip(report);
      renderBridgeBanner(report);
    }
  } catch (err) {
    console.error('[bridge-health] refreshBridgeStatus error:', err);
  }
}

if (typeof api?.onBridgeStatus === 'function') {
  try {
    bridgeStatusUnsubscribe = api.onBridgeStatus((report) => {
      if (report && typeof report === 'object') {
        renderBridgeChip(report);
        renderBridgeBanner(report);
      }
    });
  } catch (err) {
    console.error('[bridge-health] onBridgeStatus subscription error:', err);
  }
}

window.renderBridgeChip = renderBridgeChip;
window.renderBridgeBanner = renderBridgeBanner;
window.refreshBridgeStatus = refreshBridgeStatus;
window.getBridgeDismissSignature = getBridgeDismissSignature;

/**
 * Run a terminal-creation request against Main and say why nothing appeared when it refuses.
 *
 * Session creation lives on the main side, so a rejection is the only explanation this renderer
 * ever gets: ignoring it made the button inert with nothing said anywhere, which is a dead click
 * the user has no way to diagnose.
 */
async function createTerminal() {
  if (!api?.newTerminal) {
    showTerminalNotice('Không tạo được Terminal: preload thiếu newTerminal');
    return;
  }
  try {
    // No cwd: Main resolves the folder from this window's current project, the same moment it
    // picks the capsule and owner. The shell scope here is a boot-time snapshot, so sending its
    // path would open a new project's terminal in the folder the window booted with.
    await api.newTerminal();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    showTerminalNotice(`Không tạo được Terminal: ${message}`);
    console.error('[terminal] newTerminal refused:', message);
  }
}

// ---------------------------------------------------------------------------
// Terminal tab-strip layout: horizontal strip (default) <-> vertical sidebar.
//
// The durable preference is owned by the main process: it is validated by
// `applyTerminalTabPrefs()` in native-tab-host.ts, persisted into saved-tabs.json
// as `terminalTabLayout` / `terminalSidebarWidth`, and echoed back on boot inside
// `GET_INITIAL_STATE.terminalTabPrefs`. This renderer only paints that preference
// and asks for changes over TERMINAL_CHANNELS.SET_TAB_PREFS. It deliberately keeps
// no local copy, so a docked surface and a popout window cannot drift apart.
//
// The layout itself is pure CSS: `.standalone.tabs-sidebar` turns the root into a
// 3-column grid (tab column | resizer | terminal) whose first track is
// `var(--term-sidebar-w)`. The tab DOM is never restructured, which is why drag
// reordering and every existing tab interaction keep working in both layouts.
//
// Declared here, above `renderTabs`/`bootstrapTerminalState`, because both read
// the active layout during boot; a later `let` would put them in the temporal
// dead zone on the first render.
// ---------------------------------------------------------------------------
const TERMINAL_SIDEBAR_MIN_WIDTH = 140;
const TERMINAL_SIDEBAR_MAX_WIDTH = 400;
const TERMINAL_SIDEBAR_DEFAULT_WIDTH = 220;

const standaloneRoot = document.querySelector('.standalone');
const tabsSidebarResizer = document.getElementById('tabsSidebarResizer');
const terminalTabLayoutBtn = document.getElementById('btnTerminalTabLayout');
const toggleAnimationsBtn = document.getElementById('btnToggleAnimations');

let terminalTabLayout = 'horizontal';
let terminalSidebarWidth = TERMINAL_SIDEBAR_DEFAULT_WIDTH;
let terminalAnimationsDisabled = false;

function applyTerminalAnimationsDisabled(disabled) {
  const next = Boolean(disabled);
  terminalAnimationsDisabled = next;
  try {
    document.body?.classList?.toggle('af-no-animations', next);
  } catch {}
  if (toggleAnimationsBtn) {
    toggleAnimationsBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
    toggleAnimationsBtn.classList.toggle('is-active', next);
    toggleAnimationsBtn.title = next
      ? 'Đang tắt toàn bộ hiệu ứng động — bấm để bật lại khi cửa sổ focus'
      : 'Tắt hoàn toàn hiệu ứng động (mặc định: chỉ tĩnh khi không focus)';
  }
}

try {
  if (typeof localStorage !== 'undefined' && localStorage.getItem('antifan:animationsDisabled') === '1') {
    applyTerminalAnimationsDisabled(true);
  }
} catch {}

function clampTerminalSidebarWidth(width) {
  if (typeof width !== 'number' || !Number.isFinite(width)) return TERMINAL_SIDEBAR_DEFAULT_WIDTH;
  return Math.max(TERMINAL_SIDEBAR_MIN_WIDTH, Math.min(Math.round(width), TERMINAL_SIDEBAR_MAX_WIDTH));
}

/** Paint a layout/width pair. Unknown values are ignored, never guessed. */
function applyTerminalTabLayout(layout, width) {
  const previousLayout = terminalTabLayout;
  if (layout === 'horizontal' || layout === 'sidebar') {
    terminalTabLayout = layout;
  }
  if (typeof width === 'number') {
    terminalSidebarWidth = clampTerminalSidebarWidth(width);
  }
  const isSidebar = terminalTabLayout === 'sidebar';

  if (standaloneRoot) {
    standaloneRoot.classList.toggle('tabs-sidebar', isSidebar);
    standaloneRoot.style.setProperty('--term-sidebar-w', terminalSidebarWidth + 'px');
  }
  if (terminalTabLayoutBtn) {
    terminalTabLayoutBtn.setAttribute('aria-pressed', isSidebar ? 'true' : 'false');
  }
  if (tabsSidebarResizer) {
    // The separator is operable only in the sidebar layout. Leaving it focusable
    // and exposed while the strip is horizontal would advertise a control the
    // user cannot actually use.
    tabsSidebarResizer.setAttribute('aria-hidden', isSidebar ? 'false' : 'true');
    tabsSidebarResizer.setAttribute('aria-valuenow', String(terminalSidebarWidth));
    tabsSidebarResizer.setAttribute('aria-valuemin', String(TERMINAL_SIDEBAR_MIN_WIDTH));
    tabsSidebarResizer.setAttribute('aria-valuemax', String(TERMINAL_SIDEBAR_MAX_WIDTH));
    tabsSidebarResizer.tabIndex = isSidebar ? 0 : -1;
  }
  // Grouping is painted by renderTabs (headers only exist in sidebar mode), so a
  // layout flip must repaint the strip. Guarded on an actual change so the
  // plain width echo from main does not re-render on every drag frame.
  if (previousLayout !== terminalTabLayout && typeof renderTabs === 'function') {
    renderTabs();
  }
}

/** Ask the main process to persist; its clamped echo is authoritative. */
function persistTerminalTabPrefs() {
  try {
    const result = api?.setTerminalTabPrefs?.({
      layout: terminalTabLayout,
      sidebarWidth: terminalSidebarWidth,
<<<<<<< HEAD
      collapsedCategories: Array.from(collapsedCategories).filter((key) => !isParentGroupKey(key)),
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
      collapsedCategories: Array.from(collapsedCategories),
=======
      collapsedCategories: Array.from(collapsedCategories),
      categories: terminalCategories.slice(),
      categoryColors: Object.assign({}, categoryColors),
      starredCategories: Array.from(starredCategories),
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
      projectOrder: projectOrder.slice(),
    });
    if (result && typeof result.then === 'function') {
      result
        .then((applied) => {
          if (applied && typeof applied === 'object') {
            // Only adopt the echo when main actually carried the field, so an
            // older/partial reply cannot wipe the local collapse state.
            if (Array.isArray(applied.collapsedCategories)) {
              applyCollapsedCategories(applied.collapsedCategories);
              if (typeof renderTabs === 'function') renderTabs();
            }
            if (Array.isArray(applied.categories)) {
              applyCategories(applied.categories);
              if (typeof renderTabs === 'function') renderTabs();
            }
            if (applied.categoryColors && typeof applied.categoryColors === 'object') {
              applyCategoryColors(applied.categoryColors);
              if (typeof renderTabs === 'function') renderTabs();
            }
            if (Array.isArray(applied.starredCategories)) {
              applyStarredCategories(applied.starredCategories);
              if (typeof renderTabs === 'function') renderTabs();
            }
            if (Array.isArray(applied.projectOrder)) {
              applyProjectOrder(applied.projectOrder);
              if (typeof renderTabs === 'function') renderTabs();
            }
            applyTerminalTabLayout(applied.layout, applied.sidebarWidth);
          }
        })
        .catch(() => {});
    }
  } catch {}
}

/** Sidebar width implied by a pointer at `clientX`. */
function sidebarWidthFromPointer(clientX) {
  const tabColumn = standaloneRoot?.querySelector('.controls');
  if (!tabColumn) return terminalSidebarWidth;
  return clampTerminalSidebarWidth(clientX - tabColumn.getBoundingClientRect().left);
}

/** The grid track changed size, so xterm must recompute cols/rows. */
function refitAfterLayoutChange() {
  if (typeof fitCurrentTerminal === 'function') {
    fitCurrentTerminal();
  }
}

if (terminalTabLayoutBtn) {
  terminalTabLayoutBtn.addEventListener('click', () => {
    applyTerminalTabLayout(terminalTabLayout === 'sidebar' ? 'horizontal' : 'sidebar');
    persistTerminalTabPrefs();
    requestAnimationFrame(refitAfterLayoutChange);
  });
}

if (toggleAnimationsBtn) {
  toggleAnimationsBtn.addEventListener('click', () => {
    const next = !terminalAnimationsDisabled;
    applyTerminalAnimationsDisabled(next);
    try {
      if (typeof localStorage !== 'undefined') {
        if (next) localStorage.setItem('antifan:animationsDisabled', '1');
        else localStorage.removeItem('antifan:animationsDisabled');
      }
    } catch {}
  });
}

if (tabsSidebarResizer) {
  let isResizingSidebar = false;
  let sidebarRafId = null;
  let pendingSidebarWidth = terminalSidebarWidth;

  const stopSidebarResize = (e) => {
    if (!isResizingSidebar) return;
    isResizingSidebar = false;
    tabsSidebarResizer.classList.remove('is-dragging');
    try {
      if (e && e.pointerId !== undefined) {
        tabsSidebarResizer.releasePointerCapture(e.pointerId);
      }
    } catch {}
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (sidebarRafId) {
      cancelAnimationFrame(sidebarRafId);
      sidebarRafId = null;
    }
    applyTerminalTabLayout('sidebar', pendingSidebarWidth);
    // Persist once per gesture instead of once per frame.
    persistTerminalTabPrefs();
    refitAfterLayoutChange();
  };

  tabsSidebarResizer.addEventListener('pointerdown', (e) => {
    if (terminalTabLayout !== 'sidebar') return;
    isResizingSidebar = true;
    pendingSidebarWidth = terminalSidebarWidth;
    tabsSidebarResizer.classList.add('is-dragging');
    try {
      tabsSidebarResizer.setPointerCapture(e.pointerId);
    } catch {}
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });

  tabsSidebarResizer.addEventListener('pointermove', (e) => {
    if (!isResizingSidebar) return;
    pendingSidebarWidth = sidebarWidthFromPointer(e.clientX);
    if (sidebarRafId) return;
    sidebarRafId = requestAnimationFrame(() => {
      sidebarRafId = null;
      applyTerminalTabLayout('sidebar', pendingSidebarWidth);
      refitAfterLayoutChange();
    });
  });

  tabsSidebarResizer.addEventListener('pointerup', stopSidebarResize);
  tabsSidebarResizer.addEventListener('pointercancel', stopSidebarResize);

  // role="separator" with tabindex=0 must be keyboard-operable.
  tabsSidebarResizer.addEventListener('keydown', (e) => {
    if (terminalTabLayout !== 'sidebar') return;
    let next = null;
    if (e.key === 'ArrowLeft') next = terminalSidebarWidth - 16;
    else if (e.key === 'ArrowRight') next = terminalSidebarWidth + 16;
    else if (e.key === 'Home') next = TERMINAL_SIDEBAR_MIN_WIDTH;
    else if (e.key === 'End') next = TERMINAL_SIDEBAR_MAX_WIDTH;
    if (next === null) return;
    e.preventDefault();
    applyTerminalTabLayout('sidebar', next);
    persistTerminalTabPrefs();
    refitAfterLayoutChange();
  });
}

// Benchmark hook (phase-1): stamps T1 (IPC receipt) -> T2 (queueWrite entry) ->
// T3 (xterm parse complete) -> T4 (next rAF paint). Defined only under
// __bench=1 so the streaming hot path pays a single cached-boolean check.
const __terminalBench = urlParams.get('__bench') === '1' ? (() => {
  const events = [];
  return {
    record(stage, extra) {
      const entry = { stage, ts: performance.now() };
      if (extra) entry.extra = extra;
      events.push(entry);
    },
    snapshot() { return events.slice(); },
    clear() { events.length = 0; },
  };
})() : null;
if (__terminalBench) {
  window.__antifanTerminalBench = __terminalBench;
}

// T3/T4 share one stamp site: parse completion, then the next rAF paint.
function benchRecordPaint(sessionId) {
  if (!__terminalBench) return;
  __terminalBench.record('T3', { sessionId });
  requestAnimationFrame(() => __terminalBench.record('T4', { sessionId }));
}
const initialQuerySessionId = urlParams.get('sessionId') || '';
let activeId = initialQuerySessionId || '';
let sessions = [];
let contextTargetSessionId = '';
let globalResizeObserver = null;
const MIN_TERMINAL_COLS = 40;
const MIN_TERMINAL_ROWS = 8;
const MIN_SPLIT_TERMINAL_ROWS = 4;
const DEFAULT_MAIN_SPLIT_RATIO = 0.8;
const SPLIT_TERMINAL_FRACTION = 0.2;
const MIN_SPLIT_TERMINAL_COLS = 20;
// Narrowest a split pane may be dragged to: its header and a usable grid stay visible.
const MIN_SPLIT_PANE_WIDTH = 200;

// ---------------------------------------------------------------------------
// Sleep / wake and tab categories (phase 5).
//
// A sleeping session has no PTY in the main process, so it must cost nothing
// here either: no xterm instance, no DOM pane, no delta bookkeeping. Its
// retained transcript stays readable through a lightweight read-only preview
// and the first keystroke asks the main process to wake it (`wakeTerminal`).
// `sessions[].state` is the only source of truth — the renderer never guesses
// that a session is asleep, so a stale session broadcast can never strand a
// pane, and a wake always repaints from main's authoritative state.
// ---------------------------------------------------------------------------
const UNCATEGORIZED_CATEGORY = '__uncategorized__';
const UNCATEGORIZED_CATEGORY_LABEL = 'Chưa phân nhóm';
/**
 * A state bucket, not a real category. Every sleeping session is presented here
 * instead of inside its own group, so an asleep tab is never mixed into a list of
 * live ones. It is never a drop target and is never renamed: it is derived from
 * `session.state`, so it cannot be created, typed into or filed under by hand.
 */
const SLEEPING_CATEGORY = '__sleeping__';
const SLEEPING_CATEGORY_LABEL = 'Đang ngủ';
const CATEGORY_CHIP_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee', '#f472b6', '#84cc16'];
const categoryHeaders = new Map();
/** Sticky order of category keys: a header keeps the slot it first appeared in. */
const categoryOrder = [];
const collapsedCategories = new Set();
/**
 * Manager-only derived collapse. A project section whose every row is asleep folds to its
 * header on its own; it is not a user choice, so it is never persisted. `idleGroupKeys` is
 * recomputed on every render from the unfiltered groups; `expandedIdleGroups` holds the
 * idle sections the user opened in this session and is pruned the moment a section wakes,
 * so a project that falls asleep again folds again.
 */
const idleGroupKeys = new Set();
const expandedIdleGroups = new Set();
/**
 * Manager-only derived ordering: a project section with at least one awake row is drawn
 * above the sleeping ones and above every parent-folder block, so the work in progress
 * stays at the top of the list whichever folder it lives in. It is a render-time partition
 * only — `projectOrder` and `categoryOrder` are never written — so a project that falls
 * asleep drops back to the slot the user gave it inside its block, and a drag still writes
 * the user's own order.
 * "Awake" is a running shell (session state), not the activity beacon: streaming/thinking
 * flip every few seconds, a state only on spawn, sleep, wake or exit, so the list stays put.
 * A slept or exited tab has no process, so it never holds a section up.
 * The promoted set is frozen while the pointer is over the sidebar or a drag is in flight,
 * so a section never jumps out from under a click; the held change lands on pointerleave.
 */
let promotedProjectKeys = new Set();
/** Project keys in the order the last manager render drew them (Alt+Arrow steps these). */
let displayedProjectKeys = [];
let promotionPending = false;
let sidebarPointerInside = false;
<<<<<<< HEAD
let pointerProjectDrag = null;
let swallowHeaderClick = false;
let tabSearchQuery = '';
let tabSearchActive = false;
let tabSearchEmptyEl = null;

function isProjectGroupKey(key) {
  return typeof key === 'string' && key.startsWith(PROJECT_GROUP_PREFIX) && key.length > PROJECT_GROUP_PREFIX.length;
}

function isParentGroupKey(key) {
  return typeof key === 'string' && key.startsWith(PARENT_GROUP_PREFIX) && key.length > PARENT_GROUP_PREFIX.length;
}

function isDerivedGroupKey(key) {
  return isProjectGroupKey(key) || isParentGroupKey(key);
}

function derivedCategoryColorOf(key) {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) | 0;
  }
  return CATEGORY_CHIP_COLORS[Math.abs(hash) % CATEGORY_CHIP_COLORS.length];
}

function applyCollapsedCategories(list) {
  collapsedCategories.clear();
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    // Folder-level collapse is window-local: saved keys from older builds must never hide a
    // whole folder again after a restart.
    if (typeof entry === 'string' && entry && !isParentGroupKey(entry)) collapsedCategories.add(entry);
  }
}

function applyProjectOrder(list) {
  projectOrder = Array.isArray(list) ? list.filter((entry) => typeof entry === 'string' && entry) : [];
}

function applyStoredProjectOrder() {
  if (!projectOrder.length) return;
  const slots = [];
  const keys = [];
  categoryOrder.forEach((key, index) => {
    if (isProjectGroupKey(key)) { slots.push(index); keys.push(key); }
  });
  const rank = (key) => {
    const i = projectOrder.indexOf(key.slice(PROJECT_GROUP_PREFIX.length));
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const sorted = keys
    .map((key, i) => ({ key, i }))
    .sort((a, b) => (rank(a.key) - rank(b.key)) || (a.i - b.i))
    .map((entry) => entry.key);
  slots.forEach((slot, i) => { categoryOrder[slot] = sorted[i]; });
}

function currentProjectKeys() {
  return categoryOrder.filter((key) => isProjectGroupKey(key));
}

function commitProjectOrder(keys) {
  const ids = keys.map((key) => key.slice(PROJECT_GROUP_PREFIX.length));
  for (const id of projectOrder) if (!ids.includes(id)) ids.push(id);
  projectOrder = ids;
  renderTabs();
  persistTerminalTabPrefs();
}

function moveProjectGroup(sourceKey, targetKey, after) {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return;
  if (projectParentByKey.get(sourceKey) !== projectParentByKey.get(targetKey)) return;
  const keys = currentProjectKeys();
  if (!keys.includes(sourceKey) || !keys.includes(targetKey)) return;
  keys.splice(keys.indexOf(sourceKey), 1);
  keys.splice(keys.indexOf(targetKey) + (after ? 1 : 0), 0, sourceKey);
  commitProjectOrder(keys);
}

function stepProjectGroup(key, delta) {
  const parentKey = projectParentByKey.get(key);
  const all = displayedProjectKeys.length ? displayedProjectKeys : currentProjectKeys();
  const shown = all.filter((k) => projectParentByKey.get(k) === parentKey);
  const from = shown.indexOf(key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= shown.length) return;
  if (promotedProjectKeys.has(key) !== promotedProjectKeys.has(shown[to])) return;
  moveProjectGroup(key, shown[to], delta > 0);
}

function parentFolderInfo(folderPath) {
  const raw = typeof folderPath === 'string' ? folderPath.trim() : '';
  if (!raw) return null;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  const windowsStyle = raw.includes('\\') || /^[a-zA-Z]:/.test(raw);
  let path;
  if (windowsStyle) {
    const parentParts = parts.slice(0, -1);
    if (parentParts.length === 0) return null;
    const unc = raw.startsWith('\\\\') ? '\\\\' : '';
    path = unc + parentParts.join('\\');
    if (parentParts.length === 1 && !unc) path += '\\';
  } else {
    path = '/' + parts.slice(0, -1).join('/');
  }
  return { key: PARENT_GROUP_PREFIX + path.toLowerCase(), path, label: parentGroupLabel(path) };
}

function parentGroupLabel(path) {
  const root = PARENT_LABEL_ROOT.toLowerCase();
  const folded = path.toLowerCase();
  if (folded === root) return PARENT_LABEL_ROOT.split('\\').pop().toUpperCase();
  if (folded.startsWith(`${root}\\`)) {
    return path.slice(root.length + 1).split('\\').filter(Boolean)
      .map((segment) => segment.toUpperCase()).join(PARENT_LABEL_SEPARATOR);
  }
  return path;
}

function assignParentFolders(groups) {
  projectParentByKey.clear();
  for (const g of groups) {
    if (!isProjectGroupKey(g.key)) continue;
    const info = parentFolderInfo(projectWorkspacePaths.get(g.projectId) || g.folderPath);
    g.parentKey = info ? info.key : OTHER_PARENT_KEY;
    g.parentPath = info ? info.path : '';
    g.parentLabel = info ? info.label : OTHER_PARENT_LABEL;
    projectParentByKey.set(g.key, g.parentKey);
  }
}
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
let pointerProjectDrag = null;
let swallowHeaderClick = false;
let tabSearchQuery = '';
let tabSearchActive = false;
let tabSearchEmptyEl = null;

function isProjectGroupKey(key) {
  return typeof key === 'string' && key.startsWith(PROJECT_GROUP_PREFIX) && key.length > PROJECT_GROUP_PREFIX.length;
}

function isDerivedGroupKey(key) {
  return isProjectGroupKey(key)
    || (typeof key === 'string' && key.startsWith(PARENT_GROUP_PREFIX) && key.length > PARENT_GROUP_PREFIX.length);
}

function derivedCategoryColorOf(key) {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) | 0;
  }
  return CATEGORY_CHIP_COLORS[Math.abs(hash) % CATEGORY_CHIP_COLORS.length];
}

function applyCollapsedCategories(list) {
  collapsedCategories.clear();
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (typeof entry === 'string' && entry) collapsedCategories.add(entry);
  }
}

function applyProjectOrder(list) {
  projectOrder = Array.isArray(list) ? list.filter((entry) => typeof entry === 'string' && entry) : [];
}

function applyStoredProjectOrder() {
  if (!projectOrder.length) return;
  const slots = [];
  const keys = [];
  categoryOrder.forEach((key, index) => {
    if (isProjectGroupKey(key)) { slots.push(index); keys.push(key); }
  });
  const rank = (key) => {
    const i = projectOrder.indexOf(key.slice(PROJECT_GROUP_PREFIX.length));
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const sorted = keys
    .map((key, i) => ({ key, i }))
    .sort((a, b) => (rank(a.key) - rank(b.key)) || (a.i - b.i))
    .map((entry) => entry.key);
  slots.forEach((slot, i) => { categoryOrder[slot] = sorted[i]; });
}

function currentProjectKeys() {
  return categoryOrder.filter((key) => isProjectGroupKey(key));
}

function commitProjectOrder(keys) {
  const ids = keys.map((key) => key.slice(PROJECT_GROUP_PREFIX.length));
  for (const id of projectOrder) if (!ids.includes(id)) ids.push(id);
  projectOrder = ids;
  renderTabs();
  persistTerminalTabPrefs();
}

function moveProjectGroup(sourceKey, targetKey, after) {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return;
  if (projectParentByKey.get(sourceKey) !== projectParentByKey.get(targetKey)) return;
  const keys = currentProjectKeys();
  if (!keys.includes(sourceKey) || !keys.includes(targetKey)) return;
  keys.splice(keys.indexOf(sourceKey), 1);
  keys.splice(keys.indexOf(targetKey) + (after ? 1 : 0), 0, sourceKey);
  commitProjectOrder(keys);
}

function stepProjectGroup(key, delta) {
  const parentKey = projectParentByKey.get(key);
  const all = displayedProjectKeys.length ? displayedProjectKeys : currentProjectKeys();
  const shown = all.filter((k) => projectParentByKey.get(k) === parentKey);
  const from = shown.indexOf(key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= shown.length) return;
  if (promotedProjectKeys.has(key) !== promotedProjectKeys.has(shown[to])) return;
  moveProjectGroup(key, shown[to], delta > 0);
}

function parentFolderInfo(folderPath) {
  const raw = typeof folderPath === 'string' ? folderPath.trim() : '';
  if (!raw) return null;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  const windowsStyle = raw.includes('\\') || /^[a-zA-Z]:/.test(raw);
  let path;
  if (windowsStyle) {
    const parentParts = parts.slice(0, -1);
    if (parentParts.length === 0) return null;
    const unc = raw.startsWith('\\\\') ? '\\\\' : '';
    path = unc + parentParts.join('\\');
    if (parentParts.length === 1 && !unc) path += '\\';
  } else {
    path = '/' + parts.slice(0, -1).join('/');
  }
  return { key: PARENT_GROUP_PREFIX + path.toLowerCase(), path, label: parentGroupLabel(path) };
}

function parentGroupLabel(path) {
  const root = PARENT_LABEL_ROOT.toLowerCase();
  const folded = path.toLowerCase();
  if (folded === root) return PARENT_LABEL_ROOT.split('\\').pop().toUpperCase();
  if (folded.startsWith(`${root}\\`)) {
    return path.slice(root.length + 1).split('\\').filter(Boolean)
      .map((segment) => segment.toUpperCase()).join(PARENT_LABEL_SEPARATOR);
  }
  return path;
}

function assignParentFolders(groups) {
  projectParentByKey.clear();
  for (const g of groups) {
    if (!isProjectGroupKey(g.key)) continue;
    const info = parentFolderInfo(projectWorkspacePaths.get(g.projectId) || g.folderPath);
    g.parentKey = info ? info.key : OTHER_PARENT_KEY;
    g.parentPath = info ? info.path : '';
    g.parentLabel = info ? info.label : OTHER_PARENT_LABEL;
    projectParentByKey.set(g.key, g.parentKey);
  }
}
=======
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)

function isSidebarReorderFrozen() {
  return sidebarPointerInside || Boolean(pointerProjectDrag) || Boolean(pointerTabDrag) || Boolean(dragSourceSessionId);
}

<<<<<<< HEAD
function isProjectLive(projectId) {
  if (!projectId) return false;
  if (projectStatus.get(projectId) === 'LIVE') return true;
  const web = webStateByProject[projectId];
  return Boolean(web && (web.live === true || (typeof web.tabCount === 'number' && web.tabCount > 0)));
}

// Orca greys a project whose terminals are idle; the honest AntiFan equivalent is a hub
// whose Web tabs are all hibernated. The window still lives (row stays clickable), but the
// dot must not promise activity nothing is doing.
function isProjectAwake(projectId) {
  if (!projectId) return false;
  const web = webStateByProject[projectId];
  if (web && typeof web.awakeCount === 'number') return web.awakeCount > 0;
  return isProjectLive(projectId);
}

function workspaceWebTabCount(ws) {
  if (!ws || typeof ws !== 'object') return 0;
  const byProject = ws.projectId ? webTabCountOf(ws.projectId) : 0;
  if (byProject > 0) return byProject;
  return typeof ws.tabCount === 'number' && ws.tabCount > 0 ? ws.tabCount : 0;
}

function isWorkspaceLive(ws) {
  if (!ws || typeof ws !== 'object') return false;
  if (ws.projectId) return isProjectAwake(ws.projectId);
  if (ws.live === true || ws.status === 'LIVE') return true;
  return workspaceWebTabCount(ws) > 0;
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function isProjectLive(projectId) {
  if (!projectId) return false;
  if (projectStatus.get(projectId) === 'LIVE') return true;
  const web = webStateByProject[projectId];
  return Boolean(web && (web.live === true || (typeof web.tabCount === 'number' && web.tabCount > 0)));
}

function workspaceWebTabCount(ws) {
  if (!ws || typeof ws !== 'object') return 0;
  const byProject = ws.projectId ? webTabCountOf(ws.projectId) : 0;
  if (byProject > 0) return byProject;
  return typeof ws.tabCount === 'number' && ws.tabCount > 0 ? ws.tabCount : 0;
}

function isWorkspaceLive(ws) {
  if (!ws || typeof ws !== 'object') return false;
  if (ws.live === true || ws.status === 'LIVE') return true;
  if (ws.projectId && isProjectLive(ws.projectId)) return true;
  return workspaceWebTabCount(ws) > 0;
=======
/**
 * A section is held awake only by a running terminal tab. A split pane is part of the tab it
 * splits, so a pane on its own (its base already closed, the pane not yet reaped) is no
 * terminal the user can open: a project left with nothing but such a pane is asleep.
 */
function isAwakeTabRow(s) {
  return Boolean(s && s.state === 'running' && !s.splitOf);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
}

<<<<<<< HEAD
function isGroupEntryLive(group) {
  if (!group || group.kind !== 'project') return false;
  if (isProjectAwake(group.projectId)) return true;
  return Array.isArray(group.workspaces) && group.workspaces.some(isWorkspaceLive);
}

||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
=======
/**
 * Every manager section a row can land in: a project, or the folder/capsule fallback of a
 * row Main cannot attribute to a project. All of them move with the awake partition.
 *
 * A LIVE project section with no terminal row is promoted too: its window is what keeps it
 * reachable now, so it must not vanish into a collapsed folder block just because its last
 * terminal closed. A section with any row (running or sleeping) keeps the row's rule.
 */
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function awakeProjectKeys(groups) {
  const keys = new Set();
  for (const g of groups) {
<<<<<<< HEAD
    if (isGroupEntryLive(g)) keys.add(g.key);
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    if (!g || g.kind !== 'project') continue;
    const anyWorkspaceLive = Array.isArray(g.workspaces) && g.workspaces.some(isWorkspaceLive);
    if (isProjectLive(g.projectId) || anyWorkspaceLive) keys.add(g.key);
=======
    if (!isDerivedGroupKey(g.key)) continue;
    if (g.items.some(isAwakeTabRow)) { keys.add(g.key); continue; }
    if (g.kind === 'project' && g.items.length === 0 && g.projectId && projectStatus.get(g.projectId) === 'LIVE') keys.add(g.key);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
  return keys;
}

function sameKeySet(a, b) {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

/**
 * Stable partition of the manager's sections (in place). Headerless sections (the catch-all
 * for rows no folder or project names) lead, so their rows can never read as part of the
 * section drawn above them. Every awake section follows, in the user's order, lifted out of
 * its block: it is drawn with no block header above it and no block fold over it. Then the
 * parent-folder blocks ordered by their parent key, each holding only its sleeping sections,
 * and last the `KHÁC` block of the sleeping sections no parent folder holds.
 */
function promoteAwakeProjects(groups) {
  const awake = awakeProjectKeys(groups);
  if (isSidebarReorderFrozen()) {
    promotionPending = !sameKeySet(awake, promotedProjectKeys);
  } else {
    promotedProjectKeys = awake;
    promotionPending = false;
  }
  const headerless = [];
  const promoted = [];
  const promotedProjectIds = new Set();
  const promotedPaths = new Set();
  const rest = [];
  for (const g of groups) {
    if (!isDerivedGroupKey(g.key)) {
      headerless.push(g);
    } else if (promotedProjectKeys.has(g.key)) {
      g.promoted = true;
      promoted.push(g);
      if (g.projectId) promotedProjectIds.add(g.projectId);
      const normPath = normalizePathForCompare(g.folderPath);
      if (normPath) promotedPaths.add(normPath);
    } else {
<<<<<<< HEAD
      g.promoted = false;
      rest.push(g);
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
      g.promoted = false;
      const block = blocks.get(g.parentKey);
      if (block) block.push(g);
      else blocks.set(g.parentKey, [g]);
=======
      const block = blocks.get(g.parentKey);
      if (block) block.push(g);
      else blocks.set(g.parentKey, [g]);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    }
  }
  const blocks = new Map();
  for (const g of rest) {
    if (g.projectId && promotedProjectIds.has(g.projectId)) continue;
    const normPath = normalizePathForCompare(g.folderPath);
    if (normPath && promotedPaths.has(normPath)) continue;
    const block = blocks.get(g.parentKey);
    if (block) block.push(g);
    else blocks.set(g.parentKey, [g]);
  }
  const parentKeys = Array.from(blocks.keys()).filter((key) => key !== OTHER_PARENT_KEY).sort();
  if (blocks.has(OTHER_PARENT_KEY)) parentKeys.push(OTHER_PARENT_KEY);
  const arranged = headerless.concat(promoted);
  for (const parentKey of parentKeys) arranged.push(...blocks.get(parentKey));
  nestLeaderSections(arranged);
  groups.splice(0, groups.length, ...arranged);
  // Only project sections are reorderable, so Alt+Arrow steps among those alone.
  displayedProjectKeys = groups.map((g) => g.key).filter((key) => isProjectGroupKey(key));
}

/**
 * The block a section is drawn under, or '' for none. An awake section is lifted above every
 * block, so it is drawn under none even though it has one.
 */
function drawnParentKeyOf(group) {
  return group.parentKey && group.promoted !== true ? group.parentKey : '';
}

/** Parent-folder info of every section drawn under a block, in drawn order, for the block headers. */
function buildParentInfo(groups) {
  const info = new Map();
  for (const g of groups) {
    const parentKey = drawnParentKeyOf(g);
    if (!parentKey) continue;
    let entry = info.get(parentKey);
    if (!entry) {
      entry = { key: parentKey, label: g.parentLabel, path: g.parentPath, names: [], hasLive: false };
      info.set(parentKey, entry);
    }
    entry.names.push(g.displayLabel || g.label);
    if (isGroupEntryLive(g)) entry.hasLive = true;
  }
  return info;
}

/**
 * Mark where the user's own order resumes: the block header of the first drawn sleeping
 * section after the awake ones. All awake sections lead the list and every sleeping section
 * sits in a block, so there is at most one such place and it is always a block header.
 */
function markPromotionBoundaries(visibleGroups) {
  const derived = visibleGroups.filter((g) => isDerivedGroupKey(g.key));
  if (!derived.some((g) => g.promoted === true)) return;
  const firstRest = derived.find((g) => g.promoted !== true);
  if (firstRest && drawnParentKeyOf(firstRest)) firstRest.parentBoundary = true;
}

/** Apply a promotion change that was held while the pointer was over the sidebar. */
function flushPendingPromotion() {
  if (promotionPending && !isSidebarReorderFrozen()) renderTabs();
}

if (tabsEl) {
  tabsEl.addEventListener('pointerenter', () => { sidebarPointerInside = true; });
  tabsEl.addEventListener('pointerleave', () => {
    sidebarPointerInside = false;
    flushPendingPromotion();
  });
}
<<<<<<< HEAD
window.addEventListener('focus', () => {
  colorPickerPending = false;
});
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
=======
// Alt+Tab away with the pointer still over the sidebar fires no pointerleave.
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
window.addEventListener('blur', () => {
  sidebarPointerInside = false;
  flushPendingPromotion();
  if (!colorPickerPending) {
    hideProjectHeaderMenu();
    if (projectSelectOpen) closeProjectSelect();
  }
});
// A drag can end outside the sidebar, after which no pointerleave will fire for it.
window.addEventListener('pointerup', () => { setTimeout(flushPendingPromotion, 0); });
window.addEventListener('dragend', () => { setTimeout(flushPendingPromotion, 0); });

function isGroupCollapsed(key) {
  // A search forces every group open so results cannot hide inside a collapsed folder.
  if (tabSearchActive) return false;
  return collapsedCategories.has(key) || (idleGroupKeys.has(key) && !expandedIdleGroups.has(key));
}
/**
 * Session id of the tab currently being dragged, or null. A group header only
 * claims a drop while a real tab drag is in flight, so an unrelated drag (a file,
 * a link, a text selection) can never be read as a category assignment.
 */
let dragSourceSessionId = null;
let pointerTabDrag = null;

function commitCategoryDrop(sourceId, header) {
  if (!sourceId || !header) return;
  const key = header.getAttribute('data-category') || UNCATEGORIZED_CATEGORY;
  // A derived key is a record Main owns, so a drop can never spell one into a category.
  if (key === SLEEPING_CATEGORY || isDerivedGroupKey(key)) return;
  const session = findSession(sourceId);
  if (!session) return;
  const target = key === UNCATEGORIZED_CATEGORY ? '' : key;
  const wasSleeping = session.state === 'sleeping';
  if ((session.category || '') !== target) applyCategoryToSession(sourceId, target, null);
  // A closed/sleeping tab filed into a group must open immediately, otherwise the
  // group render hides it in the sleep bucket and the drop looks like it vanished.
  if (wasSleeping) {
    wakeSleepingSession(sourceId, '');
    activateTabLocally(sourceId);
  }
}

<<<<<<< HEAD
function toggleCategoryCollapsed(key) {
  if (!key) return;
  if (isParentGroupKey(key)) {
    if (isGroupCollapsed(key)) {
      collapsedCategories.delete(key);
    } else {
      collapsedCategories.add(key);
    }
    persistTerminalTabPrefs();
    renderTabs();
    return;
  }
  if (collapsedCategories.has(key)) collapsedCategories.delete(key);
  else collapsedCategories.add(key);
  persistTerminalTabPrefs();
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function toggleCategoryCollapsed(key) {
  if (!key) return;
  if (collapsedCategories.has(key)) collapsedCategories.delete(key);
  else collapsedCategories.add(key);
  persistTerminalTabPrefs();
=======
function commitTabReorder(sourceId, targetId) {
  if (!sourceId || !targetId || sourceId === targetId) return;
  const fromIdx = sessions.findIndex((x) => x.id === sourceId);
  const toIdx = sessions.findIndex((x) => x.id === targetId);
  if (fromIdx === -1 || toIdx === -1) return;
  const target = sessions[toIdx];
  const source = sessions[fromIdx];
  if (target && source && !target.splitOf && (source.category || '') !== (target.category || '')) {
    applyCategoryToSession(sourceId, target.category || '', null);
  }
  if (source && source.state === 'sleeping') {
    wakeSleepingSession(sourceId, '');
    activateTabLocally(sourceId);
  }
  const [moved] = sessions.splice(fromIdx, 1);
  const nextTo = sessions.findIndex((x) => x.id === targetId);
  if (nextTo === -1) return;
  sessions.splice(nextTo, 0, moved);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  renderTabs();
  if (api?.reorderTerminals) void api.reorderTerminals(sessions.map((x) => x.id));
}
window.addEventListener('pointermove', (e) => {
  const drag = pointerTabDrag;
  if (!drag || drag.pointerId !== e.pointerId) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (!drag.active) {
    if (dx * dx + dy * dy < 16) return;
    drag.active = true;
    dragSourceSessionId = drag.sessionId;
    drag.wrap.classList.add('dragging');
  }
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  if (tabsEl) tabsEl.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
  const target = hit && hit.closest ? (hit.closest('.terminal-tab-category-header') || hit.closest('.terminal-tab-wrap')) : null;
  if (target && target !== drag.wrap) target.classList.add('drag-over');
});
window.addEventListener('pointerup', (e) => {
  const drag = pointerTabDrag;
  if (!drag || drag.pointerId !== e.pointerId) return;
  pointerTabDrag = null;
  dragSourceSessionId = null;
  drag.wrap.classList.remove('dragging');
  if (tabsEl) tabsEl.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
  if (!drag.active) return;
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  const header = hit && hit.closest ? hit.closest('.terminal-tab-category-header') : null;
  if (header) {
    commitCategoryDrop(drag.sessionId, header);
    return;
  }
  const row = hit && hit.closest ? hit.closest('.terminal-tab-wrap') : null;
  const targetId = row ? row.getAttribute('data-session-id') : '';
  if (targetId) commitTabReorder(drag.sessionId, targetId);
});
window.addEventListener('pointercancel', () => {
  if (!pointerTabDrag) return;
  pointerTabDrag.wrap.classList.remove('dragging');
  pointerTabDrag = null;
  dragSourceSessionId = null;
  if (tabsEl) tabsEl.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
});

let pointerProjectDrag = null;
/** True for the one click event that follows a finished project drag. */
let swallowHeaderClick = false;

function clearProjectDropMarks() {
  if (!tabsEl) return;
  tabsEl.querySelectorAll('.project-drop-before, .project-drop-after').forEach((el) => {
    el.classList.remove('project-drop-before', 'project-drop-after');
  });
}

function projectDropTarget(drag, e) {
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  const header = hit && hit.closest ? hit.closest('.terminal-tab-category-header.is-project-draggable') : null;
  if (!header || header === drag.header) return null;
  // A project is only ordered among the projects of its own parent folder.
  if ((header.getAttribute('data-parent-key') || '') !== (drag.header.getAttribute('data-parent-key') || '')) return null;
  // A drop across the awake/sleeping boundary would store an order the next render undoes
  // on screen, so the dragged section only lands among sections of its own block.
  if (promotedProjectKeys.has(drag.key) !== promotedProjectKeys.has(header.getAttribute('data-category') || '')) return null;
  const rect = header.getBoundingClientRect();
  return { header, after: e.clientY > rect.top + rect.height / 2 };
}

function endProjectDrag(drag) {
  pointerProjectDrag = null;
  drag.header.classList.remove('is-project-dragging');
  document.body.classList.remove('is-project-dragging');
  clearProjectDropMarks();
}

window.addEventListener('pointermove', (e) => {
  const drag = pointerProjectDrag;
  if (!drag || drag.pointerId !== e.pointerId) return;
  if (!drag.active) {
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (dx * dx + dy * dy < 16) return;
    drag.active = true;
    drag.header.classList.add('is-project-dragging');
    document.body.classList.add('is-project-dragging');
  }
  clearProjectDropMarks();
  const target = projectDropTarget(drag, e);
  if (target) target.header.classList.add(target.after ? 'project-drop-after' : 'project-drop-before');
});
window.addEventListener('pointerup', (e) => {
  const drag = pointerProjectDrag;
  if (!drag || drag.pointerId !== e.pointerId) return;
  const target = drag.active ? projectDropTarget(drag, e) : null;
  endProjectDrag(drag);
  if (!drag.active) return;
  swallowHeaderClick = true;
  setTimeout(() => { swallowHeaderClick = false; }, 0);
  if (target) moveProjectGroup(drag.key, target.header.getAttribute('data-category') || '', target.after);
});
window.addEventListener('pointercancel', () => {
  if (pointerProjectDrag) endProjectDrag(pointerProjectDrag);
});



function findSession(sessionId) {
  if (!sessionId || !Array.isArray(sessions)) return null;
  return sessions.find((s) => s.id === sessionId) || null;
}

/** True only when main's last session broadcast said this session is asleep. */
function isSessionSleeping(sessionId) {
  const s = findSession(sessionId);
  return Boolean(s && s.state === 'sleeping');
}

/** Replace the collapsed-group set with the values main persisted. */
function applyCollapsedCategories(list) {
  collapsedCategories.clear();
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (typeof entry === 'string' && entry) collapsedCategories.add(entry);
  }
}

/**
 * User-managed group names, in display order. This is the renderer's mirror of
 * `TerminalTabPrefs.categories`.
 *
 * Grouping is otherwise *derived* from `session.category`, which cannot represent a
 * group with no tabs in it. This list is what lets a named group exist — and survive
 * a restart — while empty, which is why creating a group has to be its own operation
 * rather than a side effect of filing a tab.
 */
let terminalCategories = [];

/** Replace the group list with the values main persisted or echoed back. */
function applyCategories(list) {
  if (!Array.isArray(list)) return;
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const name = entry.trim();
    if (!name) continue;
    // Case-insensitive de-dupe, mirroring the main process: two names differing
    // only in case would otherwise paint two headers for one group.
    const folded = name.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    out.push(name);
  }
  terminalCategories = out;
}

function categoryKeyOf(session) {
  const raw = session && typeof session.category === 'string' ? session.category.trim() : '';
  return raw || UNCATEGORIZED_CATEGORY;
}

/**
 * The key a session is grouped under. Normally its own category — except for a split pane,
 * which is a pane of the tab that owns it: it is filed with its parent, so dragging the
 * parent into a group takes its panes along instead of leaving them behind in the catch-all.
 *
 * Display-only, exactly like the sleep bucket: `session.category` is never rewritten, so a
 * pane that is unsplit needs no bookkeeping. A pane whose parent is asleep never reaches
 * here — it is parked with that parent, which is also its wake path. One whose parent the
 * active filter dropped (or which is already gone) falls back to its own category and keeps
 * its own row, because a pane the sidebar drops is a pane that cannot be reached or closed.
 */
function groupKeyOf(session, keyBySessionId) {
  const parentId = (session && typeof session.splitOf === 'string') ? session.splitOf : '';
  const parentKey = parentId ? keyBySessionId.get(parentId) : undefined;
  return parentKey === undefined ? rowGroupKeyOf(session) : parentKey;
}

/** Category name -> user-chosen chip colour. Absence means "derive it from the name". */
let categoryColors = Object.create(null);
/** Categories the user marked with `*`. A marker only — `terminalCategories` orders. */
let starredCategories = new Set();
/**
 * Project ids in the order the user dragged the manager's project sections into.
 * Persisted by Main with the other tab prefs; a project missing from it keeps its
 * first-appearance slot after the ordered ones.
 */
let projectOrder = [];

/** Replace the project order with the value main persisted or echoed back. */
function applyProjectOrder(list) {
  projectOrder = Array.isArray(list) ? list.filter((entry) => typeof entry === 'string' && entry) : [];
}

/** Re-sort the project slots of `categoryOrder` by `projectOrder`; other keys keep their slots. */
function applyStoredProjectOrder() {
  if (!projectOrder.length) return;
  const slots = [];
  const keys = [];
  categoryOrder.forEach((key, index) => {
    if (isProjectGroupKey(key)) { slots.push(index); keys.push(key); }
  });
  const rank = (key) => {
    const i = projectOrder.indexOf(key.slice(PROJECT_GROUP_PREFIX.length));
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const sorted = keys
    .map((key, i) => ({ key, i }))
    .sort((a, b) => (rank(a.key) - rank(b.key)) || (a.i - b.i))
    .map((entry) => entry.key);
  slots.forEach((slot, i) => { categoryOrder[slot] = sorted[i]; });
}

function currentProjectKeys() {
  return categoryOrder.filter((key) => isProjectGroupKey(key));
}

/** Store a new project order: the shown keys first, then remembered ids not shown now. */
function commitProjectOrder(keys) {
  const ids = keys.map((key) => key.slice(PROJECT_GROUP_PREFIX.length));
  for (const id of projectOrder) if (!ids.includes(id)) ids.push(id);
  projectOrder = ids;
  renderTabs();
  persistTerminalTabPrefs();
}

/** Drop `sourceKey` before (or after) `targetKey`; both must share a parent folder. */
function moveProjectGroup(sourceKey, targetKey, after) {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return;
  if (projectParentByKey.get(sourceKey) !== projectParentByKey.get(targetKey)) return;
  const keys = currentProjectKeys();
  if (!keys.includes(sourceKey) || !keys.includes(targetKey)) return;
  keys.splice(keys.indexOf(sourceKey), 1);
  keys.splice(keys.indexOf(targetKey) + (after ? 1 : 0), 0, sourceKey);
  commitProjectOrder(keys);
}

/**
 * Move one project section by `delta` slots of the order the user sees inside its parent
 * folder. A promoted section steps among promoted ones only: crossing the boundary would
 * rewrite the stored order while the drawn order stayed the same, which reads as a dead key.
 */
function stepProjectGroup(key, delta) {
  const parentKey = projectParentByKey.get(key);
  const all = displayedProjectKeys.length ? displayedProjectKeys : currentProjectKeys();
  const shown = all.filter((k) => projectParentByKey.get(k) === parentKey);
  const from = shown.indexOf(key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= shown.length) return;
  if (promotedProjectKeys.has(key) !== promotedProjectKeys.has(shown[to])) return;
  moveProjectGroup(key, shown[to], delta > 0);
}

/** Replace the colour overrides with the values main persisted or echoed back. */
function applyCategoryColors(map) {
  categoryColors = Object.create(null);
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  for (const [key, color] of Object.entries(map)) {
    if (!key || typeof color !== 'string') continue;
    if (!/^#[0-9a-f]{6}$/i.test(color)) continue;
    categoryColors[key] = color;
  }
}

/** Replace the starred set with the values main persisted or echoed back. */
function applyStarredCategories(list) {
  starredCategories = new Set();
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (typeof entry === 'string' && entry) starredCategories.add(entry);
  }
}

function categoryLabelOf(key) {
  return key === UNCATEGORIZED_CATEGORY ? UNCATEGORIZED_CATEGORY_LABEL : key;
}

/** The colour a category derives from its own name, before any user choice. */
function derivedCategoryColorOf(key) {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash * 31) + key.charCodeAt(i)) | 0;
  }
  return CATEGORY_CHIP_COLORS[Math.abs(hash) % CATEGORY_CHIP_COLORS.length];
}

/** Deterministic palette pick so a category keeps its colour across renders. */
function categoryColorOf(key) {
  if (key === UNCATEGORIZED_CATEGORY) return '';
  // A user choice wins over the derived colour: the hash is a default, not a policy.
  const override = categoryColors[key];
  if (typeof override === 'string' && override) return override;
  return derivedCategoryColorOf(key);
}

// ---------------------------------------------------------------------------
// Capsules (projects): the axis a shared manager shell groups by.
//
// A window that owns a project shows that project's terminals, so its capsule is a constant
// there and grouping by it would add one useless header. The manager shell — a window Main
// has left Unassigned — shows terminals from every project instead, and there the capsule is
// the only thing that says which storefront a row belongs to.
// ---------------------------------------------------------------------------

/** Group-key namespace for a capsule section. Prefixed so a key can never collide with a
 *  user-typed group name (`terminalCategories` is what Main persists, so the two lists must
 *  stay distinguishable). */
const CAPSULE_GROUP_PREFIX = 'capsule:';

/**
 * True when this shell is the shared manager: no project of its own, so its view spans every
 * capsule. Main decides what a shell belongs to and this only reads the decision it sent — a
 * shell it has not described is not a manager, because nothing has said it is.
 */
function isSharedManagerShell() {
  return shellScope.ownerKind === 'unassigned';
}

function isCapsuleGroupKey(key) {
  return typeof key === 'string' && key.startsWith(CAPSULE_GROUP_PREFIX) && key.length > CAPSULE_GROUP_PREFIX.length;
}

/** Group-key namespace for a folder section — the manager's real grouping. Prefixed for the
 *  same reason the capsule namespace is: a key is never a user-typed group name. */
const FOLDER_GROUP_PREFIX = 'folder:';

function isFolderGroupKey(key) {
  return typeof key === 'string' && key.startsWith(FOLDER_GROUP_PREFIX) && key.length > FOLDER_GROUP_PREFIX.length;
}

/** A key derived from Main's own records (a folder, a capsule, a parent folder) rather than
 *  typed by the user. This is the guard every `terminalCategories` write goes through: the
 *  user list must never be able to capture a key the process invented. */
function isDerivedGroupKey(key) {
  return isCapsuleGroupKey(key) || isFolderGroupKey(key) || isProjectGroupKey(key)
    || (typeof key === 'string' && key.startsWith(PARENT_GROUP_PREFIX) && key.length > PARENT_GROUP_PREFIX.length);
}

/** Group-key namespace for a project section: the manager's primary grouping. */
const PROJECT_GROUP_PREFIX = 'project:';

function isProjectGroupKey(key) {
  return typeof key === 'string' && key.startsWith(PROJECT_GROUP_PREFIX) && key.length > PROJECT_GROUP_PREFIX.length;
}

/**
 * Group-key namespace for a parent-folder block: the direct parent directory of a project's
 * workspace folder, lower-cased. Prefixed so it can never collide with another group key,
 * and it only ever names a block header — never a section — so rows are not filed under it.
 */
const PARENT_GROUP_PREFIX = 'parent:';
/** The workspace root parent labels are written relative to; the root itself reads as its last segment. */
const PARENT_LABEL_ROOT = 'E:\\Work';
const PARENT_LABEL_SEPARATOR = ' › ';
/**
 * The block drawn last, holding every section no parent folder holds: a project whose folder
 * is unknown, and the folder or capsule fallback of rows no project claims. A real block key
 * is a lower-cased path (`x:\…`, `\\…` or `/…`), never `*`, so the two cannot alias.
 */
const OTHER_PARENT_KEY = `${PARENT_GROUP_PREFIX}*`;
const OTHER_PARENT_LABEL = 'KHÁC';
const OTHER_PARENT_TITLE = 'Dự án chưa rõ thư mục, và terminal chưa thuộc dự án nào';

/** Manager section key -> the block it belongs to, as of the last grouping. */
const projectParentByKey = new Map();

/**
 * The direct parent directory of `folderPath`, or null when there is none to name.
 * `path` keeps the case Main reported; `key` is its lower-cased identity, so `E:\Work\Apps`
 * and `e:\work\apps` are one block. Both separators and trailing ones are accepted.
 */
function parentFolderInfo(folderPath) {
  const raw = typeof folderPath === 'string' ? folderPath.trim() : '';
  if (!raw) return null;
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  const windowsStyle = raw.includes('\\') || /^[a-zA-Z]:/.test(raw);
  let path;
  if (windowsStyle) {
    const parentParts = parts.slice(0, -1);
    if (parentParts.length === 0) return null;
    const unc = raw.startsWith('\\\\') ? '\\\\' : '';
    path = unc + parentParts.join('\\');
    if (parentParts.length === 1 && !unc) path += '\\';
  } else {
    path = '/' + parts.slice(0, -1).join('/');
  }
  return { key: PARENT_GROUP_PREFIX + path.toLowerCase(), path, label: parentGroupLabel(path) };
}

/** `E:\Work\themes\f1genz` -> `THEMES › F1GENZ`; the root -> `WORK`; elsewhere the full path. */
function parentGroupLabel(path) {
  const root = PARENT_LABEL_ROOT.toLowerCase();
  const folded = path.toLowerCase();
  if (folded === root) return PARENT_LABEL_ROOT.split('\\').pop().toUpperCase();
  if (folded.startsWith(`${root}\\`)) {
    return path.slice(root.length + 1).split('\\').filter(Boolean)
      .map((segment) => segment.toUpperCase()).join(PARENT_LABEL_SEPARATOR);
  }
  return path;
}

/**
 * Stamp every section of the manager with its block. A project's own workspace folder (Main's
 * inventory) wins over the folder of whichever row created the section: a row may sit in a
 * sub-folder of the workspace. A project with no known folder, and the folder or capsule
 * fallback of rows no project claims, belong to the trailing `KHÁC` block, so no section is
 * ever drawn outside a labelled block.
 */
function assignParentFolders(groups) {
  projectParentByKey.clear();
  if (!isSharedManagerShell()) return;
  for (const g of groups) {
    if (!isDerivedGroupKey(g.key)) continue;
    const info = g.kind === 'project'
      ? parentFolderInfo(projectWorkspacePaths.get(g.projectId) || g.folderPath)
      : null;
    g.parentKey = info ? info.key : OTHER_PARENT_KEY;
    g.parentPath = info ? info.path : '';
    g.parentLabel = info ? info.label : OTHER_PARENT_LABEL;
    projectParentByKey.set(g.key, g.parentKey);
  }
}

/**
 * Derive which project sections are drawn indented under a Leader's section. Nothing is stored:
 * the affiliation is the live `workerOf` stamp. A worker row stays in its OWN project's section;
 * that section nests under the Leader's when every row of it (split panes aside) is a worker of
 * ONE Leader whose row sits in a different section — a project that also holds terminals of its
 * own, or workers of several Leaders, does not nest. The nesting is one level: a Leader that is
 * itself nested, or no longer marked, anchors nothing. `group.nestedUnder` is the Leader
 * section's key, or '' for no nesting.
 */
function assignLeaderNesting(groups) {
  for (const g of groups) g.nestedUnder = '';
  if (!isSharedManagerShell()) return;
  const sectionOfLeader = new Map();
  for (const g of groups) {
    for (const s of g.items) {
      if (s && s.leader === true && !s.splitOf) sectionOfLeader.set(s.id, g.key);
    }
  }
  const candidates = new Map();
  for (const g of groups) {
    if (g.kind !== 'project') continue;
    const rows = g.items.filter((s) => s && !s.splitOf);
    if (!rows.length || rows.some((s) => typeof s.workerOf !== 'string' || !s.workerOf)) continue;
    const leaderIds = new Set(rows.map((s) => s.workerOf));
    if (leaderIds.size !== 1) continue;
    const anchor = sectionOfLeader.get(leaderIds.values().next().value);
    if (anchor && anchor !== g.key) candidates.set(g.key, anchor);
  }
  for (const g of groups) {
    const anchor = candidates.get(g.key);
    if (anchor && !candidates.has(anchor)) g.nestedUnder = anchor;
  }
}

/**
 * Move every nested section to sit right after its Leader's section (after the nested sections
 * already placed there) and give it the Leader's awake/parent-block standing, so the drawn run
 * stays one block and no block header splits a Leader from the sections indented under it.
 * In place; a section whose Leader section is not in the run keeps its slot and un-nests.
 */
function nestLeaderSections(arranged) {
  for (const g of arranged.filter((x) => x.nestedUnder)) {
    const from = arranged.indexOf(g);
    arranged.splice(from, 1);
    const anchorAt = arranged.findIndex((x) => x.key === g.nestedUnder);
    if (anchorAt < 0) {
      g.nestedUnder = '';
      arranged.splice(from, 0, g);
      continue;
    }
    const anchor = arranged[anchorAt];
    let at = anchorAt;
    while (arranged[at + 1] && arranged[at + 1].nestedUnder === g.nestedUnder) at += 1;
    g.promoted = anchor.promoted === true;
    g.parentKey = anchor.parentKey;
    g.parentPath = anchor.parentPath;
    g.parentLabel = anchor.parentLabel;
    projectParentByKey.set(g.key, g.parentKey);
    arranged.splice(at + 1, 0, g);
  }
}

/** A folder section and a project section both speak for a workspace folder: they share the
 *  new-terminal, Space, run-count and appearance controls. */
function isFolderLikeGroupKey(key) {
  return isFolderGroupKey(key) || isProjectGroupKey(key);
}

function isFolderLikeGroup(group) {
  return Boolean(group) && (group.kind === 'folder' || group.kind === 'project');
}

/** Capsule id -> { id, name, workspacePath, projectId } behind the rows on screen. */
let capsuleIndex = new Map();
let capsuleIndexLoaded = false;
let capsuleIndexPending = null;

/** Normalize one capsule row. `resolvedProjectId` is Main's additively resolved affiliation
 *  for a capsule whose own record claims none. */
function capsuleEntryOf(capsule) {
  if (!capsule || typeof capsule !== 'object') return null;
  const id = typeof capsule.id === 'string' ? capsule.id.trim() : '';
  if (!id) return null;
  const resolved = typeof capsule.resolvedProjectId === 'string' ? capsule.resolvedProjectId.trim() : '';
  const claimed = typeof capsule.projectId === 'string' ? capsule.projectId.trim() : '';
  return {
    id,
    name: typeof capsule.name === 'string' && capsule.name.trim() ? capsule.name.trim() : id,
    workspacePath: typeof capsule.workspacePath === 'string' ? capsule.workspacePath : '',
    projectId: resolved || claimed,
  };
}

/** Load capsule labels for the shared manager's grouping, not project destinations. */
function ensureCapsuleIndex(force = false) {
  if (capsuleIndexPending) return capsuleIndexPending;
  if (capsuleIndexLoaded && !force) return Promise.resolve(false);
  const read = (async () => {
    if (!api?.listCapsules) {
      capsuleIndexLoaded = true;
      return false;
    }
    try {
      const reply = await api.listCapsules();
      const rows = reply && typeof reply === 'object' && Array.isArray(reply.capsules) ? reply.capsules : null;
      if (!rows) {
        capsuleIndexLoaded = true;
        return false;
      }
      const next = new Map();
      for (const row of rows) {
        const entry = capsuleEntryOf(row);
        if (entry) next.set(entry.id, entry);
      }
      capsuleIndex = next;
      capsuleIndexLoaded = true;
      return true;
    } catch {
      capsuleIndexLoaded = true;
      return false;
    }
  })();
  capsuleIndexPending = read;
  const settle = () => { if (capsuleIndexPending === read) capsuleIndexPending = null; };
  read.then(settle, settle);
  return read;
}

/**
 * Colour and star per project id, read from the same inventory the picker uses. Main owns the
 * values; this map is a display copy, replaced wholesale on every read so it can never drift.
 */
let projectAppearance = new Map();
let projectAppearancePending = null;
/** projectId -> 'LIVE' | 'DEAD' | 'STALE', from Main's reconciled stored inventory. */
let projectStatus = new Map();
/** projectId -> { name, workspacePath } from Main's stored inventory. */
let projectStoredInfo = new Map();
/** projectId -> workspace folder, from the open candidates and the stored inventory (stored wins). */
let projectWorkspacePaths = new Map();

const PERSONAL_OWNER_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000002';

function isPersonalOwnerProject(projectId) {
  if (!projectId) return false;
  if (projectId === PERSONAL_OWNER_PROJECT_ID) return true;
  if (typeof projectAppearance !== 'undefined' && projectAppearance.get(projectId)?.personalOwnerOnly === true) return true;
  if (typeof projectStoredInfo !== 'undefined' && projectStoredInfo.get(projectId)?.personalOwnerOnly === true) return true;
  return false;
}

function ensureProjectAppearance() {
  if (projectAppearancePending) return projectAppearancePending;
  const read = (async () => {
    try {
      const reply = await api?.listProjects?.();
      if (!Array.isArray(reply?.candidates)) return false;
      const next = new Map();
      // Stored rows carry appearance too: a DEAD/STALE project keeps the colour/star it
      // was saved with, so building the map only from open candidates erased it every
      // refresh.
      const rows = [...(reply.candidates || []), ...(reply.stored || [])];
      const seen = new Set();
      for (const candidate of rows) {
        if (!candidate || typeof candidate.projectId !== 'string' || seen.has(candidate.projectId)) continue;
        seen.add(candidate.projectId);
        next.set(candidate.projectId, {
          color: typeof candidate.color === 'string' ? candidate.color : '',
          starred: candidate.starred === true,
          name: typeof candidate.name === 'string' && candidate.name.trim()
            ? candidate.name.trim()
            : (typeof candidate.title === 'string' ? candidate.title.trim() : ''),
        });
      }
<<<<<<< HEAD
      const candidates = Array.isArray(reply.candidates) ? reply.candidates : [];
      const stored = Array.isArray(reply.stored) ? reply.stored : [];

      const byId = new Map();
      const orderedIds = [];
      for (const row of [...candidates, ...stored]) {
        if (!row || typeof row !== 'object' || typeof row.projectId !== 'string' || !row.projectId) continue;
        const pid = row.projectId;
        let rec = byId.get(pid);
        if (!rec) {
          rec = {
            projectId: pid,
            color: '',
            starred: false,
            personalOwnerOnly: pid === PERSONAL_OWNER_PROJECT_ID,
            name: '',
            workspacePath: '',
            status: '',
            statusReason: '',
            parentProjectId: '',
            role: '',
            workspaces: [],
          };
          byId.set(pid, rec);
          orderedIds.push(pid);
        }
        if (typeof row.color === 'string' && row.color) rec.color = row.color;
        if (row.starred === true) rec.starred = true;
        if (row.personalOwnerOnly === true) rec.personalOwnerOnly = true;
        const rowName = typeof row.name === 'string' && row.name.trim()
          ? row.name.trim()
          : (typeof row.title === 'string' ? row.title.trim() : '');
        if (rowName) rec.name = rowName;
        const rowPath = typeof row.workspacePath === 'string' && row.workspacePath.trim()
          ? row.workspacePath.trim()
          : (typeof row.rootPath === 'string' && row.rootPath.trim() ? row.rootPath.trim() : '');
        if (rowPath) rec.workspacePath = rowPath;
        if (typeof row.status === 'string' && row.status) rec.status = row.status;
        if (typeof row.statusReason === 'string' && row.statusReason) rec.statusReason = row.statusReason;
        if (typeof row.parentProjectId === 'string' && row.parentProjectId.trim()) rec.parentProjectId = row.parentProjectId.trim();
        if (typeof row.role === 'string' && row.role.trim()) rec.role = row.role.trim();
        if (Array.isArray(row.workspaces) && row.workspaces.length > 0) {
          rec.workspaces.push(...row.workspaces);
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
      const candidates = Array.isArray(reply.candidates) ? reply.candidates : [];
      const stored = Array.isArray(reply.stored) ? reply.stored : [];

      const byId = new Map();
      const orderedIds = [];
      for (const row of [...candidates, ...stored]) {
        if (!row || typeof row !== 'object' || typeof row.projectId !== 'string' || !row.projectId) continue;
        const pid = row.projectId;
        let rec = byId.get(pid);
        if (!rec) {
          rec = {
            projectId: pid,
            color: '',
            starred: false,
            name: '',
            workspacePath: '',
            status: '',
            statusReason: '',
            parentProjectId: '',
            role: '',
            workspaces: [],
          };
          byId.set(pid, rec);
          orderedIds.push(pid);
        }
        if (typeof row.color === 'string' && row.color) rec.color = row.color;
        if (row.starred === true) rec.starred = true;
        const rowName = typeof row.name === 'string' && row.name.trim()
          ? row.name.trim()
          : (typeof row.title === 'string' ? row.title.trim() : '');
        if (rowName) rec.name = rowName;
        const rowPath = typeof row.workspacePath === 'string' && row.workspacePath.trim()
          ? row.workspacePath.trim()
          : (typeof row.rootPath === 'string' && row.rootPath.trim() ? row.rootPath.trim() : '');
        if (rowPath) rec.workspacePath = rowPath;
        if (typeof row.status === 'string' && row.status) rec.status = row.status;
        if (typeof row.statusReason === 'string' && row.statusReason) rec.statusReason = row.statusReason;
        if (typeof row.parentProjectId === 'string' && row.parentProjectId.trim()) rec.parentProjectId = row.parentProjectId.trim();
        if (typeof row.role === 'string' && row.role.trim()) rec.role = row.role.trim();
        if (Array.isArray(row.workspaces) && row.workspaces.length > 0) {
          rec.workspaces.push(...row.workspaces);
=======
      projectAppearance = next;
      const nextStatus = new Map();
      if (Array.isArray(reply.stored)) {
        for (const row of reply.stored) {
          if (row && typeof row.projectId === 'string' && typeof row.status === 'string') nextStatus.set(row.projectId, row.status);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
        }
      }
      projectStatus = nextStatus;
      const nextInfo = new Map();
      if (Array.isArray(reply.stored)) {
        for (const row of reply.stored) {
          if (row && typeof row.projectId === 'string') {
            nextInfo.set(row.projectId, {
              name: typeof row.name === 'string' ? row.name.trim() : '',
              workspacePath: typeof row.workspacePath === 'string' ? row.workspacePath : '',
            });
          }
        }
      }
<<<<<<< HEAD

      const next = new Map();
      const nextStatus = new Map();
      const nextInfo = new Map();
      const nextPaths = new Map();
      for (const pid of orderedIds) {
        const rec = byId.get(pid);
        next.set(pid, {
          color: rec.color,
          starred: rec.starred,
          personalOwnerOnly: rec.personalOwnerOnly === true,
          name: rec.name,
        });
        if (rec.status) nextStatus.set(pid, rec.status);
        nextInfo.set(pid, {
          name: rec.name,
          workspacePath: rec.workspacePath,
          statusReason: rec.statusReason,
          personalOwnerOnly: rec.personalOwnerOnly === true,
        });
        if (rec.workspacePath) nextPaths.set(pid, rec.workspacePath);
      }

      const nextWorkersByParent = new Map();
      for (const [parentId, map] of nestedMapByParent.entries()) {
        nextWorkersByParent.set(parentId, Array.from(map.values()));
      }

      projectIds = orderedIds.filter((id) => !nextNestedParent.has(id));
      projectAppearance = next;
      projectStatus = nextStatus;
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)

      const next = new Map();
      const nextStatus = new Map();
      const nextInfo = new Map();
      const nextPaths = new Map();
      for (const pid of orderedIds) {
        const rec = byId.get(pid);
        next.set(pid, {
          color: rec.color,
          starred: rec.starred,
          name: rec.name,
        });
        if (rec.status) nextStatus.set(pid, rec.status);
        nextInfo.set(pid, {
          name: rec.name,
          workspacePath: rec.workspacePath,
          statusReason: rec.statusReason,
        });
        if (rec.workspacePath) nextPaths.set(pid, rec.workspacePath);
      }

      const nextWorkersByParent = new Map();
      for (const [parentId, map] of nestedMapByParent.entries()) {
        nextWorkersByParent.set(parentId, Array.from(map.values()));
      }

      projectIds = orderedIds.filter((id) => !nextNestedParent.has(id));
      projectAppearance = next;
      projectStatus = nextStatus;
=======
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
      projectStoredInfo = nextInfo;
      const nextPaths = new Map();
      for (const row of rows) {
        if (row && typeof row.projectId === 'string' && typeof row.workspacePath === 'string' && row.workspacePath.trim()) {
          nextPaths.set(row.projectId, row.workspacePath.trim());
        }
      }
      projectWorkspacePaths = nextPaths;
      return true;
    } catch {
      return false;
    }
  })();
  projectAppearancePending = read;
  const settle = () => { if (projectAppearancePending === read) projectAppearancePending = null; };
  read.then(settle, settle);
  return read;
}

/**
 * Main says the stored project list moved (a folder pick created one, or one was renamed,
 * recoloured or removed). A read already in flight may predate the change, so the refresh
 * waits it out and reads again before repainting the sections.
 */
async function refreshProjectInventory() {
  if (!isSharedManagerShell()) return;
  if (projectAppearancePending) await projectAppearancePending.catch(() => false);
  const changed = await ensureProjectAppearance();
  if (changed && typeof renderTabs === 'function') renderTabs();
}
api?.onProjectInventoryChanged?.(() => { void refreshProjectInventory(); });

/** The project a row belongs to, taken from its owner key; '' for unassigned and agent rows. */
function projectIdOfRow(row) {
  const owner = row && typeof row.ownerKey === 'string' ? row.ownerKey : '';
  if (!owner.startsWith('project:')) return '';
  const id = owner.slice('project:'.length).trim();
  return id; // a whitespace-only stamp is malformed, same as Main's parseOwnerKey rules
}

/** Write a colour or star through Main; the display copy follows Main's answer, not the click. */
async function writeProjectAppearance(projectId, patch) {
  try {
    const result = await api?.setProjectAppearance?.({ projectId, ...patch });
    if (result && result.status === 'UPDATED') {
      const current = projectAppearance.get(projectId) || {};
      projectAppearance.set(projectId, {
        color: typeof result.color === 'string' ? result.color : (patch.color === null ? '' : current.color || ''),
        starred: result.starred === true,
        personalOwnerOnly: current.personalOwnerOnly === true || projectId === PERSONAL_OWNER_PROJECT_ID,
        name: current.name || '',
      });
      if (typeof renderTabs === 'function') renderTabs();
      return true;
    }
  } catch {}
  if (typeof showTerminalNotice === 'function') showTerminalNotice('Không lưu được màu/sao của dự án', 'error');
  return false;
}

/** The capsule a session is filed under, or '' when it carries none. */
function capsuleIdOf(session) {
  return session && typeof session.capsuleId === 'string' ? session.capsuleId.trim() : '';
}

/** Display name for a capsule id. An id the index has never seen is shown as itself: the row
 *  still belongs to that capsule, and naming it something else would be a guess. */
function capsuleLabelOf(capsuleId) {
  const entry = capsuleIndex.get(capsuleId);
  return entry ? entry.name : capsuleId;
}

/** The workspace path behind a capsule id, or '' when the index has not named it. */
function capsulePathOf(capsuleId) {
  const entry = capsuleIndex.get(capsuleId);
  return entry ? entry.workspacePath : '';
}

/**
 * The group a row belongs in for this shell: its real folder in the manager, its category
 * everywhere else — and its category in the manager too when the row carries no stamped
 * folder, which is what keeps a terminal that was never given a workspace reachable. A
 * manager row predating the projection keeps its capsule section: grouping by a missing
 * `folderKey` would collapse every older row into the catch-all.
 */
function rowGroupKeyOf(session) {
  if (isSharedManagerShell()) {
    // The project is the manager's primary axis: every folder and capsule of one project
    // lands under one header. Only a row Main cannot attribute to a project falls back to
    // its folder or capsule, so nothing is ever dropped from the list.
    const projectId = projectIdForGrouping(session);
    if (projectId) return PROJECT_GROUP_PREFIX + projectId;
    const folderKey = session && typeof session.folderKey === 'string' ? session.folderKey.trim() : '';
    if (folderKey) return FOLDER_GROUP_PREFIX + folderKey;
    const capsuleId = capsuleIdOf(session);
    if (capsuleId) return CAPSULE_GROUP_PREFIX + capsuleId;
    return UNCATEGORIZED_CATEGORY;
  }
  // A project shell shows one flat list of its own terminals. The legacy category
  // classification (`session.category` / `terminalCategories`) is retired: it mirrored
  // project names and duplicated what the chip already tells the user, so a stored
  // value can never divide the list into dead headers again.
  return UNCATEGORIZED_CATEGORY;
}

/** Project a manager row is grouped under: its own stamped owner first, then the project the
 *  capsule index resolves for the row's capsule; '' when neither names one. */
function projectIdForGrouping(session) {
  const owned = projectIdOfRow(session);
  if (owned) return owned;
  const entry = capsuleIndex.get(capsuleIdOf(session));
  return entry && entry.projectId ? entry.projectId : '';
}

/**
 * The group record for one key, seeded by the row that created it: a folder section in the
 * manager carries the folder's label, its real path and the capsule that can speak for it,
 * while a user group keeps its own name. The `row` is optional because a seeded category has
 * no row behind it.
 */
function buildGroupForKey(key, row) {
  const projectId = isProjectGroupKey(key) ? key.slice(PROJECT_GROUP_PREFIX.length) : projectIdOfRow(row);
  const projectColor = projectId ? (projectAppearance.get(projectId) || {}).color : undefined;
  if (isProjectGroupKey(key)) {
    const known = projectAppearance.get(projectId) || {};
    const folderPath = row && typeof row.folderPath === 'string' ? row.folderPath : '';
    const folderLabel = row && typeof row.folderLabel === 'string' ? row.folderLabel.trim() : '';
    return {
      key,
      kind: 'project',
      projectId,
      capsuleId: capsuleIdOf(row) || '',
      folderPath,
      folderPaths: folderPath ? [folderPath] : [],
      label: known.name || folderLabel || projectId,
      color: projectColor || derivedCategoryColorOf(key),
      hint: folderPath,
      items: [],
    };
  }
  if (isFolderGroupKey(key)) {
    const folderLabel = row && typeof row.folderLabel === 'string' && row.folderLabel.trim()
      ? row.folderLabel.trim()
      : key.slice(FOLDER_GROUP_PREFIX.length);
    const folderPath = row && typeof row.folderPath === 'string' ? row.folderPath : '';
    return {
      key,
      kind: 'folder',
      projectId,
      capsuleId: capsuleIdOf(row) || '',
      folderPath,
      label: folderLabel,
      color: projectColor || derivedCategoryColorOf(key),
      hint: folderPath,
      items: [],
    };
  }
  if (isCapsuleGroupKey(key)) {
    const capsuleId = key.slice(CAPSULE_GROUP_PREFIX.length);
    return {
      key,
      kind: 'capsule',
      projectId,
      capsuleId,
      label: capsuleLabelOf(capsuleId),
      color: projectColor || derivedCategoryColorOf(capsuleId),
      hint: capsulePathOf(capsuleId),
      items: [],
    };
  }
  return { key, kind: 'category', label: categoryLabelOf(key), color: categoryColorOf(key), items: [] };
}

/**
 * Bucket sessions by the group key this shell files rows under — a capsule in the manager,
 * a category otherwise — preserving the first-appearance order of each group. Iterating
 * `sessions` (which main owns) is what makes the group order stable across renders — a
 * hash-map or alphabetical sort would reshuffle the sidebar every time a tab's activity changed.
 */
function groupSessionsByCategory(list) {
  const groups = [];
  const byKey = new Map();
  // `terminalCategories` is retired with the legacy classification it drove: no category
  // is seeded from the stored list, in any shell (project sections are seeded further
  // below, Terminal Manager only). The order array still holds group keys so
  // first-appearance ordering keeps working for the sections that remain.
  // Every session's own key, so a pane can be filed under the key of the tab it splits.
  const keyBySessionId = new Map();
  for (const s of (list || [])) keyBySessionId.set(s.id, rowGroupKeyOf(s));
  for (const s of (list || [])) {
    const key = groupKeyOf(s, keyBySessionId);
    let group = byKey.get(key);
    if (!group) {
      group = buildGroupForKey(key, s);
      byKey.set(key, group);
      groups.push(group);
      if (!categoryOrder.includes(key)) categoryOrder.push(key);
    }
    // A later row in the same folder may carry the capsule its group could not name at
    // creation; the first usable one wins so the header's actions can always find it.
    if (isFolderLikeGroup(group) && !group.capsuleId) {
      const rowCapsule = capsuleIdOf(s);
      if (rowCapsule) group.capsuleId = rowCapsule;
    }
    // A project owns several folders: keep every distinct one so the header can name them all
    // while its actions act on the first.
    if (group.kind === 'project') {
      const rowFolder = typeof s.folderPath === 'string' ? s.folderPath : '';
      if (rowFolder && !group.folderPaths.includes(rowFolder)) {
        group.folderPaths.push(rowFolder);
        if (!group.folderPath) group.folderPath = rowFolder;
        group.hint = group.folderPaths.join(' · ');
      }
    }
    group.items.push(s);
  }
  if (isSharedManagerShell()) {
    // The Terminal Manager lists every stored project, terminal or not: it is the one place
    // the whole inventory is seen without clicking into anything. A project with no live
    // terminal has no row to carry its section, so it is seeded from Main's stored list.
    for (const [projectId] of projectStatus) {
      // LIVE, DEAD and STALE are all shown; the status only dims/marks the header.
      const key = PROJECT_GROUP_PREFIX + projectId;
      if (byKey.has(key)) continue;
      const info = projectStoredInfo.get(projectId) || {};
      const seeded = buildGroupForKey(key, null);
      if (info.name) seeded.label = info.name;
      if (info.workspacePath) {
        seeded.folderPath = info.workspacePath;
        seeded.folderPaths = [info.workspacePath];
        seeded.hint = info.workspacePath;
      }
      byKey.set(key, seeded);
      groups.push(seeded);
      if (!categoryOrder.includes(key)) categoryOrder.push(key);
    }
  }
  // A key keeps the slot it first appeared in, so dragging a tab between groups
  // can never reshuffle the sidebar: only the tabs inside a group move.
  const liveKeys = new Set(groups.map((g) => g.key));
  for (let i = categoryOrder.length - 1; i >= 0; i -= 1) {
    if (!liveKeys.has(categoryOrder[i])) categoryOrder.splice(i, 1);
  }
  applyStoredProjectOrder();
  groups.sort((a, b) => categoryOrder.indexOf(a.key) - categoryOrder.indexOf(b.key));
  disambiguateProjectGroupLabels(groups);
  assignParentFolders(groups);
  assignLeaderNesting(groups);
  return groups;
}

/**
 * Project sections with the same display name (the same storefront checked out under
 * several folders, or distinct records for one root) are disambiguated by the nearest
 * folder segment that differs; identical or unknown folders fall back to the project id
 * tail. A colliding folder section keeps the project label stable and gets a `thư mục`
 * marker, plus a path segment when multiple folder sections also collide.
 * `group.displayLabel` is a read-out for the header only; rename, search and stored state
 * keep the real label.
 */
function disambiguateProjectGroupLabels(groups) {
  const candidateGroups = groups.filter((g) => g && (g.kind === 'project' || g.kind === 'folder'));
  for (const g of candidateGroups) g.displayLabel = '';
  // The sidebar paints headers upper-case, so "S2 Spa" and "S2 SPA" read as one name.
  const byLabel = new Map();
  for (const g of candidateGroups) {
    const label = (g.label || '').trim();
    if (!label) continue;
    const bucket = byLabel.get(label.toLowerCase()) || [];
    bucket.push(g);
    byLabel.set(label.toLowerCase(), bucket);
  }
  for (const [foldedLabel, bucket] of byLabel) {
    if (bucket.length < 2) continue;
    const projects = bucket.filter((g) => g.kind === 'project');
    const folders = bucket.filter((g) => g.kind === 'folder');
    if (projects.length >= 2) {
      const suffixes = projectFolderSuffixes(foldedLabel, projects);
      projects.forEach((g, i) => {
        const label = g.label.trim();
        const suffix = suffixes[i];
        g.displayLabel = suffix ? `${label} · ${suffix}` : label;
      });
    }
    if (folders.length > 0 && (projects.length > 0 || folders.length >= 2)) {
      if (folders.length === 1) {
        const fg = folders[0];
        const label = fg.label.trim();
        fg.displayLabel = `${label} · thư mục`;
      } else {
        const folderSuffixes = projectFolderSuffixes(foldedLabel, folders);
        folders.forEach((fg, i) => {
          const label = fg.label.trim();
          const seg = folderSuffixes[i];
          fg.displayLabel = seg ? `${label} · thư mục · ${seg}` : `${label} · thư mục`;
        });
      }
    }
  }
}

/** One suffix per section of a same-label collision; see `disambiguateProjectGroupLabels`. */
function projectFolderSuffixes(label, bucket) {
  const foldedLabel = label.toLowerCase();
  // Windows folders compare case-insensitively, so `E:\x` and `e:\X` are one folder.
  const segments = bucket.map((g) => (typeof g.folderPath === 'string' ? g.folderPath : '')
    .trim()
    .split(/[\\/]+/)
    .filter(Boolean));
  const folded = segments.map((parts) => parts.map((part) => part.toLowerCase()));
  const idTail = (g) => (typeof g.projectId === 'string' && g.projectId ? '…' + g.projectId.slice(-4) : '');
  const picked = bucket.map((g, i) => {
    const parts = segments[i];
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const own = folded[i][parts.length - depth];
      // A segment that repeats the label would paint "X · X".
      if (own === foldedLabel) continue;
      const shared = folded.some((other, j) => j !== i && other[other.length - depth] === own);
      if (!shared) return parts[parts.length - depth];
    }
    return '';
  });
  // Segments unique at their own depth can still read the same across depths.
  const counts = new Map();
  for (const s of picked) if (s) counts.set(s.toLowerCase(), (counts.get(s.toLowerCase()) || 0) + 1);
  return bucket.map((g, i) => {
    const s = picked[i];
    return s && counts.get(s.toLowerCase()) === 1 ? s : idTail(g);
  });
}

/**
 * Release every renderer-side resource for one pooled pane. Shared by the
 * closed-session sweep, the sleeping-session sweep and hidden-pane parking so a
 * pane can never keep a live xterm (and its WebGL context) alive. `keepLayout`
 * keeps the session's split geometry: a parked session is still open.
 */
function releaseTerminalPane(id, item, options) {
  if (!item) return;
  // Async work started while the pane was live (activate-time refits, settle timers, in-flight
  // hydration) holds this item directly, so disposal needs a flag: without it those paths call
  // into a dead xterm and throw.
  item.released = true;
  // The hydration continuation re-reads this epoch after every await, so bumping it here retires
  // work already in flight even along a path that only checks the epoch.
  item.hydrationEpoch = (item.hydrationEpoch || 0) + 1;
  try {
    if (item.writeTarget && window.globalTerminalWriteDispatcher) {
      window.globalTerminalWriteDispatcher.cancel(item.writeTarget);
    }
  } catch {}
  item.writeTarget = null;
  try { item.pendingQueue?.clear?.(); } catch {}
  item.onDeltaFlushDone = null;
  try { item.fileLinksProvider?.dispose(); } catch {}
  try { item.webLinksAddon?.dispose(); } catch {}
  releasePaneWebgl(item);
  try { item.term.dispose(); } catch {}
  if (globalResizeObserver) {
    try { globalResizeObserver.unobserve(item.paneEl); } catch {}
  }
  try { item.paneEl.remove(); } catch {}
  rawTerminalPool.delete(id);
  if (options && options.keepLayout) return;
  sessionSplitRatios.delete(id);
  sessionSplitPaneWidths.delete(id);
}

// Hidden-pane parking (policy: src/shared/terminal-pane-parking.ts). A pane hidden long enough
// gives up its xterm, scrollback copy and WebGL context; the session keeps its PTY and the pane is
// rebuilt from the daemon's buffer on the next activation, the same path a never-opened tab takes.
const TERMINAL_PARK_SWEEP_MS = 15_000;
let terminalPaneActivationSeq = 0;
let terminalParkSweepTimer = null;

/** Panes that must stay built: anything mid-transition, or a reader's place nothing could restore. */
function isTerminalPaneParkExempt(id, item) {
  return item.isUserScrolledUp === true
    || item.activeHydratingEpoch != null
    || item.hasAuthoritativeState !== true
    || wakeInFlight.has(id)
    || deferredWakeInput.has(id)
    || splitPanes.has(id);
}

/** Park the hidden panes the policy picks; returns the parked session ids. */
function sweepParkedTerminalPanes(nowMs = Date.now()) {
  if (typeof selectParkedTerminalPanes !== 'function') return [];
  const candidates = [];
  for (const [id, item] of rawTerminalPool.entries()) {
    if (!item || item.released || !item.paneEl) continue;
    if (item.paneEl.classList.contains('active')) {
      item.hiddenSinceMs = null;
      continue;
    }
    if (item.hiddenSinceMs == null) item.hiddenSinceMs = nowMs;
    candidates.push({
      id,
      hiddenSinceMs: item.hiddenSinceMs,
      lastActivatedSeq: item.lastActivatedSeq || 0,
      exempt: isTerminalPaneParkExempt(id, item),
    });
  }
  const parked = [];
  for (const id of selectParkedTerminalPanes(candidates, { nowMs })) {
    const item = rawTerminalPool.get(id);
    if (!item || item.paneEl.classList.contains('active')) continue;
    releaseTerminalPane(id, item, { keepLayout: true });
    parked.push(id);
  }
  if (parked.length > 0) console.debug(`[terminal-park] parked=${parked.join(',')} live=${rawTerminalPool.size}`);
  return parked;
}

function ensureTerminalParkSweep() {
  if (terminalParkSweepTimer !== null || typeof selectParkedTerminalPanes !== 'function') return;
  terminalParkSweepTimer = setInterval(() => { sweepParkedTerminalPanes(); }, TERMINAL_PARK_SWEEP_MS);
  try { terminalParkSweepTimer.unref?.(); } catch {}
}

// Keystrokes that triggered a wake are buffered until the fresh PTY has a pane,
// so the first character the user typed is never dropped on the floor.
const deferredWakeInput = new Map();
const wakeInFlight = new Set();

/**
 * Ask main to wake a sleeping session, buffering any input that caused the wake.
 * Safe to call repeatedly: at most one wake request is in flight per session.
 */
function wakeSleepingSession(sessionId, pendingInput) {
  if (!sessionId) return;
  if (pendingInput) {
    deferredWakeInput.set(sessionId, (deferredWakeInput.get(sessionId) || '') + pendingInput);
  }
  if (wakeInFlight.has(sessionId)) return;
  wakeInFlight.add(sessionId);
  let result;
  try {
    result = api?.wakeTerminal?.(sessionId);
  } catch {
    wakeInFlight.delete(sessionId);
    return;
  }
  Promise.resolve(result)
    .then(() => {
      wakeInFlight.delete(sessionId);
      flushDeferredWakeInput();
    })
    .catch(() => {
      wakeInFlight.delete(sessionId);
    });
}

/**
 * Deliver buffered wake keystrokes once main reports the session awake and a
 * surface shows it again: its pooled pane, or the split pane for a split session.
 * Called after every session broadcast; entries whose session is still asleep
 * stay buffered.
 */
function flushDeferredWakeInput() {
  if (deferredWakeInput.size === 0) return;
  for (const [sessionId, text] of Array.from(deferredWakeInput.entries())) {
    if (isSessionSleeping(sessionId)) continue;
    const shownBySplit = splitPanes.has(sessionId);
    if (!shownBySplit && !rawTerminalPool.has(sessionId)) continue;
    deferredWakeInput.delete(sessionId);
    api?.sendTerminalInputTo?.(sessionId, text);
  }
}

/** Single funnel for pane input so "typing wakes a sleeping session" is total. */
function sendTerminalInputFor(sessionId, data) {
  if (!sessionId || !data) return;
  noteTerminalUserInput(sessionId);
  const act = sessionActivity.get(sessionId);
  if (act && act.isWaiting) {
    act.isWaiting = false;
    updateTabActivityUi(sessionId);
  }
  if (isSessionSleeping(sessionId)) {
    // The pane is released for a sleeping session; if a keystroke still reaches
    // one (sleep raced the last paint) it is an explicit wake request.
    wakeSleepingSession(sessionId, data);
    return;
  }
  api?.sendTerminalInputTo?.(sessionId, data);
}

let sleepPreviewEl = null;
let sleepPreviewSessionId = '';
/** 'sleeping' | 'lossy' while a read-only transcript view is mounted ('' = live pane). */
let sleepPreviewMode = '';
/** Whether the mounted view already holds the full retained transcript. */
let sleepPreviewFullLoaded = false;
/** Text last written into the preview body — avoids O(n) DOM readback per push. */
let sleepPreviewText = '';
/** Session whose on-demand transcript view the user opened ('' = none). */
let transcriptPreviewSessionId = '';

function teardownSleepPreview() {
  if (!sleepPreviewEl) return;
  try { sleepPreviewEl.remove(); } catch {}
  sleepPreviewEl = null;
  sleepPreviewSessionId = '';
  sleepPreviewMode = '';
  sleepPreviewFullLoaded = false;
  sleepPreviewText = '';
}

/**
 * Turn a retained PTY capture into readable plain text.
 *
 * The capture is raw terminal output, so it is dense with escape sequences: SGR colour,
 * line erase (`ESC[0K`), screen clear (`ESC[3J`), cursor moves, window titles. Rendering
 * them verbatim is what produced a wall of `[0m[0K[?25l` in the preview. A slept tab is a
 * FINISHED transcript, not a live terminal, so the honest treatment is to drop the control
 * sequences and keep the text, rather than pretend to emulate them.
 */
function transcriptToPlainText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  let text = raw;
  // OSC (window title, hyperlinks): ESC ] … terminated by BEL or ST.
  text = text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '');
  // CSI (colour, erase, cursor): ESC [ params/intermediates then a final byte.
  text = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  // Any remaining two-character escape (charset selection, keypad modes, …).
  text = text.replace(/\u001b[@-Z\\-_]/g, '');
  // Leftover C0 controls other than tab/newline, plus DEL.
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  // CRLF first, so the carriage-return pass below cannot mistake it for an overwrite.
  text = text.replace(/\r\n/g, '\n');
  // A bare CR is an in-place overwrite, and a terminal shows the last thing written to
  // that line — so keep the last non-empty segment. A partial overwrite therefore shows
  // the final write rather than a character-exact repaint: this is a transcript, not an
  // emulator, and saying so is better than half-emulating it.
  text = text.split('\n').map((line) => {
    if (!line.includes('\r')) return line;
    const written = line.split('\r').filter((part) => part.length > 0);
    return written.length > 0 ? written[written.length - 1] : '';
  }).join('\n');
  // Trailing spaces, and the dead space a capture ends parked on, are noise in a
  // read-only view.
  return text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Read shaping for a read-only transcript view, applied AFTER the control codes are
 * stripped. Two bounds keep a multi-MB capture off the layout thread:
 *  - consecutive identical lines collapse to a counter (a TUI spinner redraws the same
 *    status line once per frame, so a capture can hold tens of thousands of copies);
 *  - the body shows the last PREVIEW_MAX_LINES lines, with the omission stated. The
 *    preview answers "what was this shell doing" — it is not a scrollback emulator.
 */
const PREVIEW_MAX_LINES = 2000;

function previewBodyText(text) {
  if (typeof text !== 'string' || !text) return text || '';
  const lines = text.split('\n');
  const out = [];
  let runLine = '';
  let runOutIndex = -1;
  let runCount = 0;
  const flushRun = () => {
    if (runCount > 1) out[runOutIndex] = `${runLine}\n    ↳ lặp lại ×${runCount}`;
    runLine = '';
    runOutIndex = -1;
    runCount = 0;
  };
  for (const line of lines) {
    if (line && line === runLine) {
      runCount += 1;
      continue;
    }
    flushRun();
    runLine = line;
    runOutIndex = out.length;
    runCount = 1;
    out.push(line);
  }
  flushRun();
  if (out.length <= PREVIEW_MAX_LINES) return out.join('\n');
  const shown = out.slice(out.length - PREVIEW_MAX_LINES);
  return `… (đã lược ${out.length - PREVIEW_MAX_LINES} dòng đầu — transcript đầy đủ vẫn giữ trong bản ghi phiên)\n\n${shown.join('\n')}`;
}

/** Last parsed preview text, keyed by the pushed buffer suffix — a sessions push that
 * carries an unchanged tail must not re-run the strip pass. */
let previewPlainCache = { key: '', text: '' };

/** Plain text for a read-only transcript view. */
function previewTranscriptText(session) {
  const raw = (session && typeof session.buffer === 'string') ? session.buffer : '';
  const key = `${session && session.id}:${raw.length}:${raw.slice(-256)}`;
  if (previewPlainCache.key !== key) {
    previewPlainCache = { key, text: previewBodyText(transcriptToPlainText(raw)) };
  }
  return previewPlainCache.text || '(Không có nội dung lưu lại)';
}

/**
 * The pushed `buffer` is a JSON-budgeted suffix of the transcript, so a mounted view
 * is upgraded to the full retained transcript once main answers. The load stays bound
 * to the element it was started for: a later mount (another session, another mode)
 * must never be overwritten by a slow answer.
 */
function loadFullTranscriptInto(el, sessionId, mode, body) {
  if (!api?.getFullBuffer) return;
  let pending;
  try { pending = api.getFullBuffer(sessionId); } catch { return; }
  Promise.resolve(pending)
    .then((result) => {
      if (sleepPreviewEl !== el || sleepPreviewSessionId !== sessionId || sleepPreviewMode !== mode) return;
      const full = previewBodyText(transcriptToPlainText(typeof result?.buffer === 'string' ? result.buffer : ''));
      if (!full) return;
      sleepPreviewFullLoaded = true;
      // Compare against the last written string, never body.textContent — reading a
      // multi-MB text node back out of the DOM is the freeze this view used to cause.
      if (sleepPreviewText !== full) {
        body.textContent = full;
        sleepPreviewText = full;
      }
    })
    .catch(() => {});
}

/** Leave the on-demand transcript view and show the live pane again. */
function closeTranscriptPreview() {
  if (!transcriptPreviewSessionId) return;
  transcriptPreviewSessionId = '';
  syncTerminalPool(sessions, activeId);
}

/**
 * Read-only transcript mode for the active tab: '' (live pane), 'sleeping' (its PTY is
 * gone, so the retained transcript is all there is) or 'lossy' (the user asked for the
 * text view). A split is reachable while its parent is the active tab, because the main
 * process keeps the active session base-scoped and resolves a split to its parent.
 */
function resolveReadOnlyTranscriptMode(activeSession) {
  if (!activeSession) return '';
  if (activeSession.state === 'sleeping') return 'sleeping';
  if (!transcriptPreviewSessionId) return '';
  if (transcriptPreviewSessionId === activeSession.id) return 'lossy';
  const requested = findSession(transcriptPreviewSessionId);
  return requested && requested.splitOf === activeSession.id ? 'lossy' : '';
}

/**
 * Read-only transcript view over the live pane.
 *
 * `mode` is 'sleeping' (finished session, PTY released) or 'lossy' (a live tab read as
 * text — the honest answer for a full-screen TUI, whose alternate buffer offers no
 * scrollback to show). Both are plain text on purpose: no xterm, no PTY, no delta
 * cursor, and the capture is stripped of control codes rather than emulated.
 */
function renderSleepPreview(session, mode = 'sleeping') {
  if (!session || !mainPane) return;
  const requestedMode = mode === 'lossy' ? 'lossy' : 'sleeping';
  if (sleepPreviewEl && sleepPreviewSessionId === session.id && sleepPreviewMode === requestedMode) {
    // A view that already holds the full retained transcript is a snapshot: re-slicing
    // megabytes on every push would cost more than the staleness it removes. This check
    // runs BEFORE previewTranscriptText so a settled view costs nothing per push.
    if (sleepPreviewFullLoaded) return;
    const text = previewTranscriptText(session);
    const body = sleepPreviewEl.querySelector('.terminal-sleep-preview-body');
    // Compare against the last written string, never body.textContent — reading a
    // multi-MB text node back out of the DOM on every push is the freeze this caused.
    if (body && sleepPreviewText !== text) {
      body.textContent = text;
      sleepPreviewText = text;
    }
    return;
  }
  teardownSleepPreview();
  sleepPreviewSessionId = session.id;
  sleepPreviewMode = requestedMode;
  const isLossy = requestedMode === 'lossy';

  const el = document.createElement('div');
  el.className = 'terminal-sleep-preview';
  el.setAttribute('data-session-id', session.id);
  el.setAttribute('data-mode', requestedMode);
  el.tabIndex = 0;
  el.title = isLossy
    ? 'Bản ghi văn bản (lossy). Nhấn phím bất kỳ để quay lại terminal.'
    : 'Phiên đang ngủ. Transcript được giữ lại. Gõ phím để đánh thức.';

  const header = document.createElement('div');
  header.className = 'terminal-sleep-preview-header';
  const iconEl = document.createElement('span');
  iconEl.className = 'terminal-sleep-preview-icon';
  iconEl.innerHTML = iconSvg(isLossy ? ICON_LAYERS : ICON_MOON, 12);
  const badgeEl = document.createElement('span');
  badgeEl.className = 'terminal-sleep-preview-badge';
  badgeEl.textContent = isLossy ? 'Lossy' : 'Đang ngủ';
  const nameEl = document.createElement('span');
  nameEl.className = 'terminal-sleep-preview-name';
  nameEl.textContent = session.name || 'Terminal';
  const hintEl = document.createElement('span');
  hintEl.className = 'terminal-sleep-preview-hint';
  hintEl.textContent = isLossy
    ? (session.altScreen
      ? 'Đã lược bỏ mã điều khiển. TUI toàn màn hình không giữ scrollback — nhấn phím hoặc bấm tiêu đề để quay lại'
      : 'Bản ghi đã lược bỏ mã điều khiển — nhấn phím hoặc bấm tiêu đề để quay lại terminal')
    : 'PTY đã giải phóng. Gõ phím để đánh thức phiên này';
  header.append(iconEl, badgeEl, nameEl, hintEl);

  const body = document.createElement('pre');
  body.className = 'terminal-sleep-preview-body';
  const text = previewTranscriptText(session);
  body.textContent = text;
  sleepPreviewText = text;

  el.append(header, body);
  if (isLossy) {
    el.addEventListener('keydown', (e) => {
      // Modified keys stay native so the selection can still be copied out.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      closeTranscriptPreview();
    });
    // The header is the exit control; the body stays selectable for copying.
    header.addEventListener('click', () => closeTranscriptPreview());
  } else {
    registerWakeOnInput(el, session.id);
  }
  mainPane.appendChild(el);
  sleepPreviewEl = el;
  loadFullTranscriptInto(el, session.id, requestedMode, body);
}

/** Any first keystroke/paste on a sleeping surface wakes the session. */
function registerWakeOnInput(el, sessionId) {
  el.addEventListener('keydown', (e) => {
    if (!isSessionSleeping(sessionId)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = typeof e.key === 'string' ? e.key : '';
    if (key.length !== 1) return;
    e.preventDefault();
    wakeSleepingSession(sessionId, key);
  });
  el.addEventListener('paste', (e) => {
    if (!isSessionSleeping(sessionId)) return;
    const text = e.clipboardData?.getData?.('text') || '';
    if (!text) return;
    e.preventDefault();
    wakeSleepingSession(sessionId, text);
  });
}

function getInitialSplitRows(term) {
  const parentRows = (term && typeof term.rows === 'number' && isFinite(term.rows) && term.rows > 0) ? term.rows : 30;
  return Math.max(MIN_SPLIT_TERMINAL_ROWS, Math.floor(parentRows * SPLIT_TERMINAL_FRACTION));
}

function scheduleFitTerminal(delay = 50) {
  requestAnimationFrame(() => {
    fitCurrentTerminal();
    if (delay > 0) {
      setTimeout(() => {
        fitCurrentTerminal();
      }, delay);
    }
  });
}
function writeClipboard(text) {
  if (!text) return;
  if (api?.copyToClipboard) {
    try { api.copyToClipboard(text); return; } catch {}
  }
  navigator.clipboard?.writeText?.(text).catch(() => {});
}


function setupTerminalClipboard(targetTerm) {
  if (!targetTerm) return;

  targetTerm.attachCustomKeyEventHandler((e) => {
    // Pass Alt key without browser menu interference or unwanted scrolling
    if (e.key === 'Alt' || e.keyCode === 18) {
      return true;
    }
    if (e.type !== 'keydown') return true;
    // If text is selected -> Copy to clipboard and PREVENT sending SIGINT (\x03)
    // If no text selected -> Pass through so it sends SIGINT (\x03) to break/cancel command
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'C')) {
      if (targetTerm.hasSelection()) {
        e.preventDefault();
        e.stopPropagation();
        const selected = targetTerm.getSelection();
        if (selected) {
          writeClipboard(selected);
        }
        return false; // Prevent sending SIGINT (\x03)
      }
      return true; // Send SIGINT when no selection
    }

    // Ctrl+Shift+C: Explicit copy selection
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'C')) {
      e.preventDefault();
      e.stopPropagation();
      if (targetTerm.hasSelection()) {
        const selected = targetTerm.getSelection();
        if (selected) {
          writeClipboard(selected);
        }
      }
      return false;
    }


    // Ctrl+A / Cmd+A: Select all text in terminal
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'a' || e.key === 'A')) {
      e.preventDefault();
      e.stopPropagation();
      targetTerm.selectAll();
      return false;
    }

    // F11: Fullscreen Toggle
    if (e.key === 'F11') {
      e.preventDefault();
      e.stopPropagation();
      api?.toggleFullScreen?.();
      return false;
    }

    // Ctrl+Shift+N: New Window
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'n' || e.key === 'N')) {
      e.preventDefault();
      e.stopPropagation();
      api?.openNewTerminalWindow?.(activeId);
      return false;
    }

    // Ctrl+K / Cmd+K: Clear scrollback buffer (shrink the tall scroll area back to the viewport)
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      e.stopPropagation();
      try { targetTerm.clear(); } catch {}
      return false;
    }

    // Alt+Shift+D / Ctrl+\: Toggle terminal split.
    if ((e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key === 'd' || e.key === 'D')) ||
        ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '\\')) {
      e.preventDefault();
      e.stopPropagation();
      splitButton?.click();
      return false;
    }

    // Alt+Up / Ctrl+Alt+Up: Focus Main Pane
    if ((e.altKey && (e.key === 'ArrowUp' || e.key === 'Up')) ||
        ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'ArrowUp' || e.key === 'Up'))) {
      e.preventDefault();
      e.stopPropagation();
      focusMainPane();
      return false;
    }

    // Alt+Down / Ctrl+Alt+Down: Focus Split Pane (if split is open)
    if ((e.altKey && (e.key === 'ArrowDown' || e.key === 'Down')) ||
        ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'ArrowDown' || e.key === 'Down'))) {
      if (isSplitMounted()) {
        e.preventDefault();
        e.stopPropagation();
        focusSplitPane();
        return false;
      }
    }

    return true;
  });

  // DOM Event: Copy (e.g. from browser edit menu or accelerator)
  targetTerm.element?.addEventListener('copy', (e) => {
    const selected = targetTerm.getSelection();
    if (selected) {
      writeClipboard(selected);
      e.clipboardData?.setData('text/plain', selected);
      e.preventDefault();
    }
  });

  // Right-Click Context Menu / Mouse Action (Windows Terminal / PowerShell standard)
  targetTerm.element?.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();

    // If text is selected, right click COPIES and clears selection
    if (targetTerm.hasSelection()) {
      const selected = targetTerm.getSelection();
      if (selected) {
        writeClipboard(selected);
        targetTerm.clearSelection();
      }
    }
  });
}

const rawTerminalPool = new Map(); // id -> item
const terminalPool = {
  get(id) {
    let item = rawTerminalPool.get(id);
    if (!item && typeof id === 'string' && Array.isArray(sessions)) {
      const s = sessions.find((x) => x.id === id);
      // A sleeping session has no PTY: materializing an xterm here would undo
      // the entire zero-cost guarantee, so this chokepoint refuses. A split session
      // is drawn only by its pane in the lower row; a pooled pane for it would fit
      // to the main pane and resize the split PTY to the main pane's height.
      // Callers already tolerate `undefined`.
      if (s && s.state !== 'sleeping' && !s.splitOf) {
        item = getOrCreateTerminalPane(id, typeof s.buffer === 'string' ? s.buffer : '', s.snapshotThroughSeq || 0, true);
      }
    }
    return item;
  },
  set(id, val) { return rawTerminalPool.set(id, val); },
  has(id) { return rawTerminalPool.has(id); },
  delete(id) { return rawTerminalPool.delete(id); },
  clear() { return rawTerminalPool.clear(); },
  entries() { return rawTerminalPool.entries(); },
  values() { return rawTerminalPool.values(); },
  keys() { return rawTerminalPool.keys(); },
  forEach(cb, thisArg) { return rawTerminalPool.forEach(cb, thisArg); },
  get size() { return rawTerminalPool.size; },
  [Symbol.iterator]() { return rawTerminalPool[Symbol.iterator](); },
};
window.__antifanTerminalPool = terminalPool;
const rendererInstanceId = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `renderer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
window.__antifanRendererInstanceId = rendererInstanceId;
window.__antifanTerminalHealth = function getTerminalHealthSnapshot() {
  const views = [];
  for (const [id, item] of terminalPool.entries()) {
    const s = Array.isArray(sessions) ? sessions.find((x) => x.id === id) : null;
    views.push({
      sessionId: id,
      generation: s?.sessionGeneration || 0,
      lastRenderedSeq: item.lastRenderedSeq || 0,
      lastAckedSeq: item.lastAckedSeq || item.lastRenderedSeq || 0,
      gapCount: item.gapCount || 0,
      resyncCount: item.resyncCount || 0,
      degradedCount: item.degradedCount || 0,
      recoveryQueueBytes: (item.liveQueue || []).reduce((acc, c) => acc + (c.data ? c.data.length : 0), 0),
      recoveryQueueChunks: (item.liveQueue || []).length,
      health: item.syncState === 'READY' ? 'SYNCED' : (item.syncState || 'SYNCED'),
      authority: {
        inputOwner: id === activeId && !isSplitMounted(),
        geometryOwner: id === activeId && !isSplitMounted(),
      },
    });
  }
  for (const pane of splitPanes.values()) {
    const s = Array.isArray(sessions) ? sessions.find((x) => x.id === pane.id) : null;
    views.push({
      sessionId: pane.id,
      generation: s?.sessionGeneration || 0,
      lastRenderedSeq: pane.lastRenderedSeq || 0,
      lastAckedSeq: pane.lastAckedSeq || pane.lastRenderedSeq || 0,
      gapCount: pane.gapCount || 0,
      resyncCount: pane.resyncCount || 0,
      degradedCount: pane.degradedCount || 0,
      recoveryQueueBytes: (pane.liveQueue || []).reduce((acc, c) => acc + (c.data ? c.data.length : 0), 0),
      recoveryQueueChunks: (pane.liveQueue || []).length,
      health: pane.syncState === 'READY' ? 'SYNCED' : (pane.syncState || 'SYNCED'),
      authority: {
        inputOwner: Boolean(splitRowEl?.classList.contains('focused-pane')) && splitFocusedId === pane.id,
        geometryOwner: true,
      },
    });
  }
  return {
    rendererInstanceId,
    timestamp: Date.now(),
    views,
  };
};
let resizeDebounceTimer = null;
const sessionSplitRatios = new Map();

// The lower region of the active base session: one pane per split, left to right in the
// base row's `splitSessionIds` order. Each pane owns its terminal, hydration epoch, write
// target and scroll flags, shaped like a pool item so the chunk state machine drives it
// unchanged. Keyed by split session id.
const splitPanes = new Map();
let splitPaneOrder = [];
// The base session the lower row belongs to, and the pane that last held focus.
let splitBaseId = '';
let splitFocusedId = '';
let splitRowEl = null;
let splitDividerEl = null;
// base session id -> (split session id -> width fraction); fractions of present panes sum to 1.
const sessionSplitPaneWidths = new Map();

// The badge a role earns on a tab and on a split pane header.
const SESSION_ROLE_BADGES = {
  sync: { text: 'sync', title: 'Watcher đồng bộ theme: không tự ngủ' },
  agent: { text: 'agent', title: 'Terminal do agent điều khiển' },
};

function sessionRoleBadge(role) {
  return SESSION_ROLE_BADGES[role] || null;
}

function isSplitMounted() {
  return splitPanes.size > 0;
}

/** Focus a split pane: the given one, else the one last interacted with, else the newest. */
function focusSplitPane(paneId) {
  const target = splitPanes.get(paneId)
    || splitPanes.get(splitFocusedId)
    || splitPanes.get(splitPaneOrder[splitPaneOrder.length - 1]);
  if (!splitRowEl || !target) return;
  splitFocusedId = target.id;
  splitRowEl.classList.add('focused-pane');
  for (const pane of splitPanes.values()) pane.paneEl.classList.toggle('is-focused', pane === target);
  mainPane.classList.remove('focused-pane');
  document.querySelectorAll('.terminal-session-pane').forEach((p) => p.classList.remove('focused-pane'));
  try { target.term.focus(); } catch {}
  if (typeof document.hasFocus === 'function' && document.hasFocus()) terminalWindowFocused = true;
  syncTerminalCursorBlink();
}

// Keyboard focus belongs to the user. A session-state push can change the active session
// without any gesture (agent terminal.restart switches and restores it); focus only follows
// when a trusted pointer press or a modified key landed moments ago.
const USER_ACTIVATION_INTENT_MS = 1500;
let lastUserFocusEl = null;
let lastUserGestureAt = 0;
function userActivationIntentIsFresh() {
  return Date.now() - lastUserGestureAt <= USER_ACTIVATION_INTENT_MS;
}
/** Put keyboard focus back where the user last had it, when the flip hid it and it is visible again. */
function restoreUserFocus() {
  const el = lastUserFocusEl;
  if (!el || !el.isConnected) return;
  const idle = !document.activeElement || document.activeElement === document.body;
  if (!idle || typeof el.focus !== 'function') return;
  if (el.offsetParent === null && el.getClientRects().length === 0) return;
  try { el.focus({ preventScroll: true }); } catch {}
}
document.addEventListener('focusin', (e) => {
  if (e.target && e.target !== document.body) lastUserFocusEl = e.target;
}, true);
document.addEventListener('pointerdown', (e) => {
  if (e.isTrusted) lastUserGestureAt = Date.now();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.isTrusted && (e.ctrlKey || e.metaKey || e.altKey)) lastUserGestureAt = Date.now();
}, true);

function focusMainPane() {
  if (splitRowEl) splitRowEl.classList.remove('focused-pane');
  for (const pane of splitPanes.values()) pane.paneEl.classList.remove('is-focused');
  mainPane.classList.add('focused-pane');
  // A sleeping active tab has no pane; its read-only preview is the focus target
  // so the next keystroke is the wake gesture.
  if (sleepPreviewEl && isSessionSleeping(activeId)) {
    try { sleepPreviewEl.focus(); } catch {}
    syncTerminalCursorBlink();
    return;
  }
  const activeItem = terminalPool.get(activeId);
  if (activeItem) {
    activeItem.paneEl.classList.add('focused-pane');
    try { activeItem.term.focus(); } catch {}
  }
  if (typeof document.hasFocus === 'function' && document.hasFocus()) terminalWindowFocused = true;
  syncTerminalCursorBlink();
}

// Track host window focus alongside `body.af-quiet` and `document.hidden` so only the
// single focused visible terminal pane blinks its cursor (avoids periodic WebGL/DOM cursor redraws
// in blurred windows and background/unfocused split panes).
let terminalWindowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;

function getTerminalHostOs() {
  const hostOs = api && api.hostOs;
  return hostOs && typeof hostOs === 'object' ? hostOs : null;
}

function createTerminalOptions(overrides = {}) {
  const opts = overrides && typeof overrides === 'object' ? overrides : {};
  const hostOs = getTerminalHostOs();
  if (typeof window.buildTerminalOptions === 'function') {
    return window.buildTerminalOptions({
      cols: opts.cols,
      rows: opts.rows,
      scrollback: opts.scrollback,
      cursorBlink: opts.cursorBlink === true,
      hostOs,
    });
  }
  return {
    cols: opts.cols || 120,
    rows: opts.rows || 30,
    cursorBlink: opts.cursorBlink === true,
    convertEol: false,
    fontFamily: 'Cascadia Mono, Consolas, monospace',
    fontSize: 12,
    scrollback: 5000,
    scrollOnUserInput: true,
    smoothScrollDuration: 0,
    theme: { background: '#070b11', foreground: '#dbe7f5', cursor: '#63b3ff' },
  };
}

function applyTermCursorBlink(term, shouldBlink) {
  if (!term || !term.options) return;
  const next = Boolean(shouldBlink);
  if (Boolean(term.options.cursorBlink) !== next) {
    term.options.cursorBlink = next;
  }
}

// A visible pane the user is not driving (an unfocused split, or any visible pane while
// the window is blurred/quiet) paints at most once per UNFOCUSED_PANE_PAINT_WINDOW_MS so
// streaming agents do not keep the GPU compositing while the user is in another window.
// When the window is hidden/minimized/occluded, writes pause completely with zero paints.
// A focused pane under continuous non-interactive streaming (e.g. Braille spinner / build logs)
// is capped to FOCUSED_STREAM_COALESCE_MS (~8 fps), dropping immediately to 0ms while typing.
const UNFOCUSED_PANE_PAINT_WINDOW_MS = 2000;
const FOCUSED_STREAM_COALESCE_MS = 125;
const INTERACTIVE_TYPING_WINDOW_MS = 500;
const FOCUSED_STREAM_WINDOW_MS = 500;
const FOCUSED_STREAM_BURST_THRESHOLD = 4;

const lastUserInputAtBySession = new Map();
const focusedStreamStateBySession = new Map();

function isSessionInteractiveTyping(sessionId) {
  const lastAt = lastUserInputAtBySession.get(sessionId) || 0;
  return lastAt > 0 && Date.now() - lastAt < INTERACTIVE_TYPING_WINDOW_MS;
}

function isSessionFocusedStreaming(sessionId) {
  if (!sessionId || isSessionInteractiveTyping(sessionId)) return false;
  const st = focusedStreamStateBySession.get(sessionId);
  if (!st) return false;
  const now = Date.now();
  if (now - st.lastChunkAt > FOCUSED_STREAM_WINDOW_MS) {
    focusedStreamStateBySession.delete(sessionId);
    return false;
  }
  return st.active === true;
}

function noteTerminalUserInput(sessionId) {
  if (!sessionId) return;
  lastUserInputAtBySession.set(sessionId, Date.now());
  const st = focusedStreamStateBySession.get(sessionId);
  if (st) {
    st.active = false;
    st.count = 0;
  }
  const owner = splitPanes.get(sessionId) || rawTerminalPool.get(sessionId);
  if (owner && owner.writeCoalesceMs === FOCUSED_STREAM_COALESCE_MS) {
    applyPaneWriteCoalesce(owner, 0, Boolean(document.hidden));
  }
}

function noteFocusedStreamChunk(sessionId, owner) {
  if (!sessionId || !owner || document.hidden) return;
  if (isSessionInteractiveTyping(sessionId)) return;
  const now = Date.now();
  let st = focusedStreamStateBySession.get(sessionId);
  if (!st || now - st.windowStart > FOCUSED_STREAM_WINDOW_MS) {
    st = { windowStart: now, count: 1, lastChunkAt: now, active: Boolean(st && st.active && now - st.lastChunkAt <= FOCUSED_STREAM_WINDOW_MS) };
    focusedStreamStateBySession.set(sessionId, st);
  } else {
    st.count += 1;
    st.lastChunkAt = now;
    if (!st.active && st.count >= FOCUSED_STREAM_BURST_THRESHOLD) {
      st.active = true;
      // Cap sustained focused streaming without affecting unfocused coalesce windows.
      if ((owner.writeCoalesceMs || 0) === 0) {
        applyPaneWriteCoalesce(owner, FOCUSED_STREAM_COALESCE_MS, false);
      }
    }
  }
}

function applyPaneWriteCoalesce(owner, coalesceMs, paused = false) {
  const ms = typeof coalesceMs === 'number' && coalesceMs > 0 ? coalesceMs : 0;
  owner.writeCoalesceMs = ms;
  if (owner.writeTarget) {
    window.globalTerminalWriteDispatcher?.setPaused?.(owner.writeTarget, Boolean(paused));
    window.globalTerminalWriteDispatcher?.setCoalesce?.(owner.writeTarget, ms);
  }
}

function syncTerminalCursorBlink() {
  const isQuiet = Boolean(document.body && document.body.classList && document.body.classList.contains('af-quiet'));
  const documentHidden = Boolean(document.hidden);
  const isWindowUnfocused = isQuiet || !terminalWindowFocused;
  const splitHasFocus = Boolean(
    splitRowEl &&
    splitRowEl.classList.contains('focused-pane') &&
    splitFocusedId &&
    splitPanes.has(splitFocusedId),
  );
  const mainHasFocus = Boolean(
    !splitHasFocus &&
    mainPane &&
    mainPane.classList.contains('focused-pane') &&
    activeId &&
    !isSessionSleeping(activeId),
  );
  const blinkPolicy = typeof window.shouldTerminalCursorBlink === 'function'
    ? window.shouldTerminalCursorBlink
    : (state) => Boolean(state.windowFocused && !state.isQuiet && !state.documentHidden && state.paneVisible && state.paneFocused);

  for (const [id, item] of rawTerminalPool.entries()) {
    if (!item || item.released || !item.term) continue;
    const paneVisible = Boolean(item.paneEl && item.paneEl.classList.contains('active'));
    const paneFocused = Boolean(mainHasFocus && id === activeId);
    const coalesceMs = paneVisible
      ? (isWindowUnfocused || splitHasFocus
        ? UNFOCUSED_PANE_PAINT_WINDOW_MS
        : (isSessionFocusedStreaming(id) ? FOCUSED_STREAM_COALESCE_MS : 0))
      : 0;
    applyPaneWriteCoalesce(item, coalesceMs, documentHidden);
    applyTermCursorBlink(item.term, blinkPolicy({
      windowFocused: terminalWindowFocused,
      isQuiet,
      documentHidden,
      paneVisible,
      paneFocused,
    }));
  }

  for (const pane of splitPanes.values()) {
    if (!pane || pane.released || !pane.term) continue;
    const paneFocused = Boolean(splitHasFocus && pane.id === splitFocusedId);
    const coalesceMs = isWindowUnfocused || !paneFocused
      ? UNFOCUSED_PANE_PAINT_WINDOW_MS
      : (isSessionFocusedStreaming(pane.id) ? FOCUSED_STREAM_COALESCE_MS : 0);
    applyPaneWriteCoalesce(pane, coalesceMs, documentHidden);
    applyTermCursorBlink(pane.term, blinkPolicy({
      windowFocused: terminalWindowFocused,
      isQuiet,
      documentHidden,
      paneVisible: true,
      paneFocused,
    }));
  }
}

let wasHiddenSinceLastVisible = Boolean(document.hidden);
let lastBridgeRefreshAt = 0;

function resumeVisibleTerminalPanes() {
  if (activeId && !isSessionSleeping(activeId)) {
    const item = rawTerminalPool.get(activeId);
    if (item && !item.released && item.paneEl && item.paneEl.classList.contains('active')) {
      if (item.needsRehydrate) {
        item.needsRehydrate = false;
        const drained = item.pendingQueue ? item.pendingQueue.drain(item.lastRenderedSeq || 0) : null;
        const canApplyDelta = Boolean(
          drained &&
          drained.ok &&
          item.hasAuthoritativeState &&
          item.activeHydratingEpoch === null &&
          item.syncState === 'READY',
        );
        if (canApplyDelta) {
          hideDegradedBanner(item);
          if (drained.throughSeq > (item.lastRenderedSeq || 0)) {
            item.lastRenderedSeq = drained.throughSeq;
            item.pendingWriteAckSeq = drained.throughSeq;
          }
          if (drained.data.length > 0) {
            writeToTerminalPane(item, drained.data);
          }
        } else if (drained && !drained.ok && drained.reason !== 'empty') {
          void atomicHydratePane(item, activeId);
        }
      }
      // Pull any deltas Main suppressed while this surface was minimized/occluded.
      if (item.hasAuthoritativeState && item.activeHydratingEpoch === null) {
        void syncPaneWithBackend(item, activeId);
      }
    }
  }
  for (const [id, pane] of splitPanes.entries()) {
    if (!pane || pane.released) continue;
    if (pane.hasAuthoritativeState && pane.activeHydratingEpoch === null) {
      void syncPaneWithBackend(pane, id);
    }
  }
}

window.addEventListener('blur', () => {
  terminalWindowFocused = false;
  document.body?.classList?.toggle('af-unfocused', true);
  syncTerminalCursorBlink();
});
window.addEventListener('focus', () => {
  terminalWindowFocused = true;
  document.body?.classList?.toggle('af-unfocused', false);
  syncTerminalCursorBlink();
  if (!document.hidden && Date.now() - lastBridgeRefreshAt >= 10_000) {
    lastBridgeRefreshAt = Date.now();
    void refreshBridgeStatus();
  }
});
document.addEventListener('visibilitychange', () => {
  const hidden = Boolean(document.hidden);
  document.body?.classList?.toggle('af-hidden', hidden);
  if (hidden) {
    wasHiddenSinceLastVisible = true;
    syncTerminalCursorBlink();
    try { terminalWebglLru?.evictHidden?.(); } catch {}
    return;
  }
  syncTerminalCursorBlink();
  if (wasHiddenSinceLastVisible) {
    wasHiddenSinceLastVisible = false;
    resumeVisibleTerminalPanes();
    if (Date.now() - lastBridgeRefreshAt >= 10_000) {
      lastBridgeRefreshAt = Date.now();
      void refreshBridgeStatus();
    }
  }
});
document.body?.classList?.toggle('af-hidden', Boolean(document.hidden));
document.body?.classList?.toggle('af-unfocused', !terminalWindowFocused);
if (typeof MutationObserver === 'function' && document.body) {
  new MutationObserver(() => {
    syncTerminalCursorBlink();
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
}

const MAX_RECOVERY_QUEUE_BYTES = 1024 * 1024; // 1 MiB hard bound
const MAX_RECOVERY_QUEUE_CHUNKS = 2048; // 2,048 chunks hard bound
const coalescedAckMap = new Map();

function scheduleCoalescedAck(sessionId, generation, seq, role) {
  if (!sessionId || typeof seq !== 'number' || seq <= 0) return;
  const currentRole = role || 'DOCK';
  let state = coalescedAckMap.get(sessionId);
  if (!state) {
    state = {
      pendingSeq: seq,
      generation: typeof generation === 'number' ? generation : 0,
      role: currentRole,
      unackedCount: 0,
      lastFlushTime: 0,
      timer: null,
    };
    coalescedAckMap.set(sessionId, state);
  }

  if (seq > state.pendingSeq) {
    state.pendingSeq = seq;
  }
  if (typeof generation === 'number' && generation > state.generation) {
    state.generation = generation;
  }
  state.role = currentRole;
  state.unackedCount++;

  const flush = () => {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const rId = window.__antifanRendererInstanceId || 'unknown';
    try {
      api?.ackTerminalChunk?.({
        rendererInstanceId: rId,
        sessionId,
        generation: state.generation,
        seq: state.pendingSeq,
        role: state.role,
      });
    } catch {}
    state.unackedCount = 0;
    state.lastFlushTime = Date.now();
  };

  const now = Date.now();
  if (state.unackedCount >= 64 || (state.lastFlushTime > 0 && now - state.lastFlushTime >= 50)) {
    flush();
  } else if (!state.timer) {
    state.timer = setTimeout(flush, 50);
  }
}

function showDegradedBanner(viewState, sessionId) {
  if (!viewState || !viewState.paneEl) return;
  let banner = viewState.paneEl.querySelector('.terminal-degraded-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.className = 'terminal-degraded-banner';
    banner.style.cssText = 'position:absolute;top:0;left:0;right:0;background:#451a03;color:#fbbf24;border-bottom:1px solid #b45309;padding:6px 12px;font-size:12px;font-family:sans-serif;z-index:100;display:flex;align-items:center;justify-content:space-between;cursor:pointer;';
    banner.innerHTML = '<span>⚠️ Terminal Display Out of Sync. Process is Active</span><button style="background:#b45309;color:#fff;border:none;padding:2px 8px;border-radius:4px;cursor:pointer;font-size:11px;">Resync View</button>';
    banner.addEventListener('click', async (e) => {
      e.stopPropagation();
      await forceResyncPane(viewState, sessionId);
    });
    viewState.paneEl.appendChild(banner);
  }
}

function hideDegradedBanner(viewState) {
  if (!viewState || !viewState.paneEl) return;
  const banner = viewState.paneEl.querySelector('.terminal-degraded-banner');
  if (banner) {
    banner.remove();
  }
}

async function forceResyncPane(viewState, sessionId) {
  const paneIsSplit = viewState.isSplitPane === true;
  // Invalidate gap-retry timers and in-flight delta fetches at entry, not after
  // the awaited write: a retry that fires mid-fetch would otherwise commit stale
  // deltas onto the new snapshot before the epoch moved. Mark the resync active
  // so live chunks queue (same gate atomicHydratePane uses) instead of being
  // dropped by the DEGRADED early-return in processIncomingChunk.
  viewState.hydrationEpoch = (viewState.hydrationEpoch || 0) + 1;
  const resyncEpoch = viewState.hydrationEpoch;
  viewState.activeHydratingEpoch = resyncEpoch;
  try {
    const fullBuffer = await api?.getFullBuffer?.(sessionId);
    if (viewState.hydrationEpoch !== resyncEpoch) return;
    const bufText = sliceHydrationTail(typeof fullBuffer === 'string' ? fullBuffer : (fullBuffer?.buffer || ''));
    if (!bufText) {
      // Fetch failed or served nothing: keep the pane's current buffer and the
      // banner up so the user can retry. Resetting on an empty answer is how
      // scrollback disappears.
      return;
    }
    // Same pre-reset ordering as atomicHydratePane: cancel the dispatcher's
    // queued writes before the snapshot owns the buffer.
    try {
      const target = viewState.writeTarget;
      if (target && window.globalTerminalWriteDispatcher) {
        window.globalTerminalWriteDispatcher.cancel(target);
      }
    } catch {}
    const term = viewState.term;
    if (term) {
      term.reset();
      await writeTermAsync(term, bufText);
    }
    if (viewState.hydrationEpoch !== resyncEpoch) return;
    if (fullBuffer && typeof fullBuffer === 'object' && typeof fullBuffer.snapshotThroughSeq === 'number') {
      viewState.lastRenderedSeq = fullBuffer.snapshotThroughSeq;
      viewState.pendingWriteAckSeq = fullBuffer.snapshotThroughSeq;
      // Keep only what the snapshot does not already cover; a blind clear drops
      // live output that arrived while the fetch was in flight.
      viewState.liveQueue = viewState.liveQueue.filter((entry) => chunkEndSeq(entry) > fullBuffer.snapshotThroughSeq);
    }
    viewState.syncState = viewState.liveQueue.length > 0 ? 'GAPPED' : 'READY';
    viewState.gapRetries = 0;
    hideDegradedBanner(viewState);
    if (viewState.syncState === 'GAPPED') void handleSequenceGap(viewState, null, paneIsSplit);
  } catch {}
  finally {
    if (viewState.hydrationEpoch === resyncEpoch) {
      viewState.activeHydratingEpoch = null;
    }
  }
}

function writeChunk(viewState, chunkData, isSplit) {
  if (isSplit) {
    writeToSplitPane(viewState, chunkData);
  } else {
    writeToTerminalPane(viewState, chunkData);
  }
}

async function processIncomingChunk(viewState, chunk, isSplit) {
  const chunkSeq = typeof chunk.seq === 'number' ? chunk.seq : 0;
  const chunkGen = typeof chunk.generation === 'number' ? chunk.generation : 0;
  const chunkData = chunk.data || '';

  // Coalesced batch envelope: the main-process coalescer merges contiguous
  // chunks into one payload carrying {fromSeq, throughSeq} (seq aliases
  // throughSeq). Treat it as ONE contiguous batch — running the per-chunk gap
  // check on it is exactly the resync storm the envelope exists to prevent.
  const batchFrom = (typeof chunk.fromSeq === 'number' && chunk.fromSeq > 0) ? chunk.fromSeq : 0;
  const batchThrough = (typeof chunk.throughSeq === 'number' && chunk.throughSeq > 0) ? chunk.throughSeq : 0;

  if (chunkGen > 0) {
    if (viewState.sessionGeneration > 0 && chunkGen !== viewState.sessionGeneration) {
      // Generational leap: the PTY for this session id was respawned and the main
      // process transcript restarts empty (respawn passes no restored buffer), so
      // the rendered history belongs to a process that no longer exists. Clear the
      // pane instead of appending the new shell's banner under stale output.
      viewState.sessionGeneration = chunkGen;
      viewState.lastRenderedSeq = 0;
      viewState.syncState = 'READY';
      viewState.liveQueue = [];
      try {
        viewState.term?.reset();
      } catch {}
      hideDegradedBanner(viewState);
    } else {
      viewState.sessionGeneration = chunkGen;
    }
  }

  if (viewState.activeHydratingEpoch !== null) {
    viewState.liveQueue.push({
      seq: chunkSeq,
      fromSeq: batchFrom || chunkSeq,
      throughSeq: batchThrough || chunkSeq,
      generation: chunkGen,
      data: chunkData,
      epoch: viewState.hydrationEpoch,
    });
    return;
  }

  if (viewState.syncState === 'DEGRADED') {
    return;
  }

  if (chunkSeq > 0 && chunkSeq <= viewState.lastRenderedSeq) {
    return; // Dedup (covers batchThrough <= lastRenderedSeq since seq === throughSeq)
  }

  if (batchFrom > 0 && batchThrough >= batchFrom) {
    if (batchFrom <= viewState.lastRenderedSeq + 1 && viewState.lastRenderedSeq + 1 <= batchThrough) {
      // Contiguous (or overlapping) continuation: advance straight to throughSeq.
      const prevRenderedSeq = viewState.lastRenderedSeq;
      const prevPendingAckSeq = viewState.pendingWriteAckSeq;
      viewState.lastRenderedSeq = batchThrough;
      viewState.pendingWriteAckSeq = batchThrough;
      writeChunk(viewState, chunkData, isSplit);
      if (viewState.syncState === 'DEGRADED') {
        // Dispatcher overflow degraded the pane before accepting this chunk; keep seq at last accepted edge.
        viewState.lastRenderedSeq = prevRenderedSeq;
        viewState.pendingWriteAckSeq = prevPendingAckSeq;
      }
      return;
    }
    // batchFrom > lastRenderedSeq + 1: genuine gap -> recovery below.
  } else if (chunkSeq === viewState.lastRenderedSeq + 1 || (viewState.lastRenderedSeq === 0 && chunkSeq === 1)) {
    const prevRenderedSeq = viewState.lastRenderedSeq;
    const prevPendingAckSeq = viewState.pendingWriteAckSeq;
    viewState.lastRenderedSeq = chunkSeq;
    viewState.pendingWriteAckSeq = chunkSeq;
    writeChunk(viewState, chunkData, isSplit);
    if (viewState.syncState === 'DEGRADED') {
      viewState.lastRenderedSeq = prevRenderedSeq;
      viewState.pendingWriteAckSeq = prevPendingAckSeq;
    }
    return;
  }

  // Sequence gap detected: chunkSeq > viewState.lastRenderedSeq + 1
  await handleSequenceGap(viewState, chunk, isSplit);
}

// Effective seq range of a queued/live chunk: coalesced batches carry
// {fromSeq, throughSeq}; legacy single chunks only carry seq.
function chunkStartSeq(entry) {
  return (entry && typeof entry.fromSeq === 'number' && entry.fromSeq > 0) ? entry.fromSeq : (entry ? entry.seq : 0);
}
function chunkEndSeq(entry) {
  return (entry && typeof entry.throughSeq === 'number' && entry.throughSeq > 0) ? entry.throughSeq : (entry ? entry.seq : 0);
}

// A refused or failing getTerminalDelta must not retry forever at a fixed
// 20ms cadence — that reads as a frozen pane. The pane degrades (banner +
// manual resync) after this many unanswered retries within one gap episode.
const MAX_GAP_RECOVERY_TRIES = 25;

// A degraded pane drops every live chunk (processIncomingChunk early-returns on
// DEGRADED), so leaving recovery to a manual "Resync View" click shows the user a
// frozen/blank terminal with a scary banner while the process is healthy. The
// authoritative recovery (full snapshot) is the same one the button runs, so run it
// automatically. The budget keeps a pathological stream (journal evicting faster than
// a snapshot can land) from looping: past it the banner stays up for a manual retry.
const AUTO_RESYNC_WINDOW_MS = 30000;
const AUTO_RESYNC_MAX_PER_WINDOW = 3;

function degradePane(viewState, sessionId) {
  viewState.syncState = 'DEGRADED';
  viewState.degradedCount = (viewState.degradedCount || 0) + 1;
  const now = Date.now();
  const recent = (viewState.autoResyncTimes || []).filter((t) => now - t < AUTO_RESYNC_WINDOW_MS);
  if (recent.length >= AUTO_RESYNC_MAX_PER_WINDOW) {
    viewState.autoResyncTimes = recent;
    showDegradedBanner(viewState, sessionId);
    return;
  }
  recent.push(now);
  viewState.autoResyncTimes = recent;
  void forceResyncPane(viewState, sessionId).then(() => {
    // forceResyncPane leaves DEGRADED untouched on an empty/failed fetch; a newer
    // hydration (activeHydratingEpoch set) owns the state and clears the banner itself.
    if (viewState.syncState === 'DEGRADED' && viewState.activeHydratingEpoch === null) {
      showDegradedBanner(viewState, sessionId);
    }
  });
}

async function handleSequenceGap(viewState, chunk, isSplit) {
  // gapRetries is reset only by a completed recovery (READY) or a generation
  // change below — resetting on each new gapped chunk would let a busy stream
  // outrun the bound forever.
  viewState.gapCount = (viewState.gapCount || 0) + 1;
  const chunkBytes = (chunk && chunk.data ? chunk.data.length : 0);
  const currentQueueBytes = viewState.liveQueue.reduce((acc, c) => acc + (c.data ? c.data.length : 0), 0);

  if (
    currentQueueBytes + chunkBytes > MAX_RECOVERY_QUEUE_BYTES ||
    viewState.liveQueue.length >= MAX_RECOVERY_QUEUE_CHUNKS
  ) {
    viewState.liveQueue = [];
    degradePane(viewState, viewState.id || activeId);
    return;
  }

  if (chunk && !viewState.liveQueue.some((c) => c.seq === chunk.seq)) {
    viewState.liveQueue.push(chunk);
  }
  if (viewState.isFetchingDelta) {
    return; // Single-flight delta fetch
  }

  viewState.isFetchingDelta = true;
  viewState.syncState = 'GAPPED';

  const targetSessionId = viewState.id || activeId;
  const fromSeq = viewState.lastRenderedSeq + 1;
  const fetchEpoch = viewState.hydrationEpoch;

  try {
    const deltaResult = await api?.getTerminalDelta?.(targetSessionId, viewState.sessionGeneration || 0, fromSeq);
    // A hydrate/resync that landed while this fetch was in flight bumped the
    // epoch: the fetched deltas were computed against the pre-resync cursor and
    // must not commit onto the new snapshot. The queue is reconciled by the
    // resync's own filter, not by this stale fetch.
    if ((viewState.hydrationEpoch || 0) !== fetchEpoch) return;
    if (!deltaResult) {
      viewState.syncState = 'READY';
      viewState.gapRetries = 0;
      while (viewState.liveQueue.length > 0) {
        const item = viewState.liveQueue.shift();
        if (item) {
          const end = chunkEndSeq(item);
          viewState.lastRenderedSeq = end;
          viewState.pendingWriteAckSeq = end;
          writeChunk(viewState, item.data, isSplit);
        }
      }
      return;
    }

    if (deltaResult.status === 'GENERATION_MISMATCH') {
      if (deltaResult.currentGeneration) {
        viewState.sessionGeneration = deltaResult.currentGeneration;
      }
      viewState.lastRenderedSeq = 0;
      viewState.syncState = 'READY';
      viewState.gapRetries = 0;
      viewState.liveQueue = [];
      return;
    }

    if (deltaResult.status === 'DELTA_EXPIRED') {
      viewState.liveQueue = [];
      degradePane(viewState, targetSessionId);
      return;
    }

    if (deltaResult.status === 'OK') {
      viewState.syncState = 'RESYNCING';
      if (Array.isArray(deltaResult.chunks)) {
        for (const deltaChunk of deltaResult.chunks) {
          if (deltaChunk.seq === viewState.lastRenderedSeq + 1) {
            viewState.lastRenderedSeq = deltaChunk.seq;
            viewState.pendingWriteAckSeq = deltaChunk.seq;
            writeChunk(viewState, deltaChunk.data, isSplit);
          }
        }
      }

      // Drain buffered liveQueue
      viewState.liveQueue.sort((a, b) => chunkStartSeq(a) - chunkStartSeq(b));
      while (viewState.liveQueue.length > 0) {
        const next = viewState.liveQueue[0];
        const nextStart = chunkStartSeq(next);
        const nextEnd = chunkEndSeq(next);
        if (nextEnd <= viewState.lastRenderedSeq) {
          viewState.liveQueue.shift();
        } else if (nextStart <= viewState.lastRenderedSeq + 1) {
          viewState.liveQueue.shift();
          viewState.lastRenderedSeq = nextEnd;
          viewState.pendingWriteAckSeq = nextEnd;
          writeChunk(viewState, next.data, isSplit);
        } else {
          break;
        }
      }

      if (viewState.liveQueue.length === 0) {
        viewState.syncState = 'READY';
        viewState.gapRetries = 0;
        viewState.resyncCount = (viewState.resyncCount || 0) + 1;
      }
    }
  } catch (err) {
  } finally {
    viewState.isFetchingDelta = false;
    if (viewState.liveQueue.length > 0 && viewState.syncState !== 'DEGRADED') {
      const nextHead = viewState.liveQueue[0];
      if (nextHead && chunkStartSeq(nextHead) > viewState.lastRenderedSeq + 1) {
        viewState.gapRetries = (viewState.gapRetries || 0) + 1;
        if (viewState.gapRetries > MAX_GAP_RECOVERY_TRIES) {
          // Bounded failure, not a silent stall: mark the pane degraded with
          // its queue intact so an authoritative resync still owns recovery.
          degradePane(viewState, viewState.id || activeId);
          return;
        }
        const scheduledEpoch = viewState.hydrationEpoch;
        setTimeout(() => {
          // A hydrate/resync bumps hydrationEpoch; a timer scheduled before it
          // is stale and must not drag a recovered pane back to GAPPED.
          if ((viewState.hydrationEpoch || 0) !== scheduledEpoch) return;
          handleSequenceGap(viewState, null, isSplit);
        }, 20 * viewState.gapRetries);
      }
    }
  }
}

async function syncPaneWithBackend(item, sessionId) {
  if (!item || !sessionId) return;
  try {
    const res = await api?.syncTerminalView?.({
      sessionId,
      knownGeneration: item.sessionGeneration || 0,
      lastAppliedSeq: item.lastRenderedSeq || 0,
    });
    if (!res) return;

    if (res.status === 'UP_TO_DATE') {
      item.syncState = 'READY';
      hideDegradedBanner(item);
    } else if (res.status === 'DELTA') {
      item.syncState = 'RESYNCING';
      if (Array.isArray(res.chunks)) {
        for (const c of res.chunks) {
          if (c.seq === item.lastRenderedSeq + 1) {
            item.lastRenderedSeq = c.seq;
            item.pendingWriteAckSeq = c.seq;
            writeToTerminalPane(item, c.data);
          }
        }
      }
      item.syncState = 'READY';
      hideDegradedBanner(item);
    } else if (res.status === 'DELTA_EXPIRED') {
      degradePane(item, sessionId);
    } else if (res.status === 'GENERATION_CHANGED') {
      item.sessionGeneration = res.currentGeneration;
      item.lastRenderedSeq = 0;
      item.syncState = 'READY';
      hideDegradedBanner(item);
    }
  } catch {}
}

function writeTermAsync(term, data) {
  return new Promise((resolve) => {
    try {
      term.write(data, () => resolve());
    } catch {
      resolve();
    }
  });
}

// Session-state payloads only carry a JSON-budgeted *suffix* of each transcript
// (GLOBAL_JSON_BUFFER_BUDGET_BYTES in the main process: ~16 KiB for the active
// session, less for background ones), and the slice can start inside an escape
// sequence. Hydrating from that slice alone silently drops everything older than
// the last few hundred lines. The main process still owns the full retained
// transcript, so hydrate from getFullBuffer and keep the wired slice only as a
// fallback for callers whose backend cannot serve it.
// xterm retains 10k lines of scrollback on both panes, but TUI frames are dense with
// ANSI redraws: a 256 KiB hydration window was only a few hundred effective lines of
// an OMP transcript, which is why switch-away/back felt like "no scrollback". Keep a
// trailing window for parse cost, but size it to what the scrollback can actually hold.
// The main process still owns the full transcript for delta recovery.
const MAX_HYDRATION_WRITE_CHARS = 2 * 1024 * 1024;
function sliceHydrationTail(snapshot) {
  if (!snapshot || snapshot.length <= MAX_HYDRATION_WRITE_CHARS) return snapshot || '';
  let raw = snapshot.slice(-MAX_HYDRATION_WRITE_CHARS);
  if (raw.charCodeAt(0) >= 0xdc00 && raw.charCodeAt(0) <= 0xdfff) raw = raw.slice(1);
  const firstNl = raw.indexOf('\n');
  if (firstNl !== -1 && firstNl < 4096) raw = raw.slice(firstNl + 1);
  return `\x1b[0m${raw}`;
}

async function resolveHydrationSnapshot(sessionId, providedSnapshot, providedSeq) {
  if (api?.getFullBuffer) {
    try {
      const res = await api.getFullBuffer(sessionId);
      if (res && typeof res.buffer === 'string') {
        return { snapshot: sliceHydrationTail(res.buffer), snapshotSeq: res.snapshotThroughSeq || 0, authoritative: true };
      }
    } catch {}
  }
  // Preview fallback: `providedSnapshot` is the broadcast tail (a few KiB), not
  // the transcript. Report it non-authoritative so callers never reset() a pane
  // with history on data that cannot replace it.
  return { snapshot: providedSnapshot || '', snapshotSeq: providedSeq || 0, authoritative: false };
}

const TERMINAL_SWITCH_SLOW_MS = 100;
const ACTIVITY_TRUNCATION_CHARS =
  (typeof window.ACTIVITY_TRUNCATION_THRESHOLD_CHARS === 'number' && window.ACTIVITY_TRUNCATION_THRESHOLD_CHARS > 0)
    ? window.ACTIVITY_TRUNCATION_THRESHOLD_CHARS
    : 4095;

function createPanePendingQueue() {
  return typeof window.TerminalPendingQueue === 'function' ? new window.TerminalPendingQueue() : null;
}

function logTerminalSwitchTiming(sessionId, path, startMs, detail) {
  const elapsedMs = Math.max(0, performance.now() - startMs);
  if (!__terminalBench && elapsedMs <= TERMINAL_SWITCH_SLOW_MS) return;
  const ms = Math.round(elapsedMs * 10) / 10;
  const suffix = detail ? ` ${detail}` : '';
  console.debug(`[terminal-switch] session=${sessionId} path=${path} ms=${ms}${suffix}`);
}

async function atomicHydratePane(item, sessionId, providedSnapshot, providedSeq) {
  if (!item || !item.term || item.released) return;
  item.hydrationEpoch += 1;
  const currentEpoch = item.hydrationEpoch;
  item.activeHydratingEpoch = currentEpoch;

  try {
    const { snapshot, snapshotSeq, authoritative } = await resolveHydrationSnapshot(sessionId, providedSnapshot, providedSeq);
    if (item.released || item.hydrationEpoch !== currentEpoch) return;
    if (!authoritative && paneHasRenderedContent(item.term)) {
      // getFullBuffer failed or was scope-refused: only the broadcast preview
      // tail is available, and it cannot replace real scrollback. Keep the
      // pane's buffer, lastRenderedSeq and liveQueue intact — every queued chunk
      // is still owed to the reader and the next authoritative sync reconciles
      // it. A reset here would burn history on a few hundred preview characters.
      degradePane(item, sessionId);
      return;
    }
    try {
      if (item.writeTarget && window.globalTerminalWriteDispatcher) {
        window.globalTerminalWriteDispatcher.cancel(item.writeTarget);
      }
    } catch {}
    // Clear before awaiting writeTermAsync so chunks arriving while the snapshot
    // writes still mark pendingQueue invalidated instead of being wiped afterward.
    try { item.pendingQueue?.clear?.(); } catch {}
    item.onDeltaFlushDone = null;

    // Ensure terminal is sized to its container before resetting and writing snapshot
    try {
      const propose = item.fit?.proposeDimensions?.();
      if (propose && propose.cols >= MIN_TERMINAL_COLS && propose.rows >= MIN_TERMINAL_ROWS && item.paneEl && item.paneEl.clientWidth > 100) {
        if (item.term.cols !== propose.cols || item.term.rows !== propose.rows) {
          item.term.resize(propose.cols, propose.rows);
          api?.resizeTerminalTo(sessionId, propose.cols, propose.rows);
        }
      }
    } catch {}

    item.term.reset();
    if (snapshot && snapshot.length > 0) {
      await writeTermAsync(item.term, snapshot);
    }
    item.lastRenderedSeq = snapshotSeq || 0;

    while (item.liveQueue.length > 0) {
      if (item.released || item.hydrationEpoch !== currentEpoch) return;
      const batch = item.liveQueue.splice(0, item.liveQueue.length);
      const pending = batch
        .filter((entry) => entry.epoch === currentEpoch && chunkEndSeq(entry) > item.lastRenderedSeq)
        .sort((a, b) => chunkStartSeq(a) - chunkStartSeq(b));

      // Replay contiguous runs as one write each: the coalescer already orders
      // entries, so per-entry writes only multiply xterm parser ticks.
      let runData = '';
      let runEnd = 0;
      const flushRun = async () => {
        if (!runData) return;
        await writeTermAsync(item.term, runData);
        item.lastRenderedSeq = runEnd;
        runData = '';
      };
      for (const entry of pending) {
        const start = chunkStartSeq(entry);
        const end = chunkEndSeq(entry);
        if (runData && start > runEnd + 1) {
          await flushRun();
        }
        runData += entry.data;
        runEnd = end;
      }
      await flushRun();
    }

    // The snapshot plus the drained queue is authoritative state. Leaving a prior DEGRADED
    // in place would make processIncomingChunk drop every later chunk with no banner.
    item.syncState = 'READY';
    item.gapRetries = 0;
    hideDegradedBanner(item);

    if (item.isUserScrolledUp) {
      // Rehydration resets the buffer and rewrites the snapshot, which lands the viewport on the
      // live edge; the reader's line was recorded when the pane lost focus, so put it back.
      restoreSavedViewport(item);
    } else if (!item.released && item.paneEl && item.paneEl.classList.contains('active') && viewportAtBottom(item.term)) {
      item.term.scrollToBottom();
    }
  } finally {
    if (item.hydrationEpoch === currentEpoch) {
      item.activeHydratingEpoch = null;
    }
  }
}

async function atomicHydrateSplitPane(pane, providedSnapshot, providedSeq) {
  if (!pane || !pane.term || pane.released) return;
  const sessionId = pane.id;
  pane.hydrationEpoch += 1;
  const currentEpoch = pane.hydrationEpoch;
  pane.activeHydratingEpoch = currentEpoch;

  try {
    const { snapshot, snapshotSeq, authoritative } = await resolveHydrationSnapshot(sessionId, providedSnapshot, providedSeq);

    if (pane.released || pane.hydrationEpoch !== currentEpoch) return;

    if (!authoritative && paneHasRenderedContent(pane.term)) {
      // Same rule as the main pane: a preview tail cannot replace existing
      // scrollback. Keep buffer, lastRenderedSeq and liveQueue for the next
      // authoritative sync; the pane stays readable instead of collapsing to
      // a few preview lines.
      degradePane(pane, sessionId);
      return;
    }

    try {
      if (pane.writeTarget && window.globalTerminalWriteDispatcher) {
        window.globalTerminalWriteDispatcher.cancel(pane.writeTarget);
      }
    } catch {}

    // Ensure the pane's terminal is sized to its host before resetting and writing the snapshot
    try {
      const propose = pane.fit?.proposeDimensions?.();
      if (propose && propose.cols >= MIN_SPLIT_TERMINAL_COLS && propose.rows >= MIN_SPLIT_TERMINAL_ROWS && pane.hostEl.clientWidth > 100) {
        if (pane.term.cols !== propose.cols || pane.term.rows !== propose.rows) {
          pane.term.resize(propose.cols, propose.rows);
          api?.resizeTerminalTo(sessionId, propose.cols, propose.rows);
        }
      }
    } catch {}

    pane.term.reset();
    if (snapshot && snapshot.length > 0) {
      await writeTermAsync(pane.term, snapshot);
    }
    pane.lastRenderedSeq = snapshotSeq || 0;

    while (pane.liveQueue.length > 0) {
      if (pane.released || pane.hydrationEpoch !== currentEpoch) return;
      const batch = pane.liveQueue.splice(0, pane.liveQueue.length);
      const pending = batch
        .filter((entry) => entry.epoch === currentEpoch && chunkEndSeq(entry) > pane.lastRenderedSeq)
        .sort((a, b) => chunkStartSeq(a) - chunkStartSeq(b));

      // Same contiguous-run collapse as the main pane replay.
      let runData = '';
      let runEnd = 0;
      const flushRun = async () => {
        if (!runData) return;
        await writeTermAsync(pane.term, runData);
        pane.lastRenderedSeq = runEnd;
        runData = '';
      };
      for (const entry of pending) {
        const start = chunkStartSeq(entry);
        const end = chunkEndSeq(entry);
        if (runData && start > runEnd + 1) {
          await flushRun();
        }
        runData += entry.data;
        runEnd = end;
      }
      await flushRun();
    }

    // Same as the main pane: a completed authoritative hydrate ends any degraded episode.
    pane.syncState = 'READY';
    pane.gapRetries = 0;
    hideDegradedBanner(pane);

    if (pane.released || pane.hydrationEpoch !== currentEpoch) return;
    if (!pane.isUserScrolledUp && viewportAtBottom(pane.term)) {
      pane.term.scrollToBottom();
    }
  } finally {
    if (pane.hydrationEpoch === currentEpoch) {
      pane.activeHydratingEpoch = null;
    }
  }
}
// A busy TUI redraw costs the DOM renderer a layout + paint pass per frame in this
// renderer and the GPU process; WebGL draws the same frame from a glyph atlas. Keep
// up to 8 recently used WebGL contexts warm across tab switches (LRU), evicting only
// the oldest context when the cap is exceeded; on context loss, log once and retry
// with backoff before keeping the pane on the DOM renderer.
const TerminalWebglLruCtor =
  window.TerminalWebglLru
  || (typeof TerminalWebglLru === 'function' ? TerminalWebglLru : null);
const terminalWebglLru = typeof TerminalWebglLruCtor === 'function'
  ? new TerminalWebglLruCtor({ maxContexts: 8, maxRetries: 3, baseBackoffMs: 250 })
  : null;

function paneWebglKey(item) {
  if (!item || !item.id) return '';
  return item.isSplitPane ? `split:${item.id}` : String(item.id);
}

function attachWebglAddon(term, onContextLoss) {
  const WebglAddonCtor =
    (typeof WebglAddon !== 'undefined' && typeof WebglAddon.WebglAddon === 'function' ? WebglAddon.WebglAddon : null)
    || window.WebglAddon?.WebglAddon
    || globalThis.WebglAddon?.WebglAddon;
  if (typeof WebglAddonCtor !== 'function') return null;
  let addon = null;
  try {
    addon = new WebglAddonCtor();
    addon.onContextLoss(() => {
      if (typeof onContextLoss === 'function') onContextLoss(addon);
    });
    term.loadAddon(addon);
    return addon;
  } catch (err) {
    try { addon?.dispose(); } catch {}
    throw err;
  }
}

function setPaneWebgl(item, visible) {
  if (!item || item.released) return;
  const key = paneWebglKey(item);
  if (!key) return;
  if (terminalWebglLru) {
    if (visible) {
      terminalWebglLru.acquire(key, {
        attach: (onContextLoss) => attachWebglAddon(item.term, onContextLoss),
        onAddonChange: (addon) => {
          item.webglAddon = addon;
        },
        isAlive: () => !item.released,
      });
    } else {
      terminalWebglLru.markHidden(key);
    }
    return;
  }
  if (visible) {
    if (item.webglAddon) return;
    try {
      item.webglAddon = attachWebglAddon(item.term, (lost) => {
        try { lost?.dispose(); } catch {}
        if (item.webglAddon === lost) item.webglAddon = null;
        console.warn(`[terminal-webgl] context lost on pane ${key}; falling back to DOM renderer`);
      });
    } catch (err) {
      item.webglAddon = null;
      console.warn(`[terminal-webgl] attach failed on pane ${key}: ${err && err.message ? err.message : String(err)}`);
    }
    return;
  }
  if (!item.webglAddon) return;
  const addon = item.webglAddon;
  item.webglAddon = null;
  try { addon.dispose(); } catch {}
}

function releasePaneWebgl(item) {
  if (!item) return;
  const key = paneWebglKey(item);
  if (terminalWebglLru && key) {
    terminalWebglLru.release(key);
  }
  if (!item.webglAddon) return;
  const addon = item.webglAddon;
  item.webglAddon = null;
  try { addon.dispose(); } catch {}
}

/**
 * Open a URL clicked inside a terminal pane, in the project window that owns the session.
 *
 * A terminal's URL belongs to the session's owning project, not to whichever window happens to be
 * focused when the click lands — that ownership is what Main's owner-keyed `openTerminalLink` route
 * exists to enforce, and every session has an owner key (an unassigned shell included), so Main
 * always has an answer. There is therefore no fallback: a refusal, a malformed answer, a bridge
 * failure or a preload that lacks the route are all reported instead of being resolved locally,
 * because opening the tab here is the focused-window behaviour the route removes.
 */
function openTerminalLinkFromPane(currentSessionId, uri) {
  if (!uri) return;
  // Reported exactly like the sibling handover route does when its preload method is missing: a
  // drifted preload is a build fault, and the user reads why nothing happened.
  if (typeof api?.openTerminalLink !== 'function') {
    showTerminalNotice('Không mở được liên kết: preload thiếu openTerminalLink');
    return;
  }
  const sessionId = typeof currentSessionId === 'function' ? currentSessionId() : currentSessionId;
  if (!sessionId) {
    showTerminalNotice('Không mở được liên kết: chưa xác định được phiên terminal');
    return;
  }
  Promise.resolve()
    .then(() => api.openTerminalLink(sessionId, uri))
    .then((result) => {
      // Main answers a typed outcome; anything that is not an explicit success has to be said
      // out loud here, because nothing else in the flow will.
      if (!result || result.ok !== true) {
        showTerminalNotice(
          (result && typeof result.message === 'string' && result.message)
            || 'Không mở được liên kết của terminal này'
        );
      }
    })
    .catch((err) => {
      showTerminalNotice(`Không mở được liên kết: ${bridgeErrorText(err)}`);
    });
}

/**
 * Open a terminal URL in the user's installed Google Chrome (own profile and logins) through
 * Main. A refusal (no Chrome on the machine, a non-http URL) is said out loud, never swapped
 * for an AntiFan tab the user did not choose.
 */
function openTerminalLinkInChrome(uri) {
  if (!uri) return;
  if (typeof api?.openLinkInChrome !== 'function') {
    showTerminalNotice('Không mở được liên kết: preload thiếu openLinkInChrome');
    return;
  }
  Promise.resolve()
    .then(() => api.openLinkInChrome(uri))
    .then((result) => {
      if (!result || result.ok !== true) {
        showTerminalNotice(
          (result && typeof result.message === 'string' && result.message)
            || 'Không mở được liên kết bằng Chrome'
        );
      }
    })
    .catch((err) => {
      showTerminalNotice(`Không mở được liên kết bằng Chrome: ${bridgeErrorText(err)}`);
    });
}

let terminalLinkChooserEl = null;

function hideTerminalLinkChooser() {
  if (terminalLinkChooserEl) terminalLinkChooserEl.style.display = 'none';
}

/**
 * Every link clicked in a terminal asks where to open: an AntiFan tab in the project window
 * that owns the session, or the user's real Chrome. The menu sits at the click; Escape, a click
 * elsewhere or leaving the window dismisses it and opens nothing.
 */
function showTerminalLinkChooser(event, currentSessionId, uri) {
  if (!uri) return;
  if (!terminalLinkChooserEl) {
    terminalLinkChooserEl = document.createElement('div');
    terminalLinkChooserEl.id = 'terminalLinkChooser';
    terminalLinkChooserEl.className = 'tab-context-menu';
    terminalLinkChooserEl.setAttribute('role', 'menu');
    document.body.appendChild(terminalLinkChooserEl);
    document.addEventListener('mousedown', (ev) => {
      if (terminalLinkChooserEl && !terminalLinkChooserEl.contains(ev.target)) hideTerminalLinkChooser();
    });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') hideTerminalLinkChooser(); });
    window.addEventListener('blur', hideTerminalLinkChooser);
  }
  const menu = terminalLinkChooserEl;
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  const choices = [
    { choice: 'antifan', label: 'Mở bằng AntiFan', run: () => openTerminalLinkFromPane(currentSessionId, uri) },
    { choice: 'chrome', label: 'Mở bằng Chrome', run: () => openTerminalLinkInChrome(uri) },
  ];
  for (const item of choices) {
    const row = document.createElement('div');
    row.className = 'context-item';
    row.setAttribute('role', 'menuitem');
    row.setAttribute('data-choice', item.choice);
    row.textContent = item.label;
    row.title = uri;
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideTerminalLinkChooser();
      item.run();
    });
    menu.appendChild(row);
  }
  menu.style.display = 'flex';
  const clientX = event && typeof event.clientX === 'number' ? event.clientX : 10;
  const clientY = event && typeof event.clientY === 'number' ? event.clientY : 10;
  const x = Math.min(clientX, window.innerWidth - (menu.offsetWidth || 0) - 10);
  const y = Math.min(clientY, window.innerHeight - (menu.offsetHeight || 0) - 10);
  menu.style.left = `${Math.max(10, x)}px`;
  menu.style.top = `${Math.max(10, y)}px`;
}

/**
 * Both kinds of terminal link go through the chooser: plain URLs the web-links addon detects,
 * and OSC 8 hyperlinks an agent prints. The latter otherwise fall to xterm's built-in handler,
 * which raises a native "This link could potentially be dangerous" confirm and opens the URL
 * in whatever window has focus.
 */
function attachTerminalLinkHandlers(term, currentSessionId) {
  const choose = (event, uri) => showTerminalLinkChooser(event, currentSessionId, uri);
  term.options.linkHandler = { activate: choose, allowNonHttpProtocols: false };
  try {
    const Ctor = window.WebLinksAddon?.WebLinksAddon || globalThis.WebLinksAddon?.WebLinksAddon;
    if (typeof Ctor === 'function') {
      const addon = new Ctor(choose);
      term.loadAddon(addon);
      return addon;
    }
  } catch (e) {
    console.warn('[Terminal] WebLinks addon fallback:', e);
  }
  return null;
}

/* -------------------------------------------------------------------------
 * File Quick-Look Popup Modal
 * ------------------------------------------------------------------------- */
let fileQuickLookModalEl = null;
let activeFileQuickLookClose = null;

function getFileMeta(fileName) {
  const ext = (fileName || '').split('.').pop().toLowerCase();
  switch (ext) {
    case 'js':
    case 'cjs':
    case 'mjs':
      return { icon: '⚡', color: '#facc15', label: 'JavaScript' };
    case 'ts':
    case 'tsx':
      return { icon: '🔷', color: '#38bdf8', label: 'TypeScript' };
    case 'json':
      return { icon: '{ }', color: '#fb923c', label: 'JSON' };
    case 'css':
    case 'scss':
    case 'less':
      return { icon: '🎨', color: '#38bdf8', label: 'CSS' };
    case 'html':
    case 'liquid':
    case 'bwt':
      return { icon: '🌐', color: '#f97316', label: 'HTML/Liquid' };
    case 'md':
    case 'markdown':
      return { icon: '📝', color: '#94a3b8', label: 'Markdown' };
    case 'mp4':
    case 'm4v':
    case 'mov':
    case 'webm':
    case 'ogv':
    case 'mkv':
      return { icon: '🎬', color: '#fb7185', label: 'Video' };
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'ps1':
      return { icon: '💻', color: '#4ade80', label: 'Shell' };
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
    case 'avif':
    case 'bmp':
    case 'ico':
      return { icon: '🖼️', color: '#c084fc', label: 'Image' };
    case 'svg':
      return { icon: '🖼️', color: '#c084fc', label: 'SVG' };
    default:
      return { icon: '📄', color: '#94a3b8', label: 'File' };
  }
}

/** Text from a file name, path or error message, made safe to place in markup or an attribute. */
function escapeQuickLookHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function highlightSyntax(rawCode, ext = 'js') {
  if (!rawCode) return ' ';
  const escaped = rawCode
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const cleanExt = (ext || 'js').toLowerCase();

  // 1. HTML / Liquid / BWT / SVG
  if (cleanExt === 'html' || cleanExt === 'liquid' || cleanExt === 'bwt' || cleanExt === 'svg') {
    const tokenRegex = /(&lt;!--[\s\S]*?--&gt;)|(\{%-?[\s\S]*?-?%\})|(\{\{-?[\s\S]*?-?\}\})|(&lt;\/?[a-zA-Z0-9_\-]+)|(\/?&gt;)|(\"[^\"]*\"|'[^']*')|(\b[a-zA-Z0-9_\-:]+(?=\s*=))/g;
    return escaped.replace(tokenRegex, (m, comment, liqTag, liqVar, tagOpen, tagClose, str, attr) => {
      if (comment) return `<span class="tok-comment">${comment}</span>`;
      if (liqTag) return `<span class="tok-liquid">${liqTag}</span>`;
      if (liqVar) return `<span class="tok-liquid-var">${liqVar}</span>`;
      if (tagOpen) {
        const isClose = tagOpen.startsWith('&lt;/');
        const pfx = isClose ? '&lt;/' : '&lt;';
        const tagName = tagOpen.slice(pfx.length);
        return `<span class="tok-punct">${pfx}</span><span class="tok-tag">${tagName}</span>`;
      }
      if (tagClose) return `<span class="tok-punct">${tagClose}</span>`;
      if (str) return `<span class="tok-string">${str}</span>`;
      if (attr) return `<span class="tok-attr">${attr}</span>`;
      return m;
    });
  }

  // 2. JSON
  if (cleanExt === 'json' || cleanExt === 'json5' || cleanExt === 'jsonc') {
    const tokenRegex = /(\"[^\"]*\"\s*(?=:))|(\"[^\"]*\")|(\b(?:true|false|null)\b|\b-?\d+(?:\.\d+)?\b)|([{}\[\],:])/g;
    return escaped.replace(tokenRegex, (m, key, str, lit, punct) => {
      if (key) return `<span class="tok-attr">${key}</span>`;
      if (str) return `<span class="tok-string">${str}</span>`;
      if (lit) return `<span class="tok-literal">${lit}</span>`;
      if (punct) return `<span class="tok-punct">${punct}</span>`;
      return m;
    });
  }

  // 3. CSS / SCSS / LESS
  if (cleanExt === 'css' || cleanExt === 'scss' || cleanExt === 'less') {
    const tokenRegex = /(\/\*[\s\S]*?\*\/)|(\"[^\"]*\"|'[^']*')|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|fr|deg)?\b)|(\.[a-zA-Z0-9_\-]+|#[a-zA-Z0-9_\-]+)|(\b[a-zA-Z0-9_\-]+(?=\s*:))|(\b(?:!important|url|var|calc|rgba?|hsla?)\b)/g;
    return escaped.replace(tokenRegex, (m, comment, str, val, selector, prop, kw) => {
      if (comment) return `<span class="tok-comment">${comment}</span>`;
      if (str) return `<span class="tok-string">${str}</span>`;
      if (val) return `<span class="tok-literal">${val}</span>`;
      if (selector) return `<span class="tok-tag">${selector}</span>`;
      if (prop) return `<span class="tok-attr">${prop}</span>`;
      if (kw) return `<span class="tok-keyword">${kw}</span>`;
      return m;
    });
  }

  // 4. JavaScript / TypeScript / Default
  const tokenRegex = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(\"[^\"]*\"|'[^']*'|`[^`]*`)|(\b(?:import|export|from|default|const|let|var|function|return|if|else|for|while|do|class|extends|async|await|try|catch|finally|throw|new|typeof|instanceof|switch|case|break|continue|interface|type|enum|implements|public|private|protected|readonly|static|get|set|yield)\b)|(\b(?:true|false|null|undefined|NaN|Infinity)\b|\b\d+(?:\.\d+)?\b)|(\b[A-Z][a-zA-Z0-9_$]{2,}\b)/g;

  return escaped.replace(tokenRegex, (match, comment, string, keyword, literal, typeName) => {
    if (comment) return `<span class="tok-comment">${comment}</span>`;
    if (string) return `<span class="tok-string">${string}</span>`;
    if (keyword) return `<span class="tok-keyword">${keyword}</span>`;
    if (literal) return `<span class="tok-literal">${literal}</span>`;
    if (typeName) return `<span class="tok-type">${typeName}</span>`;
    return match;
  });
}

function showQuickLookToast(modal, msg) {
  let toast = modal.querySelector('.file-quick-look-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'file-quick-look-toast';
    modal.querySelector('.file-quick-look-dialog')?.appendChild(toast);
  }
  toast.textContent = msg;
  toast.style.display = 'block';
  setTimeout(() => {
    toast.style.display = 'none';
  }, 1800);
}

function ensureFileQuickLookModal() {
  if (fileQuickLookModalEl) return fileQuickLookModalEl;

  const modal = document.createElement('div');
  modal.id = 'fileQuickLookModal';
  modal.className = 'file-quick-look-modal';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Xem nhanh tập tin');
  modal.style.display = 'none';

  modal.innerHTML = `
    <div class="file-quick-look-backdrop" id="fileQuickLookBackdrop"></div>
    <div class="file-quick-look-dialog" id="fileQuickLookDialog">
      <div class="file-quick-look-header">
        <div class="file-quick-look-title-wrap">
          <div class="file-quick-look-dots">
            <button type="button" class="file-quick-look-dot file-quick-look-dot-close" id="btnQuickLookDotClose" title="Đóng (Esc)"></button>
            <button type="button" class="file-quick-look-dot file-quick-look-dot-expand" id="btnQuickLookDotExpand" title="Phóng to / Thu nhỏ"></button>
            <button type="button" class="file-quick-look-dot file-quick-look-dot-min" id="btnQuickLookDotMin" title="Thu nhỏ"></button>
          </div>
          <div class="file-quick-look-divider"></div>
          <div class="file-quick-look-file-badge">
            <span class="file-quick-look-icon" id="fileQuickLookIcon">📄</span>
            <span class="file-quick-look-filename" id="fileQuickLookName">filename</span>
          </div>
          <span class="file-quick-look-path-badge" id="fileQuickLookPathBadge" title="Bấm để sao chép đường dẫn">path</span>
        </div>
        <div class="file-quick-look-actions">
          <span class="file-quick-look-meta" id="fileQuickLookMeta">0 dòng • 0 KB</span>
          <span class="file-quick-look-meta-target" id="fileQuickLookTargetBadge" style="display:none;">📍 Dòng 1</span>
          <div class="file-quick-look-modes" id="fileQuickLookModes" role="group" aria-label="Chế độ xem Markdown" style="display:none;">
            <button type="button" class="file-quick-look-mode" data-mode="rendered" aria-pressed="false" title="Xem bản đã dựng (Phím M)">Xem đẹp</button>
            <button type="button" class="file-quick-look-mode" data-mode="source" aria-pressed="false" title="Xem mã nguồn Markdown (Phím M)">Mã nguồn</button>
          </div>
          <button type="button" class="file-quick-look-btn file-quick-look-btn-copy" id="btnFileQuickLookCopy" title="Sao chép toàn bộ nội dung (Copy All)">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
              <rect x="5" y="5" width="9" height="9" rx="1.5"></rect>
              <path d="M5 2.5H3.5A1.5 1.5 0 0 0 2 4v8.5"></path>
            </svg>
            <span>Sao chép</span>
          </button>
          <button type="button" class="file-quick-look-btn file-quick-look-btn-insert" id="btnFileQuickLookInsertPrompt" title="Chèn @file:line vào Terminal Prompt (Phím I)">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M8 3v10M3 8h10"></path>
            </svg>
            <span>+ Prompt</span>
          </button>
          <button type="button" class="file-quick-look-btn file-quick-look-btn-vscode" id="btnFileQuickLookVSCode" title="Mở file này bằng VS Code (Phím V)">
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M12 4L4 12M12 4H6M12 4V10"></path>
            </svg>
            <span>VS Code</span>
          </button>
          <button type="button" class="file-quick-look-btn-close" id="btnFileQuickLookClose" title="Đóng (Esc)">
            <span>✕</span>
            <kbd style="font-size:9.5px;color:#71717a;font-family:inherit;">Esc</kbd>
          </button>
        </div>
      </div>
      <div class="file-quick-look-content" id="fileQuickLookContent">
        <div class="file-quick-look-code-wrap">
          <div class="file-quick-look-gutter" id="fileQuickLookGutter"></div>
          <div class="file-quick-look-code" id="fileQuickLookCode"><code id="fileQuickLookCodeInner"></code></div>
        </div>
        <div class="file-quick-look-image-wrap" id="fileQuickLookImageWrap" title="Click: vừa khung / kích thước thật">
          <img class="file-quick-look-image" id="fileQuickLookImage" alt="" />
        </div>
        <article class="file-quick-look-markdown" id="fileQuickLookMarkdown"></article>
        <div class="file-quick-look-video-wrap" id="fileQuickLookVideoWrap" tabindex="-1">
          <video class="file-quick-look-video" id="fileQuickLookVideo" controls preload="metadata" tabindex="-1"></video>
        </div>
      </div>
      <div class="file-quick-look-footer" id="fileQuickLookFooter">
        <span id="fileQuickLookFooterInfo">📍 Bấm Esc để đóng • Click số dòng để copy path:line</span>
        <span id="fileQuickLookFooterHint" style="color:#64748b;">AntiFan Terminal File Viewer</span>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  fileQuickLookModalEl = modal;

  const close = () => hideFileQuickLook(modal);

  modal.querySelector('#fileQuickLookBackdrop')?.addEventListener('click', close);
  modal.querySelector('#btnFileQuickLookClose')?.addEventListener('click', close);
  modal.querySelector('#btnQuickLookDotClose')?.addEventListener('click', close);

  const dialogEl = modal.querySelector('#fileQuickLookDialog');
  modal.querySelector('#btnQuickLookDotExpand')?.addEventListener('click', (e) => {
    e.stopPropagation();
    dialogEl?.classList.toggle('is-expanded');
  });

  modal.querySelectorAll('.file-quick-look-mode').forEach((button) => {
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      applyQuickLookMarkdownMode(modal, button.dataset.mode === 'source' ? 'source' : 'rendered');
    });
  });
  // `error` does not bubble: capture it to swap a broken Markdown image for its alt text.
  modal.querySelector('#fileQuickLookMarkdown')?.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.classList.contains('md-img')) return;
    const missing = document.createElement('span');
    missing.className = 'md-img-missing';
    missing.textContent = img.getAttribute('data-md-alt') || 'image';
    img.replaceWith(missing);
  }, true);

  return modal;
}

function formatQuickLookSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function copyQuickLookImage(imageEl) {
  const canvas = document.createElement('canvas');
  canvas.width = imageEl.naturalWidth;
  canvas.height = imageEl.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx || !canvas.width || !canvas.height) return Promise.reject(new Error('IMAGE_NOT_DECODED'));
  ctx.drawImage(imageEl, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('PNG_ENCODE_FAILED'));
        return;
      }
      navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(resolve, reject);
    }, 'image/png');
  });
}

function renderQuickLookImage(modal, result, sessionId) {
  const contentEl = modal.querySelector('#fileQuickLookContent');
  const imageWrapEl = modal.querySelector('#fileQuickLookImageWrap');
  const imageEl = modal.querySelector('#fileQuickLookImage');
  const codeEl = modal.querySelector('#fileQuickLookCode');
  const metaEl = modal.querySelector('#fileQuickLookMeta');
  const targetBadgeEl = modal.querySelector('#fileQuickLookTargetBadge');
  const footerInfoEl = modal.querySelector('#fileQuickLookFooterInfo');
  const copyBtn = modal.querySelector('#btnFileQuickLookCopy');
  const insertPromptBtn = modal.querySelector('#btnFileQuickLookInsertPrompt');
  const vsCodeBtn = modal.querySelector('#btnFileQuickLookVSCode');
  const formatLabel = (result.fileName.split('.').pop() || '').toUpperCase();
  const sizeStr = formatQuickLookSize(result.size);

  if (metaEl) metaEl.textContent = `${formatLabel} • ${sizeStr}`;
  if (targetBadgeEl) targetBadgeEl.style.display = 'none';
  if (footerInfoEl) {
    footerInfoEl.className = '';
    footerInfoEl.textContent = '🖼️ Click ảnh: vừa khung ↔ kích thước thật • Phím I chèn Prompt • Phím V mở VS Code • Esc để đóng';
  }
  if (codeEl) codeEl.innerHTML = '';
  if (contentEl) {
    contentEl.classList.add('file-quick-look-content--image');
    contentEl.scrollTop = 0;
    contentEl.scrollLeft = 0;
  }

  if (imageEl) {
    imageEl.dataset.filePath = result.filePath;
    imageEl.onload = () => {
      if (imageEl.dataset.filePath !== result.filePath) return;
      if (metaEl) metaEl.textContent = `${formatLabel} • ${imageEl.naturalWidth}×${imageEl.naturalHeight} px • ${sizeStr}`;
    };
    imageEl.onerror = () => {
      if (imageEl.dataset.filePath !== result.filePath) return;
      contentEl?.classList.remove('file-quick-look-content--image');
      if (metaEl) metaEl.textContent = 'Lỗi';
      if (codeEl) codeEl.innerHTML = '<div style="padding:16px;color:#ef4444;">Không giải mã được ảnh này. Bấm VS Code để mở bằng trình khác.</div>';
    };
    imageEl.alt = result.fileName;
    imageEl.src = result.dataUrl;
  }
  if (imageWrapEl) {
    imageWrapEl.onclick = () => imageWrapEl.classList.toggle('is-actual-size');
  }

  if (copyBtn) {
    copyBtn.onclick = (e) => {
      e.stopPropagation();
      if (!imageEl) return;
      copyQuickLookImage(imageEl).then(
        () => showQuickLookToast(modal, '✓ Đã sao chép ảnh vào clipboard!'),
        () => {
          writeClipboard(result.filePath);
          showQuickLookToast(modal, '✓ Không chép được ảnh, đã chép đường dẫn file');
        }
      );
    };
  }

  if (insertPromptBtn) {
    insertPromptBtn.onclick = (e) => {
      e.stopPropagation();
      const targetSessionId = typeof sessionId === 'function' ? sessionId() : (sessionId || activeId);
      const refText = `@${result.filePath} `;
      if (targetSessionId) sendTerminalInputFor(targetSessionId, refText);
      writeClipboard(refText.trim());
      showQuickLookToast(modal, `✓ Đã chèn @${result.fileName} vào Prompt!`);
    };
  }

  if (vsCodeBtn) {
    vsCodeBtn.onclick = (e) => {
      e.stopPropagation();
      api?.openInVSCode?.(result.filePath);
    };
  }
}

const QUICK_LOOK_HIGHLIGHT_LANGS = {
  js: 'js', javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js', ts: 'js', typescript: 'js', tsx: 'js',
  json: 'json', jsonc: 'json', json5: 'json',
  css: 'css', scss: 'css', less: 'css',
  html: 'html', xml: 'html', svg: 'html', liquid: 'html',
};
const QUICK_LOOK_MARKDOWN_MODE_KEY = 'antifan.quickLook.markdownMode';

/** Stops playback and releases the file: a paused `<video>` otherwise keeps it open (Windows lock). */
function stopQuickLookMedia(modal) {
  const videoEl = modal.querySelector('#fileQuickLookVideo');
  if (!videoEl) return;
  videoEl.onloadedmetadata = null;
  videoEl.onerror = null;
  try { videoEl.pause(); } catch {}
  if (videoEl.getAttribute('src')) {
    videoEl.removeAttribute('src');
    try { videoEl.load(); } catch {}
  }
  videoEl.dataset.filePath = '';
}

function hideFileQuickLook(modal) {
  stopQuickLookMedia(modal);
  modal.style.display = 'none';
  if (activeFileQuickLookClose) {
    document.removeEventListener('keydown', activeFileQuickLookClose);
    activeFileQuickLookClose = null;
  }
}

function readQuickLookMarkdownMode() {
  try {
    return localStorage.getItem(QUICK_LOOK_MARKDOWN_MODE_KEY) === 'source' ? 'source' : 'rendered';
  } catch {
    return 'rendered';
  }
}

function applyQuickLookMarkdownMode(modal, mode, options) {
  const remember = !options || options.remember !== false;
  const contentEl = modal.querySelector('#fileQuickLookContent');
  const footerInfoEl = modal.querySelector('#fileQuickLookFooterInfo');
  const rendered = mode === 'rendered';
  modal.dataset.markdownMode = mode;
  if (mode === 'source' && typeof modal._quickLookBuildSource === 'function') {
    const build = modal._quickLookBuildSource;
    modal._quickLookBuildSource = null;
    build();
  }
  if (contentEl) {
    contentEl.classList.toggle('file-quick-look-content--markdown', rendered);
    contentEl.scrollTop = 0;
    contentEl.scrollLeft = 0;
  }
  modal.querySelectorAll('.file-quick-look-mode').forEach((button) => {
    const active = button.dataset.mode === mode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  if (footerInfoEl && !footerInfoEl.classList.contains('file-quick-look-footer-warn')) {
    footerInfoEl.textContent = rendered
      ? '📝 Bản đã dựng • Phím M xem mã nguồn • Phím I chèn Prompt • Phím V mở VS Code • Esc để đóng'
      : '📍 Phím M xem bản đã dựng • Phím I chèn Prompt • Phím V mở VS Code • Click số dòng để copy • Esc để đóng';
  }
  if (remember) {
    try { localStorage.setItem(QUICK_LOOK_MARKDOWN_MODE_KEY, mode); } catch {}
  }
}

function renderQuickLookMarkdown(modal, result, targetLine, sessionId) {
  const markdownEl = modal.querySelector('#fileQuickLookMarkdown');
  const modesEl = modal.querySelector('#fileQuickLookModes');
  if (!markdownEl || typeof renderMarkdown !== 'function') return;

  markdownEl.innerHTML = renderMarkdown(result.content, {
    resolveImage: (href) => markdownAssetUrl(result.filePath, href),
    highlight: (code, lang) => {
      const grammar = QUICK_LOOK_HIGHLIGHT_LANGS[lang];
      return grammar ? highlightSyntax(code, grammar) : null;
    },
  });
  markdownEl.onclick = (e) => {
    const link = e.target instanceof Element ? e.target.closest('a[data-md-href]') : null;
    if (!link) return;
    // Never let the viewer window itself navigate: every link is routed by hand.
    e.preventDefault();
    const href = link.getAttribute('data-md-href') || '';
    if (href.startsWith('#')) {
      let slug = href.slice(1);
      try { slug = decodeURIComponent(slug); } catch {}
      slug = slug.toLowerCase();
      const heading = Array.from(markdownEl.querySelectorAll('[data-md-id]')).find((el) => el.getAttribute('data-md-id') === slug);
      if (heading) heading.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } else if (/^(https?:|mailto:)/i.test(href)) {
      if (!/^mailto:/i.test(href)) api?.openExternal?.(href);
    } else {
      const target = resolveMarkdownPath(result.filePath, href);
      if (target) openFileQuickLook(target, sessionId);
    }
  };
  if (modesEl) modesEl.style.display = 'inline-flex';
  applyQuickLookMarkdownMode(modal, targetLine ? 'source' : readQuickLookMarkdownMode(), { remember: false });
}

function formatQuickLookDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const pad = (n) => String(n).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(total % 60)}` : `${minutes}:${pad(total % 60)}`;
}

/**
 * The `<video>` never keeps keyboard focus: its native key handling (arrows move volume 5%, Space and
 * K toggle) would stack on the viewer's own, so focus goes to the wrapper and
 * `handleQuickLookVideoKey` is the single owner of every key. Mouse use of the controls is unaffected.
 */
function releaseQuickLookVideoFocus(e) {
  const wrap = e.currentTarget.parentElement;
  if (!wrap) return;
  const release = () => {
    const active = document.activeElement;
    if (active && active !== wrap && wrap.contains(active)) {
      if (typeof active.blur === 'function') active.blur();
      wrap.focus({ preventScroll: true });
    }
  };
  wrap.focus({ preventScroll: true });
  // The controls take focus again while finishing a press or a drag, after these events have fired.
  setTimeout(release, 0);
}

function renderQuickLookVideo(modal, result, sessionId) {
  const contentEl = modal.querySelector('#fileQuickLookContent');
  const videoEl = modal.querySelector('#fileQuickLookVideo');
  const codeEl = modal.querySelector('#fileQuickLookCode');
  const metaEl = modal.querySelector('#fileQuickLookMeta');
  const targetBadgeEl = modal.querySelector('#fileQuickLookTargetBadge');
  const footerInfoEl = modal.querySelector('#fileQuickLookFooterInfo');
  const copyBtn = modal.querySelector('#btnFileQuickLookCopy');
  const insertPromptBtn = modal.querySelector('#btnFileQuickLookInsertPrompt');
  const vsCodeBtn = modal.querySelector('#btnFileQuickLookVSCode');
  const formatLabel = (result.fileName.split('.').pop() || '').toUpperCase();
  const sizeStr = formatQuickLookSize(result.size);

  if (metaEl) metaEl.textContent = `${formatLabel} • ${sizeStr}`;
  if (targetBadgeEl) targetBadgeEl.style.display = 'none';
  if (footerInfoEl) {
    footerInfoEl.className = '';
    footerInfoEl.textContent = '🎬 Space phát/tạm dừng • ←/→ tua 5 giây • ↑/↓ âm lượng • M tắt tiếng • F toàn màn hình • Phím I chèn Prompt • Phím V mở VS Code • Esc để đóng';
  }
  if (codeEl) codeEl.innerHTML = '';
  if (contentEl) {
    contentEl.classList.add('file-quick-look-content--video');
    contentEl.scrollTop = 0;
    contentEl.scrollLeft = 0;
  }

  if (videoEl) {
    videoEl.dataset.filePath = result.filePath;
    videoEl.onloadedmetadata = () => {
      if (videoEl.dataset.filePath !== result.filePath) return;
      const parts = [formatLabel];
      if (videoEl.videoWidth && videoEl.videoHeight) parts.push(`${videoEl.videoWidth}×${videoEl.videoHeight}`);
      const duration = formatQuickLookDuration(videoEl.duration);
      if (duration) parts.push(duration);
      parts.push(sizeStr);
      if (metaEl) metaEl.textContent = parts.join(' • ');
    };
    videoEl.onerror = () => {
      if (videoEl.dataset.filePath !== result.filePath) return;
      contentEl?.classList.remove('file-quick-look-content--video');
      if (metaEl) metaEl.textContent = 'Lỗi';
      const code = videoEl.error ? videoEl.error.code : 0;
      const reason = code === 4
        ? 'Định dạng hoặc codec không được hỗ trợ (ví dụ HEVC/H.265, hoặc file hỏng).'
        : code === 3
          ? 'Không giải mã được video (file hỏng hoặc codec không hỗ trợ).'
          : 'Không đọc được video này.';
      if (codeEl) {
        codeEl.innerHTML = `<div style="padding:24px;color:#f87171;line-height:1.6;">${escapeQuickLookHtml(reason)}<div style="margin-top:6px;color:#64748b;font-size:11px;">${escapeQuickLookHtml(result.filePath)}</div></div>`;
      }
    };
    for (const type of ['focusin', 'pointerup', 'mouseup', 'click']) {
      videoEl.addEventListener(type, releaseQuickLookVideoFocus);
    }
    videoEl.src = result.fileUrl;
    videoEl.parentElement?.focus({ preventScroll: true });
    // Opening the viewer on a video starts it. A rejected play() (autoplay policy, undecodable file)
    // leaves the paused player, and the onerror panel above covers the undecodable case.
    videoEl.play().catch(() => {});
  }

  if (copyBtn) {
    copyBtn.onclick = (e) => {
      e.stopPropagation();
      writeClipboard(result.filePath);
      showQuickLookToast(modal, '✓ Đã sao chép đường dẫn video');
    };
  }

  if (insertPromptBtn) {
    insertPromptBtn.onclick = (e) => {
      e.stopPropagation();
      const targetSessionId = typeof sessionId === 'function' ? sessionId() : (sessionId || activeId);
      const refText = `@${result.filePath} `;
      if (targetSessionId) sendTerminalInputFor(targetSessionId, refText);
      writeClipboard(refText.trim());
      showQuickLookToast(modal, `✓ Đã chèn @${result.fileName} vào Prompt!`);
    };
  }

  if (vsCodeBtn) {
    vsCodeBtn.onclick = (e) => {
      e.stopPropagation();
      api?.openInVSCode?.(result.filePath);
    };
  }
}

/** Keys for the playing video; the single owner of Space, K, the arrows, M and F while the viewer is open. */
function handleQuickLookVideoKey(e, videoEl) {
  const key = e.key;
  if (key === 'f' || key === 'F') {
    e.preventDefault();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else videoEl.requestFullscreen().catch(() => {});
    return;
  }
  if (e.repeat && (key === ' ' || key === 'k' || key === 'K' || key === 'm' || key === 'M')) {
    e.preventDefault();
    return;
  }
  if (key === ' ' || key === 'k' || key === 'K') {
    e.preventDefault();
    if (videoEl.paused) videoEl.play().catch(() => {});
    else videoEl.pause();
  } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
    e.preventDefault();
    const delta = key === 'ArrowLeft' ? -5 : 5;
    const limit = Number.isFinite(videoEl.duration) ? videoEl.duration : Infinity;
    videoEl.currentTime = Math.min(limit, Math.max(0, videoEl.currentTime + delta));
  } else if (key === 'ArrowUp' || key === 'ArrowDown') {
    e.preventDefault();
    videoEl.volume = Math.min(1, Math.max(0, videoEl.volume + (key === 'ArrowUp' ? 0.1 : -0.1)));
  } else if (key === 'm' || key === 'M') {
    e.preventDefault();
    videoEl.muted = !videoEl.muted;
  }
}

async function openFileQuickLook(rawPath, sessionId) {
  if (!rawPath || typeof rawPath !== 'string') return;
  const modal = ensureFileQuickLookModal();

  let targetLine = null;
  const lineColMatch = /:(\d+)(?::\d+)?$/.exec(rawPath);
  if (lineColMatch) {
    targetLine = parseInt(lineColMatch[1], 10);
  }

  const nameEl = modal.querySelector('#fileQuickLookName');
  const iconEl = modal.querySelector('#fileQuickLookIcon');
  const pathBadgeEl = modal.querySelector('#fileQuickLookPathBadge');
  const metaEl = modal.querySelector('#fileQuickLookMeta');
  const targetBadgeEl = modal.querySelector('#fileQuickLookTargetBadge');
  const codeEl = modal.querySelector('#fileQuickLookCode');
  const gutterEl = modal.querySelector('#fileQuickLookGutter');
  const footerInfoEl = modal.querySelector('#fileQuickLookFooterInfo');
  const copyBtn = modal.querySelector('#btnFileQuickLookCopy');
  const insertPromptBtn = modal.querySelector('#btnFileQuickLookInsertPrompt');
  const vsCodeBtn = modal.querySelector('#btnFileQuickLookVSCode');
  if (insertPromptBtn) insertPromptBtn.onclick = null;
  modal.style.display = 'flex';
  if (nameEl) nameEl.textContent = 'Đang đọc...';
  if (iconEl) iconEl.textContent = '📄';
  if (pathBadgeEl) {
    pathBadgeEl.textContent = rawPath;
    pathBadgeEl.title = 'Bấm để sao chép đường dẫn: ' + rawPath;
    pathBadgeEl.setAttribute('data-full-path', rawPath);
  }
  if (metaEl) metaEl.textContent = '...';
  if (targetBadgeEl) {
    if (targetLine) {
      targetBadgeEl.style.display = 'inline-flex';
      targetBadgeEl.textContent = `📍 Dòng ${targetLine}`;
    } else {
      targetBadgeEl.style.display = 'none';
    }
  }
  if (codeEl) codeEl.innerHTML = '<div style="padding:12px;color:#94a3b8;">Đang tải nội dung file...</div>';
  if (gutterEl) gutterEl.innerHTML = '';
  modal.querySelector('#fileQuickLookContent')?.classList.remove('file-quick-look-content--image');
  modal.querySelector('#fileQuickLookContent')?.classList.remove('file-quick-look-content--markdown', 'file-quick-look-content--video');
  stopQuickLookMedia(modal);
  const markdownEl = modal.querySelector('#fileQuickLookMarkdown');
  if (markdownEl) {
    markdownEl.innerHTML = '';
    markdownEl.onclick = null;
  }
  const modesEl = modal.querySelector('#fileQuickLookModes');
  if (modesEl) modesEl.style.display = 'none';
  delete modal.dataset.markdownMode;
  modal.querySelector('#fileQuickLookImageWrap')?.classList.remove('is-actual-size');
  const previousImageEl = modal.querySelector('#fileQuickLookImage');
  if (previousImageEl) {
    previousImageEl.removeAttribute('src');
    previousImageEl.dataset.filePath = '';
  }
  if (footerInfoEl) {
    footerInfoEl.className = '';
    footerInfoEl.textContent = targetLine
      ? `📍 Đang xem dòng ${targetLine} • Phím I chèn Prompt • Phím V mở VS Code • Esc để đóng`
      : '📍 Phím I chèn Prompt • Phím V mở VS Code • Click số dòng để copy • Esc để đóng';
  }

  if (activeFileQuickLookClose) {
    document.removeEventListener('keydown', activeFileQuickLookClose);
  }
  const onKeydown = (e) => {
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    const videoEl = modal.querySelector('#fileQuickLookContent')?.classList.contains('file-quick-look-content--video')
      ? modal.querySelector('#fileQuickLookVideo')
      : null;
    if (e.key === 'Escape') {
      e.preventDefault();
      hideFileQuickLook(modal);
    } else if ((e.key === 'i' || e.key === 'I') && plain) {
      e.preventDefault();
      insertPromptBtn?.click();
    } else if ((e.key === 'v' || e.key === 'V') && plain) {
      e.preventDefault();
      vsCodeBtn?.click();
    } else if (videoEl && plain) {
      handleQuickLookVideoKey(e, videoEl);
    } else if ((e.key === 'm' || e.key === 'M') && plain && modal.dataset.markdownMode) {
      e.preventDefault();
      applyQuickLookMarkdownMode(modal, modal.dataset.markdownMode === 'rendered' ? 'source' : 'rendered');
    }
  };
  activeFileQuickLookClose = onKeydown;
  document.addEventListener('keydown', onKeydown);

  // Path badge click to copy full path
  if (pathBadgeEl) {
    pathBadgeEl.onclick = (e) => {
      e.stopPropagation();
      const currentPath = pathBadgeEl.getAttribute('data-full-path') || pathBadgeEl.textContent || '';
      if (!currentPath) return;
      try {
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(currentPath);
        } else if (api?.writeClipboard) {
          api.writeClipboard(currentPath);
        }
        showQuickLookToast(modal, '✓ Đã sao chép đường dẫn file!');
      } catch {}
    };
  }

  try {
    const result = await api?.readFilePreview?.(rawPath, sessionId);
    if (!result) {
      if (nameEl) nameEl.textContent = 'Lỗi';
      if (codeEl) codeEl.innerHTML = '<div style="padding:16px;color:#ef4444;">Preload chưa hỗ trợ readFilePreview hoặc không nhận được phản hồi.</div>';
      return;
    }

    if (result.ok === true) {
      const meta = getFileMeta(result.fileName);
      if (iconEl) iconEl.textContent = meta.icon;
      if (nameEl) nameEl.textContent = result.fileName;
      if (pathBadgeEl) {
        pathBadgeEl.textContent = result.filePath;
        pathBadgeEl.title = 'Bấm để sao chép đường dẫn: ' + result.filePath;
        pathBadgeEl.setAttribute('data-full-path', result.filePath);
      }
      if (result.kind === 'image') {
        renderQuickLookImage(modal, result, sessionId);
        return;
      }
      if (result.kind === 'video') {
        renderQuickLookVideo(modal, result, sessionId);
        return;
      }
      const sizeStr = result.size < 1024 ? `${result.size} B` : `${(result.size / 1024).toFixed(1)} KB`;
      if (metaEl) metaEl.textContent = `${meta.label} • ${result.lineCount} dòng • ${sizeStr}`;

      if (copyBtn) {
        copyBtn.onclick = (e) => {
          e.stopPropagation();
          try {
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(result.content);
            } else if (api?.writeClipboard) {
              api.writeClipboard(result.content);
            }
            const textSpan = copyBtn.querySelector('span');
            if (textSpan) {
              const oldText = textSpan.textContent;
              textSpan.textContent = '✓ Đã sao chép!';
              copyBtn.classList.add('copied');
              setTimeout(() => {
                textSpan.textContent = oldText;
                copyBtn.classList.remove('copied');
              }, 2000);
            }
          } catch (err) {
            console.error('[QuickLook] Copy failed:', err);
          }
        };
      }

      if (insertPromptBtn) {
        insertPromptBtn.onclick = (e) => {
          e.stopPropagation();
          const targetSessionId = typeof sessionId === 'function' ? sessionId() : (sessionId || activeId);
          const displayPath = result.filePath || rawPath;
          const refText = targetLine ? `@${displayPath}:${targetLine} ` : `@${displayPath} `;
          try {
            if (targetSessionId) {
              sendTerminalInputFor(targetSessionId, refText);
            }
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(refText.trim());
            } else if (api?.writeClipboard) {
              api.writeClipboard(refText.trim());
            }
            showQuickLookToast(modal, `✓ Đã chèn @${result.fileName}${targetLine ? `:${targetLine}` : ''} vào Prompt!`);
            const textSpan = insertPromptBtn.querySelector('span');
            if (textSpan) {
              const oldText = textSpan.textContent;
              textSpan.textContent = '✓ Đã chèn';
              insertPromptBtn.classList.add('inserted');
              setTimeout(() => {
                textSpan.textContent = oldText;
                insertPromptBtn.classList.remove('inserted');
              }, 1800);
            }
          } catch (err) {
            console.error('[QuickLook] Insert prompt failed:', err);
          }
        };
      }

      if (vsCodeBtn) {
        vsCodeBtn.onclick = (e) => {
          e.stopPropagation();
          const targetWithLine = targetLine ? `${result.filePath}:${targetLine}` : result.filePath;
          api?.openInVSCode?.(targetWithLine);
        };
      }

      const lines = result.content.split('\n');
      const lineCount = lines.length;

      const fileExt = (result.fileName || rawPath || '').split('.').pop().toLowerCase();
      // Gutter + syntax-highlighted rows. For a large file this costs far more than the rendered view,
      // so a Markdown file that opens rendered builds it only when the user switches to the source.
      const buildSource = () => {
        const gutterHtml = lines.map((_, idx) => {
          const lineNum = idx + 1;
          const isTarget = targetLine && targetLine === lineNum;
          return `<div class="file-quick-look-line-num${isTarget ? ' highlight-line' : ''}" data-line="${lineNum}" title="Click để copy ${escapeQuickLookHtml(result.fileName)}:${lineNum}">${lineNum}</div>`;
        }).join('');
        if (gutterEl) {
          gutterEl.innerHTML = gutterHtml;
          gutterEl.onclick = (e) => {
            const lineNumEl = e.target.closest('.file-quick-look-line-num');
            if (!lineNumEl) return;
            const lineNum = lineNumEl.getAttribute('data-line');
            if (!lineNum) return;
            const fullRef = `${result.filePath}:${lineNum}`;
            try {
              if (navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(fullRef);
              } else if (api?.writeClipboard) {
                api.writeClipboard(fullRef);
              }
              showQuickLookToast(modal, `✓ Đã copy ${result.fileName}:${lineNum}`);
            } catch {}
          };
        }
        // Syntax highlight lines (fast regex tokenizer)
        const codeHtml = lines.map((line, idx) => {
          const lineNum = idx + 1;
          const isTarget = targetLine && targetLine === lineNum;
          const highlighted = highlightSyntax(line, fileExt);
          return `<div class="file-quick-look-code-row${isTarget ? ' highlight-line' : ''}" data-line="${lineNum}">${highlighted || ' '}</div>`;
        }).join('');
        if (codeEl) codeEl.innerHTML = codeHtml;
      };
      const isMarkdownFile = /\.(md|markdown)$/i.test(result.fileName || '');
      modal._quickLookBuildSource = null;
      if (isMarkdownFile && !targetLine && typeof renderMarkdown === 'function' && readQuickLookMarkdownMode() === 'rendered') {
        if (gutterEl) gutterEl.innerHTML = '';
        if (codeEl) codeEl.innerHTML = '';
        modal._quickLookBuildSource = buildSource;
      } else {
        buildSource();
      }

      if (result.isTruncated && footerInfoEl) {
        footerInfoEl.className = 'file-quick-look-footer-warn';
        footerInfoEl.innerHTML = '⚠️ File lớn, chỉ hiển thị 512 KB đầu tiên. Bấm nút <b>VS Code</b> để xem đầy đủ.';
      }

      if (targetLine && targetLine > 0 && targetLine <= lineCount) {
        setTimeout(() => {
          const targetRow = codeEl?.querySelector(`.file-quick-look-code-row[data-line="${targetLine}"]`);
          if (targetRow) {
            targetRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }, 80);
      }

      if (/\.(md|markdown)$/i.test(result.fileName || '')) {
        renderQuickLookMarkdown(modal, result, targetLine, sessionId);
      }
    } else {
      if (iconEl) iconEl.textContent = '⚠️';
      if (nameEl) nameEl.textContent = result.fileName || 'Không mở được file';
      if (pathBadgeEl) {
        pathBadgeEl.textContent = result.filePath || rawPath;
        pathBadgeEl.title = result.filePath || rawPath;
        pathBadgeEl.setAttribute('data-full-path', result.filePath || rawPath);
      }
      if (metaEl) metaEl.textContent = 'Lỗi';
      if (codeEl) {
        codeEl.innerHTML = `
          <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:48px 24px;text-align:center;gap:12px;">
            <div style="font-size:32px;">📁</div>
            <div style="font-weight:600;font-size:14px;color:#f87171;">${escapeQuickLookHtml(result.message || 'Không thể đọc nội dung file.')}</div>
            <div style="font-size:11px;color:#64748b;max-width:440px;">${escapeQuickLookHtml(result.filePath || rawPath)}</div>
            <button type="button" class="file-quick-look-btn file-quick-look-btn-vscode" id="btnQuickLookErrorVSCode" style="margin-top:8px;">
              <span>Mở bằng VS Code</span>
            </button>
          </div>
        `;
        const errVsCodeBtn = codeEl.querySelector('#btnQuickLookErrorVSCode');
        if (errVsCodeBtn) {
          errVsCodeBtn.onclick = (e) => {
            e.stopPropagation();
            api?.openInVSCode?.(result.filePath || rawPath);
          };
        }
      }
      if (gutterEl) gutterEl.innerHTML = '';
      if (vsCodeBtn) {
        vsCodeBtn.onclick = (e) => {
          e.stopPropagation();
          api?.openInVSCode?.(result.filePath || rawPath);
        };
      }
    }
  } catch (err) {
    if (nameEl) nameEl.textContent = 'Lỗi ngoại lệ';
    if (codeEl) codeEl.innerHTML = `<div style="padding:16px;color:#ef4444;">${escapeQuickLookHtml(String(err))}</div>`;
  }
}
function attachFileLinksProvider(term, currentSessionId) {
  try {
    if (typeof term?.registerLinkProvider !== 'function') return null;
    if (typeof findTerminalFileLinkRanges !== 'function') return null;

    return term.registerLinkProvider({
      provideLinks(y, callback) {
        // Cell coordinates, read across wrapped rows: string offsets drift after a wide glyph.
        const links = findTerminalFileLinkRanges(term.buffer.active, y).map((found) => ({
          range: { start: found.start, end: found.end },
          text: found.text,
          async activate(_event, clickedText) {
            const sid = typeof currentSessionId === 'function' ? currentSessionId() : currentSessionId;
            let opened = null;
            try {
              opened = await api?.openTerminalDocument?.(clickedText, sid);
            } catch {}
            if (!opened?.ok) openFileQuickLook(clickedText, sid);
          },
        }));
        callback(links.length > 0 ? links : undefined);
      },
    });
  } catch (e) {
    console.warn('[Terminal] FileLinks provider error:', e);
    return null;
  }
}

function notifyDeltaFlushComplete(item) {
  if (!item || typeof item.onDeltaFlushDone !== 'function') return;
  if (item.writeTarget && (item.writeTarget.isWriting || item.writeTarget.writeQueue.length > 0)) {
    return;
  }
  const done = item.onDeltaFlushDone;
  item.onDeltaFlushDone = null;
  try { done(); } catch {}
}

function writeToTerminalPane(item, chunk) {
  if (!item || !chunk) return;
  const target = getWriteTargetFor(item);
  if (target) {
    try {
      __terminalBench?.record('T2', { sessionId: item.id });
      window.globalTerminalWriteDispatcher.queueWrite(target, chunk);
      return;
    } catch {}
  }
  try {
    item.term.write(chunk, () => {
      benchRecordPaint(item.id);
      if (!item.isUserScrolledUp && item.paneEl && item.paneEl.classList.contains('active') && viewportAtBottom(item.term)) {
        item.term.scrollToBottom();
      }
      if (item.pendingWriteAckSeq > 0) {
        scheduleCoalescedAck(item.id, item.sessionGeneration || 0, item.pendingWriteAckSeq);
        item.lastAckedSeq = item.pendingWriteAckSeq;
      }
      notifyDeltaFlushComplete(item);
    });
  } catch {
    try {
      item.term.write(chunk);
      if (item.pendingWriteAckSeq > 0) {
        scheduleCoalescedAck(item.id, item.sessionGeneration || 0, item.pendingWriteAckSeq);
        item.lastAckedSeq = item.pendingWriteAckSeq;
      }
    } catch {}
    notifyDeltaFlushComplete(item);
  }
}

function handleWriteQueueOverflow(viewState) {
  if (!viewState || viewState.released || viewState.syncState === 'DEGRADED' || viewState.activeHydratingEpoch !== null) {
    return;
  }
  viewState.liveQueue = [];
  degradePane(viewState, viewState.id || activeId);
}

function getWriteTargetFor(item) {
  if (item.writeTarget) return item.writeTarget;
  const dispatcher = window.globalTerminalWriteDispatcher;
  if (!dispatcher) return null;
  item.writeTarget = dispatcher.createTarget(item.term, () => {
    benchRecordPaint(item.id);
    if (!item.isUserScrolledUp && item.paneEl && item.paneEl.classList.contains('active') && viewportAtBottom(item.term)) {
      item.term.scrollToBottom();
    }
    if (item.pendingWriteAckSeq > 0) {
      scheduleCoalescedAck(item.id, item.sessionGeneration || 0, item.pendingWriteAckSeq);
      item.lastAckedSeq = item.pendingWriteAckSeq;
    }
    notifyDeltaFlushComplete(item);
  }, () => handleWriteQueueOverflow(item));
  dispatcher.setCoalesce?.(item.writeTarget, item.writeCoalesceMs || 0);
  return item.writeTarget;
}

function writeToSplitPane(pane, chunk) {
  if (!pane || pane.released || !pane.term || !chunk) return;
  const afterPaint = () => {
    benchRecordPaint(pane.id);
    if (!pane.isUserScrolledUp && viewportAtBottom(pane.term)) {
      pane.term.scrollToBottom();
    }
    if (pane.pendingWriteAckSeq > 0) {
      scheduleCoalescedAck(pane.id, pane.sessionGeneration || 0, pane.pendingWriteAckSeq);
      pane.lastAckedSeq = pane.pendingWriteAckSeq;
    }
  };
  const dispatcher = window.globalTerminalWriteDispatcher;
  if (dispatcher) {
    if (!pane.writeTarget || pane.writeTarget.term !== pane.term) {
      pane.writeTarget = dispatcher.createTarget(pane.term, afterPaint, () => handleWriteQueueOverflow(pane));
      dispatcher.setCoalesce?.(pane.writeTarget, pane.writeCoalesceMs || 0);
    }
    try {
      __terminalBench?.record('T2', { sessionId: pane.id });
      dispatcher.queueWrite(pane.writeTarget, chunk);
      return;
    } catch {}
  }
  try {
    pane.term.write(chunk, afterPaint);
  } catch {
    try {
      pane.term.write(chunk);
      if (pane.pendingWriteAckSeq > 0) {
        scheduleCoalescedAck(pane.id, pane.sessionGeneration || 0, pane.pendingWriteAckSeq);
        pane.lastAckedSeq = pane.pendingWriteAckSeq;
      }
    } catch {}
  }
}

/**
 * True while the viewport is parked on the live edge. A TUI that redraws in the
 * alternate buffer leaves `baseY` at 0, where a zero viewport is the bottom.
 */
function viewportAtBottom(term) {
  const activeBuf = term?.buffer?.active;
  if (!activeBuf) return true;
  return activeBuf.viewportY >= activeBuf.baseY;
}

/**
 * Whether the pane already holds rendered transcript content worth protecting:
 * scrollback beyond the viewport, or any non-blank row. A fresh pane (empty
 * buffer) answers false so a preview tail may still hydrate it.
 */
function paneHasRenderedContent(term) {
  const activeBuf = term?.buffer?.active;
  if (!activeBuf || typeof activeBuf.length !== 'number') return false;
  if (activeBuf.length > (term.rows || 0)) return true;
  if (typeof activeBuf.getLine !== 'function') return true;
  for (let i = 0; i < activeBuf.length; i++) {
    const line = activeBuf.getLine(i);
    if (line && line.translateToString && line.translateToString(true).trim()) return true;
  }
  return false;
}

/**
 * Record where the user is reading from, so a later refit can restore the position
 * instead of dragging them to the live edge. "Scrolled up" means only "not at the
 * bottom": the auto-scroll pin is released there and re-armed on return, which is
 * what keeps a TUI redraw from yanking a reader back to the newest frame.
 */
function recordViewportReadPosition(item, term) {
  if (item.released) return;
  const activeBuf = term?.buffer?.active;
  if (!activeBuf) return;
  // Hydration resets the buffer and replays the snapshot, so every scroll event inside that
  // window reports the live edge; classifying one would clear the recorded line before the
  // hydrate restore can put it back.
  if (item.activeHydratingEpoch != null) return;
  // An empty buffer cannot say where the reader is: hydration resets it to 0/0 for a frame,
  // and reading that as "at the live edge" would discard the recorded line mid-restore.
  if (activeBuf.baseY === 0 && activeBuf.length === 0) return;
  if (activeBuf.viewportY >= activeBuf.baseY) {
    item.isUserScrolledUp = false;
    item.savedViewportY = null;
  } else {
    item.isUserScrolledUp = true;
    item.savedViewportY = activeBuf.viewportY;
  }
}

// Restoring the recorded line is the whole point of keeping it: a refit or a rehydration that
// leaves the viewport on the live edge makes the next check read the pane as bottom-anchored and
// discard the reader's place for good.
function restoreSavedViewport(item) {
  if (item.released) return;
  const activeBuf = item.term?.buffer?.active;
  if (!activeBuf || typeof item.savedViewportY !== 'number') return;
  item.term.scrollToLine(Math.max(0, Math.min(item.savedViewportY, activeBuf.baseY)));
}

function getOrCreateTerminalPane(sessionId, snapshot, snapshotSeq = 0, isAuthoritative = false) {
  let item = rawTerminalPool.get(sessionId);
  if (item) {
    return item;
  }

  const s = Array.isArray(sessions) ? sessions.find((x) => x.id === sessionId) : null;
  if (!snapshot && s && typeof s.buffer === 'string') {
    snapshot = s.buffer;
    snapshotSeq = s.snapshotThroughSeq || 0;
  }

  const paneEl = document.createElement('div');
  paneEl.className = 'terminal-session-pane';
  paneEl.setAttribute('data-session-id', sessionId);
  const isActive = sessionId === activeId;
  if (isActive) {
    paneEl.classList.add('active');
  }

  const initialCols = (s && typeof s.cols === 'number' && s.cols >= MIN_TERMINAL_COLS) ? s.cols : 120;
  const initialRows = (s && typeof s.rows === 'number' && s.rows >= MIN_TERMINAL_ROWS) ? s.rows : 30;

  const sTerm = new Terminal(createTerminalOptions({
    cols: initialCols,
    rows: initialRows,
  }));
  const sFit = new FitAddon.FitAddon();
  sTerm.loadAddon(sFit);
  sTerm.open(paneEl);
  // The WebGL renderer is attached once the pool item exists (setPaneWebgl below).
  const webLinksAddon = attachTerminalLinkHandlers(sTerm, () => sessionId);
  const fileLinksProvider = attachFileLinksProvider(sTerm, () => sessionId);
  setupTerminalClipboard(sTerm);

  mainPane.appendChild(paneEl);
  if (globalResizeObserver) {
    try { globalResizeObserver.observe(paneEl); } catch {}
  }
  // Propose and apply initial sizing if DOM container has valid layout
  try {
    const propose = sFit.proposeDimensions();
    if (propose && propose.cols >= MIN_TERMINAL_COLS && propose.rows >= MIN_TERMINAL_ROWS && paneEl.clientWidth > 100) {
      sTerm.resize(propose.cols, propose.rows);
      api?.resizeTerminalTo(sessionId, propose.cols, propose.rows);
    }
  } catch {}

  // No pre-hydrate write here: atomicHydratePane below resets the terminal and
  // writes the authoritative snapshot, so an early tail write is pure cost.

  sTerm.onData((data) => {
    sendTerminalInputFor(sessionId, data);
  });
  item = {
    id: sessionId,
    term: sTerm,
    fit: sFit,
    paneEl,
    webglAddon: null,
    webLinksAddon,
    fileLinksProvider,
    lastRenderedSeq: 0,
    sessionGeneration: (s && typeof s.sessionGeneration === 'number') ? s.sessionGeneration : 0,
    hydrationEpoch: 0,
    activeHydratingEpoch: null,
    liveQueue: [],
    syncState: 'READY',
    isFetchingDelta: false,
    pendingWriteAckSeq: 0,
    lastAckedSeq: 0,
    gapCount: 0,
    resyncCount: 0,
    degradedCount: 0,
    hasAuthoritativeState: isAuthoritative,
    writeTarget: null,
    savedViewportY: null,
    isUserScrolledUp: false,
    isProgrammaticScroll: false,
    needsRehydrate: false,
    pendingQueue: createPanePendingQueue(),
    onDeltaFlushDone: null,
  };
  paneEl.addEventListener('focusin', () => {
    focusMainPane();
  });
  // Click on pane focuses the terminal
  paneEl.addEventListener('click', () => {
    focusMainPane();
  });

  paneEl.addEventListener('wheel', () => {
    if (!item || !item.paneEl || !item.paneEl.classList.contains('active')) return;
    recordViewportReadPosition(item, sTerm);
  }, { passive: true });

  sTerm.onScroll(() => {
    if (item && item.isProgrammaticScroll) return;
    if (!item || !item.paneEl || !item.paneEl.classList.contains('active')) {
      return;
    }
    recordViewportReadPosition(item, sTerm);
  });

  rawTerminalPool.set(sessionId, item);
  if (isActive) setPaneWebgl(item, true);
  // Sync only after the hydrate settles: run concurrently, the sync request carries the
  // pre-hydrate cursor (lastRenderedSeq 0), is answered DELTA_EXPIRED on a long session and
  // would burn the auto-resync budget on every freshly created pane.
  void atomicHydratePane(item, sessionId, snapshot, snapshotSeq).then(() => syncPaneWithBackend(item, sessionId));
  return item;
}

function syncTerminalPool(allSessions, currentActiveId, snapshot, snapshotThroughSeq = 0) {
  const sessionList = Array.isArray(allSessions) ? allSessions : [];
  const activeSessionIds = new Set(sessionList.map((s) => s.id));
  // A sleeping session stays in `sessions` (it is not closed) but must not own a
  // live xterm: its PTY is gone, so a pooled pane would be pure cost — and every
  // later touch would rebuild it, defeating the whole feature. A split session never
  // owns a pooled pane either: the lower pane is its only surface, and a hidden pool
  // pane would fit to the main pane and resize the split PTY to that height.
  const sleepingSessionIds = new Set(sessionList.filter((s) => s.state === 'sleeping').map((s) => s.id));
  const splitSessionIds = new Set(sessionList.filter((s) => s.splitOf).map((s) => s.id));
  for (const [id, item] of terminalPool.entries()) {
    if (!activeSessionIds.has(id) || sleepingSessionIds.has(id) || splitSessionIds.has(id)) {
      releaseTerminalPane(id, item);
    }
  }
  const activeSession = sessionList.find((s) => s.id === currentActiveId);

  for (const s of sessionList) {
    if (sleepingSessionIds.has(s.id) || splitSessionIds.has(s.id)) {
      // Sleeping and split sessions are released above and never rebuilt here.
      continue;
    }
    const sessionSnapshot = s.id === currentActiveId
      ? (typeof snapshot === 'string' ? snapshot : (typeof s.buffer === 'string' ? s.buffer : ''))
      : (typeof s.buffer === 'string' ? s.buffer : '');
    const seq = s.id === currentActiveId ? (snapshotThroughSeq || s.snapshotThroughSeq || 0) : (s.snapshotThroughSeq || 0);
    // A session with no transcript has nothing to parse, so materializing it cannot
    // cost startup time; only content-bearing background panes are deferred.
    const exists = rawTerminalPool.has(s.id);
    const isEager = s.id === currentActiveId || !sessionSnapshot;
    if (!exists && !isEager) {
      // Lazy background session: defer pane creation and transcript parsing until first activation
      continue;
    }

    const item = rawTerminalPool.get(s.id);
    if (!item) {
      getOrCreateTerminalPane(s.id, sessionSnapshot, seq, true);
    } else if (!item.hasAuthoritativeState) {
      item.hasAuthoritativeState = true;
      atomicHydratePane(item, s.id, sessionSnapshot, seq);
    }
  }
  for (const [id, item] of terminalPool.entries()) {
    const isNowActive = id === currentActiveId;
    const wasActive = item.paneEl.classList.contains('active');

    if (wasActive && !isNowActive) {
      recordViewportReadPosition(item, item.term);
      item.paneEl.classList.remove('active');
      item.hiddenSinceMs = Date.now();
      setPaneWebgl(item, false);
    } else if (isNowActive) {
      const justBecameActive = !wasActive;
      item.paneEl.classList.add('active');
      item.hiddenSinceMs = null;
      if (justBecameActive || !item.lastActivatedSeq) item.lastActivatedSeq = ++terminalPaneActivationSeq;
      setPaneWebgl(item, true);
      if (globalResizeObserver) {
        try { globalResizeObserver.observe(item.paneEl); } catch {}
      }
      item.isProgrammaticScroll = true;
      if (item.needsRehydrate) {
        // Hidden panes buffer contiguous output in pendingQueue; replay only the
        // missing delta without term.reset() unless overflow, gap, or truncation
        // requires falling back to atomicHydratePane.
        const switchStartMs = performance.now();
        item.needsRehydrate = false;
        const drained = item.pendingQueue ? item.pendingQueue.drain(item.lastRenderedSeq || 0) : null;
        const canApplyDelta = Boolean(
          drained &&
          drained.ok &&
          item.hasAuthoritativeState &&
          item.activeHydratingEpoch === null &&
          item.syncState === 'READY'
        );
        if (canApplyDelta) {
          hideDegradedBanner(item);
          if (drained.throughSeq > (item.lastRenderedSeq || 0)) {
            item.lastRenderedSeq = drained.throughSeq;
            item.pendingWriteAckSeq = drained.throughSeq;
          }
          if (drained.data.length > 0) {
            item.onDeltaFlushDone = () => {
              if (!item.released) {
                logTerminalSwitchTiming(id, 'delta', switchStartMs, `chars=${drained.data.length}`);
              }
            };
            writeToTerminalPane(item, drained.data);
          } else {
            if (drained.throughSeq > 0) {
              scheduleCoalescedAck(id, item.sessionGeneration || 0, drained.throughSeq);
              if (drained.throughSeq > (item.lastAckedSeq || 0)) {
                item.lastAckedSeq = drained.throughSeq;
              }
            }
            logTerminalSwitchTiming(id, 'delta', switchStartMs, 'chars=0');
          }
        } else {
          item.syncState = 'READY';
          hideDegradedBanner(item);
          const fallbackReason = drained ? drained.reason : 'no-queue';
          void atomicHydratePane(item, id).finally(() => {
            if (!item.released) {
              logTerminalSwitchTiming(id, 'full', switchStartMs, `reason=${fallbackReason}`);
            }
          });
        }
      }
      const doRefit = () => {
        try {
          if (item.released) return;
          const propose = item.fit.proposeDimensions();
          if (propose && propose.cols >= MIN_TERMINAL_COLS && propose.rows >= MIN_TERMINAL_ROWS && item.paneEl.clientWidth > 50) {
            if (item.term.cols !== propose.cols || item.term.rows !== propose.rows) {
              item.term.resize(propose.cols, propose.rows);
              api?.resizeTerminalTo(id, propose.cols, propose.rows);
            }
          }
          item.term.refresh(0, item.term.rows - 1);
          const activeBuf = item.term.buffer?.active;
          if (activeBuf) {
            // Hydration resets the buffer, so a buffer that cannot even reach the recorded line
            // (no scrollback yet) says nothing about where the reader is. Classifying it as "at
            // the live edge" cleared the recorded line during activation and left the pane
            // pinned to the newest frame; leave the memory alone and let the hydrate restore
            // (or the settle pass below) put the line back.
            const bufferInFlight = item.activeHydratingEpoch != null
              || (activeBuf.baseY === 0 && typeof item.savedViewportY === 'number');
            if (!bufferInFlight) {
              // A refit or a rehydration can land the pane on the live edge before the fit
              // settles, so a bottom reading here is not evidence the reader returned there:
              // the recorded line is theirs. Only the reader clears it, by scrolling back to
              // the bottom (recordViewportReadPosition runs on that scroll and on switch-away).
              if (typeof item.savedViewportY === 'number' && activeBuf.viewportY >= activeBuf.baseY) {
                restoreSavedViewport(item);
              }
              if (!viewportAtBottom(item.term)) {
                // The viewport is not at the bottom: the user is reading scrollback (or a
                // TUI redraw left them above the live edge), so a refit restores the line
                // they were reading instead of pinning them to the newest frame.
                restoreSavedViewport(item);
                item.isUserScrolledUp = true;
              } else {
                item.isUserScrolledUp = false;
                item.savedViewportY = null;
                item.term.scrollToBottom();
              }
            }
          }
        } catch {}
      };
      doRefit();
      scheduleFitTerminal(60);
      requestAnimationFrame(() => {
        doRefit();
      });
      // The activate-time fit fires again on its own schedule, and xterm re-anchors the
      // viewport while it reflows. That reflow is not the reader returning to the live edge,
      // so suppression has to outlive it, and the recorded line has to be put back once the
      // layout settles — otherwise the reflow's scroll event reads the pane as bottom-anchored
      // and discards the reader's place for good.
      setTimeout(() => {
        if (item.released) return;
        item.isProgrammaticScroll = false;
        if (!item.paneEl.classList.contains('active')) return;
        if (typeof item.savedViewportY !== 'number') return;
        const settledBuf = item.term?.buffer?.active;
        if (settledBuf && settledBuf.viewportY >= settledBuf.baseY) {
          restoreSavedViewport(item);
          item.isUserScrolledUp = true;
        }
      }, 120);
      if (justBecameActive) {
        // A push from main (an agent's restart, a mint, another window) may flip the active
        // session; only the user's own gesture may move keyboard focus with it.
        if (userActivationIntentIsFresh()) focusMainPane();
        else restoreUserFocus();
      }
    } else {
      item.paneEl.classList.remove('active');
      if (item.hiddenSinceMs == null) item.hiddenSinceMs = Date.now();
      setPaneWebgl(item, false);
    }
  }
  ensureTerminalParkSweep();
  syncTerminalCursorBlink();
  // Viewing a sleeping tab, or asking a live one for its transcript, is a read-only
  // replay: mount the plain-text view instead of an xterm, and drop it the moment the
  // session is awake or the request stops applying to the active tab.
  const previewSession = currentActiveId ? (activeSession || findSession(currentActiveId)) : null;
  const previewMode = resolveReadOnlyTranscriptMode(previewSession);
  const previewTarget = previewMode === 'lossy'
    ? (findSession(transcriptPreviewSessionId) || previewSession)
    : previewSession;
  // A transcript request belongs to the tab it was made on: leaving that tab drops it,
  // so returning to a live TUI never lands in a stale text view.
  if (transcriptPreviewSessionId && previewMode !== 'lossy') transcriptPreviewSessionId = '';
  if (previewTarget && previewMode) renderSleepPreview(previewTarget, previewMode);
  else teardownSleepPreview();
  updateEmptyStateDisplay(sessionList.length > 0);
}

function updateEmptyStateDisplay(hasSessions) {
  let emptyEl = document.getElementById('terminalEmptyState');
  if (hasSessions) {
    if (emptyEl) emptyEl.remove();
    return;
  }
  if (!emptyEl && mainPane) {
    emptyEl = document.createElement('div');
    emptyEl.id = 'terminalEmptyState';
    emptyEl.className = 'terminal-empty-state';
    emptyEl.innerHTML = `
      <div class="empty-state-card">
        <div class="empty-state-icon">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="4 17 10 11 4 5"/>
            <line x1="12" y1="19" x2="20" y2="19"/>
          </svg>
        </div>
        <h3 class="empty-state-title">Chưa có Terminal nào</h3>
        <p class="empty-state-desc">Tất cả phiên dòng lệnh đã đóng. Bạn có thể tạo phiên mới bất kỳ lúc nào.</p>
        <button id="btnEmptyCreateTerminal" class="empty-state-action-btn" type="button">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <line x1="8" y1="2" x2="8" y2="14"/>
            <line x1="2" y1="8" x2="14" y2="8"/>
          </svg>
          Tạo Terminal mới
        </button>
      </div>
    `;
    mainPane.appendChild(emptyEl);
    emptyEl.querySelector('#btnEmptyCreateTerminal')?.addEventListener('click', () => {
      void createTerminal();
    });
  }
}

const btnNewTerminal = document.getElementById('btnNewTerminal');
const splitButton = document.getElementById('btnSplitTerminal') || document.getElementById('btnSplitVertical');
const spaceSplitsButton = document.getElementById('btnSpaceSplits');
// What the active base's Space declares for it, asked of Main once per base: `{ baseId, splits }`
// when it declares splits, `{ baseId, reason }` when it cannot (no space.json, no splitOf entry,
// a refused read), null while unknown. A click always asks Main again, which re-reads space.json.
let spaceSplitsInfo = null;
let spaceSplitsQueriedFor = '';
let spaceSplitsRequestSeq = 0;

// Fix: ONLY ONE listener on btnNewTerminal (prevent duplicate terminals)
if (btnNewTerminal) {
  btnNewTerminal.onclick = (e) => {
    e.stopPropagation();
    void createTerminal();
  };
}

/**
 * A vector icon as an inline SVG string. Icons are deliberately NOT built with
 * `document.createElementNS`: the renderer test harness stubs `createElement` only, so
 * an unstubbed `createElementNS` would throw at load and take every renderer test with
 * it. `innerHTML` parses this into real SVG in Electron, and the markup inherits
 * `currentColor`, so an icon themes with whatever button owns it.
 */
function iconSvg(paths, sizePx) {
  const size = sizePx || 14;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
}

const ICON_PLUS = '<path d="M12 5v14"/><path d="M5 12h14"/>';
const ICON_LAYERS = '<path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="M3 14l9 5 9-5"/>';
const ICON_SEARCH = '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>';
const ICON_CLOSE = '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>';
const ICON_MOON = '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>';

// The strip's header row: the search field takes the free width, and the two create
// actions sit on its right, so the affordances read as one deliberate row instead of
// two stacked full-width blocks.
const tabToolbar = document.createElement('div');
tabToolbar.className = 'terminal-tab-toolbar';

const tabSearchInput = document.createElement('input');
tabSearchInput.type = 'search';
tabSearchInput.className = 'terminal-tab-search-input';
tabSearchInput.placeholder = 'Tìm tab…';
tabSearchInput.setAttribute('aria-label', 'Tìm terminal theo tên, thư mục hoặc nhóm');
tabSearchInput.spellcheck = false;
tabSearchInput.autocomplete = 'off';

const btnClearTabSearch = document.createElement('button');
btnClearTabSearch.type = 'button';
btnClearTabSearch.className = 'terminal-tab-search-clear';
btnClearTabSearch.innerHTML = iconSvg(ICON_CLOSE, 12);
btnClearTabSearch.title = 'Xoá tìm kiếm (Esc)';
btnClearTabSearch.setAttribute('aria-label', 'Xoá tìm kiếm');
btnClearTabSearch.onclick = (e) => {
  e.stopPropagation();
  setTabSearchQuery('');
  try { tabSearchInput.focus(); } catch {}
};

const tabSearchField = document.createElement('div');
tabSearchField.className = 'terminal-tab-search';
const tabSearchIcon = document.createElement('span');
tabSearchIcon.className = 'terminal-tab-search-icon';
tabSearchIcon.innerHTML = iconSvg(ICON_SEARCH, 13);
tabSearchField.append(tabSearchIcon, tabSearchInput, btnClearTabSearch);

// The create actions form one split button. `+` (btnNewTerminal) makes a terminal in this
// window's own workspace; the chevron opens a menu of the actions that need a choice first,
// each spelled out in words - the old second icon-only `+` read as a duplicate of the first.
const newSplit = document.createElement('div');
newSplit.className = 'terminal-tab-new-split';

const btnNewMenu = document.createElement('button');
btnNewMenu.type = 'button';
btnNewMenu.id = 'btnNewMenu';
btnNewMenu.className = 'terminal-tab-new-menu-toggle';
btnNewMenu.innerHTML = iconSvg('<path d="m6 9 6 6 6-6"/>', 12);
btnNewMenu.title = 'Thêm: terminal trong thư mục, mở dự án';
btnNewMenu.setAttribute('aria-label', 'Thêm: terminal trong thư mục, mở dự án');
btnNewMenu.setAttribute('aria-haspopup', 'menu');
btnNewMenu.setAttribute('aria-expanded', 'false');
btnNewMenu.style.display = 'none';

const newMenu = document.createElement('div');
newMenu.id = 'newMenu';
newMenu.className = 'terminal-new-menu';
newMenu.setAttribute('role', 'menu');
newMenu.style.display = 'none';

function makeNewMenuItem(id, iconPaths, label) {
  const item = document.createElement('button');
  item.type = 'button';
  item.id = id;
  item.className = 'terminal-new-menu-item';
  item.setAttribute('role', 'menuitem');
  // Hidden until Main describes the shell: `refreshManagerHubButtons` / `renderShellScopeChip`
  // own each item's visibility.
  item.style.display = 'none';
  const icon = document.createElement('span');
  icon.className = 'terminal-new-menu-icon';
  icon.innerHTML = iconSvg(iconPaths, 15);
  const text = document.createElement('span');
  text.textContent = label;
  item.append(icon, text);
  return item;
}

const btnNewInFolder = makeNewMenuItem(
  'btnNewInFolder',
  '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10.5v5M9.5 13h5"/>',
  'Terminal trong thư mục…',
);
btnNewInFolder.onclick = (e) => {
  e.stopPropagation();
  setNewMenuOpen(false);
  void createTerminalInFolder('');
};

const btnOpenProject = makeNewMenuItem('btnOpenProject', ICON_LAYERS, 'Mở dự án…');
btnOpenProject.onclick = (e) => {
  e.stopPropagation();
  setNewMenuOpen(false);
  void openProjectFromScope();
};

function visibleNewMenuItems() {
  return [btnNewInFolder, btnOpenProject].filter((item) => item.style.display !== 'none');
}

function setNewMenuOpen(open) {
  const show = open && visibleNewMenuItems().length > 0;
  newMenu.style.display = show ? 'flex' : 'none';
  btnNewMenu.setAttribute('aria-expanded', show ? 'true' : 'false');
}

/** The chevron only exists while the menu has something to offer. */
function syncNewMenuToggle() {
  const any = visibleNewMenuItems().length > 0;
  btnNewMenu.style.display = any ? '' : 'none';
  if (!any) setNewMenuOpen(false);
}

function focusNewMenuItem(step) {
  const items = visibleNewMenuItems();
  if (items.length === 0) return;
  let index = items.findIndex((item) => document.activeElement === item);
  index = index < 0 ? (step > 0 ? 0 : items.length - 1) : (index + step + items.length) % items.length;
  try { items[index].focus(); } catch {}
}

btnNewMenu.onclick = (e) => {
  e.stopPropagation();
  setNewMenuOpen(newMenu.style.display === 'none');
};
btnNewMenu.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    setNewMenuOpen(true);
    focusNewMenuItem(1);
  }
});
newMenu.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); focusNewMenuItem(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); focusNewMenuItem(-1); }
});
document.addEventListener('click', () => setNewMenuOpen(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && newMenu.style.display !== 'none') {
    setNewMenuOpen(false);
    try { btnNewMenu.focus(); } catch {}
  }
});

// `#btnNewTerminal` is declared in standalone.html as the strip's first child; it moves
// into this row so the search field can take the remaining width.
newSplit.append(btnNewTerminal, btnNewMenu);
newMenu.append(btnNewInFolder, btnOpenProject);
tabToolbar.append(tabSearchField, newSplit, newMenu);
newMenuBuilt = true;
// The shell may already have been described before the menu existed; repaint so the items
// take their visibility from it instead of staying hidden until the next state push.
renderShellScopeChip();
refreshManagerHubButtons();
if (tabsEl) tabsEl.insertBefore(tabToolbar, tabsEl.firstChild);

tabSearchInput.addEventListener('input', () => {
  tabSearchQuery = tabSearchInput.value;
  renderTabs();
  updateTabSearchUi();
});
tabSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
<<<<<<< HEAD
    e.stopPropagation();
    if (tabSearchQuery) {
      setTabSearchQuery('');
    } else if (projectSelectOpen) {
      closeProjectSelect({ restoreFocus: true });
    } else {
      tabSearchInput.blur();
    }
  } else if (e.key === 'ArrowDown' && projectSelectOpen && tabsEl) {
    const firstItem = tabsEl.querySelector('.terminal-tab-category-header, .project-workspace-row');
    if (firstItem && typeof firstItem.focus === 'function') {
      e.preventDefault();
      firstItem.focus();
    }
  } else if (e.key === 'Enter' && tabSearchActive && tabsEl) {
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    setTabSearchQuery('');
    tabSearchInput.blur();
  } else if (e.key === 'Enter' && tabSearchActive && tabsEl) {
=======
    setTabSearchQuery('');
    tabSearchInput.blur();
  } else if (e.key === 'Enter' && tabSearchActive) {
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    e.preventDefault();
    // A search is also a switcher: Enter opens the first tab that survived the filter.
    const first = tabsEl.querySelector('.terminal-tab-wrap');
    const sid = first ? first.getAttribute('data-session-id') : '';
    if (sid) {
      api?.switchTerminal(sid);
      tabSearchInput.blur();
    }
  }
});

<<<<<<< HEAD
if (tabsEl) {
  tabsEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (projectHeaderMenuEl && projectHeaderMenuEl.style.display !== 'none') {
        e.preventDefault();
        e.stopPropagation();
        hideProjectHeaderMenu();
        return;
      }
      if (projectSelectOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeProjectSelect({ restoreFocus: true });
      }
      return;
    }
    if (e.altKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    if (e.target === tabSearchInput) return;
    const items = Array.from(tabsEl.querySelectorAll('.terminal-tab-category-header, .project-workspace-row'));
    const idx = items.indexOf(e.target);
    if (idx === -1) return;
    e.preventDefault();
    if (e.key === 'ArrowDown') {
      const next = items[idx + 1];
      if (next && typeof next.focus === 'function') next.focus();
    } else if (idx === 0) {
      try { tabSearchInput.focus(); } catch {}
    } else {
      const prev = items[idx - 1];
      if (prev && typeof prev.focus === 'function') prev.focus();
    }
  });
}

function positionProjectSelectPopover() {
  if (!projectSelectPopover || !projectSelectTrigger || typeof projectSelectTrigger.getBoundingClientRect !== 'function') return;
  const rect = projectSelectTrigger.getBoundingClientRect();
  if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.bottom) || rect.width <= 0) return;
  const winW = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const popoverW = Math.min(348, Math.max(220, winW - 16));
  const left = Math.max(8, Math.min(Math.round(rect.left), winW - popoverW - 8));
  const top = Math.max(40, Math.round(rect.bottom + 5));
  projectSelectPopover.style.left = `${left}px`;
  projectSelectPopover.style.top = `${top}px`;
}

function openProjectSelect(options) {
  if (projectSelectOpen) return;
  projectSelectOpen = true;
  if (projectSelectPopover) {
    projectSelectPopover.classList.add('is-open');
    positionProjectSelectPopover();
  }
  if (projectSelectBackdrop) projectSelectBackdrop.hidden = false;
  if (projectSelectTrigger) projectSelectTrigger.setAttribute('aria-expanded', 'true');
  syncWebOverlay();
  if (!options || options.focusSearch !== false) {
    try { tabSearchInput?.focus?.(); } catch {}
  }
}

function closeProjectSelect(options) {
  const clearSearch = Boolean(options && options.clearSearch);
  const restoreFocus = Boolean(options && options.restoreFocus);
  const wasOpen = projectSelectOpen;
  projectSelectOpen = false;
  if (projectSelectPopover) projectSelectPopover.classList.remove('is-open');
  if (projectSelectBackdrop) projectSelectBackdrop.hidden = true;
  if (projectSelectTrigger) projectSelectTrigger.setAttribute('aria-expanded', 'false');
  hideProjectHeaderMenu();
  if (clearSearch && tabSearchQuery) setTabSearchQuery('');
  if (wasOpen) syncWebOverlay();
  if (restoreFocus) {
    try { projectSelectTrigger?.focus?.(); } catch {}
  }
}

function toggleProjectSelect() {
  if (projectSelectOpen) closeProjectSelect({ restoreFocus: true });
  else openProjectSelect({ focusSearch: true });
}

projectSelectTrigger?.addEventListener('click', (e) => {
  e.stopPropagation();
  hideProjectHeaderMenu();
  toggleProjectSelect();
});

projectSelectTrigger?.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    if (!projectSelectOpen) openProjectSelect({ focusSearch: true });
    else if (e.key === 'ArrowDown' && tabsEl) {
      const firstItem = tabsEl.querySelector('.terminal-tab-category-header, .project-workspace-row');
      if (firstItem && typeof firstItem.focus === 'function') firstItem.focus();
      else try { tabSearchInput.focus(); } catch {}
    } else {
      closeProjectSelect({ restoreFocus: true });
    }
  } else if (e.key === 'Escape' && projectSelectOpen) {
    e.preventDefault();
    closeProjectSelect({ restoreFocus: true });
  }
});

projectSelectTrigger?.addEventListener('contextmenu', (e) => {
  const pid = projectSelectTrigger.getAttribute('data-project-id') || '';
  if (!pid) return;
  showProjectHeaderMenu(e, projectSelectTrigger, pid);
});

projectTriggerColorInput?.addEventListener('change', () => {
  colorPickerPending = false;
  const pid = projectTriggerColorInput.getAttribute('data-project-id') || '';
  if (pid) void writeProjectAppearance(pid, { color: projectTriggerColorInput.value });
});

projectSelectBackdrop?.addEventListener('click', (e) => {
  e.stopPropagation();
  hideProjectHeaderMenu();
  closeProjectSelect({ restoreFocus: true });
});

document.addEventListener('click', (e) => {
  if (!projectSelectOpen || colorPickerPending) return;
  const t = e && e.target;
  if (t && projectSelectPopover && typeof projectSelectPopover.contains === 'function' && projectSelectPopover.contains(t)) return;
  if (t && projectSelectTrigger && typeof projectSelectTrigger.contains === 'function' && projectSelectTrigger.contains(t)) return;
  if (t && projectHeaderMenuEl && typeof projectHeaderMenuEl.contains === 'function' && projectHeaderMenuEl.contains(t)) return;
  if (t && projectOpenOverlay && typeof projectOpenOverlay.contains === 'function' && projectOpenOverlay.contains(t)) return;
  closeProjectSelect();
});

// ---------------------------------------------------------------------------
// Project header, parent header, context menu & Web Hub strip
// ---------------------------------------------------------------------------
function bridgeErrorText(err) {
  const raw = err instanceof Error ? err.message : String(err || '');
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim() || 'không rõ nguyên nhân';
}

function webTabCountOf(projectId) {
  const entry = projectId ? webStateByProject[projectId] : null;
  return entry && typeof entry.tabCount === 'number' && entry.tabCount > 0 ? entry.tabCount : 0;
}

function openWebTabForProject(projectId) {
  if (!projectId) return;
  if (api && typeof api.projectWeb === 'function') {
    selectWebForProject(projectId, { clearSearch: true });
    if (projectSelectOpen) closeProjectSelect({ clearSearch: true });
    return;
  }
  if (api && typeof api.openProject === 'function') {
    void openProjectWindow(projectId);
    if (projectSelectOpen) closeProjectSelect({ clearSearch: true });
  }
}

function openWebTabForWorkspace(parentProjectId, ws) {
  if (!ws || typeof ws !== 'object') {
    if (parentProjectId) openWebTabForProject(parentProjectId);
    return;
  }
  const targetProjectId = ws.projectId || parentProjectId;
  if (api && typeof api.projectWeb === 'function' && targetProjectId) {
    selectWebForWorkspace(parentProjectId, ws, { clearSearch: true });
    if (projectSelectOpen) closeProjectSelect({ clearSearch: true });
    return;
  }
  if (ws.rootPath && api && typeof api.openProjectFromFolder === 'function') {
    void Promise.resolve(api.openProjectFromFolder(ws.rootPath)).catch(() => {});
    if (projectSelectOpen) closeProjectSelect({ clearSearch: true });
    return;
  }
  if (targetProjectId && api && typeof api.openProject === 'function') {
    void openProjectWindow(targetProjectId);
    if (projectSelectOpen) closeProjectSelect({ clearSearch: true });
  }
}

function isWorkspaceSelected(ws) {
  if (!ws || !webSelectedWorkspace) return false;
  if (webSelectedWorkspace.key && ws.key) return webSelectedWorkspace.key === ws.key;
  if (webSelectedWorkspace.rootPath && ws.rootPath) {
    return normalizePathForCompare(webSelectedWorkspace.rootPath) === normalizePathForCompare(ws.rootPath);
  }
  return Boolean(webSelectedWorkspace.workspaceId && ws.workspaceId && webSelectedWorkspace.workspaceId === ws.workspaceId);
}

function createWorkspaceRowElement(parentProjectId, ws) {
  const row = document.createElement('div');
  row.className = 'project-workspace-row';
  row.setAttribute('role', 'button');
  row.tabIndex = 0;
  row.setAttribute('data-parent-project-id', parentProjectId);
  row.setAttribute('data-workspace-root', ws.rootPath || '');
  row.setAttribute('data-workspace-label', ws.label || '');
  if (ws.workspaceId) row.setAttribute('data-workspace-id', ws.workspaceId);
  if (ws.projectId) row.setAttribute('data-workspace-project-id', ws.projectId);
  if (ws.role) row.setAttribute('data-workspace-role', ws.role);

  const selected = isWorkspaceSelected(ws);
  row.classList.toggle('is-selected', selected);
  if (selected) row.setAttribute('aria-current', 'true');

  const liveDot = document.createElement('span');
  liveDot.className = 'project-workspace-live-dot';
  liveDot.setAttribute('data-role', 'workspace-live-dot');
  liveDot.classList.toggle('is-live', isWorkspaceLive(ws));

  const label = document.createElement('span');
  label.className = 'project-workspace-label';
  label.setAttribute('data-role', 'workspace-label');
  label.textContent = ws.label || '';

  const tabCount = workspaceWebTabCount(ws);
  const countBadge = document.createElement('span');
  countBadge.className = 'project-workspace-tab-count';
  countBadge.setAttribute('data-role', 'workspace-web-tab-count');
  if (tabCount > 0) {
    countBadge.textContent = String(tabCount);
  } else {
    countBadge.style.display = 'none';
  }

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'project-workspace-open-web';
  openBtn.setAttribute('data-role', 'open-workspace-web-tab');
  openBtn.textContent = '+ Web tab';
  openBtn.title = `Mở Web tab cho workspace ${ws.label || ''}`;
  openBtn.setAttribute('aria-label', `Mở Web tab cho workspace ${ws.label || ''}`);
  openBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openWebTabForWorkspace(parentProjectId, ws);
  });

  row.append(liveDot, label, countBadge, openBtn);
  row.title = ws.rootPath ? `${ws.label} — ${ws.rootPath}` : (ws.label || '');
  row.addEventListener('click', (e) => {
    e.stopPropagation();
    openWebTabForWorkspace(parentProjectId, ws);
  });
  row.addEventListener('keydown', (e) => {
    if (e.target !== row) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openWebTabForWorkspace(parentProjectId, ws);
  });
  return row;
}

function ensureWorkspaceList(group) {
  const workspaces = Array.isArray(group?.workspaces) ? group.workspaces : [];
  if (!group || !group.projectId || workspaces.length === 0) return null;
  let list = workspaceContainers.get(group.projectId);
  if (!list) {
    list = document.createElement('div');
    list.className = 'project-workspaces';
    list.setAttribute('role', 'group');
    list.setAttribute('data-parent-project-id', group.projectId);
    workspaceContainers.set(group.projectId, list);
  }
  if (group.parentKey) list.setAttribute('data-parent-key', group.parentKey);
  else list.removeAttribute('data-parent-key');
  list.setAttribute('aria-label', `Workspaces của ${group.displayLabel || group.label || group.projectId}`);
  while (list.firstChild) list.removeChild(list.firstChild);
  let rowCount = 0;
  for (const ws of workspaces) {
    // A row with no readable name is unusable noise: recover the basename from its path and
    // drop rows that still have nothing to show.
    const label = String(ws.label || '').trim() || pathBasename(ws.rootPath);
    if (!label) continue;
    list.appendChild(createWorkspaceRowElement(group.projectId, Object.assign({}, ws, { label })));
    rowCount += 1;
  }
  if (rowCount === 0) {
    workspaceContainers.delete(group.projectId);
    if (list.parentNode) list.parentNode.removeChild(list);
    return null;
  }
  return list;
}

function ensureCategoryHeader(group) {
  if (!group || group.kind !== 'project') return null;
  let header = categoryHeaders.get(group.key);
  if (!header) {
    header = document.createElement('div');
    header.className = 'terminal-tab-category-header';
    header.setAttribute('data-category', group.key);
    header.setAttribute('role', 'button');
    header.draggable = false;
    header.tabIndex = 0;

    const liveDot = document.createElement('span');
    liveDot.className = 'project-web-live-dot';
    liveDot.setAttribute('data-role', 'web-live-dot');

    const label = document.createElement('span');
    label.className = 'terminal-tab-category-label';

    const personalBadge = document.createElement('span');
    personalBadge.className = 'project-personal-lock-badge';
    personalBadge.setAttribute('data-role', 'personal-lock-badge');
    personalBadge.textContent = '🔒 Cá nhân';
    personalBadge.title = 'Dự án cá nhân của Owner — mọi Agent đều bị khoá fail-closed';
    personalBadge.hidden = true;

    const tabCountBadge = document.createElement('span');
    tabCountBadge.className = 'project-web-tab-count';
    tabCountBadge.setAttribute('data-role', 'web-tab-count');

    const newWebBtn = document.createElement('button');
    newWebBtn.type = 'button';
    newWebBtn.className = 'project-header-new-web-tab';
    newWebBtn.setAttribute('data-role', 'new-web-tab');
    newWebBtn.textContent = '+ Web tab';
    newWebBtn.title = 'Mở Web tab cho dự án này';
    newWebBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = header.getAttribute('data-project-id') || '';
      if (pid) openWebTabForProject(pid);
    });

    const projectColor = document.createElement('input');
    projectColor.type = 'color';
    projectColor.className = 'terminal-tab-project-color';
    projectColor.setAttribute('data-role', 'project-color');
    projectColor.tabIndex = -1;
    projectColor.title = 'Màu dự án';
    projectColor.setAttribute('aria-label', 'Màu dự án');
    projectColor.addEventListener('click', (e) => e.stopPropagation());
    projectColor.addEventListener('change', () => {
      colorPickerPending = false;
      const projectId = header.getAttribute('data-project-id') || '';
      if (projectId) void writeProjectAppearance(projectId, { color: projectColor.value });
    });

    header.append(liveDot, label, personalBadge, tabCountBadge, newWebBtn, projectColor);
    header.addEventListener('contextmenu', (e) => showProjectHeaderMenu(e, header));
    header.addEventListener('click', (e) => {
      e.stopPropagation();
      if (swallowHeaderClick) return;
      const pid = header.getAttribute('data-project-id') || '';
      if (pid) openWebTabForProject(pid);
    });
    header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || tabSearchActive) return;
      if (!header.classList.contains('is-project-draggable')) return;
      const t = e.target;
      if (t && t !== header && t.closest && t.closest('button, input')) return;
      pointerProjectDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        header,
        key: header.getAttribute('data-category') || '',
        active: false,
      };
    });
    header.addEventListener('keydown', (e) => {
      if (e.target !== header) return;
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && header.classList.contains('is-project-draggable')) {
        e.preventDefault();
        stepProjectGroup(header.getAttribute('data-category') || '', e.key === 'ArrowUp' ? -1 : 1);
        header.focus?.();
        return;
      }
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      const pid = header.getAttribute('data-project-id') || '';
      if (pid) openWebTabForProject(pid);
    });
    header.addEventListener('dragstart', (e) => e.preventDefault());

    categoryHeaders.set(group.key, header);
  }

  const label = header.querySelector('.terminal-tab-category-label');
  const shownLabel = typeof group.displayLabel === 'string' && group.displayLabel ? group.displayLabel : group.label;
  if (label && label.textContent !== shownLabel) label.textContent = shownLabel;
  if (label) {
    const labelColor = group.color || '';
    if (label.style.color !== labelColor) label.style.color = labelColor;
  }

  const groupProjectId = typeof group.projectId === 'string' ? group.projectId : '';
  const groupAppearance = groupProjectId ? (projectAppearance.get(groupProjectId) || {}) : {};
  if (groupProjectId) header.setAttribute('data-project-id', groupProjectId);
  else header.removeAttribute('data-project-id');

  const webTabCount = webTabCountOf(groupProjectId);
  const live = isProjectAwake(groupProjectId);
  const headerSelected = group.key === stripShownGroupKey
    && !(webSelectedWorkspace && webSelectedWorkspace.parentProjectId === groupProjectId);
  header.setAttribute('data-web-tab-count', String(webTabCount));
  header.setAttribute('data-group-kind', 'project');
  header.classList.toggle('is-project-group', true);
  header.classList.toggle('is-awake-promoted', group.promoted === true);
  header.classList.toggle('is-strip-selected', headerSelected);
  if (headerSelected) header.setAttribute('aria-current', 'true');
  else header.removeAttribute('aria-current');

  if (group.parentKey) header.setAttribute('data-parent-key', group.parentKey);
  else header.removeAttribute('data-parent-key');
  header.setAttribute('data-folder-path', typeof group.folderPath === 'string' ? group.folderPath : '');

  const groupStatus = groupProjectId ? (projectStatus.get(groupProjectId) || '') : '';
  const isPersonal = isPersonalOwnerProject(groupProjectId);
  if (groupStatus) header.setAttribute('data-project-status', groupStatus);
  else header.removeAttribute('data-project-status');
  header.classList.toggle('is-project-stale', groupStatus === 'STALE');
  header.classList.toggle('is-personal-owner', isPersonal);
  header.classList.toggle('is-project-draggable', Boolean(groupProjectId) && isSharedManagerShell());

  const personalBadge = header.querySelector('[data-role="personal-lock-badge"]');
  if (personalBadge) personalBadge.hidden = !isPersonal;

  const liveDot = header.querySelector('[data-role="web-live-dot"]');
  if (liveDot) liveDot.classList.toggle('is-live', live);

  const countBadge = header.querySelector('[data-role="web-tab-count"]');
  if (countBadge) {
    if (webTabCount > 0) {
      countBadge.textContent = String(webTabCount);
      countBadge.style.display = '';
    } else {
      countBadge.textContent = '';
      countBadge.style.display = 'none';
    }
  }

  const newWebBtn = header.querySelector('[data-role="new-web-tab"]');
  if (newWebBtn) {
    newWebBtn.style.display = webTabCount === 0 ? '' : 'none';
    newWebBtn.setAttribute('aria-label', `Mở Web tab mới cho ${shownLabel}`);
  }

  const projectColorInput = header.querySelector('[data-role="project-color"]');
  if (projectColorInput) {
    projectColorInput.style.display = groupProjectId ? '' : 'none';
    const shown = groupAppearance.color || '#64748b';
    if (projectColorInput.value !== shown) projectColorInput.value = shown;
  }

  const personalNote = isPersonal ? 'cá nhân (khoá Agent fail-closed)' : '';
  const staleNote = groupStatus === 'STALE' ? 'thư mục dự án không còn tồn tại' : '';
  const sleepNote = groupProjectId && isProjectLive(groupProjectId) && !live ? 'đang ngủ: mọi tab Web đã hibernate, nhấp để đánh thức' : '';
  const reorderHint = header.classList.contains('is-project-draggable')
    ? (group.promoted === true
      ? 'đang hoạt động: tạm đưa lên đầu · kéo để sắp xếp (Alt+↑/↓)'
      : 'kéo để sắp xếp (Alt+↑/↓)')
    : '';
  const titleHint = [personalNote, group.hint, staleNote, sleepNote, reorderHint].filter(Boolean).join(' · ');
  header.title = titleHint ? `${shownLabel} — ${titleHint}` : shownLabel;
  return header;
}

function ensureParentHeader(info) {
  let header = parentHeaders.get(info.key);
  if (!header) {
    header = document.createElement('div');
    header.className = 'terminal-tab-parent-header';
    header.setAttribute('data-parent-key', info.key);
    header.setAttribute('role', 'button');
    header.draggable = false;
    header.tabIndex = 0;
    const toggle = document.createElement('span');
    toggle.className = 'terminal-tab-parent-toggle';
    toggle.textContent = '▾';
    const label = document.createElement('span');
    label.className = 'terminal-tab-parent-label';
    const names = document.createElement('span');
    names.className = 'terminal-tab-parent-names';
    const count = document.createElement('span');
    count.className = 'terminal-tab-parent-count';
    header.append(toggle, label, names, count);
    header.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleCategoryCollapsed(header.getAttribute('data-parent-key') || '');
    });
    header.addEventListener('keydown', (e) => {
      if (e.target !== header || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      toggleCategoryCollapsed(header.getAttribute('data-parent-key') || '');
    });
    parentHeaders.set(info.key, header);
  }
  const setText = (selector, text) => {
    const el = header.querySelector(selector);
    if (el && el.textContent !== text) el.textContent = text;
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
// ---------------------------------------------------------------------------
// Project header, parent header, context menu & Web Hub strip
// ---------------------------------------------------------------------------
function bridgeErrorText(err) {
  const raw = err instanceof Error ? err.message : String(err || '');
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim() || 'không rõ nguyên nhân';
}

function webTabCountOf(projectId) {
  const entry = projectId ? webStateByProject[projectId] : null;
  return entry && typeof entry.tabCount === 'number' && entry.tabCount > 0 ? entry.tabCount : 0;
}

function openWebTabForProject(projectId) {
  if (!projectId) return;
  if (api && typeof api.projectWeb === 'function') {
    selectWebForProject(projectId);
    return;
  }
  if (api && typeof api.openProject === 'function') {
    void openProjectWindow(projectId);
  }
}

function openWebTabForWorkspace(parentProjectId, ws) {
  if (!ws || typeof ws !== 'object') {
    if (parentProjectId) openWebTabForProject(parentProjectId);
    return;
  }
  const targetProjectId = ws.projectId || parentProjectId;
  if (api && typeof api.projectWeb === 'function' && targetProjectId) {
    selectWebForWorkspace(parentProjectId, ws);
    return;
  }
  if (ws.rootPath && api && typeof api.openProjectFromFolder === 'function') {
    void Promise.resolve(api.openProjectFromFolder(ws.rootPath)).catch(() => {});
    return;
  }
  if (targetProjectId && api && typeof api.openProject === 'function') {
    void openProjectWindow(targetProjectId);
  }
}

function isWorkspaceSelected(ws) {
  if (!ws || !webSelectedWorkspace) return false;
  if (webSelectedWorkspace.key && ws.key) return webSelectedWorkspace.key === ws.key;
  if (webSelectedWorkspace.rootPath && ws.rootPath) {
    return normalizePathForCompare(webSelectedWorkspace.rootPath) === normalizePathForCompare(ws.rootPath);
  }
  return Boolean(webSelectedWorkspace.workspaceId && ws.workspaceId && webSelectedWorkspace.workspaceId === ws.workspaceId);
}

function createWorkspaceRowElement(parentProjectId, ws) {
  const row = document.createElement('div');
  row.className = 'project-workspace-row';
  row.setAttribute('role', 'button');
  row.tabIndex = 0;
  row.setAttribute('data-parent-project-id', parentProjectId);
  row.setAttribute('data-workspace-root', ws.rootPath || '');
  row.setAttribute('data-workspace-label', ws.label || '');
  if (ws.workspaceId) row.setAttribute('data-workspace-id', ws.workspaceId);
  if (ws.projectId) row.setAttribute('data-workspace-project-id', ws.projectId);
  if (ws.role) row.setAttribute('data-workspace-role', ws.role);

  const selected = isWorkspaceSelected(ws);
  row.classList.toggle('is-selected', selected);
  if (selected) row.setAttribute('aria-current', 'true');

  const liveDot = document.createElement('span');
  liveDot.className = 'project-workspace-live-dot';
  liveDot.setAttribute('data-role', 'workspace-live-dot');
  liveDot.classList.toggle('is-live', isWorkspaceLive(ws));

  const label = document.createElement('span');
  label.className = 'project-workspace-label';
  label.setAttribute('data-role', 'workspace-label');
  label.textContent = ws.label || '';

  const tabCount = workspaceWebTabCount(ws);
  const countBadge = document.createElement('span');
  countBadge.className = 'project-workspace-tab-count';
  countBadge.setAttribute('data-role', 'workspace-web-tab-count');
  if (tabCount > 0) {
    countBadge.textContent = String(tabCount);
  } else {
    countBadge.style.display = 'none';
  }

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'project-workspace-open-web';
  openBtn.setAttribute('data-role', 'open-workspace-web-tab');
  openBtn.textContent = '+ Web tab';
  openBtn.title = `Mở Web tab cho workspace ${ws.label || ''}`;
  openBtn.setAttribute('aria-label', `Mở Web tab cho workspace ${ws.label || ''}`);
  openBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openWebTabForWorkspace(parentProjectId, ws);
  });

  row.append(liveDot, label, countBadge, openBtn);
  row.title = ws.rootPath ? `${ws.label} — ${ws.rootPath}` : (ws.label || '');
  row.addEventListener('click', (e) => {
    e.stopPropagation();
    openWebTabForWorkspace(parentProjectId, ws);
  });
  row.addEventListener('keydown', (e) => {
    if (e.target !== row) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openWebTabForWorkspace(parentProjectId, ws);
  });
  return row;
}

function ensureWorkspaceList(group) {
  const workspaces = Array.isArray(group?.workspaces) ? group.workspaces : [];
  if (!group || !group.projectId || workspaces.length === 0) return null;
  let list = workspaceContainers.get(group.projectId);
  if (!list) {
    list = document.createElement('div');
    list.className = 'project-workspaces';
    list.setAttribute('role', 'group');
    list.setAttribute('data-parent-project-id', group.projectId);
    workspaceContainers.set(group.projectId, list);
  }
  if (group.parentKey) list.setAttribute('data-parent-key', group.parentKey);
  else list.removeAttribute('data-parent-key');
  list.setAttribute('aria-label', `Workspaces của ${group.displayLabel || group.label || group.projectId}`);
  while (list.firstChild) list.removeChild(list.firstChild);
  for (const ws of workspaces) {
    list.appendChild(createWorkspaceRowElement(group.projectId, ws));
  }
  return list;
}

function ensureCategoryHeader(group) {
  if (!group || group.kind !== 'project') return null;
  let header = categoryHeaders.get(group.key);
  if (!header) {
    header = document.createElement('div');
    header.className = 'terminal-tab-category-header';
    header.setAttribute('data-category', group.key);
    header.setAttribute('role', 'button');
    header.draggable = false;
    header.tabIndex = 0;

    const liveDot = document.createElement('span');
    liveDot.className = 'project-web-live-dot';
    liveDot.setAttribute('data-role', 'web-live-dot');

    const star = document.createElement('span');
    star.className = 'terminal-tab-project-star';
    star.setAttribute('data-role', 'project-star');

    const label = document.createElement('span');
    label.className = 'terminal-tab-category-label';

    const tabCountBadge = document.createElement('span');
    tabCountBadge.className = 'project-web-tab-count';
    tabCountBadge.setAttribute('data-role', 'web-tab-count');

    const newWebBtn = document.createElement('button');
    newWebBtn.type = 'button';
    newWebBtn.className = 'project-header-new-web-tab';
    newWebBtn.setAttribute('data-role', 'new-web-tab');
    newWebBtn.textContent = '+ Web tab';
    newWebBtn.title = 'Mở Web tab cho dự án này';
    newWebBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = header.getAttribute('data-project-id') || '';
      if (pid) openWebTabForProject(pid);
    });

    const projectColor = document.createElement('input');
    projectColor.type = 'color';
    projectColor.className = 'terminal-tab-project-color';
    projectColor.setAttribute('data-role', 'project-color');
    projectColor.tabIndex = -1;
    projectColor.title = 'Màu dự án';
    projectColor.setAttribute('aria-label', 'Màu dự án');
    projectColor.addEventListener('click', (e) => e.stopPropagation());
    projectColor.addEventListener('change', () => {
      const projectId = header.getAttribute('data-project-id') || '';
      if (projectId) void writeProjectAppearance(projectId, { color: projectColor.value });
    });

    header.append(liveDot, label, tabCountBadge, newWebBtn, projectColor, star);
    header.addEventListener('contextmenu', (e) => showProjectHeaderMenu(e, header));
    header.addEventListener('click', (e) => {
      e.stopPropagation();
      if (swallowHeaderClick) return;
      const pid = header.getAttribute('data-project-id') || '';
      if (pid) openWebTabForProject(pid);
    });
    header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || tabSearchActive) return;
      if (!header.classList.contains('is-project-draggable')) return;
      const t = e.target;
      if (t && t !== header && t.closest && t.closest('button, input')) return;
      pointerProjectDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        header,
        key: header.getAttribute('data-category') || '',
        active: false,
      };
    });
    header.addEventListener('keydown', (e) => {
      if (e.target !== header) return;
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && header.classList.contains('is-project-draggable')) {
        e.preventDefault();
        stepProjectGroup(header.getAttribute('data-category') || '', e.key === 'ArrowUp' ? -1 : 1);
        header.focus?.();
        return;
      }
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      const pid = header.getAttribute('data-project-id') || '';
      if (pid) openWebTabForProject(pid);
    });
    header.addEventListener('dragstart', (e) => e.preventDefault());

    categoryHeaders.set(group.key, header);
  }

  const label = header.querySelector('.terminal-tab-category-label');
  const shownLabel = typeof group.displayLabel === 'string' && group.displayLabel ? group.displayLabel : group.label;
  if (label && label.textContent !== shownLabel) label.textContent = shownLabel;
  if (label) {
    const labelColor = group.color || '';
    if (label.style.color !== labelColor) label.style.color = labelColor;
  }

  const groupProjectId = typeof group.projectId === 'string' ? group.projectId : '';
  const groupAppearance = groupProjectId ? (projectAppearance.get(groupProjectId) || {}) : {};
  if (groupProjectId) header.setAttribute('data-project-id', groupProjectId);
  else header.removeAttribute('data-project-id');

  const webTabCount = webTabCountOf(groupProjectId);
  const live = isProjectLive(groupProjectId);
  const headerSelected = group.key === stripShownGroupKey
    && !(webSelectedWorkspace && webSelectedWorkspace.parentProjectId === groupProjectId);
  header.setAttribute('data-web-tab-count', String(webTabCount));
  header.setAttribute('data-group-kind', 'project');
  header.classList.toggle('is-project-group', true);
  header.classList.toggle('is-project-starred', Boolean(groupAppearance.starred));
  header.classList.toggle('is-awake-promoted', group.promoted === true);
  header.classList.toggle('is-strip-selected', headerSelected);
  if (headerSelected) header.setAttribute('aria-current', 'true');
  else header.removeAttribute('aria-current');

  if (group.parentKey) header.setAttribute('data-parent-key', group.parentKey);
  else header.removeAttribute('data-parent-key');
  header.setAttribute('data-folder-path', typeof group.folderPath === 'string' ? group.folderPath : '');

  const groupStatus = groupProjectId ? (projectStatus.get(groupProjectId) || '') : '';
  if (groupStatus) header.setAttribute('data-project-status', groupStatus);
  else header.removeAttribute('data-project-status');
  header.classList.toggle('is-project-stale', groupStatus === 'STALE');
  header.classList.toggle('is-project-draggable', Boolean(groupProjectId) && isSharedManagerShell());

  const liveDot = header.querySelector('[data-role="web-live-dot"]');
  if (liveDot) liveDot.classList.toggle('is-live', live);

  const countBadge = header.querySelector('[data-role="web-tab-count"]');
  if (countBadge) {
    if (webTabCount > 0) {
      countBadge.textContent = String(webTabCount);
      countBadge.style.display = '';
    } else {
      countBadge.textContent = '';
      countBadge.style.display = 'none';
    }
  }

  const newWebBtn = header.querySelector('[data-role="new-web-tab"]');
  if (newWebBtn) {
    newWebBtn.style.display = webTabCount === 0 ? '' : 'none';
    newWebBtn.setAttribute('aria-label', `Mở Web tab mới cho ${shownLabel}`);
  }

  const projectStarBtn = header.querySelector('[data-role="project-star"]');
  if (projectStarBtn) {
    projectStarBtn.style.display = groupProjectId ? '' : 'none';
    const starred = Boolean(groupAppearance.starred);
    projectStarBtn.textContent = starred ? '★' : '☆';
    projectStarBtn.setAttribute('aria-pressed', starred ? 'true' : 'false');
    projectStarBtn.title = starred ? 'Bỏ đánh dấu sao dự án' : 'Đánh dấu sao dự án';
  }

  const projectColorInput = header.querySelector('[data-role="project-color"]');
  if (projectColorInput) {
    projectColorInput.style.display = groupProjectId ? '' : 'none';
    const shown = groupAppearance.color || '#64748b';
    if (projectColorInput.value !== shown) projectColorInput.value = shown;
  }

  const staleNote = groupStatus === 'STALE' ? 'thư mục dự án không còn tồn tại' : '';
  const reorderHint = header.classList.contains('is-project-draggable')
    ? (group.promoted === true
      ? 'đang hoạt động: tạm đưa lên đầu · kéo để sắp xếp (Alt+↑/↓)'
      : 'kéo để sắp xếp (Alt+↑/↓)')
    : '';
  const titleHint = [group.hint, staleNote, reorderHint].filter(Boolean).join(' · ');
  header.title = titleHint ? `${shownLabel} — ${titleHint}` : shownLabel;
  return header;
}

function ensureParentHeader(info) {
  let header = parentHeaders.get(info.key);
  if (!header) {
    header = document.createElement('div');
    header.className = 'terminal-tab-parent-header';
    header.setAttribute('data-parent-key', info.key);
    header.setAttribute('role', 'button');
    header.draggable = false;
    header.tabIndex = 0;
    const toggle = document.createElement('span');
    toggle.className = 'terminal-tab-parent-toggle';
    toggle.textContent = '▾';
    const label = document.createElement('span');
    label.className = 'terminal-tab-parent-label';
    const names = document.createElement('span');
    names.className = 'terminal-tab-parent-names';
    const count = document.createElement('span');
    count.className = 'terminal-tab-parent-count';
    header.append(toggle, label, names, count);
    header.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleCategoryCollapsed(header.getAttribute('data-parent-key') || '');
    });
    header.addEventListener('keydown', (e) => {
      if (e.target !== header || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      toggleCategoryCollapsed(header.getAttribute('data-parent-key') || '');
    });
    parentHeaders.set(info.key, header);
  }
  const setText = (selector, text) => {
    const el = header.querySelector(selector);
    if (el && el.textContent !== text) el.textContent = text;
=======
function getSplitGeometry() {
  const divider = document.getElementById('terminal-divider');
  const dividerHeight = divider?.offsetHeight || 7;
  const dividerStyle = (divider && typeof window.getComputedStyle === 'function') ? window.getComputedStyle(divider) : null;
  const dividerMarginTop = dividerStyle ? (parseFloat(dividerStyle.marginTop) || 0) : 2;
  const dividerMarginBottom = dividerStyle ? (parseFloat(dividerStyle.marginBottom) || 0) : 2;
  const dividerTotal = dividerHeight + dividerMarginTop + dividerMarginBottom;
  const containerStyle = (container && typeof window.getComputedStyle === 'function') ? window.getComputedStyle(container) : null;
  const containerPadTop = containerStyle ? (parseFloat(containerStyle.paddingTop) || 0) : 4;
  const containerPadBottom = containerStyle ? (parseFloat(containerStyle.paddingBottom) || 0) : 4;
  const containerBorderTop = container?.clientTop || (containerStyle ? (parseFloat(containerStyle.borderTopWidth) || 0) : 0);
  const totalHeight = Math.max(0, (container?.clientHeight || 400) - (containerPadTop + containerPadBottom));
  const usable = Math.max(0, totalHeight - dividerTotal);
  const paneMin = Math.min(60, Math.floor(usable * 0.15));
  const contentTopOffset = containerBorderTop + containerPadTop;
  return {
    usable,
    paneMin,
    dividerTotal,
    dividerHeight,
    dividerMarginTop,
    dividerMarginBottom,
    contentTopOffset,
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  };
<<<<<<< HEAD
  setText('.terminal-tab-parent-label', info.label);
  setText('.terminal-tab-parent-names', info.names.length <= 3 ? info.names.join(' · ') : '');
  const isOther = info.key === OTHER_PARENT_KEY;
  setText('.terminal-tab-parent-count', `${info.names.length} ${isOther ? 'mục' : 'dự án'}`);
  header.setAttribute('data-parent-path', info.path);
  header.setAttribute('data-project-count', String(info.names.length));
  header.title = isOther ? OTHER_PARENT_TITLE : info.path;
  const collapsed = isGroupCollapsed(info.key);
  header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  header.classList.toggle('is-collapsed', collapsed);
  return header;
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  setText('.terminal-tab-parent-label', info.label);
  setText('.terminal-tab-parent-names', info.names.length <= 3 ? info.names.join(' · ') : '');
  const isOther = info.key === OTHER_PARENT_KEY;
  setText('.terminal-tab-parent-count', `${info.names.length} ${isOther ? 'mục' : 'dự án'}`);
  header.setAttribute('data-parent-path', info.path);
  header.setAttribute('data-project-count', String(info.names.length));
  header.title = isOther ? OTHER_PARENT_TITLE : info.path;
  header.setAttribute('aria-expanded', isGroupCollapsed(info.key) ? 'false' : 'true');
  return header;
=======
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
}

function applySplitRatio(ratio, resizePty = true) {
  if (splitRowEl && isSplitMounted()) {
    const geo = getSplitGeometry();
    if (geo.usable <= 0) return;
    const usable = geo.usable;
    const paneMin = geo.paneMin;
    const rawRatio = (typeof ratio === 'number' && isFinite(ratio) && ratio > 0 && ratio < 1) ? ratio : DEFAULT_MAIN_SPLIT_RATIO;
    const rawMain = Math.round(usable * rawRatio);
    const clampedMain = Math.max(paneMin, Math.min(usable - paneMin, rawMain));
    const clampedLower = Math.max(0, usable - clampedMain);
    mainPane.style.flex = `0 0 ${clampedMain}px`;
    mainPane.style.height = `${clampedMain}px`;
    mainPane.style.minHeight = '0px';
    mainPane.style.maxHeight = `${clampedMain}px`;

    splitRowEl.style.flex = `0 0 ${clampedLower}px`;
    splitRowEl.style.height = `${clampedLower}px`;
    splitRowEl.style.minHeight = '0px';
    splitRowEl.style.maxHeight = `${clampedLower}px`;
  } else {
    mainPane.style.flex = '1 1 100%';
    mainPane.style.minHeight = '0';
    mainPane.style.maxHeight = '';
    mainPane.style.height = '';
  }
  requestAnimationFrame(() => {
    const item = isSessionSleeping(activeId) ? null : terminalPool.get(activeId);
    if (item) {
      try {
        const propose = item.fit.proposeDimensions();
        if (propose && propose.cols >= MIN_TERMINAL_COLS && propose.rows >= MIN_TERMINAL_ROWS) {
          if (item.term.cols !== propose.cols || item.term.rows !== propose.rows) {
            item.term.resize(propose.cols, propose.rows);
            if (resizePty) {
              api?.resizeTerminalTo(activeId, propose.cols, propose.rows);
            }
          }
        }
        item.term.refresh(0, item.term.rows - 1);
      } catch {}
    }
    fitSplitPanes({ resizePty, alwaysRefresh: true });
  });
}

/** Fit one split pane to its host with its own FitAddon; true when its grid changed. */
function fitSplitPane(pane, resizePty) {
  if (!pane || pane.released) return false;
  try {
    const propose = pane.fit.proposeDimensions();
    if (!propose || propose.cols < MIN_SPLIT_TERMINAL_COLS || propose.rows < MIN_SPLIT_TERMINAL_ROWS) return false;
    if (pane.term.cols === propose.cols && pane.term.rows === propose.rows) return false;
    pane.term.resize(propose.cols, propose.rows);
    if (resizePty) api?.resizeTerminalTo(pane.id, propose.cols, propose.rows);
    return true;
  } catch {
    return false;
  }
}

function fitSplitPanes({ resizePty = true, alwaysRefresh = false } = {}) {
  for (const pane of splitPanes.values()) {
    const resized = fitSplitPane(pane, resizePty);
    if (resized || alwaysRefresh) {
      try { pane.term.refresh(0, pane.term.rows - 1); } catch {}
    }
  }
}

<<<<<<< HEAD
function openProjectWindow(projectId) {
  return Promise.resolve(api.openProject(projectId)).then((result) => {
    if (result && result.status === 'FAILED') {
      showTerminalNotice(`Không mở được dự án: ${projectOpenFailureText(result.reason)}`, 'error');
    }
  }, (err) => showTerminalNotice(`Không mở được dự án: ${bridgeErrorText(err)}`, 'error'));
}

let projectHeaderMenuEl = null;

function hideProjectHeaderMenu() {
  if (projectHeaderMenuEl) projectHeaderMenuEl.style.display = 'none';
  syncWebOverlay();
}

function showProjectHeaderMenu(e, header, explicitProjectId) {
  e.preventDefault();
  e.stopPropagation();
  const projectId = explicitProjectId || (header && header.getAttribute ? header.getAttribute('data-project-id') : '') || '';
  if (!projectId) return;

  const webCount = webTabCountOf(projectId);
  const items = [];
  if (webCount > 0) {
    items.push({ info: true, label: `${webCount} tab Web` }, { divider: true });
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function openProjectWindow(projectId) {
  return Promise.resolve(api.openProject(projectId)).then((result) => {
    if (result && result.status === 'FAILED') {
      showTerminalNotice(`Không mở được dự án: ${projectOpenFailureText(result.reason)}`, 'error');
    }
  }, (err) => showTerminalNotice(`Không mở được dự án: ${bridgeErrorText(err)}`, 'error'));
}

let projectHeaderMenuEl = null;

function hideProjectHeaderMenu() {
  if (projectHeaderMenuEl) projectHeaderMenuEl.style.display = 'none';
}

function showProjectHeaderMenu(e, header) {
  e.preventDefault();
  e.stopPropagation();
  const projectId = header.getAttribute('data-project-id') || '';
  if (!projectId) return;

  const starred = Boolean((projectAppearance.get(projectId) || {}).starred);
  const webCount = webTabCountOf(projectId);
  const items = [];
  if (webCount > 0) {
    items.push({ info: true, label: `${webCount} tab Web` }, { divider: true });
=======
/**
 * The width fraction of each pane of the base, left to right. A pane with no stored width takes
 * the average of the others (equal widths when none is stored) and the fractions of the panes on
 * screen always sum to 1. The stored map is rewritten only when every stored pane is on screen:
 * while a row is still being mounted pane by pane (or restored after another base), the widths of
 * the panes not mounted yet are kept as they were, so the row comes back as the user left it.
 */
function splitPaneWeights() {
  let stored = sessionSplitPaneWidths.get(splitBaseId);
  if (!stored) {
    stored = new Map();
    sessionSplitPaneWidths.set(splitBaseId, stored);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
<<<<<<< HEAD
  items.push({ label: 'Mở Web tab', run: () => openWebTabForProject(projectId) });
  const headerColorInput = header && header !== projectSelectTrigger && typeof header.querySelector === 'function'
    ? header.querySelector('[data-role="project-color"]')
    : null;
  const colorTarget = (headerColorInput && (projectSelectOpen || !projectTriggerColorInput))
    ? headerColorInput
    : projectTriggerColorInput;
  if (colorTarget) {
    items.push({
      label: 'Đổi màu dự án…',
      run: () => {
        markColorPickerPending();
        if (colorTarget === projectTriggerColorInput) {
          const currentColor = (projectAppearance.get(projectId) || {}).color || '#64748b';
          projectTriggerColorInput.setAttribute('data-project-id', projectId);
          projectTriggerColorInput.value = currentColor;
        }
        colorTarget.click();
      },
    });
  }
  if (isSharedManagerShell() && typeof api?.openProject === 'function') {
    items.push({ label: 'Mở dự án này', run: () => openProjectWindow(projectId) });
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  items.push({ label: 'Mở Web tab', run: () => openWebTabForProject(projectId) });
  items.push({ label: starred ? 'Bỏ đánh dấu sao' : 'Đánh dấu sao', run: () => writeProjectAppearance(projectId, { starred: !starred }) });
  const colorInput = header.querySelector('[data-role="project-color"]');
  if (colorInput) items.push({ label: 'Đổi màu dự án…', run: () => colorInput.click() });
  if (isSharedManagerShell() && typeof api?.openProject === 'function') {
    items.push({ label: 'Mở dự án này', run: () => openProjectWindow(projectId) });
=======
  const known = splitPaneOrder.filter((id) => stored.has(id)).map((id) => stored.get(id));
  const fallback = known.length > 0 ? known.reduce((sum, w) => sum + w, 0) / known.length : 1;
  const raw = splitPaneOrder.map((id) => stored.get(id) ?? fallback);
  const total = raw.reduce((sum, w) => sum + w, 0);
  const shown = new Map(splitPaneOrder.map((id, index) => [id, raw[index] / total]));
  if (Array.from(stored.keys()).every((id) => shown.has(id))) {
    stored.clear();
    shown.forEach((w, id) => stored.set(id, w));
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
<<<<<<< HEAD
  if (typeof api?.removeProject === 'function' && !isPersonalOwnerProject(projectId)) {
    const stored = (projectStoredInfo.get(projectId) || {}).name || (projectAppearance.get(projectId) || {}).name || projectId;
    items.push({ divider: true });
    items.push({ label: 'Xóa dự án khỏi danh sách', danger: true, run: () => removeProjectFromMenu(projectId, stored) });
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  if (typeof api?.removeProject === 'function') {
    const stored = (projectStoredInfo.get(projectId) || {}).name || (projectAppearance.get(projectId) || {}).name || projectId;
    items.push({ divider: true });
    items.push({ label: 'Xóa dự án khỏi danh sách', danger: true, run: () => removeProjectFromMenu(projectId, stored) });
=======
  return shown;
}

function applySplitPaneWidths() {
  if (splitPaneOrder.length === 0) return;
  const weights = splitPaneWeights();
  for (const id of splitPaneOrder) {
    const w = weights.get(id);
    splitPanes.get(id).paneEl.style.flex = `${w} 1 0px`;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
}

<<<<<<< HEAD
  if (!projectHeaderMenuEl) {
    projectHeaderMenuEl = document.createElement('div');
    projectHeaderMenuEl.className = 'tab-context-menu';
    projectHeaderMenuEl.setAttribute('role', 'menu');
    document.body.appendChild(projectHeaderMenuEl);
    document.addEventListener('click', (ev) => {
      if (projectHeaderMenuEl && !projectHeaderMenuEl.contains(ev.target)) hideProjectHeaderMenu();
    });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') hideProjectHeaderMenu(); });
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  if (!projectHeaderMenuEl) {
    projectHeaderMenuEl = document.createElement('div');
    projectHeaderMenuEl.className = 'tab-context-menu';
    projectHeaderMenuEl.setAttribute('role', 'menu');
    document.body.appendChild(projectHeaderMenuEl);
    document.addEventListener('click', (ev) => {
      if (projectHeaderMenuEl && !projectHeaderMenuEl.contains(ev.target)) hideProjectHeaderMenu();
    });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') hideProjectHeaderMenu(); });
    window.addEventListener('blur', hideProjectHeaderMenu);
=======
/** The draggable vertical divider between two adjacent panes, reused while the pair is unchanged. */
function splitDividerBetween(leftId, rightId) {
  for (const child of splitRowEl.children) {
    if (child.getAttribute('data-left-id') === leftId && child.getAttribute('data-right-id') === rightId) return child;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
<<<<<<< HEAD
  const menu = projectHeaderMenuEl;
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  for (const item of items) {
    if (item.divider) {
      const divider = document.createElement('div');
      divider.className = 'context-divider';
      menu.appendChild(divider);
      continue;
    }
    const row = document.createElement('div');
    row.className = `context-item${item.danger ? ' danger' : ''}${item.info ? ' is-disabled context-info' : ''}`;
    row.setAttribute('role', 'menuitem');
    row.textContent = item.label;
    if (item.info) {
      row.setAttribute('aria-disabled', 'true');
      menu.appendChild(row);
      continue;
    }
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideProjectHeaderMenu();
      void item.run();
    });
    menu.appendChild(row);
  }
  menu.style.display = 'flex';
  const winW = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1280;
  const winH = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 800;
  const triggerRect = typeof e.clientX === 'number' && typeof e.clientY === 'number'
    ? null
    : (header && typeof header.getBoundingClientRect === 'function' ? header.getBoundingClientRect() : null);
  const clientX = typeof e.clientX === 'number' ? e.clientX : (triggerRect ? triggerRect.left : 20);
  const clientY = typeof e.clientY === 'number' ? e.clientY : (triggerRect ? triggerRect.bottom + 4 : 42);
  const x = Math.min(clientX, winW - (menu.offsetWidth || 200) - 10);
  const y = Math.min(clientY, winH - (menu.offsetHeight || 160) - 10);
  menu.style.left = `${Math.max(10, x)}px`;
  menu.style.top = `${Math.max(10, y)}px`;
  syncWebOverlay();
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  const menu = projectHeaderMenuEl;
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  for (const item of items) {
    if (item.divider) {
      const divider = document.createElement('div');
      divider.className = 'context-divider';
      menu.appendChild(divider);
      continue;
    }
    const row = document.createElement('div');
    row.className = `context-item${item.danger ? ' danger' : ''}${item.info ? ' is-disabled context-info' : ''}`;
    row.setAttribute('role', 'menuitem');
    row.textContent = item.label;
    if (item.info) {
      row.setAttribute('aria-disabled', 'true');
      menu.appendChild(row);
      continue;
    }
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideProjectHeaderMenu();
      void item.run();
    });
    menu.appendChild(row);
  }
  menu.style.display = 'flex';
  const x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 10);
  const y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 10);
  menu.style.left = `${Math.max(10, x)}px`;
  menu.style.top = `${Math.max(10, y)}px`;
=======
  const divider = document.createElement('div');
  divider.className = 'terminal-split-vdivider';
  divider.setAttribute('data-left-id', leftId);
  divider.setAttribute('data-right-id', rightId);
  divider.addEventListener('pointerdown', (e) => beginSplitPaneDrag(divider, e));
  return divider;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
}

/** Make the row's children exactly pane, divider, pane, … in `splitPaneOrder`, moving only what is out of place. */
function layoutSplitRow() {
  if (!splitRowEl) return;
  const desired = [];
  splitPaneOrder.forEach((id, index) => {
    if (index > 0) desired.push(splitDividerBetween(splitPaneOrder[index - 1], id));
    desired.push(splitPanes.get(id).paneEl);
  });
  for (const child of Array.from(splitRowEl.children)) {
    if (!desired.includes(child)) child.remove();
  }
  desired.forEach((node, index) => {
    const current = splitRowEl.children[index];
    if (current !== node) splitRowEl.insertBefore(node, current || null);
  });
}

function layoutSplitRegion() {
  layoutSplitRow();
  applySplitPaneWidths();
  applySplitRatio(sessionSplitRatios.get(splitBaseId) ?? DEFAULT_MAIN_SPLIT_RATIO);
}

let splitPaneDrag = null;
let splitPaneDragRafId = null;

function beginSplitPaneDrag(divider, e) {
  const leftId = divider.getAttribute('data-left-id');
  const rightId = divider.getAttribute('data-right-id');
  if (!splitPanes.has(leftId) || !splitPanes.has(rightId)) return;
  splitPaneDrag = { divider, leftId, rightId };
  divider.classList.add('dragging');
  try {
    divider.setPointerCapture(e.pointerId);
  } catch {}
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
  // xterm hosts swallow pointer events; without this the drag stops at the first pane edge.
  for (const pane of splitPanes.values()) pane.paneEl.style.pointerEvents = 'none';
}

function moveSplitPaneDrag(e) {
  const drag = splitPaneDrag;
  if (!drag) return;
  const left = splitPanes.get(drag.leftId);
  const right = splitPanes.get(drag.rightId);
  if (!left || !right) {
    endSplitPaneDrag();
    return;
  }
<<<<<<< HEAD
  if (!emptyEl) {
    emptyEl = document.createElement('div');
    emptyEl.id = 'webHubEmptyState';
    emptyEl.className = 'web-hub-empty-state';
    emptyEl.textContent = 'Chọn một dự án ở ô chọn phía trên để mở Web Hub.';
    container.appendChild(emptyEl);
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  if (!emptyEl) {
    emptyEl = document.createElement('div');
    emptyEl.id = 'webHubEmptyState';
    emptyEl.className = 'web-hub-empty-state';
    emptyEl.textContent = 'Chọn một dự án ở thanh bên để mở Web Hub.';
    container.appendChild(emptyEl);
=======
  const leftRect = left.paneEl.getBoundingClientRect();
  const rightRect = right.paneEl.getBoundingClientRect();
  const dividerWidth = drag.divider.offsetWidth || 0;
  const paneTotal = (rightRect.right - leftRect.left) - dividerWidth;
  if (!(paneTotal > 0)) return;
  const min = Math.min(MIN_SPLIT_PANE_WIDTH, paneTotal / 2);
  const leftPx = Math.max(min, Math.min(paneTotal - min, e.clientX - leftRect.left - dividerWidth / 2));
  // Only the dragged pair trades width; every other pane keeps its fraction.
  splitPaneWeights();
  const weights = sessionSplitPaneWidths.get(splitBaseId);
  const pair = weights.get(drag.leftId) + weights.get(drag.rightId);
  const leftWeight = pair * (leftPx / paneTotal);
  weights.set(drag.leftId, leftWeight);
  weights.set(drag.rightId, pair - leftWeight);
  applySplitPaneWidths();
  if (!splitPaneDragRafId) {
    splitPaneDragRafId = requestAnimationFrame(() => {
      splitPaneDragRafId = null;
      fitSplitPanes({ resizePty: false });
    });
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
}

<<<<<<< HEAD
function updateProjectSelectTrigger(groups, activeGroup) {
  if (!projectSelectTrigger) return;
  const projectId = activeGroup && typeof activeGroup.projectId === 'string' ? activeGroup.projectId : '';
  const activeWs = projectId && webSelectedWorkspace && webSelectedWorkspace.parentProjectId === projectId
    ? webSelectedWorkspace
    : null;
  const activeProjectId = (activeWs && activeWs.projectId) || projectId;

  if (!activeGroup || !projectId) {
    const emptyLabel = Array.isArray(groups) && groups.length > 0 ? 'Chọn dự án…' : 'Chưa có dự án';
    if (projectSelectLabel) {
      projectSelectLabel.textContent = emptyLabel;
      projectSelectLabel.style.color = '';
    }
    if (projectSelectDot) {
      projectSelectDot.classList.remove('is-live', 'is-stale');
    }
    if (projectSelectCount) {
      projectSelectCount.textContent = '';
      projectSelectCount.hidden = true;
    }
    if (projectSelectPathHint) {
      projectSelectPathHint.textContent = '';
      projectSelectPathHint.hidden = true;
      projectSelectPathHint.removeAttribute('title');
    }
    projectSelectTrigger.removeAttribute('data-project-id');
    projectSelectTrigger.title = 'Chọn dự án hoặc tìm nhanh (chuột phải để tuỳ chọn)';
    return;
  }

  const baseName = typeof activeGroup.displayLabel === 'string' && activeGroup.displayLabel
    ? activeGroup.displayLabel
    : (activeGroup.label || projectId);
  const displayName = activeWs && activeWs.label ? `${baseName} / ${activeWs.label}` : baseName;
  const tabCount = activeWs ? workspaceWebTabCount(activeWs) : webTabCountOf(projectId);
  const live = activeWs ? isWorkspaceLive(activeWs) : isGroupEntryLive(activeGroup);
  const status = projectStatus.get(projectId) || '';
  const pathText = (activeWs && activeWs.rootPath) || activeGroup.folderPath || activeGroup.hint || '';

  if (projectSelectLabel) {
    projectSelectLabel.textContent = displayName;
    projectSelectLabel.style.color = activeGroup.color || '';
  }
  if (projectSelectDot) {
    projectSelectDot.classList.toggle('is-live', live);
    projectSelectDot.classList.toggle('is-stale', !live && status === 'STALE');
  }
  if (projectSelectCount) {
    if (tabCount > 0) {
      projectSelectCount.textContent = String(tabCount);
      projectSelectCount.hidden = false;
    } else {
      projectSelectCount.textContent = '';
      projectSelectCount.hidden = true;
    }
  }
  if (projectSelectPathHint) {
    if (pathText) {
      projectSelectPathHint.textContent = pathText;
      projectSelectPathHint.title = pathText;
      projectSelectPathHint.hidden = false;
    } else {
      projectSelectPathHint.textContent = '';
      projectSelectPathHint.hidden = true;
      projectSelectPathHint.removeAttribute('title');
    }
  }
  projectSelectTrigger.setAttribute('data-project-id', projectId);
  projectSelectTrigger.title = pathText
    ? `${displayName} — ${pathText} (nhấp để đổi dự án, chuột phải để tuỳ chọn)`
    : `${displayName} (nhấp để đổi dự án, chuột phải để tuỳ chọn)`;
}

function renderTabs() {
  const searchTokens = parseSearchTokens(tabSearchQuery);
  tabSearchActive = searchTokens.length > 0;
  if (tabsEl) tabsEl.classList.toggle('is-strip-mode', true);

  const groups = buildProjectGroups();
  promoteAwakeProjects(groups);

  const visibleGroups = tabSearchActive
    ? groups.map((g) => narrowGroupForSearch(g, searchTokens)).filter((g) => g !== null)
    : groups;
  const parentInfo = buildParentInfo(visibleGroups);
  markPromotionBoundaries(visibleGroups);

  const effectiveSelectedParentId = (webSelectedWorkspace && webSelectedWorkspace.parentProjectId)
    || (webSelectedProjectId && nestedProjectParentById.get(webSelectedProjectId))
    || webSelectedProjectId;
  const triggerGroup = (stripSelectedGroupKey && groups.find((g) => g.key === stripSelectedGroupKey))
    || (effectiveSelectedParentId && groups.find((g) => g.projectId === effectiveSelectedParentId))
    || (stripShownGroupKey && groups.find((g) => g.key === stripShownGroupKey))
    || null;
  const stripGroup = (stripSelectedGroupKey && visibleGroups.find((g) => g.key === stripSelectedGroupKey))
    || (effectiveSelectedParentId && visibleGroups.find((g) => g.projectId === effectiveSelectedParentId))
    || (stripShownGroupKey && visibleGroups.find((g) => g.key === stripShownGroupKey))
    || null;

  stripShownGroupKey = triggerGroup ? triggerGroup.key : (stripGroup ? stripGroup.key : '');
  stripGroupsByKey = new Map(visibleGroups.map((g) => [g.key, g]));

  const liveKeys = new Set(visibleGroups.map((g) => g.key));
  const liveWorkspaceParents = new Set(
    visibleGroups
      .filter((g) => Array.isArray(g.workspaces) && g.workspaces.length > 0)
      .map((g) => g.projectId),
  );
  for (const [key, header] of Array.from(categoryHeaders.entries())) {
    if (!liveKeys.has(key)) {
      header.remove();
      categoryHeaders.delete(key);
    }
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function renderTabs() {
  const searchTokens = parseSearchTokens(tabSearchQuery);
  tabSearchActive = searchTokens.length > 0;
  if (tabsEl) tabsEl.classList.toggle('is-strip-mode', true);

  const groups = buildProjectGroups();
  promoteAwakeProjects(groups);
  const parentInfo = buildParentInfo(groups);

  const visibleGroups = tabSearchActive
    ? groups.map((g) => narrowGroupForSearch(g, searchTokens)).filter((g) => g !== null)
    : groups;
  markPromotionBoundaries(visibleGroups);

  const effectiveSelectedParentId = (webSelectedWorkspace && webSelectedWorkspace.parentProjectId)
    || (webSelectedProjectId && nestedProjectParentById.get(webSelectedProjectId))
    || webSelectedProjectId;
  const stripGroup = (stripSelectedGroupKey && visibleGroups.find((g) => g.key === stripSelectedGroupKey))
    || (effectiveSelectedParentId && visibleGroups.find((g) => g.projectId === effectiveSelectedParentId))
    || (stripShownGroupKey && visibleGroups.find((g) => g.key === stripShownGroupKey))
    || null;

  stripShownGroupKey = stripGroup ? stripGroup.key : '';
  stripGroupsByKey = new Map(visibleGroups.map((g) => [g.key, g]));

  const liveKeys = new Set(visibleGroups.map((g) => g.key));
  const liveWorkspaceParents = new Set(
    visibleGroups
      .filter((g) => Array.isArray(g.workspaces) && g.workspaces.length > 0)
      .map((g) => g.projectId),
  );
  for (const [key, header] of Array.from(categoryHeaders.entries())) {
    if (!liveKeys.has(key)) {
      header.remove();
      categoryHeaders.delete(key);
    }
=======
function endSplitPaneDrag() {
  const drag = splitPaneDrag;
  if (!drag) return;
  splitPaneDrag = null;
  drag.divider.classList.remove('dragging');
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  for (const pane of splitPanes.values()) pane.paneEl.style.pointerEvents = '';
  if (splitPaneDragRafId) {
    cancelAnimationFrame(splitPaneDragRafId);
    splitPaneDragRafId = null;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
<<<<<<< HEAD
  for (const [pid, containerEl] of Array.from(workspaceContainers.entries())) {
    if (!liveWorkspaceParents.has(pid)) {
      containerEl.remove();
      workspaceContainers.delete(pid);
    }
  }
  const liveParentKeys = new Set(
    Array.from(parentInfo.entries())
      .filter(([, info]) => Array.isArray(info.names) && info.names.length > 0)
      .map(([key]) => key),
  );
  for (const [key, header] of Array.from(parentHeaders.entries())) {
    if (!liveParentKeys.has(key)) {
      header.remove();
      parentHeaders.delete(key);
    }
  }

  const ordered = [];
  let lastParentKey = '';
  for (const group of visibleGroups) {
    const parentKey = drawnParentKeyOf(group);
    const parentEntry = parentKey ? parentInfo.get(parentKey) : null;
    if (parentKey && parentKey !== lastParentKey && parentEntry && parentEntry.names.length > 0) {
      const parentHeader = ensureParentHeader(parentEntry);
      parentHeader.classList.toggle('is-promotion-boundary', group.parentBoundary === true);
      ordered.push(parentHeader);
    }
    lastParentKey = parentKey;
    const parentCollapsed = parentKey ? isGroupCollapsed(parentKey) : false;
    const header = ensureCategoryHeader(group);
    if (header) {
      header.classList.toggle('is-parent-collapsed', parentCollapsed);
      ordered.push(header);
    }
    const workspaceList = ensureWorkspaceList(group);
    if (workspaceList) {
      workspaceList.classList.toggle('is-parent-collapsed', parentCollapsed);
      ordered.push(workspaceList);
    }
  }

  if (tabSearchActive && visibleGroups.length === 0) {
    ordered.push(ensureSearchEmptyState());
  } else if (tabSearchEmptyEl && tabSearchEmptyEl.parentNode === tabsEl) {
    tabSearchEmptyEl.remove();
  }

  reorderTabChildren(ordered);
  updateProjectSelectTrigger(groups, triggerGroup);
  renderTabStrip(stripGroup || triggerGroup);
  updateEmptyStateDisplay(Boolean(webSelectedProjectId));
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  for (const [pid, containerEl] of Array.from(workspaceContainers.entries())) {
    if (!liveWorkspaceParents.has(pid)) {
      containerEl.remove();
      workspaceContainers.delete(pid);
    }
  }
  const liveParentKeys = new Set(visibleGroups.map(drawnParentKeyOf).filter(Boolean));
  for (const [key, header] of Array.from(parentHeaders.entries())) {
    if (!liveParentKeys.has(key)) {
      header.remove();
      parentHeaders.delete(key);
    }
  }

  const ordered = [];
  let lastParentKey = '';
  for (const group of visibleGroups) {
    const parentKey = drawnParentKeyOf(group);
    if (parentKey && parentKey !== lastParentKey && parentInfo.has(parentKey)) {
      const parentHeader = ensureParentHeader(parentInfo.get(parentKey));
      parentHeader.classList.toggle('is-promotion-boundary', group.parentBoundary === true);
      ordered.push(parentHeader);
    }
    lastParentKey = parentKey;
    const parentCollapsed = parentKey ? isGroupCollapsed(parentKey) : false;
    const header = ensureCategoryHeader(group);
    if (header) {
      header.classList.toggle('is-parent-collapsed', parentCollapsed);
      ordered.push(header);
    }
    const workspaceList = ensureWorkspaceList(group);
    if (workspaceList) {
      workspaceList.classList.toggle('is-parent-collapsed', parentCollapsed);
      ordered.push(workspaceList);
    }
  }

  if (tabSearchActive && visibleGroups.length === 0) {
    ordered.push(ensureSearchEmptyState());
  } else if (tabSearchEmptyEl && tabSearchEmptyEl.parentNode === tabsEl) {
    tabSearchEmptyEl.remove();
  }

  reorderTabChildren(ordered);
  renderTabStrip(stripGroup);
  updateEmptyStateDisplay(Boolean(webSelectedProjectId));
=======
  fitSplitPanes({ resizePty: true, alwaysRefresh: true });
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
}

/** Repaint a pane header from the session row: label and role badge follow renames and role changes. */
function refreshSplitPaneHeader(pane) {
  const row = findSession(pane.id);
  pane.role = row && typeof row.role === 'string' ? row.role : '';
  pane.labelEl.textContent = (row && (row.displayLabel || row.name)) || 'Terminal (Split)';
  const badge = sessionRoleBadge(pane.role);
  if (badge) {
    pane.badgeEl.className = `split-pane-role-badge role-${pane.role}`;
    pane.badgeEl.textContent = badge.text;
    pane.badgeEl.title = badge.title;
    pane.badgeEl.style.display = '';
  } else {
    pane.badgeEl.textContent = '';
    pane.badgeEl.title = '';
    pane.badgeEl.style.display = 'none';
  }
  pane.closeBtn.title = pane.role === 'sync'
    ? 'Đóng terminal đồng bộ (dừng watcher)'
    : 'Đóng Terminal chia đôi (Unsplit / Close)';
}

<<<<<<< HEAD
const webSeenLive = new Set();

function applyWebState(state) {
  if (!state || typeof state !== 'object') return;
  if (state.projects && typeof state.projects === 'object') {
    webStateByProject = state.projects;
    for (const [id, info] of Object.entries(state.projects)) {
      if (info && info.live) webSeenLive.add(id);
      else if (info && webSeenLive.delete(id) && id === webSelectedProjectId) clearWebSelection(true);
    }
  }
  if (typeof state.select === 'string' && state.select) {
    selectWebForProject(state.select);
    return;
  }

  if (!webSelectedProjectId && state.projects) {
    // The one-shot `select` is consumed on first delivery, so after a shell reload (Ctrl+Alt+R)
    // the state answer no longer carries it: without this the docked browser stays visible while
    // is-web-shown is never re-applied and the slot rect is never re-pushed.
    const docked = Object.entries(state.projects).find(([, info]) => info && info.docked && info.live);
    if (docked) {
      selectWebForProject(docked[0]);
      return;
    }
  }
  renderTabs();
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
const webSeenLive = new Set();

function applyWebState(state) {
  if (!state || typeof state !== 'object') return;
  if (state.projects && typeof state.projects === 'object') {
    webStateByProject = state.projects;
    for (const [id, info] of Object.entries(state.projects)) {
      if (info && info.live) webSeenLive.add(id);
      else if (info && webSeenLive.delete(id) && id === webSelectedProjectId) clearWebSelection(true);
    }
  }
  if (typeof state.select === 'string' && state.select) {
    selectWebForProject(state.select);
    return;
  }
  renderTabs();
=======
/**
 * The manual (role-less) split of a base: the one the toggle button creates and closes. The session
 * rows are authoritative; a pane mounted before its row arrives is manual until the row says otherwise.
 */
function manualSplitIdOf(baseId) {
  if (!baseId) return '';
  const manualRows = splitRowsOf(baseId).filter((row) => !row.role);
  if (manualRows.length > 0) return manualRows[manualRows.length - 1].id;
  if (splitBaseId !== baseId) return '';
  return splitPaneOrder.find((id) => !findSession(id)) || '';
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
}

function updateSplitButton() {
  if (!splitButton) return;
  splitButton.classList.toggle('active', isSplitMounted());
  splitButton.title = manualSplitIdOf(activeId)
    ? 'Tắt ô chia đôi tự tạo (Unsplit)'
    : 'Chia đôi terminal: thêm một ô bên dưới (Split)';
  splitButton.setAttribute('aria-label', splitButton.title);
}

<<<<<<< HEAD
function selectWebForWorkspace(parentProjectId, ws, options) {
  if (!api || !api.projectWeb || !parentProjectId || !ws) return;
  const parentKey = PROJECT_GROUP_PREFIX + parentProjectId;
  if (!stripGroupsByKey.has(parentKey)) return;
  const targetProjectId = ws.projectId || parentProjectId;
  stripSelectedGroupKey = parentKey;
  webSelectedProjectId = targetProjectId;
  webSelectedWorkspace = {
    parentProjectId,
    key: ws.key || '',
    projectId: targetProjectId,
    workspaceId: ws.workspaceId || '',
    rootPath: ws.rootPath || '',
    label: ws.label || '',
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function selectWebForWorkspace(parentProjectId, ws) {
  if (!api || !api.projectWeb || !parentProjectId || !ws) return;
  const parentKey = PROJECT_GROUP_PREFIX + parentProjectId;
  if (!stripGroupsByKey.has(parentKey)) return;
  const targetProjectId = ws.projectId || parentProjectId;
  stripSelectedGroupKey = parentKey;
  webSelectedProjectId = targetProjectId;
  webSelectedWorkspace = {
    parentProjectId,
    key: ws.key || '',
    projectId: targetProjectId,
    workspaceId: ws.workspaceId || '',
    rootPath: ws.rootPath || '',
    label: ws.label || '',
=======
/**
 * The splits of a base session in the order the lower row shows them: the panes its Space declares
 * first, in the order space.json lists them, then every other pane (the free one the split toggle
 * makes, splits an agent minted) last. Until Main has said what the Space declares, declared panes
 * keep `splitSessionIds` order among themselves; rows the base row does not list yet follow theirs.
 */
function splitRowsOf(baseId) {
  const base = findSession(baseId);
  const byId = new Map(sessions.filter((s) => s.splitOf === baseId).map((s) => [s.id, s]));
  const listed = [];
  for (const id of (base && Array.isArray(base.splitSessionIds) ? base.splitSessionIds : [])) {
    const row = byId.get(id);
    if (!row) continue;
    listed.push(row);
    byId.delete(id);
  }
  const rows = listed.concat(Array.from(byId.values()));
  const declared = spaceSplitsInfo && spaceSplitsInfo.baseId === baseId && Array.isArray(spaceSplitsInfo.splits)
    ? spaceSplitsInfo.splits.map((s) => s.id)
    : [];
  const rank = (row) => {
    if (!row.spaceTerminalId) return declared.length + 1;
    const index = declared.indexOf(row.spaceTerminalId);
    return index === -1 ? declared.length : index;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  };
<<<<<<< HEAD
  document.body.classList.add('is-web-shown');
  renderTabs();
  webDockedProjectId = targetProjectId;
  if (typeof renderForMeLockUi === 'function') renderForMeLockUi();
  const payload = { op: 'dock', projectId: targetProjectId, rect: webSlotRect() };
  if (ws.workspaceId) payload.workspaceId = ws.workspaceId;
  if (ws.rootPath) payload.workspaceRoot = ws.rootPath;
  void api.projectWeb(payload).then(applyWebState).catch(() => {});
  if (projectSelectOpen) closeProjectSelect({ clearSearch: Boolean(options && options.clearSearch) });
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  document.body.classList.add('is-web-shown');
  renderTabs();
  webDockedProjectId = targetProjectId;
  const payload = { op: 'dock', projectId: targetProjectId, rect: webSlotRect() };
  if (ws.workspaceId) payload.workspaceId = ws.workspaceId;
  if (ws.rootPath) payload.workspaceRoot = ws.rootPath;
  void api.projectWeb(payload).then(applyWebState).catch(() => {});
=======
  return rows
    .map((row, index) => ({ row, index, rank: rank(row) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.row);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
}

<<<<<<< HEAD
function selectWebForProject(projectId, options) {
  if (!api || !api.projectWeb || !projectId) return;
  const shown = stripGroupsByKey.get(stripShownGroupKey);
  const key = shown && shown.projectId === projectId
    ? [stripShownGroupKey, shown]
    : [...stripGroupsByKey.entries()].find(([, g]) => g.projectId === projectId);
  if (!key) {
    for (const group of stripGroupsByKey.values()) {
      const ws = Array.isArray(group.workspaces)
        ? group.workspaces.find((item) => item.projectId === projectId)
        : null;
      if (ws) {
        selectWebForWorkspace(group.projectId, ws, options);
        return;
      }
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function selectWebForProject(projectId) {
  if (!api || !api.projectWeb || !projectId) return;
  const shown = stripGroupsByKey.get(stripShownGroupKey);
  const key = shown && shown.projectId === projectId
    ? [stripShownGroupKey, shown]
    : [...stripGroupsByKey.entries()].find(([, g]) => g.projectId === projectId);
  if (!key) {
    for (const group of stripGroupsByKey.values()) {
      const ws = Array.isArray(group.workspaces)
        ? group.workspaces.find((item) => item.projectId === projectId)
        : null;
      if (ws) {
        selectWebForWorkspace(group.projectId, ws);
        return;
      }
=======
/** Dispose everything a pane owns. Bumping the epoch retires a hydration still in flight. */
function removeSplitPane(pane) {
  pane.released = true;
  pane.hydrationEpoch += 1;
  pane.activeHydratingEpoch = null;
  pane.liveQueue = [];
  pane.lastRenderedSeq = 0;
  pane.syncState = 'READY';
  pane.isFetchingDelta = false;
  pane.pendingWriteAckSeq = 0;
  pane.lastAckedSeq = 0;
  try {
    if (pane.writeTarget && window.globalTerminalWriteDispatcher) window.globalTerminalWriteDispatcher.cancel(pane.writeTarget);
  } catch {}
  pane.writeTarget = null;
  try { pane.webLinksAddon?.dispose(); } catch {}
  try { pane.fileLinksProvider?.dispose(); } catch {}
  releasePaneWebgl(pane);
  try { pane.fit?.dispose?.(); } catch {}
  try { pane.term.dispose(); } catch {}
  try { pane.paneEl.remove(); } catch {}
  splitPanes.delete(pane.id);
  splitPaneOrder = splitPaneOrder.filter((id) => id !== pane.id);
  if (splitFocusedId === pane.id) splitFocusedId = '';
}

/** Remove the lower row and its divider and give the main pane the whole canvas back. */
function tearDownSplitRegion() {
  if (splitting) {
    splitting = false;
    splitDividerEl?.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    mainPane.style.pointerEvents = '';
    if (splitRafId) {
      cancelAnimationFrame(splitRafId);
      splitRafId = null;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    }
<<<<<<< HEAD
    // No Web state yet (zero tabs, never docked): Main creates the shell on dock, so the row
    // switches to its OWN hub instead of leaving the previous project's Web tab shown.
    stripSelectedGroupKey = PROJECT_GROUP_PREFIX + projectId;
  } else {
    stripSelectedGroupKey = key[0];
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    return;
=======
  }
  endSplitPaneDrag();
  splitRowEl?.remove();
  splitDividerEl?.remove();
  splitRowEl = null;
  splitDividerEl = null;
  splitBaseId = '';
  splitFocusedId = '';
  container.classList.remove('split');
  mainPane.style.flex = '1 1 100%';
  mainPane.style.height = '';
  mainPane.style.minHeight = '0';
  mainPane.style.maxHeight = '';
  scheduleFitTerminal(60);
}

/** Unmount one split pane; the other panes of the row stay mounted. */
function unmountSplit(sessionId) {
  const pane = splitPanes.get(sessionId);
  if (!pane) return;
  // The split itself is gone, so its width goes with it; leaving a base keeps every width.
  sessionSplitPaneWidths.get(splitBaseId)?.delete(sessionId);
  removeSplitPane(pane);
  if (splitPanes.size === 0) tearDownSplitRegion();
  else layoutSplitRegion();
  updateSplitButton();
  syncTerminalCursorBlink();
}

function unmountAllSplits() {
  for (const pane of Array.from(splitPanes.values())) removeSplitPane(pane);
  tearDownSplitRegion();
  updateSplitButton();
  syncTerminalCursorBlink();
}

function ensureSplitRegion() {
  if (splitRowEl) return;
  container.classList.add('split');
  splitRowEl = document.createElement('div');
  splitRowEl.id = 'terminal-split';
  splitDividerEl = document.createElement('div');
  splitDividerEl.id = 'terminal-divider';
  // The main pane is normally already the container's first child and must stay put: appending it
  // again detaches and re-inserts it, which blurs the xterm the user is typing in (an agent's first
  // split under the user's tab took the keyboard that way). It is placed only when it is elsewhere.
  if (mainPane.parentNode !== container) container.prepend(mainPane);
  container.append(splitDividerEl, splitRowEl);
}

/**
 * Mount one split session as a pane of the lower row, appended after the panes already there.
 * Mounting a pane that exists only re-hydrates it when the snapshot is newer than what it rendered.
 * `focus` moves keyboard focus into the pane; a push-driven mount never steals focus.
 */
function mountSplit(sessionId, snapshot = undefined, snapshotSeq = undefined, focus = false) {
  if (!sessionId) return;
  const existing = splitPanes.get(sessionId);
  if (existing) {
    setPaneWebgl(existing, true);
    if (typeof snapshotSeq === 'number' && snapshotSeq > existing.lastRenderedSeq) {
      void atomicHydrateSplitPane(existing, snapshot, snapshotSeq);
    }
    if (focus) requestAnimationFrame(() => focusSplitPane(sessionId));
    return;
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  }
<<<<<<< HEAD
  webSelectedWorkspace = null;
  webSelectedProjectId = projectId;
  document.body.classList.add('is-web-shown');
  renderTabs();
  webDockedProjectId = projectId;
  if (typeof renderForMeLockUi === 'function') renderForMeLockUi();
  void api.projectWeb({ op: 'dock', projectId, rect: webSlotRect() }).then(applyWebState).catch(() => {});
  if (projectSelectOpen) closeProjectSelect({ clearSearch: Boolean(options && options.clearSearch) });
}
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  webSelectedWorkspace = null;
  stripSelectedGroupKey = key[0];
  webSelectedProjectId = projectId;
  document.body.classList.add('is-web-shown');
  renderTabs();
  webDockedProjectId = projectId;
  void api.projectWeb({ op: 'dock', projectId, rect: webSlotRect() }).then(applyWebState).catch(() => {});
}
=======
  const baseId = findSession(sessionId)?.splitOf || activeId;
  if (splitBaseId && splitBaseId !== baseId) unmountAllSplits();
  splitBaseId = baseId;
  ensureSplitRegion();
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)

<<<<<<< HEAD
function clearWebSelection(skipHide, skipRender) {
  if (!webSelectedProjectId && !webDockedProjectId && !webSelectedWorkspace) return;
  if (projectSelectOpen) closeProjectSelect({ clearSearch: false });
  const docked = webDockedProjectId;
  webSelectedProjectId = '';
  webDockedProjectId = '';
  webSelectedWorkspace = null;
  webOverlayActive = false;
  try { document.documentElement?.classList?.remove('is-web-overlay'); } catch {}
  document.body.classList.remove('is-web-shown');
  if (typeof renderForMeLockUi === 'function') renderForMeLockUi();
  if (docked && !skipHide && api && api.projectWeb) {
    void api.projectWeb({ op: 'hide', projectId: docked }).then(applyWebState).catch(() => {});
  }
  if (!skipRender) renderTabs();
}
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function clearWebSelection(skipHide, skipRender) {
  if (!webSelectedProjectId && !webDockedProjectId && !webSelectedWorkspace) return;
  const docked = webDockedProjectId;
  webSelectedProjectId = '';
  webDockedProjectId = '';
  webSelectedWorkspace = null;
  webOverlayHidden = false;
  document.body.classList.remove('is-web-shown');
  if (docked && !skipHide && api && api.projectWeb) {
    void api.projectWeb({ op: 'hide', projectId: docked }).then(applyWebState).catch(() => {});
  }
  if (!skipRender) renderTabs();
}
=======
  const paneEl = document.createElement('div');
  paneEl.className = 'terminal-split-pane';
  paneEl.setAttribute('data-session-id', sessionId);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)

<<<<<<< HEAD
let webOverlayActive = false;
const WEB_OVERLAY_SELECTOR = '[role="dialog"], [aria-modal="true"], [role="menu"], .tab-context-menu, .project-select-popover.is-open';
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
let webOverlayHidden = false;
const WEB_OVERLAY_SELECTOR = '[role="dialog"], [aria-modal="true"], [role="menu"], .tab-context-menu';
=======
  const headerEl = document.createElement('div');
  headerEl.className = 'split-pane-header';
  const titleEl = document.createElement('div');
  titleEl.className = 'split-pane-title';
  const iconEl = document.createElement('span');
  iconEl.className = 'split-pane-icon';
  iconEl.innerHTML = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="4 5 8 8 4 11"/><line x1="9" y1="11" x2="13" y2="11"/></svg>';
  const labelEl = document.createElement('span');
  labelEl.className = 'split-pane-label';
  const badgeEl = document.createElement('span');
  badgeEl.className = 'split-pane-role-badge';
  titleEl.append(iconEl, labelEl, badgeEl);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'split-pane-close-btn';
  closeBtn.textContent = '✕';
  headerEl.append(titleEl, closeBtn);
  const hostEl = document.createElement('div');
  hostEl.className = 'terminal-split-pane-host';
  paneEl.append(headerEl, hostEl);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)

  // The main pane may itself be a sleeping session (its split sibling outlives
  // the parent's sleep). Never materialize a pane for it here.
  const mainItem = isSessionSleeping(activeId) ? null : terminalPool.get(activeId);
  const term = new Terminal(createTerminalOptions({
    cols: (mainItem && mainItem.term && mainItem.term.cols) || 120,
    rows: getInitialSplitRows(mainItem?.term),
  }));
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  const pane = {
    id: sessionId,
    isSplitPane: true,
    role: '',
    paneEl,
    labelEl,
    badgeEl,
    closeBtn,
    hostEl,
    term,
    fit,
    webglAddon: null,
    webLinksAddon: null,
    fileLinksProvider: null,
    writeTarget: null,
    released: false,
    isUserScrolledUp: false,
    isProgrammaticScroll: false,
    lastRenderedSeq: 0,
    sessionGeneration: 0,
    hydrationEpoch: 0,
    activeHydratingEpoch: null,
    liveQueue: [],
    syncState: 'READY',
    isFetchingDelta: false,
    pendingWriteAckSeq: 0,
    lastAckedSeq: 0,
    gapCount: 0,
    resyncCount: 0,
    degradedCount: 0,
  };
  splitPanes.set(sessionId, pane);
  splitPaneOrder.push(sessionId);
  layoutSplitRow();
  term.open(hostEl);
  setPaneWebgl(pane, true);
  pane.webLinksAddon = attachTerminalLinkHandlers(term, () => sessionId);
  pane.fileLinksProvider = attachFileLinksProvider(term, () => sessionId);
  setupTerminalClipboard(term);

<<<<<<< HEAD
function syncWebOverlay() {
  const hasOverlay = projectSelectOpen || managerOverlayOpen();
  const shouldOverlayWeb = hasOverlay && Boolean(webDockedProjectId);
  try {
    document.documentElement?.classList?.toggle('is-web-overlay', shouldOverlayWeb);
  } catch {}
  if (!webDockedProjectId || !api || !api.projectWeb) {
    webOverlayActive = false;
    return;
  }
  if (shouldOverlayWeb === webOverlayActive) return;
  webOverlayActive = shouldOverlayWeb;
  void api.projectWeb({ op: 'overlay', active: shouldOverlayWeb }).catch(() => {});
}
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function syncWebOverlay() {
  if (!webDockedProjectId || !api || !api.projectWeb) return;
  const open = managerOverlayOpen();
  if (open === webOverlayHidden) return;
  webOverlayHidden = open;
  if (open) void api.projectWeb({ op: 'hide', projectId: webDockedProjectId }).catch(() => {});
  else void api.projectWeb({ op: 'dock', projectId: webDockedProjectId, rect: webSlotRect() }).catch(() => {});
}
=======
  term.onData((data) => {
    const act = sessionActivity.get(sessionId);
    if (act && act.isWaiting) {
      act.isWaiting = false;
      updateTabActivityUi(sessionId);
    }
    // A session can fall asleep while still mounted in a split pane; a keystroke
    // is then a wake request rather than input to a released PTY. The awake path
    // keeps its direct forward.
    if (isSessionSleeping(sessionId)) {
      wakeSleepingSession(sessionId, data);
      return;
    }
    api?.sendTerminalInputTo(sessionId, data);
  });
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)

<<<<<<< HEAD
function scheduleWebRect() {
  if (!webDockedProjectId || webRectFrame) return;
  webRectFrame = requestAnimationFrame(() => {
    webRectFrame = 0;
    if (webDockedProjectId) {
      void api?.projectWeb?.({ op: 'rect', projectId: webDockedProjectId, rect: webSlotRect() });
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
function scheduleWebRect() {
  if (!webDockedProjectId || webOverlayHidden || webRectFrame) return;
  webRectFrame = requestAnimationFrame(() => {
    webRectFrame = 0;
    if (webDockedProjectId && !webOverlayHidden) {
      void api?.projectWeb?.({ op: 'rect', projectId: webDockedProjectId, rect: webSlotRect() });
=======
  term.onScroll(() => {
    if (pane.released || pane.isProgrammaticScroll) return;
    if (term.buffer?.active) {
      pane.isUserScrolledUp = !viewportAtBottom(term);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    }
  });

<<<<<<< HEAD
let webDockWired = false;
function wireWebDock() {
  if (webDockWired || !isSharedManagerShell() || !api || !api.projectWeb) return;
  webDockWired = true;
  if (typeof ResizeObserver === 'function' && container) {
    new ResizeObserver(scheduleWebRect).observe(container);
  }
  window.addEventListener('resize', () => {
    scheduleWebRect();
    if (projectSelectOpen) positionProjectSelectPopover();
  });
  let overlayFrame = 0;
  if (typeof MutationObserver === 'function' && document.body) {
    new MutationObserver(() => {
      if (!webDockedProjectId || overlayFrame) return;
      overlayFrame = requestAnimationFrame(() => { overlayFrame = 0; syncWebOverlay(); });
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  }
  api.onProjectWebEvent?.((event) => {
    if (!event) return;
    if (event.kind === 'select' && typeof event.projectId === 'string') selectWebForProject(event.projectId);
    else if (event.kind === 'state') applyWebState(event);
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
let webDockWired = false;
function wireWebDock() {
  if (webDockWired || !isSharedManagerShell() || !api || !api.projectWeb) return;
  webDockWired = true;
  if (typeof ResizeObserver === 'function' && container) {
    new ResizeObserver(scheduleWebRect).observe(container);
  }
  window.addEventListener('resize', scheduleWebRect);
  let overlayFrame = 0;
  if (typeof MutationObserver === 'function' && document.body) {
    new MutationObserver(() => {
      if (!webDockedProjectId || overlayFrame) return;
      overlayFrame = requestAnimationFrame(() => { overlayFrame = 0; syncWebOverlay(); });
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  }
  api.onProjectWebEvent?.((event) => {
    if (!event) return;
    if (event.kind === 'select' && typeof event.projectId === 'string') selectWebForProject(event.projectId);
    else if (event.kind === 'state') applyWebState(event);
=======
  paneEl.addEventListener('focusin', () => focusSplitPane(sessionId));
  hostEl.addEventListener('click', () => focusSplitPane(sessionId));
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void closeSplitPane(pane);
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
  });

  refreshSplitPaneHeader(pane);
  if (focus || !splitPanes.has(splitFocusedId)) splitFocusedId = sessionId;
  layoutSplitRegion();
  void atomicHydrateSplitPane(pane, snapshot, snapshotSeq);
  updateSplitButton();
  if (focus) requestAnimationFrame(() => focusSplitPane(sessionId));
}

/**
 * Close one pane from its header. Closing a sync pane kills the theme watcher it hosts, so that one
 * asks first. Main closes exactly this split; the pane unmounts as soon as the call returns.
 */
async function closeSplitPane(pane) {
  if (!api) return;
  const role = findSession(pane.id)?.role || pane.role;
  if (role === 'sync' && !window.confirm('Đóng terminal đồng bộ này sẽ dừng watcher. Tiếp tục?')) return;
  await api.unsplitTerminal?.(pane.id);
  unmountSplit(pane.id);
}

/**
 * Make the lower row show exactly the splits of the active base session, in `splitRowsOf` order:
 * panes for new splits are mounted, panes whose split vanished are unmounted, and the surviving
 * panes stay mounted (never re-created) and are only moved when the order changes.
 */
function reconcileSplitPanes() {
  const rows = activeId && findSession(activeId) ? splitRowsOf(activeId) : [];
  const wanted = new Set(rows.map((row) => row.id));
  // Leaving a base retires its whole row at once: removing the panes one by one would re-weight
  // (and so forget) the widths of a base that is merely not on screen.
  if (splitBaseId && splitBaseId !== activeId) unmountAllSplits();
  for (const id of Array.from(splitPaneOrder)) {
    if (!wanted.has(id)) unmountSplit(id);
  }
  // A split that vanished while its base was off screen leaves a stale width behind.
  const storedWidths = activeId && findSession(activeId) ? sessionSplitPaneWidths.get(activeId) : undefined;
  if (storedWidths) {
    for (const id of Array.from(storedWidths.keys())) {
      if (!wanted.has(id)) storedWidths.delete(id);
    }
  }
  for (const row of rows) {
    mountSplit(row.id, row.buffer, row.snapshotThroughSeq || 0);
  }
  const order = rows.map((row) => row.id);
  if (order.length > 0 && order.join('\n') !== splitPaneOrder.join('\n')) {
    splitPaneOrder = order;
    layoutSplitRegion();
  }
  for (const pane of splitPanes.values()) refreshSplitPaneHeader(pane);
  updateSplitButton();
  refreshSpaceSplitsFor(activeId);
  updateSpaceSplitsButton();
}

/**
 * The toggle behind the split button and the tab context menu: close the base's manual split when it
 * has one (sync panes stay), otherwise create it. Main closes exactly the manual split it is handed.
 */
async function toggleManualSplit(baseId) {
  const manualId = manualSplitIdOf(baseId);
  if (manualId) {
    await api.unsplitTerminal?.(manualId);
    unmountSplit(manualId);
    return;
  }
  const mainItem = isSessionSleeping(baseId) ? null : terminalPool.get(baseId);
  const targetCols = (mainItem && mainItem.term && mainItem.term.cols) || 120;
  const targetRows = getInitialSplitRows(mainItem?.term);
  const newSplitId = await api.splitTerminal(baseId, { cols: targetCols, rows: targetRows });
  if (newSplitId && activeId === baseId) mountSplit(newSplitId, undefined, undefined, true);
}

// Split Toggle Button
if (splitButton) {
  splitButton.onclick = async () => {
    if (!activeId || !api || splitButton.disabled) return;
    if (isSessionSleeping(activeId)) {
      // Splitting needs two live PTYs. Wake the session instead of building a
      // pane behind the user's back; the split can be re-requested once awake.
      wakeSleepingSession(activeId, '');
      return;
    }
    splitButton.disabled = true;
    try {
      await toggleManualSplit(activeId);
    } catch (err) {
      console.error('[Terminal] Split toggle failed:', err);
    } finally {
      splitButton.disabled = false;
    }
  };
}

function refreshSpaceSplitsFor(baseId) {
  if (!spaceSplitsButton || typeof api?.getSpaceSplits !== 'function') return;
  const base = baseId ? findSession(baseId) : null;
  // Until the base's row has arrived there is nothing to ask about; the next broadcast retries.
  const target = base && !base.splitOf ? baseId : '';
  if (target === spaceSplitsQueriedFor) return;
  spaceSplitsQueriedFor = target;
  spaceSplitsInfo = null;
  const seq = ++spaceSplitsRequestSeq;
  if (!target) return;
  Promise.resolve(api.getSpaceSplits(target)).then((res) => {
    if (seq !== spaceSplitsRequestSeq) return;
    spaceSplitsInfo = res && res.ok === true && Array.isArray(res.splits) && res.splits.length > 0
      ? { baseId: target, splits: res.splits }
      : { baseId: target, reason: SPACE_REFUSAL_TEXT[res?.reason] || res?.message || 'không đọc được space.json' };
    // The declared order may move panes: re-lay the row when it is the one on screen.
    if (target === activeId) reconcileSplitPanes();
    else updateSpaceSplitsButton();
  }, (err) => {
    if (seq === spaceSplitsRequestSeq) spaceSplitsInfo = { baseId: target, reason: bridgeErrorText(err) };
    updateSpaceSplitsButton();
  });
}

/** How many of the declared splits already have a live pane under the base. */
function openDeclaredSplitCount(info) {
  const declared = new Set(info.splits.map((s) => s.id));
  return splitRowsOf(info.baseId).filter((row) =>
    declared.has(row.spaceTerminalId) && (!row.state || row.state === 'running' || row.state === 'sleeping')).length;
}

/**
 * The button is always shown so it can be found; it is dimmed (`aria-disabled`) and its title says
 * why while the active terminal's Space declares no split for it.
 */
function updateSpaceSplitsButton() {
  if (!spaceSplitsButton) return;
  const info = spaceSplitsInfo && spaceSplitsInfo.baseId === activeId ? spaceSplitsInfo : null;
  const splits = info && Array.isArray(info.splits) ? info.splits : null;
  spaceSplitsButton.setAttribute('aria-disabled', splits ? 'false' : 'true');
  if (!splits) {
    spaceSplitsButton.classList.toggle('active', false);
    spaceSplitsButton.title = info && info.reason
      ? `Split của Space (.antifan/space.json): ${info.reason}`
      : 'Mở các split khai báo trong .antifan/space.json của dự án';
  } else {
    const labels = splits.map((s) => s.label).join(', ');
    const complete = openDeclaredSplitCount(info) >= splits.length;
    spaceSplitsButton.classList.toggle('active', complete);
    spaceSplitsButton.title = complete
      ? `Các split của Space đã mở (${labels})`
      : `Mở ${splits.length} split của Space bên dưới: ${labels}`;
  }
  spaceSplitsButton.setAttribute('aria-label', spaceSplitsButton.title);
}

/**
 * Open the splits the Space declares under this base terminal. Same consent as opening the whole
 * Space: Main lists the exact commands first and the confirming call echoes the hash it showed.
 */
async function openSpaceSplitsFor(baseId) {
  let result = await api.openSpaceSplits(baseId);
  if (result && result.ok === false && result.reason === 'NEEDS_CONFIRM') {
    const lines = result.commands.map((c) => `  ${c.label}: ${c.command}`).join('\n');
    if (!window.confirm(`Các split này sẽ chạy lệnh sau trong Terminal:\n\n${lines}\n\nTiếp tục?`)) return;
    result = await api.openSpaceSplits(baseId, result.hash);
  }
  if (result && result.ok === true) {
    const skipped = Array.isArray(result.syncDuplicates) ? result.syncDuplicates : [];
    const dupNote = skipped.length
      ? ` - bỏ qua ${skipped.length} watcher sync trùng theme (đang chạy: ${skipped.map((d) => d.duplicate.label).join(', ')})`
      : '';
    showTerminalNotice(`Split của Space: +${result.terminalsOpened} mới (đã có: ${result.terminalsReused})${dupNote}`);
    return;
  }
  const detail = result && Array.isArray(result.errors) && result.errors.length
    ? `${result.errors[0].path}: ${result.errors[0].message}`
    : '';
  showTerminalNotice(`Không mở được split của Space: ${SPACE_REFUSAL_TEXT[result?.reason] || result?.message || 'lỗi'}${detail ? ` (${detail})` : ''}`);
}

if (spaceSplitsButton) {
  spaceSplitsButton.onclick = async () => {
    if (!activeId || !api || spaceSplitsButton.disabled || typeof api.openSpaceSplits !== 'function') return;
    const baseId = activeId;
    spaceSplitsButton.disabled = true;
    try {
      await openSpaceSplitsFor(baseId);
    } catch (err) {
      showTerminalNotice(`Không mở được split của Space: ${bridgeErrorText(err)}`);
    } finally {
      spaceSplitsButton.disabled = false;
      // space.json may have changed since it was last read: ask again for this base.
      if (spaceSplitsQueriedFor === baseId) spaceSplitsQueriedFor = '';
      refreshSpaceSplitsFor(activeId);
    }
  };
}

/**
 * Category picker: a detached popover re-parented to the anchor's rect, click-outside
 * dismissal on the next tick, and the authoritative value coming from main's `session`
 * broadcast.
 */
function showCategoryPicker(sessionId, anchorEl) {
  const popover = document.getElementById('categoryPickerPopover');
  if (!popover) return;

  const session = findSession(sessionId);
  const current = (session && typeof session.category === 'string') ? session.category.trim() : '';

  popover.innerHTML = '';
  popover.setAttribute('data-active-session-id', sessionId);

  const header = document.createElement('div');
  header.className = 'terminal-category-picker-header';
  header.textContent = 'Đặt nhóm cho Terminal này';
  popover.appendChild(header);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'terminal-category-picker-input';
  input.placeholder = 'Tên nhóm… (Enter để lưu)';
  input.value = current;
  input.spellcheck = false;
  popover.appendChild(input);

  // Reuse categories already in use so grouping stays consistent and typo-free.
  // Explicitly created groups are offered too, even when empty: otherwise a group
  // that exists only in the registry could never be assigned from here.
  const known = terminalCategories.slice();
  for (const s of (Array.isArray(sessions) ? sessions : [])) {
    const c = (s && typeof s.category === 'string') ? s.category.trim() : '';
    if (c && !known.includes(c)) known.push(c);
  }
  if (known.length > 0) {
    known.forEach((name) => {
      const item = document.createElement('div');
      item.className = `terminal-category-picker-item${name === current ? ' active' : ''}`;
      item.setAttribute('data-category', name);
      const dot = document.createElement('span');
      dot.className = 'terminal-category-picker-dot';
      dot.style.background = categoryColorOf(name);
      const label = document.createElement('span');
      label.className = 'terminal-category-picker-name';
      label.textContent = name;
      item.append(dot, label);
      item.title = `Gán tab này vào nhóm "${name}"`;
      item.onclick = (ev) => {
        ev.stopPropagation();
        applyCategoryToSession(sessionId, name, popover);
      };
      popover.appendChild(item);
    });
  }

  const clearItem = document.createElement('div');
  clearItem.className = 'terminal-category-picker-item clear';
  clearItem.setAttribute('data-category-clear', '1');
  clearItem.textContent = '✕ Bỏ nhóm (Uncategorised)';
  clearItem.title = 'Đưa tab về nhóm "Chưa phân nhóm"';
  clearItem.onclick = (ev) => {
    ev.stopPropagation();
    applyCategoryToSession(sessionId, '', popover);
  };
  popover.appendChild(clearItem);

  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      applyCategoryToSession(sessionId, input.value, popover);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      popover.style.display = 'none';
    }
  });

  const rect = anchorEl.getBoundingClientRect();
  popover.style.display = 'block';
  popover.style.left = `${Math.max(10, Math.min(window.innerWidth - 240, rect.left))}px`;
  popover.style.top = `${rect.bottom + 4}px`;

  const closeHandler = (e) => {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.style.display = 'none';
      document.removeEventListener('click', closeHandler);
    }
  };
  setTimeout(() => document.addEventListener('click', closeHandler), 10);

  try { input.focus(); } catch {}
}

/**
 * Optimistically move a session into a category and hand it to main. The local
 * mutation only repaints immediately; the `session` broadcast that follows is
 * what the grouping is really derived from.
 */
function applyCategoryToSession(sessionId, rawCategory, popover) {
  // A pane has no group of its own: the group chosen for a pane is the group of the tab
  // that owns it, so the whole family moves and the sidebar can never show a pane filed
  // somewhere its parent is not.
  const baseId = findSession(sessionId)?.splitOf || sessionId;
  const category = typeof rawCategory === 'string' ? rawCategory.trim() : '';
  if (popover) popover.style.display = 'none';
  // A name typed here becomes a durable group, not just a value on one tab, so it is
  // registered in the group list as well and survives that tab being closed.
  const isNewName = Boolean(category)
    && !terminalCategories.some((name) => name.toLowerCase() === category.toLowerCase());
  if (isNewName) terminalCategories.push(category);
  const session = findSession(baseId);
  if (session) session.category = category || undefined;
  if (Array.isArray(sessions)) {
    for (const s of sessions) {
      if (s && s.splitOf === baseId) s.category = category || undefined;
    }
  }
  if (typeof renderTabs === 'function') renderTabs();
  if (isNewName) persistTerminalTabPrefs();
  try {
    api?.setCategory?.(baseId, category || undefined);
  } catch {}
}

// ---------------------------------------------------------------------------
// Moving a terminal to a project (capsule).
//
// A terminal is owned by the window it runs in, and only Main moves it. The assignment is two
// calls on purpose: the route that performs the move never opens a window, so the target
// project has to be opened first — otherwise the move is refused as "no live window owns that
// project" however many times it is retried. Nothing here reports success that Main did not
// answer.
// ---------------------------------------------------------------------------

/** How many rows the picker paints at once. The store holds hundreds of capsules, and a
 *  filtered list is what the field is for; the remainder is named in the hint instead of
 *  being silently dropped. */
const CAPSULE_PICKER_MAX_ROWS = 80;

/** Sessions with an assignment round-trip in flight, so a second pick cannot fire a
 *  second move for the same terminal while the first is still being answered. */
const capsuleAssignmentsInFlight = new Set();

/** Closes the picker view that is open, if any. Every open replaces the shared popover element,
 *  so the previous view's document listeners are released here instead of being left attached to
 *  a surface whose nodes no longer exist. */
let activeCapsulePickerClose = null;

/** Main's refusal codes, in the user's language. Anything unnamed is shown verbatim
 *  rather than replaced by a guess. */
const ASSIGN_REFUSAL_TEXT = {
  INVALID_PAYLOAD: 'Yêu cầu chuyển Terminal không hợp lệ',
  PROJECT_UNAVAILABLE: 'Dự án không còn tồn tại hoặc hồ sơ workspace đang bị trùng, chưa xác định được đích',
  TARGET_WINDOW_ABSENT: 'Cửa sổ của dự án đích chưa mở',
  UNKNOWN_SESSION: 'Terminal này đã đóng hoặc không còn tồn tại',
  TRANSFER_UNAVAILABLE: 'Tiến trình hiện tại không chuyển được Terminal',
  MANAGER_AGENT_SESSION_READ_ONLY: 'Terminal do agent sở hữu chỉ được xem, không chuyển được',
  RUNTIME_DRAINING: 'Ứng dụng đang thoát nên không nhận thêm yêu cầu',
  TARGET_STALE: 'Cửa sổ đích vừa đóng',
};

function assignRefusalText(reason, message) {
  if (typeof reason === 'string' && ASSIGN_REFUSAL_TEXT[reason]) return ASSIGN_REFUSAL_TEXT[reason];
  if (typeof message === 'string' && message) return message;
  if (typeof reason === 'string' && reason) return reason;
  return 'không rõ nguyên nhân';
}

/** The message of whatever a rejected bridge call threw, as text. The `message` property is
 *  read rather than trusted to `instanceof`: an error raised on the other side of the isolated
 *  world is not an instance of this realm's `Error`, and `String(err)` would prefix it with
 *  "Error:" — text meant for the user, not for a log. */
function bridgeErrorText(err) {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

/** The project whose window has to exist before a capsule can receive a terminal. */
function capsuleProjectIdOf(entry) {
  return entry && typeof entry.projectId === 'string' ? entry.projectId.trim() : '';
}

/**
 * True when an agent, not a window, owns the session and still holds it. Those rows are readable
 * from any shell — the manager included — but are never moved to another project. Main stamps
 * `agentHeld: false` once no tab holds the shell any more (its agent is gone); such a row is no
 * agent's to protect, so it gets the controls of any other row and Main's gate admits them.
 */
function isAgentOwnedSession(session) {
  return Boolean(session && typeof session.ownerKey === 'string' && session.ownerKey.startsWith('agent:') && session.agentHeld !== false);
}

/** Capsule names in the order a Vietnamese reader expects, with a plain fallback for a
 *  process whose collation data is unavailable. */
function compareCapsuleNames(a, b) {
  try {
    return a.name.localeCompare(b.name, 'vi', { sensitivity: 'base', numeric: true });
  } catch {
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
  }
}


/**
 * "Dự án mới từ thư mục này": resolve the session's own folder to a project, open it, then
 * hand the session to that project's window. The folder on the wire is the session row's —
 * a generic picker could attach the terminal to a project it was never running in.
 */
async function assignSessionToNewProjectFromFolder(sessionId) {
  const baseId = findSession(sessionId)?.splitOf || sessionId;
  const session = findSession(baseId);
  const folder = typeof session?.folderPath === 'string' ? session.folderPath.trim() : '';
  if (!folder) {
    showTerminalNotice('Terminal này không biết đang chạy trong thư mục nào', true);
    return;
  }
  if (capsuleAssignmentsInFlight.has(baseId)) return;
  if (!api?.openProjectFromFolder) {
    showTerminalNotice('Không thể mở dự án: preload thiếu openProjectFromFolder', true);
    return;
  }
  capsuleAssignmentsInFlight.add(baseId);
  showTerminalNotice(`Đang mở dự án của thư mục ${folder}…`, false);
  try {
    const result = await api.openProjectFromFolder(folder);
    if (!result || (result.status !== 'OPENED' && result.status !== 'FOCUSED')) {
      if (result && result.status !== 'CANCELLED') {
        showTerminalNotice(projectOpenFailureText(result.reason), true);
      }
      return;
    }
    const projectId = typeof result.projectId === 'string' ? result.projectId : '';
    if (!projectId) {
      showTerminalNotice('Dự án mở nhưng không rõ định danh', true);
      return;
    }
    const assign = await api.assignTerminalProject?.(baseId, projectId);
    if (!assign || assign.ok !== true) {
      showTerminalNotice(assignRefusalText(assign && assign.reason, assign && assign.message), true);
      return;
    }
    showTerminalNotice(`Đã gắn "${(session && session.name) || baseId}" vào dự án`, false);
  } catch (err) {
    showTerminalNotice(`Không gắn được dự án: ${bridgeErrorText(err)}`, true);
  } finally {
    capsuleAssignmentsInFlight.delete(baseId);
  }
}

/**
 * The searchable project picker.
 *
 * Uses the same Main-owned project inventory as Open Project, never the historical
 * capsule store. Main reports whether each project's ownership can be resolved safely.
 */
function showCapsulePicker(sessionId, anchorEl, options) {
  const popover = document.getElementById('capsulePickerPopover');
  if (!popover) return;

  const session = findSession(sessionId);
  const currentCapsuleId = capsuleIdOf(session);
  const currentOwner = typeof session?.ownerKey === 'string' ? session.ownerKey : '';
  const currentProjectId = currentOwner.startsWith('project:') ? currentOwner.slice('project:'.length) : '';
  // `newFromFolder` pins the folder-scoped open on top of the inventory: the triage row's
  // "Gắn vào…" offers it, and its answer is the session's own folder — never a guess.
  const opts = options && typeof options === 'object' ? options : {};
  const newFromFolder = Boolean(opts.newFromFolder) && typeof api?.openProjectFromFolder === 'function';

  if (activeCapsulePickerClose) activeCapsulePickerClose();
  popover.innerHTML = '';
  // `innerHTML = ''` is the browser's own clear; detaching the children as well is what keeps a
  // DOM that does not implement the parse step (the test harness's stub) from accumulating the
  // previous view's nodes behind the new one, where a query would find the stale input.
  while (popover.firstChild) popover.removeChild(popover.firstChild);
  popover.setAttribute('data-active-session-id', sessionId);

  const header = document.createElement('div');
  header.className = 'terminal-capsule-picker-header';
  header.textContent = 'Chuyển Terminal sang Dự án';
  popover.appendChild(header);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'terminal-capsule-picker-input';
  input.placeholder = 'Tìm dự án… (tên hoặc đường dẫn)';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Tìm dự án để chuyển Terminal');
  popover.appendChild(input);

  const hint = document.createElement('div');
  hint.className = 'terminal-capsule-picker-hint';
  popover.appendChild(hint);

  const list = document.createElement('div');
  list.className = 'terminal-capsule-picker-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Danh sách dự án');
  popover.appendChild(list);
  if (newFromFolder) {
    const folderItem = document.createElement('div');
    folderItem.className = 'terminal-capsule-picker-item terminal-capsule-picker-new-folder';
    folderItem.setAttribute('role', 'option');
    folderItem.setAttribute('aria-selected', 'false');
    folderItem.textContent = 'Dự án mới từ thư mục này';
    folderItem.title = 'Mở (hoặc tạo) dự án đúng thư mục Terminal đang chạy, rồi gắn nó vào';
    folderItem.onclick = (ev) => {
      ev.stopPropagation();
      close();
      void assignSessionToNewProjectFromFolder(sessionId);
    };
    popover.appendChild(folderItem);
  }

  let entries = [];
  /** Rows that can actually be picked this paint, in paint order. */
  let pickable = [];
  let highlighted = -1;
  let closed = false;

  const setHint = (text) => {
    if (hint.textContent !== text) hint.textContent = text;
  };

  /** Empty the row list. Same reasoning as the popover's own clear: repainting on every
   *  keystroke must not leave the previous rows behind in a DOM without `innerHTML`'s
   *  parse step, where they would still be queryable. */
  const clearList = () => {
    list.innerHTML = '';
    while (list.firstChild) list.removeChild(list.firstChild);
  };

  const isCurrentEntry = (entry) => currentProjectId
    ? entry.projectId === currentProjectId
    : Boolean(currentCapsuleId && entry.id === currentCapsuleId);
  const isPickableEntry = (entry) => !isCurrentEntry(entry) && Boolean(entry.projectId) && entry.canAssignTerminal !== false;

  const clearHighlight = () => {
    highlighted = -1;
    for (const row of pickable) {
      row.item.classList.remove('is-highlighted');
      row.item.setAttribute('aria-selected', 'false');
    }
  };

  const paintError = (text) => {
    clearList();
    pickable = [];
    highlighted = -1;
    const item = document.createElement('div');
    item.className = 'terminal-capsule-picker-item is-error';
    item.textContent = text;
    list.appendChild(item);
    setHint('Không đọc được danh sách dự án');
  };

  const paint = () => {
    const tokens = parseSearchTokens(input.value);
    const query = input.value.trim();
    const matched = entries.filter((entry) => tokens.every((token) => tokenMatchesHaystack(
      token,
      `${foldForSearch(entry.name)} ${foldForSearch(entry.workspacePath)}`,
    )));
    const shown = matched.slice(0, CAPSULE_PICKER_MAX_ROWS);

    clearList();
    pickable = [];
    highlighted = -1;
    for (const entry of shown) {
      const item = document.createElement('div');
      item.className = 'terminal-capsule-picker-item';
      item.setAttribute('data-project-id', entry.projectId);
      if (entry.id) item.setAttribute('data-capsule-id', entry.id);
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');

      const dot = document.createElement('span');
      dot.className = 'terminal-capsule-picker-dot';
      dot.style.background = derivedCategoryColorOf(entry.projectId);
      const name = document.createElement('span');
      name.className = 'terminal-capsule-picker-name';
      name.textContent = entry.name;
      item.append(dot, name);
      if (entry.workspacePath) {
        const pathEl = document.createElement('span');
        pathEl.className = 'terminal-capsule-picker-path';
        pathEl.textContent = entry.workspacePath;
        item.appendChild(pathEl);
      }

      if (isCurrentEntry(entry)) {
        item.classList.add('active', 'is-disabled');
        item.setAttribute('aria-disabled', 'true');
        const current = document.createElement('span');
        current.className = 'terminal-capsule-picker-current';
        current.textContent = '✓ Hiện tại';
        item.appendChild(current);
        item.title = 'Terminal này đang thuộc dự án này';
      } else if (!isPickableEntry(entry)) {
        item.classList.add('is-disabled');
        item.setAttribute('aria-disabled', 'true');
        const blocked = document.createElement('span');
        blocked.className = 'terminal-capsule-picker-blocked';
        blocked.textContent = 'hồ sơ dự án không rõ ràng';
        item.appendChild(blocked);
        item.title = 'Hồ sơ workspace của dự án cần được xác định rõ trước khi nhận Terminal';
      } else {
        item.setAttribute('aria-disabled', 'false');
        item.title = `Mở cửa sổ dự án “${entry.name}” rồi chuyển Terminal này sang đó`;
        item.onclick = (ev) => {
          ev.stopPropagation();
          pick(entry);
        };
        pickable.push({ entry, item });
      }
      list.appendChild(item);
    }

    if (shown.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'terminal-capsule-picker-item is-empty';
      empty.textContent = query
        ? `Không có dự án nào khớp “${query}”`
        : 'Chưa có dự án nào trong máy này';
      list.appendChild(empty);
      setHint(query ? `0/${entries.length} dự án khớp` : '0 dự án');
      return;
    }

    const currentLabel = entries.find(isCurrentEntry)?.name || '';
    const shownNote = matched.length > shown.length ? ` — hiển thị ${shown.length}/${matched.length}` : '';
    const hintParts = query
      ? [`${matched.length}/${entries.length} dự án khớp “${query}”${shownNote}`]
      : [`${entries.length} dự án${currentLabel ? ` — hiện tại: ${currentLabel}` : ''}${shownNote}`];
    setHint(hintParts.join(' — '));
  };

  const moveHighlight = (delta) => {
    if (pickable.length === 0) return;
    clearHighlight();
    highlighted = (highlighted + delta + pickable.length) % pickable.length;
    const row = pickable[highlighted];
    if (!row) return;
    row.item.classList.add('is-highlighted');
    row.item.setAttribute('aria-selected', 'true');
    // `scrollIntoView` keeps the keyboard cursor visible inside the scrolling list. Guarded
    // because a non-browser context (the test harness) has no layout to scroll.
    if (typeof row.item.scrollIntoView === 'function') {
      try { row.item.scrollIntoView({ block: 'nearest' }); } catch {}
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    popover.style.display = 'none';
    document.removeEventListener('keydown', onDocumentKeydown);
    document.removeEventListener('click', onDocumentClick);
    if (activeCapsulePickerClose === close) activeCapsulePickerClose = null;
  };

  const onDocumentClick = (e) => {
    if (!popover.contains(e.target) && e.target !== anchorEl) close();
  };
  const onDocumentKeydown = (e) => {
    if (e.key === 'Escape') close();
  };

  const pick = (entry) => {
    close();
    void assignSessionToCapsule(sessionId, entry);
  };

  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('input', () => {
    highlighted = -1;
    paint();
  });
  input.addEventListener('keydown', (e) => {
    // The strip's own shortcuts must not act on a keystroke typed into this field.
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      // Enter picks the keyboard cursor, or the first pickable row when the user is typing
      // and has not moved it: "type three letters, press Enter" is the fast path.
      const row = pickable[highlighted] || pickable[0];
      if (row) pick(row.entry);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveHighlight(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveHighlight(-1);
    }
  });

  const rect = anchorEl && typeof anchorEl.getBoundingClientRect === 'function'
    ? anchorEl.getBoundingClientRect()
    : null;
  popover.style.display = 'block';
  const popoverWidth = popover.offsetWidth || 300;
  const popoverHeight = popover.offsetHeight || 320;
  const left = Math.max(10, Math.min(window.innerWidth - popoverWidth - 10, rect ? rect.left : 10));
  // This popover is taller than the other two, so "below the row" alone parks its list off the
  // bottom edge: it flips above the anchor when it does not fit and is clamped when neither
  // side has room.
  const below = rect ? rect.bottom + 4 : 10;
  const above = rect ? rect.top - popoverHeight - 4 : 10;
  const top = (below + popoverHeight > window.innerHeight - 10 && above > 10) ? above : below;
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(Math.max(10, Math.min(top, window.innerHeight - popoverHeight - 10)))}px`;

  setTimeout(() => {
    if (closed) return;
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydown);
  }, 10);
  activeCapsulePickerClose = close;

  setHint('Đang tải danh sách dự án…');
  if (isSharedManagerShell()) {
    void ensureCapsuleIndex(true).then((changed) => {
      if (changed) renderTabs();
    });
  }
  void (async () => {
    try {
      if (!api?.listProjects) throw new Error('preload thiếu listProjects');
      const reply = await api.listProjects();
      if (closed) return;
      if (!Array.isArray(reply?.candidates)) throw new Error('Danh sách dự án trả về không hợp lệ');
      entries = reply.candidates.map((project) => ({
        id: project.capsuleId || '',
        projectId: project.projectId,
        canAssignTerminal: project.canAssignTerminal,
        name: project.name,
        workspacePath: project.workspacePath || '',
      })).sort(compareCapsuleNames);
      paint();
    } catch (err) {
      if (!closed) paintError(bridgeErrorText(err));
    }
  })();

  try { input.focus(); } catch {}
}

// ---------------------------------------------------------------------------
// The in-window "Mở dự án" picker.
//
// Main pushes `PROJECT_OPEN_PICKER` with a requestId when something in this window asks to
// open a project without naming one; this modal is what answers it. One click on a row is
// the answer — the id, the folder chooser, or a dismissal goes back over
// `PROJECT_OPEN_PICKER_ANSWER` and Main maps it through the same choice the native dialog
// would have produced. The requestId is echoed verbatim: it is the only thing that ties
// this answer to the request Main is waiting on.
// ---------------------------------------------------------------------------

const projectOpenOverlay = document.getElementById('projectOpenOverlay');
const projectOpenInput = document.getElementById('projectOpenInput');
const projectOpenResults = document.getElementById('projectOpenResults');
const projectOpenFolderBtn = document.getElementById('projectOpenFolder');
const projectOpenCancelBtn = document.getElementById('projectOpenCancel');
const projectOpenSubtitle = document.getElementById('projectOpenSubtitle');

/** The request this modal is answering right now, or '' when closed. */
let projectOpenRequestId = '';
/** Candidate rows in paint order (the same entries the row elements point at). */
let projectOpenCandidates = [];
let projectOpenRowElements = [];
/**
 * The candidates in the SAME order as `projectOpenRowElements`. A filter repaints both,
 * so the keyboard cursor indexes the list the user can see: reading the raw inventory here
 * would answer Enter with whatever project the filter pushed off screen.
 */
let projectOpenRowCandidates = [];
let projectOpenActiveIndex = -1;
/** The element that held focus before the modal took it, restored on close. */
let projectOpenReturnFocus = null;
/** Row-level CRUD states: at most one row is renaming or confirming removal at a time. */
let projectOpenRenamingId = '';
let projectOpenRemovingId = '';
/** The live-session count a CONFIRM_REQUIRED answer quoted, for the confirm strip's text. */
let projectOpenRemoveLive = 0;
/** Row-level error text after a refused rename/remove: `{ projectId, text }`. */
let projectOpenRowError = null;

/** The interactive elements Tab cycles through while the modal is up. */
function projectOpenFocusables() {
  const rowControls = projectOpenResults
    ? Array.from(projectOpenResults.querySelectorAll('.project-open-row-action, .project-open-row-rename-input, .project-open-row-confirm-btn'))
    : [];
  return [projectOpenInput, projectOpenFolderBtn, projectOpenCancelBtn, ...rowControls].filter(Boolean);
}
/** One answer per request: the payload leaves exactly once, then the modal closes. */
function answerProjectOpen(choice) {
  if (!projectOpenRequestId) return;
  const payload = { requestId: projectOpenRequestId, choice };
  projectOpenRequestId = '';
  hideProjectOpenPicker();
  // The invoke's result is deliberately unread: Main ignores late and duplicate answers,
  // and the modal has already told the user the picker is done.
  Promise.resolve(api?.answerProjectOpenPicker?.(payload)).catch(() => {});
}

function hideProjectOpenPicker() {
  if (projectOpenOverlay) projectOpenOverlay.style.display = 'none';
  syncWebOverlay();
  projectOpenRequestId = '';
  projectOpenCandidates = [];
  projectOpenRowElements = [];
  projectOpenRowCandidates = [];
  projectOpenActiveIndex = -1;
  projectOpenRenamingId = '';
  projectOpenRemovingId = '';
  projectOpenRemoveLive = 0;
  projectOpenRowError = null;
  if (projectOpenSubtitle) {
    projectOpenSubtitle.style.display = 'none';
    projectOpenSubtitle.textContent = '';
  }
  const returnTo = projectOpenReturnFocus;
  projectOpenReturnFocus = null;
  // Focus goes back to whatever had it: the modal took it once, it gives it back once.
  if (returnTo && typeof returnTo.focus === 'function' && document.contains && document.contains(returnTo)) {
    try { returnTo.focus(); } catch {}
  }
}

/** Highlighted row state: the keyboard cursor, painted as the row the user can see. */
function setProjectOpenActive(index) {
  projectOpenActiveIndex = index;
  for (let i = 0; i < projectOpenRowElements.length; i += 1) {
    const el = projectOpenRowElements[i];
    if (!el) continue;
    const selected = i === index;
    el.classList.toggle('is-highlighted', selected);
    el.setAttribute('aria-selected', selected ? 'true' : 'false');
  }
  if (projectOpenInput) {
    if (index >= 0) projectOpenInput.setAttribute('aria-activedescendant', `projectOpenOption${index}`);
    else projectOpenInput.removeAttribute('aria-activedescendant');
  }
  const active = index >= 0 ? projectOpenRowElements[index] : null;
  if (active && typeof active.scrollIntoView === 'function') {
    try { active.scrollIntoView({ block: 'nearest' }); } catch {}
  }
}

function moveProjectOpenActive(delta) {
  if (projectOpenRowElements.length === 0) return;
  const next = projectOpenActiveIndex < 0
    ? (delta > 0 ? 0 : projectOpenRowElements.length - 1)
    : (projectOpenActiveIndex + delta + projectOpenRowElements.length) % projectOpenRowElements.length;
  setProjectOpenActive(next);
}

/** The single state row when the list cannot offer rows: loading, empty, filtered-empty, error. */
function paintProjectOpenMessage(state, text) {
  if (!projectOpenResults) return;
  projectOpenResults.textContent = '';
  while (projectOpenResults.firstChild) projectOpenResults.removeChild(projectOpenResults.firstChild);
  projectOpenRowElements = [];
  projectOpenRowCandidates = [];
  projectOpenActiveIndex = -1;
  projectOpenResults.dataset.state = state;
  const el = document.createElement('div');
  el.className = 'project-open-message';
  el.textContent = text;
  projectOpenResults.appendChild(el);
}

/**
 * Row markup is built with createElement/textContent, never an HTML string: names and
 * paths are project data, and a picker surface is exactly where untrusted text would
 * otherwise be re-parsed as markup.
 */
function paintProjectOpenRows() {
  if (!projectOpenResults) return;
  const query = projectOpenInput ? projectOpenInput.value : '';
  const tokens = parseSearchTokens(query);
  const matched = projectOpenCandidates.filter((candidate) => tokens.every((token) => tokenMatchesHaystack(
    token,
    `${foldForSearch(candidate.name)} ${foldForSearch(candidate.workspacePath)} ${foldForSearch(candidate.projectId)}`,
  )));
  if (matched.length === 0) {
    paintProjectOpenMessage(query ? 'no-results' : 'empty', query
      ? `Không có dự án nào khớp “${query}”`
      : 'Chưa có dự án nào — chọn một thư mục để mở nó thành dự án mới');
    return;
  }
  projectOpenResults.textContent = '';
  while (projectOpenResults.firstChild) projectOpenResults.removeChild(projectOpenResults.firstChild);
  projectOpenRowElements = [];
  projectOpenRowCandidates = matched;
  matched.forEach((candidate, index) => {
    const row = document.createElement('div');
    row.className = `project-open-row${candidate.isCurrent ? ' is-current' : ''}`;
    row.id = `projectOpenOption${index}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');
    row.setAttribute('data-project-id', candidate.projectId);

    const mainEl = document.createElement('div');
    mainEl.className = 'project-open-row-main';
    row.appendChild(mainEl);

    const isRenaming = projectOpenRenamingId === candidate.projectId;
    const isRemoving = projectOpenRemovingId === candidate.projectId;
    const rowError = projectOpenRowError && projectOpenRowError.projectId === candidate.projectId
      ? projectOpenRowError.text
      : '';

    if (isRenaming) {
      // Inline rename: the input replaces the row's name line; Enter commits through
      // the bridge, Esc/click-out abandons the edit. A refused commit keeps the input
      // up with the reason on its title so the user corrects rather than restarts.
      const renameInput = document.createElement('input');
      renameInput.type = 'text';
      renameInput.className = `project-open-row-rename-input${rowError ? ' is-error' : ''}`;
      renameInput.value = candidate.name || '';
      renameInput.setAttribute('aria-label', `Đổi tên ${candidate.name || candidate.projectId}`);
      if (rowError) renameInput.setAttribute('title', rowError);
      renameInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          void commitProjectRename(candidate, renameInput.value);
        }
      });
      mainEl.appendChild(renameInput);
      if (rowError) {
        const errorEl = document.createElement('div');
        errorEl.className = 'project-open-row-error';
        errorEl.textContent = rowError;
        mainEl.appendChild(errorEl);
      }
      try { renameInput.focus(); } catch {}
    } else if (isRemoving) {
      // Inline confirm strip: removal always asks once inside the row — with live
      // terminals it quotes the count Main reported, without it the prompt is the
      // one destructive-action confirmation the row owes the user.
      const confirmWrap = document.createElement('div');
      confirmWrap.className = 'project-open-row-confirm';
      const confirmText = document.createElement('span');
      confirmText.className = 'project-open-row-confirm-text';
      confirmText.textContent = projectOpenRemoveLive > 0
        ? `Đóng ${projectOpenRemoveLive} Terminal đang chạy và bỏ “${candidate.name}” khỏi danh sách?`
        : `Bỏ “${candidate.name}” khỏi danh sách? (Không xoá thư mục)`;
      confirmWrap.appendChild(confirmText);
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'project-open-row-confirm-btn is-danger';
      confirmBtn.textContent = 'Bỏ khỏi danh sách';
      confirmBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void confirmProjectRemove(candidate);
      });
      confirmWrap.appendChild(confirmBtn);
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'project-open-row-confirm-btn';
      cancelBtn.textContent = 'Huỷ';
      cancelBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        projectOpenRemovingId = '';
        projectOpenRowError = null;
        paintProjectOpenRows();
      });
      confirmWrap.appendChild(cancelBtn);
      mainEl.appendChild(confirmWrap);
      if (rowError) {
        const errorEl = document.createElement('div');
        errorEl.className = 'project-open-row-error';
        errorEl.textContent = rowError;
        mainEl.appendChild(errorEl);
      }
    } else {
      const nameEl = document.createElement('div');
      nameEl.className = 'project-open-row-name';
      nameEl.textContent = candidate.name || candidate.projectId;
      mainEl.appendChild(nameEl);
      if (candidate.personalOwnerOnly === true || isPersonalOwnerProject(candidate.projectId)) {
        const personalEl = document.createElement('span');
        personalEl.className = 'project-open-row-personal';
        personalEl.textContent = '🔒 Cá nhân';
        nameEl.appendChild(document.createTextNode(' '));
        nameEl.appendChild(personalEl);
      }
      if (candidate.isCurrent) {
        const currentEl = document.createElement('span');
        currentEl.className = 'project-open-row-current';
        currentEl.textContent = '✓ Hiện tại';
        nameEl.appendChild(document.createTextNode(' '));
        nameEl.appendChild(currentEl);
      }
      if (rowError) {
        const errorEl = document.createElement('div');
        errorEl.className = 'project-open-row-error';
        errorEl.textContent = rowError;
        mainEl.appendChild(errorEl);
      }
    }

    const pathEl = document.createElement('div');
    pathEl.className = 'project-open-row-path';
    pathEl.textContent = candidate.workspacePath || '';
    mainEl.appendChild(pathEl);

<<<<<<< HEAD
    const rowIsPersonal = candidate.personalOwnerOnly === true || isPersonalOwnerProject(candidate.projectId);
    if (!isRemoving && !isRenaming && !rowIsPersonal) {
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
    if (!isRemoving && !isRenaming) {
=======
    // Row actions ride the same row: rename edits inline, remove asks in place.
    // They are buttons so the actions are reachable by Tab and by focus-visible,
    // and their clicks stop before the row's own pick handler.
    if (!isRemoving && !isRenaming) {
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
      const actions = document.createElement('div');
      actions.className = 'project-open-row-actions';
      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'project-open-row-action';
      renameBtn.setAttribute('aria-label', `Đổi tên ${candidate.name || candidate.projectId}`);
      renameBtn.setAttribute('title', 'Đổi tên dự án');
      renameBtn.textContent = '✎';
      renameBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        beginProjectRename(candidate);
      });
      actions.appendChild(renameBtn);
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'project-open-row-action is-danger';
      removeBtn.setAttribute('aria-label', `Bỏ ${candidate.name || candidate.projectId} khỏi danh sách`);
      removeBtn.setAttribute('title', 'Bỏ dự án khỏi danh sách (không xoá thư mục)');
      removeBtn.textContent = '✕';
      removeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void beginProjectRemove(candidate);
      });
      actions.appendChild(removeBtn);
      row.appendChild(actions);
    }

    row.addEventListener('mouseenter', () => setProjectOpenActive(index));
    // One click is the whole interaction: the answer leaves on the click, there is no
    // selection-then-confirm step for a second click to complete. A row mid-edit —
    // renaming or mid-confirm — never answers a pick.
    if (!isRenaming && !isRemoving) {
      row.addEventListener('click', () => {
        answerProjectOpen({ kind: 'project', projectId: candidate.projectId });
      });
    }
    projectOpenResults.appendChild(row);
    projectOpenRowElements.push(row);
  });
  projectOpenResults.dataset.state = 'results';
  // The first row is highlighted, never picked: Enter opens what the user can see is
  // selected, and a click is what opens without the keyboard.
  setProjectOpenActive(0);
}

/** Two projects sharing a name are told apart by their paths — the subtitle says so. */
function paintProjectOpenSubtitle() {
  if (!projectOpenSubtitle) return;
  const seen = new Set();
  const collides = projectOpenCandidates.some((candidate) => {
    const name = candidate.name || candidate.projectId;
    if (seen.has(name)) return true;
    seen.add(name);
    return false;
  });
  projectOpenSubtitle.style.display = collides ? 'block' : 'none';
  projectOpenSubtitle.textContent = collides ? 'Các dự án trùng tên — hãy nhìn đường dẫn để chọn đúng dự án' : '';
}

/**
 * Put one row into its inline rename state. Another open edit or confirm is dropped
 * first: one row answers at a time keeps the state and the keyboard model simple.
 */
function beginProjectRename(candidate) {
  projectOpenRemovingId = '';
  projectOpenRowError = null;
  projectOpenRenamingId = candidate.projectId;
  paintProjectOpenRows();
}

/**
 * Commit the inline rename through Main's rename route. Success keeps the new name
 * in place and returns the row to normal; a refusal pins the reason to the input so
 * the user can fix it instead of losing the typed name.
 */
async function commitProjectRename(candidate, rawName) {
  const projectId = candidate.projectId;
  const next = typeof rawName === 'string' ? rawName.trim() : '';
  if (!next) {
    projectOpenRowError = { projectId, text: 'Tên dự án không được để trống' };
    paintProjectOpenRows();
    return;
  }
  if (next === candidate.name) {
    projectOpenRenamingId = '';
    projectOpenRowError = null;
    paintProjectOpenRows();
    return;
  }
  try {
    const result = await api?.renameProject?.({ projectId, name: next });
    if (projectOpenRenamingId !== projectId) return; // the modal moved on while the invoke was in flight
    const status = result && typeof result === 'object' ? result.status : '';
    if (status === 'RENAMED') {
      candidate.name = next;
      projectOpenRenamingId = '';
      projectOpenRowError = null;
      paintProjectOpenRows();
      paintProjectOpenSubtitle();
      return;
    }
    const reason = result && typeof result === 'object' && typeof result.reason === 'string' ? result.reason : '';
    projectOpenRowError = {
      projectId,
      text: status === 'UNKNOWN_PROJECT' ? 'Dự án này không còn tồn tại' : `Không đổi tên được${reason ? `: ${reason}` : ''}`,
    };
    paintProjectOpenRows();
  } catch (err) {
    if (projectOpenRenamingId !== projectId) return;
    projectOpenRowError = { projectId, text: `Không đổi tên được: ${err instanceof Error ? err.message : String(err)}` };
    paintProjectOpenRows();
  }
}

/**
 * The first remove ask. Main counts the live terminals it would interrupt: a project
 * with none moves straight to the row's inline confirm strip; one with live
 * terminals gets the same strip quoting that count. The strip — never the row click —
 * is what confirms.
 */
async function beginProjectRemove(candidate) {
  const projectId = candidate.projectId;
  projectOpenRenamingId = '';
  projectOpenRowError = null;
  projectOpenRemovingId = projectId;
  projectOpenRemoveLive = 0;
  paintProjectOpenRows();
  try {
    const result = await api?.removeProject?.({ projectId });
    if (projectOpenRemovingId !== projectId) return;
    const status = result && typeof result === 'object' ? result.status : '';
    if (status === 'REMOVED') {
      finishProjectRemove(candidate);
      return;
    }
    if (status === 'CONFIRM_REQUIRED') {
      projectOpenRemoveLive = typeof result.liveSessions === 'number' ? result.liveSessions : 0;
      paintProjectOpenRows();
      return;
    }
    projectOpenRemovingId = '';
    projectOpenRowError = {
      projectId,
      text: status === 'UNKNOWN_PROJECT'
        ? 'Dự án này không còn tồn tại'
        : `Không bỏ được${typeof result?.reason === 'string' && result.reason ? `: ${result.reason}` : ''}`,
    };
    paintProjectOpenRows();
  } catch (err) {
    if (projectOpenRemovingId !== projectId) return;
    projectOpenRemovingId = '';
    projectOpenRowError = { projectId, text: `Không bỏ được: ${err instanceof Error ? err.message : String(err)}` };
    paintProjectOpenRows();
  }
}

/**
 * The confirm strip's yes: the explicit `REMOVE_ANSWER` consent, carrying the id the
 * row names — `confirmed:true` on that channel is the only consent Main accepts.
 */
async function confirmProjectRemove(candidate) {
  const projectId = candidate.projectId;
  try {
    const result = await api?.answerProjectRemove?.({ projectId, confirmed: true });
    const status = result && typeof result === 'object' ? result.status : '';
    if (status === 'REMOVED') {
      finishProjectRemove(candidate);
      return;
    }
    projectOpenRemovingId = '';
    projectOpenRowError = {
      projectId,
      text: status === 'UNKNOWN_PROJECT'
        ? 'Dự án này không còn tồn tại'
        : `Không bỏ được${typeof result?.reason === 'string' && result.reason ? `: ${result.reason}` : ''}`,
    };
    paintProjectOpenRows();
  } catch (err) {
    projectOpenRemovingId = '';
    projectOpenRowError = { projectId, text: `Không bỏ được: ${err instanceof Error ? err.message : String(err)}` };
    paintProjectOpenRows();
  }
}

/** A reported removal drops the row from the inventory the modal paints. */
function finishProjectRemove(candidate) {
  projectOpenRemovingId = '';
  projectOpenRemoveLive = 0;
  projectOpenRowError = null;
  projectOpenCandidates = projectOpenCandidates.filter((entry) => entry.projectId !== candidate.projectId);
  paintProjectOpenRows();
  paintProjectOpenSubtitle();
}

/**
 * Open the modal for one pushed request. A push that arrives while another request is
 * still open supersedes it: the older request is answered as dismissed first, so Main is
 * never left waiting on a modal this surface already replaced.
 */
async function openProjectOpenPicker(payload) {
  if (!projectOpenOverlay || !api?.answerProjectOpenPicker) return;
  const requestId = payload && typeof payload === 'object' && typeof payload.requestId === 'string'
    ? payload.requestId
    : '';
  if (!requestId) return;
  if (projectOpenRequestId) answerProjectOpen({ kind: 'cancelled' });
  projectOpenRequestId = requestId;
  projectOpenRenamingId = '';
  projectOpenRemovingId = '';
  projectOpenRemoveLive = 0;
  projectOpenRowError = null;
  if (projectSelectOpen) closeProjectSelect({ clearSearch: false });
  projectOpenReturnFocus = document.activeElement || null;
  projectOpenOverlay.style.display = 'flex';
  syncWebOverlay();
  if (projectOpenInput) {
    projectOpenInput.value = '';
    projectOpenInput.removeAttribute('aria-activedescendant');
  }
  paintProjectOpenMessage('loading', 'Đang tải danh sách dự án…');
  document.addEventListener('keydown', onProjectOpenKeydown, true);
  try { projectOpenInput?.focus(); } catch {}

  projectOpenCandidates = [];
  try {
    const result = await api?.listProjects?.();
    // A newer request may have replaced this one while the inventory was in flight:
    // only the request still on screen may repaint.
    if (projectOpenRequestId !== requestId) return;
    const raw = result && typeof result === 'object' && Array.isArray(result.candidates) ? result.candidates : [];
    projectOpenCandidates = raw
      .filter((candidate) => candidate && typeof candidate === 'object' && typeof candidate.projectId === 'string' && candidate.projectId)
      .map((candidate) => ({
        projectId: candidate.projectId,
        name: typeof candidate.name === 'string' && candidate.name ? candidate.name : candidate.projectId,
        workspacePath: typeof candidate.workspacePath === 'string' ? candidate.workspacePath : '',
        isCurrent: candidate.isCurrent === true,
      }));
    paintProjectOpenRows();
    paintProjectOpenSubtitle();
  } catch {
    if (projectOpenRequestId !== requestId) return;
    paintProjectOpenMessage('error', 'Không đọc được danh sách dự án — chọn thư mục hoặc huỷ');
  }
}

/**
 * Keyboard for the open modal: Esc dismisses, Enter picks the highlighted row, the arrows
 * move the highlight, and Tab cycles inside the modal rather than escaping to the chrome
 * behind it. Bound at document level in the capture phase so a focused xterm or strip
 * control cannot swallow the dismissal first.
 */
function onProjectOpenKeydown(e) {
  if (!projectOpenRequestId) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (projectOpenRenamingId || projectOpenRemovingId) {
      // Esc while editing backs out of the row state only — dismissing the whole
      // modal underneath an open edit would answer a pick request the user is still
      // in the middle of.
      projectOpenRenamingId = '';
      projectOpenRemovingId = '';
      projectOpenRowError = null;
      paintProjectOpenRows();
      return;
    }
    answerProjectOpen({ kind: 'cancelled' });
    return;
  }
  if (e.key === 'Enter') {
    // A focused footer button keeps its native click: Enter on "Chọn thư mục…" means the
    // folder chooser, not the highlighted row. Row controls (rename input, confirm
    // buttons, action buttons) keep their own Enter handling too.
    const focused = typeof document !== 'undefined' ? document.activeElement : null;
    if (focused === projectOpenFolderBtn || focused === projectOpenCancelBtn) return;
    if (focused && typeof focused.closest === 'function' && focused.closest('.project-open-row-action, .project-open-row-rename-input, .project-open-row-confirm-btn')) return;
    if (projectOpenRenamingId || projectOpenRemovingId) return;
    e.preventDefault();
    e.stopPropagation();
    const candidate = projectOpenRowCandidates[projectOpenActiveIndex];
    if (candidate) answerProjectOpen({ kind: 'project', projectId: candidate.projectId });
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    e.stopPropagation();
    moveProjectOpenActive(e.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (e.key === 'Tab') {
    const focusables = projectOpenFocusables();
    if (focusables.length === 0) return;
    const focused = typeof document !== 'undefined' ? document.activeElement : null;
    const index = focusables.indexOf(focused);
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) {
      const next = index <= 0 ? focusables[focusables.length - 1] : focusables[index - 1];
      try { next?.focus(); } catch {}
    } else {
      const next = index < 0 || index === focusables.length - 1 ? focusables[0] : focusables[index + 1];
      try { next?.focus(); } catch {}
    }
  }
}

projectOpenInput?.addEventListener('input', () => {
  if (!projectOpenRequestId) return;
  paintProjectOpenRows();
});
projectOpenFolderBtn?.addEventListener('click', () => answerProjectOpen({ kind: 'folder' }));
projectOpenCancelBtn?.addEventListener('click', () => answerProjectOpen({ kind: 'cancelled' }));
projectOpenOverlay?.addEventListener('click', (e) => {
  if (e.target === projectOpenOverlay) answerProjectOpen({ kind: 'cancelled' });
});
api?.onProjectOpenPicker?.((payload) => { void openProjectOpenPicker(payload); });


/**
 * Move one terminal into a capsule's project, as the user asked for it.
 *
 * The move is ownership-only: ASSIGN_PROJECT re-stamps the row and every window
 * that shows it repaints under the target project — it never needs the project's
 * own window opened or focused. Only Main's own answer is reported as success.
 */
async function assignSessionToCapsule(sessionId, entry) {
  // A pane has no window of its own: the move is the tab's, so the whole family travels with it.
  const baseId = findSession(sessionId)?.splitOf || sessionId;
  const projectId = capsuleProjectIdOf(entry);
  const capsuleLabel = (entry && entry.name) || projectId;
  if (!api?.assignTerminalProject) {
    showTerminalNotice('Không chuyển được Terminal: preload thiếu assignTerminalProject');
    return false;
  }
  if (!projectId) {
    showTerminalNotice(`Không chuyển được sang “${capsuleLabel}”: dự án này chưa gắn hồ sơ dự án nên không xác định được đích`);
    return false;
  }
  if (capsuleAssignmentsInFlight.has(baseId)) {
    showTerminalNotice('Đang chuyển Terminal này…', 'info');
    return false;
  }
  capsuleAssignmentsInFlight.add(baseId);
  showTerminalNotice(`Đang chuyển Terminal sang dự án “${capsuleLabel}”…`, 'info');
  try {

    let reply;
    try {
      reply = await api.assignTerminalProject(baseId, projectId);
    } catch (err) {
      showTerminalNotice(`Không chuyển được Terminal sang “${capsuleLabel}”: ${bridgeErrorText(err)}`);
      return false;
    }
    if (reply && typeof reply === 'object' && reply.ok === true) {
      moveSessionToCapsuleLocally(baseId, reply.capsuleId, reply.ownerKey);
      showTerminalNotice(`Đã chuyển Terminal sang dự án “${capsuleLabel}”`, 'success');
      return true;
    }
    const reason = reply && typeof reply === 'object' ? reply.reason : '';
    const message = reply && typeof reply === 'object' ? reply.message : '';
    showTerminalNotice(`Không chuyển được Terminal sang “${capsuleLabel}”: ${assignRefusalText(reason, message)}`);
    return false;
  } finally {
    capsuleAssignmentsInFlight.delete(baseId);
  }
}

/**
 * File the row under its new capsule and repaint. A display update only: the `session`
 * broadcast that follows is what the grouping is really derived from, so a row Main still
 * reports in the old place goes back there on the next push.
 */
function moveSessionToCapsuleLocally(sessionId, capsuleId, ownerKey) {
  for (const session of sessions) {
    if (session.id !== sessionId && session.splitOf !== sessionId) continue;
    session.capsuleId = capsuleId;
    session.ownerKey = ownerKey;
  }
  if (typeof renderTabs === 'function') renderTabs();
}

/**
 * Flip one base terminal's Leader mark. Main owns the registry and re-pushes the session
 * projection, so the row repaints from that push; a refusal surfaces its reason here.
 */
async function toggleTerminalLeader(session) {
  const want = session.leader !== true;
  const name = session.displayLabel || session.name || session.id;
  if (typeof api?.setTerminalLeader !== 'function') {
    showTerminalNotice('Không đổi được Leader: preload thiếu setTerminalLeader');
    return;
  }
  let reply;
  try {
    reply = await api.setTerminalLeader(session.id, want);
  } catch (err) {
    showTerminalNotice(`Không đổi được Leader của “${name}”: ${bridgeErrorText(err)}`);
    return;
  }
  if (reply && reply.ok === true) {
    showTerminalNotice(
      want
        ? `Đã đặt “${name}” làm Leader. Mở hoặc mở lại OMP trong terminal này để nhận quyền điều phối.`
        : `Đã bỏ Leader của “${name}”. Các worker của nó vẫn bị chặn push theme và chuyển sang mục “Worker mồ côi” trên bảng Worker.`,
      'success',
    );
    return;
  }
  const reason = reply && typeof reply.error === 'string' && reply.error ? reply.error : 'bị từ chối';
  showTerminalNotice(`Không đổi được Leader của “${name}”: ${reason}`);
}

function showContextMenu(e, sessionId) {
  e.preventDefault();
  e.stopPropagation();
  contextTargetSessionId = sessionId;
  if (!contextMenu) return;

  const targetSession = sessions.find((item) => item.id === sessionId);
  const isTargetSplit = Boolean(manualSplitIdOf(sessionId));
  const isTargetItselfSplit = Boolean(targetSession?.splitOf);
  const splitItem = contextMenu.querySelector('.context-item[data-action="split"]');
  if (splitItem) {
    const textSpan = splitItem.querySelector('span:last-child') || splitItem;
    if (isTargetItselfSplit) {
      textSpan.textContent = 'Pane chia đôi (Split)';
      splitItem.title = 'Tab này là một pane chia đôi; đóng nó bằng ✕ hoặc "Đóng tab này"';
    } else if (isTargetSplit) {
      textSpan.textContent = 'Đóng chia đôi (Unsplit)';
      splitItem.title = 'Tắt chia đôi màn hình terminal của tab này';
    } else {
      textSpan.textContent = 'Chia đôi tab (Split)';
      splitItem.title = 'Chia đôi màn hình terminal của tab này';
    }
    splitItem.classList.toggle('is-disabled', isTargetItselfSplit);
    splitItem.setAttribute('aria-disabled', isTargetItselfSplit ? 'true' : 'false');
  }

  // Only one of sleep/wake applies to a given tab; the inapplicable one is
  // visually disabled and refuses to fire rather than round-tripping to main.
  const isSleeping = Boolean(targetSession && targetSession.state === 'sleeping');
  const sleepItem = contextMenu.querySelector('.context-item[data-action="sleep"]');
  if (sleepItem) {
    sleepItem.classList.toggle('is-disabled', isSleeping);
    sleepItem.setAttribute('aria-disabled', isSleeping ? 'true' : 'false');
    sleepItem.title = isSleeping
      ? 'Phiên này đang ngủ (PTY đã giải phóng)'
      : 'Giải phóng PTY, hủy pane và giữ lại transcript của tab này';
  }
  const wakeItem = contextMenu.querySelector('.context-item[data-action="wake"]');
  if (wakeItem) {
    wakeItem.classList.toggle('is-disabled', !isSleeping);
    wakeItem.setAttribute('aria-disabled', isSleeping ? 'false' : 'true');
    wakeItem.title = isSleeping
      ? 'Khởi động lại shell trong cùng thư mục làm việc'
      : 'Chỉ áp dụng cho tab đang ngủ';
  }
  const syncItem = contextMenu.querySelector('.context-item[data-action="sync-role"]');
  if (syncItem) {
    const isSync = Boolean(targetSession && targetSession.role === 'sync');
    const syncLabel = syncItem.querySelector('span:last-child');
    if (syncLabel) syncLabel.textContent = isSync ? 'Bỏ đánh dấu sync (Clear sync)' : 'Đánh dấu là sync (Mark as sync)';
    const syncBlocked = isAgentOwnedSession(targetSession) || Boolean(targetSession && targetSession.splitOf);
    syncItem.classList.toggle('is-disabled', syncBlocked);
    syncItem.setAttribute('aria-disabled', syncBlocked ? 'true' : 'false');
    syncItem.title = isSync
      ? 'Cho phép tab này ngủ trở lại'
      : 'Tab chạy watcher đồng bộ theme: không bao giờ bị ngủ nhầm (ngủ sẽ giết tiến trình)';
  }
  const categoryItem = contextMenu.querySelector('.context-item[data-action="category"]');
  if (categoryItem) {
    const currentCategory = (targetSession && typeof targetSession.category === 'string') ? targetSession.category.trim() : '';
    const label = categoryItem.querySelector('span:last-child');
    if (label) {
      label.textContent = currentCategory
        ? `Đặt nhóm: ${currentCategory}...`
        : 'Đặt nhóm (Set category)...';
    }
  }
  // Project windows may move their own sessions; Main enforces the sender's scope.
  // Agent-held sessions remain read-only even when the shared manager lists them.
  const assignItem = contextMenu.querySelector('.context-item[data-action="assign-capsule"]');
  if (assignItem) {
    const assignLabel = assignItem.querySelector('span:last-child');
    const currentCapsuleId = capsuleIdOf(targetSession);
    // Only a capsule Main has named is worth putting in the label: the raw id of one the index
    // has not seen would read as noise.
    const currentCapsuleLabel = currentCapsuleId && capsuleIndex.has(currentCapsuleId)
      ? capsuleLabelOf(currentCapsuleId)
      : '';
    const agentHeld = isAgentOwnedSession(targetSession);
    const canAssign = !agentHeld;
    assignItem.classList.toggle('is-disabled', !canAssign);
    assignItem.setAttribute('aria-disabled', canAssign ? 'false' : 'true');
    if (assignLabel) {
      assignLabel.textContent = currentCapsuleLabel
        ? `Chuyển sang dự án khác… (đang ở ${currentCapsuleLabel})`
        : 'Chuyển Terminal sang Dự án… (Move to Project)';
    }
    assignItem.title = agentHeld
      ? 'Terminal do agent sở hữu chỉ được xem, không chuyển được sang dự án khác'
      : 'Mở cửa sổ của dự án đích rồi chuyển Terminal này sang đó';
  }
  // Only a base terminal can lead: a split pane has no shell of its own to run an agent in,
  // and an agent-held shell is the agent's, not the person's, to promote.
  const leaderItem = contextMenu.querySelector('.context-item[data-action="leader"]');
  if (leaderItem) {
    const isLeader = Boolean(targetSession && targetSession.leader === true);
    const leaderBlocked = isAgentOwnedSession(targetSession);
    const leaderLabel = leaderItem.querySelector('span:last-child');
    if (leaderLabel) leaderLabel.textContent = isLeader ? 'Bỏ Leader' : 'Đặt làm Leader';
    leaderItem.style.display = isTargetItselfSplit ? 'none' : '';
    leaderItem.classList.toggle('is-disabled', leaderBlocked);
    leaderItem.setAttribute('aria-disabled', leaderBlocked ? 'true' : 'false');
    leaderItem.title = leaderBlocked
      ? 'Terminal do agent sở hữu không thể làm Leader'
      : (isLeader
        ? 'Thu hồi quyền điều phối các terminal khác của terminal này'
        : 'Cho OMP chạy trong terminal này điều khiển mọi terminal khác và tạo worker');
  }
  // A TUI keeps no scrollback to offer (its alternate buffer is not history), so the
  // honest affordance is the retained capture read as text: labelled lossy because the
  // control codes are stripped rather than emulated.
  const transcriptItem = contextMenu.querySelector('.context-item[data-action="transcript"]');
  if (transcriptItem) {
    const label = transcriptItem.querySelector('span:last-child');
    const isLossyOpen = Boolean(transcriptPreviewSessionId) && transcriptPreviewSessionId === sessionId;
    // A sleeping tab already shows its retained transcript, and there is no live pane
    // to return to until the session is awake.
    const sleepViewShown = isSleeping && sessionId === activeId;
    transcriptItem.classList.toggle('is-disabled', sleepViewShown);
    transcriptItem.setAttribute('aria-disabled', sleepViewShown ? 'true' : 'false');
    if (label) {
      label.textContent = isLossyOpen ? 'Quay lại terminal (Live)' : 'Xem bản ghi (Lossy)...';
    }
    transcriptItem.title = isLossyOpen
      ? 'Đóng bản ghi văn bản và quay lại terminal đang chạy'
      : (sleepViewShown
        ? 'Phiên đang ngủ đã hiển thị bản ghi của nó'
        : 'Đọc transcript dạng văn bản (đã lược bỏ mã điều khiển)');
  }

  contextMenu.style.display = 'flex';
  const menuWidth = 185;
  // Measure instead of hard-coding: the strip gained sleep/wake/category rows, and
  // a stale constant would park the menu off-screen at the bottom edge.
  const menuHeight = contextMenu.offsetHeight || 175;
  const x = Math.min(e.clientX, window.innerWidth - menuWidth - 10);
  const y = Math.min(e.clientY, window.innerHeight - menuHeight - 10);

  contextMenu.style.left = `${Math.max(10, x)}px`;
  contextMenu.style.top = `${Math.max(10, y)}px`;
}

function hideContextMenu() {
  if (contextMenu) contextMenu.style.display = 'none';
  contextTargetSessionId = '';
}

document.addEventListener('click', (e) => {
  if (contextMenu && !contextMenu.contains(e.target)) {
    hideContextMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideContextMenu();
});

contextMenu?.querySelectorAll('.context-item').forEach((item) => {
  item.addEventListener('click', async (e) => {
    e.stopPropagation();
    const action = item.getAttribute('data-action');
    const targetId = contextTargetSessionId || activeId;
    hideContextMenu();

    if (!targetId && action !== 'new') return;

    if (action === 'open-folder') {
      api?.openWorkspace(targetId);
    } else if (action === 'rename') {
      const wrap = queryTabWrap(targetId);
      const titleSpan = wrap?.querySelector('.terminal-tab-title');
      if (wrap && titleSpan) {
        startInlineRename(targetId, wrap, titleSpan);
      }
    } else if (action === 'split') {
      if (!targetId || !api) return;
      const targetSession = sessions.find((x) => x.id === targetId);
      // A split is closed the way a tab is closed (✕ / "Đóng tab này"): splitting a
      // split is not an operation this menu can mean.
      if (targetSession?.splitOf) return;
      activateTabLocally(targetId);
      await toggleManualSplit(targetId);
    } else if (action === 'new') {
      void createTerminal();
    } else if (action === 'sleep') {
      // Sleeping an already-sleeping tab is a no-op: main would have nothing to
      // release, and the round-trip only risks a redundant broadcast.
      if (targetId && !isSessionSleeping(targetId)) {
        const slept = await api?.sleepTerminal?.(targetId);
        if (slept && slept.ok === false && slept.reason === 'SLEEP_REFUSED_WATCHER') {
          showTerminalNotice('Tab này được đánh dấu sync: ngủ sẽ giết watcher. Bỏ đánh dấu sync trước khi cho ngủ.');
        }
      }
    } else if (action === 'sync-role') {
      if (targetId && !isAgentOwnedSession(findSession(targetId))) {
        const owner = findSession(targetId)?.splitOf || targetId;
        const wantSync = findSession(owner)?.role !== 'sync';
        let res = await api?.setTerminalRole?.(owner, wantSync ? 'sync' : null);
        if (res && res.reason === 'SYNC_DUPLICATE' && window.confirm(`Đã có terminal sync "${res.duplicate?.label || ''}" cho cùng theme. Hai watcher cùng đẩy lên một theme sẽ ghi đè nhau. Vẫn đánh dấu?`)) {
          res = await api?.setTerminalRole?.(owner, 'sync', { acknowledgeDuplicate: true });
        }
        if (res && res.ok === false && res.reason !== 'SYNC_DUPLICATE') showTerminalNotice('Không đổi được vai trò sync của terminal này');
      }
    } else if (action === 'wake') {
      if (targetId && isSessionSleeping(targetId)) {
        wakeSleepingSession(targetId, '');
      }
    } else if (action === 'category') {
      const wrap = queryTabWrap(targetId);
      const anchor = wrap || item;
      // The picker speaks for the tab that owns the pane: that owner's group is the value
      // shown, and picking one moves the parent — with its panes — rather than filing a
      // pane into a group its parent is not in.
      showCategoryPicker(findSession(targetId)?.splitOf || targetId, anchor);
    } else if (action === 'assign-capsule') {
      // Repeat the agent guard for programmatic clicks; Main owns session-scope checks.
      if (isAgentOwnedSession(findSession(targetId))) {
        showTerminalNotice('Terminal do agent sở hữu chỉ được xem, không chuyển được sang dự án khác');
        return;
      }
      const wrap = queryTabWrap(targetId);
      const anchor = wrap || item;
      // The move belongs to the tab that owns the pane: its session id is the one Main owns,
      // and a pane moved on its own would be a window split across two projects.
      showCapsulePicker(findSession(targetId)?.splitOf || targetId, anchor);
    } else if (action === 'leader') {
      const target = findSession(targetId);
      if (!target || target.splitOf || isAgentOwnedSession(target)) return;
      await toggleTerminalLeader(target);
    } else if (action === 'transcript') {
      if (transcriptPreviewSessionId === targetId) {
        closeTranscriptPreview();
      } else if (!(isSessionSleeping(targetId) && targetId === activeId)) {
        // The view replaces the active pane, so a background tab's transcript is asked
        // for by selecting that tab first.
        transcriptPreviewSessionId = targetId;
        if (targetId === activeId) syncTerminalPool(sessions, activeId);
        else activateTabLocally(targetId);
      }
    } else if (action === 'close') {
      // `closeSession` owns base sessions; a split is released through the split API,
      // which accepts the split id as its target.
      if (sessions.find((x) => x.id === targetId)?.splitOf) api?.unsplitTerminal?.(targetId);
      else void closeTerminalTab(targetId);
    } else if (action === 'close-others') {
      // The kept tab becomes active first, so main never has to pick a successor elsewhere.
      if (targetId !== activeId && findSession(targetId)) activateTabLocally(targetId);
      const parentId = sessions.find((x) => x.id === targetId)?.splitOf || '';
      for (const s of sessions) {
        // A split cannot outlive its parent, so the parent (and the siblings sharing
        // its pane) stay while a split target is the one being kept.
        if (s.id === targetId || (parentId && (s.id === parentId || s.splitOf === parentId))) continue;
        // A bulk close never reaches an agent's shell: ending one is a per-row decision the person
        // confirms from that row's own close button, so one click cannot stack a dialog per shell.
        if (isAgentOwnedSession(s)) continue;
        if (s.splitOf) api?.unsplitTerminal?.(s.id);
        else api?.closeTerminal(s.id);
      }
    }
  });
});

/**
 * Select a tab in the renderer and in main. Panes are deliberately left to whatever
 * follows: the main process keeps the active session base-scoped, so a split resolves to
 * the parent that owns it, and the pushed session state owns which split is mounted.
 */
function activateTabLocally(targetId) {
  if (!targetId) return;
  const resolvedId = findSession(targetId)?.splitOf || targetId;
  clearWebSelection();
  closeAutomationsTab(true);
  if (resolvedId === activeId) return;
  activeId = resolvedId;
  forEachTabWrap((el) => {
    el.classList.toggle('active', el.getAttribute('data-session-id') === activeId);
  });
  syncTerminalPool(sessions, activeId);
  // The strip shows the active tab's project, so a switch from another project redraws it.
  if (tabStripActive) renderTabs();
  // A popout is a second surface on the same window, not a shell of its own: selecting a tab here
  // is this window's selection, and main holds the one active session every surface follows. The
  // report is also what keeps a popout's own binding current, so a route that resolves "this
  // window's session" resolves to what the user is looking at. Only a selection reports: traffic
  // stays out of this path (a gap recovered by an ack never repoints anything).
  api?.switchTerminal(targetId);
}

/** Group key whose strip must stay on screen after the last tab of that group closes. */
let closeKeepGroupKey = '';
let closeKeepSessionId = '';

/**
 * Close a terminal tab without leaving the project on screen. Main re-picks the active
 * session itself when the active one closes, and its pick is the first session of the whole
 * list, i.e. usually another project, which drags the strip and sidebar there. So the
 * successor is chosen here, inside the closed tab's own group, and selected BEFORE the close
 * is sent. A group left with no tab is pinned so the strip shows it empty instead of hopping.
 */
async function closeTerminalTab(id) {
  const target = findSession(id);
  if (!target || !api) return false;
  if (target.splitOf) return api.unsplitTerminal?.(id);
  if (id === activeId) {
    let group = null;
    for (const g of stripGroupsByKey.values()) {
      if (g.items.some((s) => s.id === id)) { group = g; break; }
    }
    if (group) {
      // A worker the closing Leader drives leaves this group with it: no successor.
      const tabs = group.items.filter((s) => s && !s.splitOf && (s.id === id || s.workerOf !== id));
      const at = tabs.findIndex((s) => s.id === id);
      const successor = tabs[at + 1] || tabs[at - 1] || null;
      if (successor) {
        activateTabLocally(successor.id);
      } else {
        closeKeepGroupKey = group.key;
        closeKeepSessionId = id;
      }
    }
  }
  let closed = false;
  try { closed = await api.closeTerminal(id); } catch { closed = false; }
  if (!closed) closeKeepGroupKey = '';
  return closed;
}

function startInlineRename(sessionId, tabWrapEl, titleSpanEl) {
  if (tabWrapEl.classList.contains('renaming')) return;
  tabWrapEl.classList.add('renaming');

  // The rename field edits the session's real name, not the folder badge a minted row
  // shows: seeding the badge would write "myFolder · 1" over the persisted name.
  const renamed = sessions.find((s) => s.id === sessionId);
  const currentName = (renamed && typeof renamed.name === 'string' && renamed.name) || titleSpanEl.textContent || '';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'terminal-tab-rename-input';
  input.value = currentName;
  input.spellcheck = false;

  titleSpanEl.style.display = 'none';
  titleSpanEl.after(input);
  input.focus();
  input.select();

  // Prevent event bubbling to button container
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  input.addEventListener('mouseup', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
  input.addEventListener('contextmenu', (e) => e.stopPropagation());
  let finished = false;
  const finishRename = async (save) => {
    if (finished) return;
    finished = true;
    const newName = input.value.trim();
    try {
      input.remove();
    } catch {}
    titleSpanEl.style.display = '';
    tabWrapEl.classList.remove('renaming');

    if (save && newName && newName !== currentName) {
      titleSpanEl.textContent = newName;
      const targetSession = sessions.find((s) => s.id === sessionId);
      if (targetSession) targetSession.name = newName;
      try {
        await api?.renameTerminal(sessionId, newName);
      } catch (err) {
        console.error('Failed to rename terminal:', err);
      }
    }
  };

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      finishRename(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finishRename(false);
    }
  });

  input.addEventListener('keyup', (e) => {
    e.stopPropagation();
    e.stopImmediatePropagation();
    // Space key release on button descendants triggers synthetic click in Blink/Chromium
    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
    }
  });

  input.addEventListener('blur', () => {
    finishRename(true);
  });
}

// Per-session activity flags; classified by the shared SessionActivityTracker
// (src/shared/session-activity.ts, shipped as the SessionActivityTracker global)
// so the tab strip and the main-process session pet read one state machine. A
// missing copied asset would otherwise throw ReferenceError at bootstrap and
// kill every indicator — the inert shim keeps the strip quiet but alive.
const sessionActivityTracker = typeof SessionActivityTracker === 'function'
  ? new SessionActivityTracker((sessionId) => updateTabActivityUi(sessionId))
  : { sessions: new Map(), ingest() {} };
const sessionActivity = sessionActivityTracker.sessions;

function notifySessionActivity(sessionId, data) {
  sessionActivityTracker.ingest(sessionId, data);
}


const TAB_ACTIVITY_UI_SPECS = {
  sleeping: {
    iconHtml: `<span class="terminal-tab-sleep-icon" title="Phiên đang ngủ. Gõ phím để đánh thức" aria-label="Đang ngủ">${iconSvg(ICON_MOON, 11)}</span>`,
    beaconClass: 'sleeping',
    beaconTitle: '💤 Đang ngủ (PTY đã giải phóng)',
  },
  waiting: {
    iconHtml: `<span class="terminal-tab-waiting-pulse" title="❓ Đang chờ câu trả lời / phê duyệt của bạn...">?</span>`,
    beaconClass: 'waiting',
    beaconTitle: '❓ Đang chờ câu trả lời',
  },
  'streaming-ai': {
    iconHtml: `<span class="terminal-tab-ai-pulse" title="⚡ AI Agent đang thực thi / phản hồi...">⚡</span>`,
    beaconClass: 'streaming',
    beaconTitle: '⚡ AI đang phản hồi...',
  },
  streaming: {
    iconHtml: `<span class="terminal-tab-spinner" title="Đang thực thi lệnh..."></span>`,
    beaconClass: 'streaming',
    beaconTitle: 'Đang xử lý...',
  },
  thinking: {
    iconHtml: `<span style="font-size:11px;" title="Agent đang suy nghĩ…">🤔</span>`,
    beaconClass: 'thinking',
    beaconTitle: '⏳ Agent đang suy nghĩ…',
  },
  completed: {
    iconHtml: `<span style="color:#10b981;font-weight:bold;font-size:11px;" title="Thực thi hoàn tất">✓</span>`,
    beaconClass: 'completed',
    beaconTitle: '✓ Hoàn tất',
  },
  idle: {
    iconHtml: `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 5 8 8 4 11"/><line x1="9" y1="11" x2="13" y2="11"/></svg>`,
    beaconClass: '',
    beaconTitle: '',
  },
};

const tabActivityWrapCache = new Map();

function resolveTabActivityState(sessionId, act) {
  // Sleep is the terminal presentation state: a sleeping tab shows 💤 and must
  // not be repainted as streaming by a stale activity timer.
  if (isSessionSleeping(sessionId)) return 'sleeping';
  if (act?.isWaiting) return 'waiting';
  if (act?.isStreaming) return act.isAi ? 'streaming-ai' : 'streaming';
  if (act?.isThinking) return 'thinking';
  if (act?.isCompleted) return 'completed';
  return 'idle';
}

/**
 * Project status read-out on the sidebar header. With the tabs in the per-project strip a
 * project's terminals are off screen until it is selected, so its header carries the
 * loudest state among them: waiting for the user, then working, then done.
 */
const HEADER_ACTIVITY_RANK = { waiting: 4, 'streaming-ai': 3, streaming: 3, thinking: 3, completed: 2 };
const HEADER_ACTIVITY_BEACON = {
  waiting: { cls: 'waiting', title: 'Có terminal đang chờ bạn' },
  'streaming-ai': { cls: 'streaming', title: 'Có terminal đang chạy' },
  streaming: { cls: 'streaming', title: 'Có terminal đang chạy' },
  thinking: { cls: 'streaming', title: 'Có terminal đang chạy' },
  completed: { cls: 'completed', title: 'Có terminal vừa xong' },
};
/** Last resolved activity per session, so a repeat signal never re-walks its project. */
const headerActivityBySession = new Map();
/** Which header lists a session: the reverse of `folderHeaderSessionIds`. */
const headerKeyBySession = new Map();

function refreshHeaderActivity(header) {
  const beacon = header && header.querySelector ? header.querySelector('[data-role="project-beacon"]') : null;
  if (!beacon) return;
  const ids = folderHeaderSessionIds.get(header.getAttribute('data-category') || '') || [];
  let best = 'idle';
  for (const id of ids) {
    const state = headerActivityBySession.get(id) || headerSessionState(id);
    if ((HEADER_ACTIVITY_RANK[state] || 0) > (HEADER_ACTIVITY_RANK[best] || 0)) best = state;
  }
  if (beacon._activityState === best) return;
  beacon._activityState = best;
  const spec = HEADER_ACTIVITY_BEACON[best];
  beacon.classList.remove('waiting', 'streaming', 'completed');
  if (spec) beacon.classList.add(spec.cls);
  beacon.title = spec ? spec.title : '';
}

/**
 * A session's state as its project header counts it. An agent that asks the user (OMP `ask`,
 * a permission prompt) is reported by its run card, not by its output, so that card's
 * `waiting_user` wins over whatever the output scan last saw.
 */
function headerSessionState(sessionId) {
  const state = resolveTabActivityState(sessionId, sessionActivity.get(sessionId));
  if (state === 'sleeping') return state;
  const card = runCards.get(sessionId);
  return card && card.state === 'waiting_user' ? 'waiting' : state;
}

function noteHeaderActivity(sessionId) {
  const state = headerSessionState(sessionId);
  if (headerActivityBySession.get(sessionId) === state) return;
  headerActivityBySession.set(sessionId, state);
  const key = headerKeyBySession.get(sessionId);
  const header = key ? categoryHeaders.get(key) : null;
  if (header) refreshHeaderActivity(header);
}

function updateTabActivityUi(sessionId) {
  noteHeaderActivity(sessionId);
  let wrap = tabActivityWrapCache.get(sessionId);
  if (!wrap || !wrap.isConnected) {
    wrap = queryTabWrap(sessionId);
    if (wrap) tabActivityWrapCache.set(sessionId, wrap);
    else tabActivityWrapCache.delete(sessionId);
  }
  if (!wrap) return;

  const nextState = resolveTabActivityState(sessionId, sessionActivity.get(sessionId));
  if (wrap._activityState === nextState) return;

  const iconEl = wrap._activityIconEl || (wrap._activityIconEl = wrap.querySelector('.terminal-tab-icon'));
  const beaconEl = wrap._activityBeaconEl || (wrap._activityBeaconEl = wrap.querySelector('.terminal-tab-status-beacon'));

  // Freshly constructed idle wraps already carry the idle icon and empty beacon.
  if (
    wrap._activityState === undefined &&
    nextState === 'idle' &&
    !wrap.classList.contains('is-waiting') &&
    !wrap.classList.contains('is-streaming') &&
    !wrap.classList.contains('is-completed') &&
    !beaconEl?.classList.contains('sleeping')
  ) {
    wrap._activityState = 'idle';
    return;
  }

  wrap._activityState = nextState;
  wrap.classList.toggle('is-waiting', nextState === 'waiting');
  wrap.classList.toggle('is-streaming', nextState === 'streaming-ai' || nextState === 'streaming');
  wrap.classList.toggle('is-completed', nextState === 'completed');

  const spec = TAB_ACTIVITY_UI_SPECS[nextState];
  if (iconEl && iconEl.innerHTML !== spec.iconHtml) {
    iconEl.innerHTML = spec.iconHtml;
  }
  if (beaconEl) {
    beaconEl.classList.remove('sleeping', 'waiting', 'streaming', 'thinking', 'completed');
    if (spec.beaconClass) beaconEl.classList.add(spec.beaconClass);
    if (beaconEl.title !== spec.beaconTitle) beaconEl.title = spec.beaconTitle;
    if (beaconEl.textContent) beaconEl.textContent = '';
  }
}

// ---------------------------------------------------------------------------
// Run cards: one card per terminal session that has a run, maintained from the
// per-window `onRunCardState` projection Main pushes. A card only ever observes
// and steers the run bound to ITS terminal row — clicking it never retargets a
// browser tab, and its capsule label is attribution, not navigation.
// ---------------------------------------------------------------------------

/** Live run cards for this window, keyed by terminalSessionId. */
const runCards = new Map();
let runCardsUnsubscribe = null;

/** Worker board state: the open dialog's closer, its redraw hook, and the attention filter. */
let activeLeaderBoardClose = null;
let leaderBoardRender = null;
let leaderBoardAttentionOnly = false;
/** Last good Leader-job rows from Main, `{ [leaderTerminalId]: row[] }`; kept when a later read fails. */
let leaderJobsByLeader = {};
let leaderBacklogByLeader = {};
let leaderJobsFetchInFlight = false;

/** Refusal every agent-owned row answers, verbatim from the context-menu gate. */
const AGENT_ROW_VIEW_TITLE = 'Terminal do agent sở hữu chỉ được xem, không chuyển được';

/** The lifecycle states the card and the strip dot can show. */
const RUN_CARD_STATE_LABELS = {
  running: 'đang chạy',
  waiting_user: 'chờ bạn',
  idle: 'nghỉ',
  ended: 'kết thúc',
};

/** Mode badge text; `unset` means "no scoped mode" and shows no badge. */
const RUN_CARD_MODE_LABELS = {
  core: 'Core',
  direct: 'Direct',
  fast: 'Fast',
};


/** `lastEventAt` rendered as a wall-clock time, like "14:03:22". */
function runCardLastEventText(lastEventAt) {
  if (typeof lastEventAt !== 'number' || !Number.isFinite(lastEventAt) || lastEventAt <= 0) return '';
  const d = new Date(lastEventAt);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Accept the pushed projection in its wire shape `{ runs: RunCardState[] }` and the
 * bare array the preload types it as; anything else replaces nothing.
 */
function runCardListFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object' && Array.isArray(payload.runs)) return payload.runs;
  return null;
}

/**
 * Rebuild the map from a pushed projection and repaint every wrap that has one.
 * Wraps for sessions not yet rendered paint their card on the next renderTabs.
 */
function applyRunCardStates(payload) {
  const list = runCardListFromPayload(payload);
  if (!list) return;
  const previous = [...runCards.keys()];
  runCards.clear();
  for (const card of list) {
    if (card && typeof card === 'object' && typeof card.terminalSessionId === 'string' && card.terminalSessionId) {
      runCards.set(card.terminalSessionId, card);
    }
  }
  // The project header's beacon counts a waiting run card: repaint every session it changed.
  for (const sid of new Set([...previous, ...runCards.keys()])) noteHeaderActivity(sid);
  if (!tabsEl) return;
  forEachTabWrap((wrap) => {
    const sid = wrap.getAttribute('data-session-id');
    if (sid) applyRunCardToWrap(wrap, sid);
  });
  // A run card's state also paints its folder header's tally and the triage row that lists
  // the session; the triage rebuild is the repaint its stale button state needs.
  refreshAllFolderHeaderCounts();
  if (triageEl && triageEl.parentNode === tabsEl) ensureTriageSection();
  refreshLeaderBoard();
}

/** Create or repaint the run card of one tab wrap from `runCards`. */
function applyRunCardToWrap(wrap, sessionId) {
  const card = runCards.get(sessionId);
  let cardEl = wrap.querySelector('.terminal-run-card');
  let stripDot = wrap.querySelector('.terminal-run-strip-dot');

  // Only a run waiting on the user earns words on the row: running and idle are already
  // told by the row's leading icon and beacon, and the folder header tallies them. A word
  // on every busy row is noise; "chờ bạn" is the one state that asks for an action.
  let badge = wrap.querySelector('.terminal-tab-run-badge');
  if (card && card.state === 'waiting_user') {
    if (!badge) {
      const btn = wrap.querySelector('.terminal-tab');
      if (btn) {
        badge = document.createElement('span');
        badge.className = 'terminal-tab-run-badge';
        btn.appendChild(badge);
      }
    }
    if (badge) {
      const badgeClass = `terminal-tab-run-badge run-${card.state}`;
      if (badge.className !== badgeClass) badge.className = badgeClass;
      const text = RUN_CARD_STATE_LABELS[card.state] || card.state;
      if (badge.textContent !== text) badge.textContent = text;
    }
  } else if (badge) {
    badge.remove();
  }

  // A sync-role terminal is a theme watcher: its badge says why it cannot be slept.
  const rowSession = findSession(sessionId);
  let syncBadge = wrap.querySelector('.terminal-tab-sync-badge');
  if (rowSession && rowSession.role === 'sync') {
    if (!syncBadge) {
      const btn = wrap.querySelector('.terminal-tab');
      if (btn) {
        syncBadge = document.createElement('span');
        syncBadge.className = 'terminal-tab-sync-badge';
        const roleBadge = sessionRoleBadge('sync');
        syncBadge.textContent = roleBadge.text;
        syncBadge.title = roleBadge.title;
        btn.appendChild(syncBadge);
      }
    }
  } else if (syncBadge) {
    syncBadge.remove();
  }

  // The card is a second line under the row. An idle run already speaks through the
  // row's `nghỉ` badge, so its card would only repeat it and grow the row; every other
  // state (live controls, the compact ended card) earns the line.
  const cardEarnsALine = Boolean(card) && card.state !== 'idle';
  if (!card || (terminalTabLayout === 'sidebar' && !cardEarnsALine)) {
    if (cardEl) cardEl.remove();
    if (stripDot) stripDot.remove();
    wrap.classList.remove('has-run-card');
    return;
  }

  // The horizontal strip has no room for a card: the run's state folds into one
  // small dot inside the tab button and the card element stays out of the DOM.
  if (terminalTabLayout !== 'sidebar') {
    if (cardEl) cardEl.remove();
    wrap.classList.remove('has-run-card');
    const btn = wrap.querySelector('.terminal-tab');
    if (!stripDot && btn) {
      stripDot = document.createElement('span');
      stripDot.className = 'terminal-run-strip-dot';
      btn.appendChild(stripDot);
    }
    if (stripDot) {
      stripDot.className = `terminal-run-strip-dot run-${card.state}${card.stale ? ' is-stale' : ''}`;
    }
    return;
  }
  if (stripDot) stripDot.remove();

  // Structural fields rebuild the card subtree; there is no repaint-only path left
  // because the 1s elapsed ticker was removed with the elapsed read-out.
  const sig = [
    card.state, card.stale ? 'stale' : 'fresh', card.mode || 'unset',
    card.lastTool || '', card.promptHead || '', card.capsuleId || '',
    card.viewOnly ? 'view' : 'operate',
    card.changes ? `${card.changes.fileCount}/${card.changes.files.join('|')}` : '',
    card.lastEventAt || 0,
  ].join('~');
  if (!cardEl || cardEl.getAttribute('data-run-sig') !== sig) {
    if (cardEl) cardEl.remove();
    cardEl = buildRunCard(card, sessionId);
    wrap.appendChild(cardEl);
  }

  wrap.classList.add('has-run-card');
}

/** The whole card subtree for one run. Every agent-supplied string is textContent. */
function buildRunCard(card, sessionId) {
  const el = document.createElement('div');
  const stateClass = `run-${typeof card.state === 'string' ? card.state : 'idle'}`;
  const isEnded = card.state === 'ended';
  // Every run card is a single head line — the row never grows for a card.
  // The changes file list is the only element allowed to drop to a second row,
  // and only after the user opens it.
  el.className = `terminal-run-card is-compact ${stateClass}${card.stale ? ' is-stale' : ''}`;
  el.setAttribute('data-session-id', sessionId);
  // The structural signature `applyRunCardToWrap` compares before rebuilding.
  el.setAttribute('data-run-sig', [
    card.state, card.stale ? 'stale' : 'fresh', card.mode || 'unset',
    card.lastTool || '', card.promptHead || '', card.capsuleId || '',
    card.viewOnly ? 'view' : 'operate',
    card.changes ? `${card.changes.fileCount}/${card.changes.files.join('|')}` : '',
    card.lastEventAt || 0,
  ].join('~'));
  if (typeof card.promptHead === 'string' && card.promptHead) {
    el.title = card.promptHead;
    el.setAttribute('title', card.promptHead);
  }

  const head = document.createElement('div');
  head.className = 'terminal-run-head';

  const dot = document.createElement('span');
  dot.className = `terminal-run-dot ${stateClass}`;
  head.appendChild(dot);

  const stateEl = document.createElement('span');
  stateEl.className = 'terminal-run-state';
  stateEl.textContent = RUN_CARD_STATE_LABELS[card.state] || card.state || '';
  head.appendChild(stateEl);


  const lastEvent = runCardLastEventText(card.lastEventAt);
  if (lastEvent) {
    const lastEl = document.createElement('span');
    lastEl.className = 'terminal-run-lastevent';
    lastEl.textContent = lastEvent;
    lastEl.title = 'Sự kiện cuối của run';
    head.appendChild(lastEl);
  }

  const modeLabel = RUN_CARD_MODE_LABELS[card.mode] || '';
  if (modeLabel) {
    const badge = document.createElement('span');
    badge.className = `terminal-run-mode mode-${card.mode}`;
    badge.textContent = modeLabel;
    head.appendChild(badge);
  }
  // Tool and capsule ride the same head line; both ellipsize when the strip is
  // narrow and the full strings stay on tooltips/the prompt title.
  if (typeof card.lastTool === 'string' && card.lastTool) {
    const tool = document.createElement('span');
    tool.className = 'terminal-run-tool';
    tool.textContent = card.lastTool;
    head.appendChild(tool);
  }
  if (typeof card.capsuleId === 'string' && card.capsuleId) {
    const capsule = document.createElement('span');
    capsule.className = 'terminal-run-capsule';
    capsule.textContent = capsuleLabelOf(card.capsuleId);
    const path = capsulePathOf(card.capsuleId);
    capsule.title = path ? `${card.capsuleId} — ${path}` : card.capsuleId;
    head.appendChild(capsule);
  }
  el.appendChild(head);

  // An ended run is evidence, not a control surface: it shows what it last did and
  // offers nothing to press, exactly like a view-only row — except view-only rows
  // belong to a live run somebody else owns, so they name that instead.
  if (isEnded) {
    const chip = document.createElement('span');
    chip.className = 'terminal-run-ended-chip';
    chip.textContent = card.stale ? 'kết thúc · mất dấu' : 'kết thúc';
    if (card.stale) chip.title = 'Tiến trình agent đã mất — run bị đánh dấu cũ, không còn điều khiển được';
    head.appendChild(chip);
  } else if (card.viewOnly) {
    // A run somebody else's agent owns is view-only evidence; OMP (not this
    // banner) owns cancel/steer now, so the row renders a tag and nothing else.
    const tag = document.createElement('span');
    tag.className = 'terminal-run-viewonly';
    tag.textContent = 'Chỉ xem';
    tag.title = AGENT_ROW_VIEW_TITLE;
    head.appendChild(tag);
  }

  const changes = card.changes && typeof card.changes === 'object' ? card.changes : null;
  if (changes && changes.fileCount > 0) {
    const footer = document.createElement('div');
    footer.className = 'terminal-run-changes';
    const summary = document.createElement('button');
    summary.type = 'button';
    summary.className = 'terminal-run-changes-summary';
    summary.textContent = `${changes.fileCount} file đã sửa`;
    const list = document.createElement('div');
    list.className = 'terminal-run-changes-list';
    list.style.display = 'none';
    for (const file of Array.isArray(changes.files) ? changes.files : []) {
      const row = document.createElement('div');
      row.className = 'terminal-run-file';
      row.textContent = file;
      row.title = `${file} — mở trong VS Code`;
      row.onclick = (e) => {
        e.stopPropagation();
        if (typeof api?.openInVSCode === 'function') void api.openInVSCode(file);
      };
      list.appendChild(row);
    }
    summary.onclick = (e) => {
      e.stopPropagation();
      list.style.display = list.style.display === 'none' ? 'block' : 'none';
    };
    footer.appendChild(list);
    // The count rides the head line on every state; only the expandable file
    // list drops to a second row, and only when the user opens it.
    head.appendChild(summary);
    el.appendChild(footer);
  }
  return el;
}
// Cancel/steer controls and the elapsed clock were removed: run cards are
// display-only surfaces now — OMP owns run lifecycle, so this card carries
// evidence (state, last event, changes) and the view-only tag for foreign-owned
// runs, never buttons to press.

if (typeof api?.onRunCardState === 'function') {
  try {
    runCardsUnsubscribe = api.onRunCardState((payload) => {
      applyRunCardStates(payload);
    });
  } catch (err) {
    console.error('[run-cards] onRunCardState subscription error:', err);
  }
}

// ---------------------------------------------------------------------------
// Capsule pinned brief: the storefront context every agent run on this project's
// terminals receives. Edited from the capsule group header in the manager; a
// refused write surfaces its reason instead of silently keeping the old text.
// ---------------------------------------------------------------------------
let activeCapsuleBriefClose = null;

/** Close the brief dialog if one is open (called from the teardown path too). */
function closeCapsuleBriefDialog() {
  if (typeof activeCapsuleBriefClose === 'function') activeCapsuleBriefClose();
}

/**
 * Open the pinned-brief dialog for one capsule. The dialog edits capsule metadata,
 * never the run or the browser: saving changes what context the next prompt carries,
 * not where anything is displayed.
 */
function openCapsuleBriefDialog(capsuleId) {
  if (typeof api?.capsuleGetBrief !== 'function' || typeof api?.capsuleSetBrief !== 'function') {
    showTerminalNotice('Không mở được ghi chú dự án: preload thiếu capsule brief');
    return;
  }
  const dialog = document.getElementById('capsuleBriefDialog');
  if (!dialog) return;
  if (activeCapsuleBriefClose) activeCapsuleBriefClose();

  const titleEl = document.getElementById('capsuleBriefTitle');
  const urlEl = document.getElementById('capsuleBriefUrl');
  const siteEl = document.getElementById('capsuleBriefSite');
  const themeEl = document.getElementById('capsuleBriefTheme');
  const rulesEl = document.getElementById('capsuleBriefRules');
  const errorEl = document.getElementById('capsuleBriefError');
  const saveBtn = document.getElementById('capsuleBriefSave');
  const clearBtn = document.getElementById('capsuleBriefClear');
  const cancelBtn = document.getElementById('capsuleBriefCancel');

  const label = capsuleLabelOf(capsuleId);
  if (titleEl) titleEl.textContent = `Ghi chú dự án — ${label}`;
  if (urlEl) urlEl.value = '';
  if (siteEl) siteEl.value = '';
  if (themeEl) themeEl.value = '';
  if (rulesEl) rulesEl.value = '';
  const setError = (text) => {
    if (errorEl) errorEl.textContent = text || '';
  };
  setError('');
  dialog.setAttribute('data-capsule-id', capsuleId);
  dialog.style.display = 'flex';

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    dialog.style.display = 'none';
    document.removeEventListener('keydown', onDocumentKeydown);
    document.removeEventListener('click', onDocumentClick);
    if (activeCapsuleBriefClose === close) activeCapsuleBriefClose = null;
  };
  const onDocumentClick = (e) => {
    if (!dialog.contains(e.target)) close();
  };
  const onDocumentKeydown = (e) => {
    if (e.key === 'Escape') close();
  };

  const writeBrief = async (brief) => {
    try {
      const reply = await api.capsuleSetBrief(capsuleId, brief);
      if (reply && reply.ok === true) {
        close();
        showTerminalNotice(brief ? 'Đã lưu ghi chú dự án' : 'Đã xoá ghi chú dự án', 'success');
      } else {
        const reason = reply && typeof reply.reason === 'string' ? reply.reason : 'INVALID_PAYLOAD';
        const message = reply && typeof reply.message === 'string' && reply.message ? ` — ${reply.message}` : '';
        setError(`Không lưu được ghi chú: ${reason}${message}`);
      }
    } catch (err) {
      setError(`Không lưu được ghi chú: ${bridgeErrorText(err)}`);
    }
  };

  if (saveBtn) {
    saveBtn.onclick = (e) => {
      e.stopPropagation();
      const brief = {
        storefrontUrl: urlEl && urlEl.value.trim() ? urlEl.value.trim() : undefined,
        siteName: siteEl && siteEl.value.trim() ? siteEl.value.trim() : undefined,
        themeId: themeEl && themeEl.value.trim() ? themeEl.value.trim() : undefined,
        rules: rulesEl
          ? rulesEl.value.split('\n').map((line) => line.trim()).filter(Boolean)
          : undefined,
      };
      if (brief.rules && brief.rules.length === 0) brief.rules = undefined;
      const hasAnyField = Object.values(brief).some((value) => value !== undefined);
      void writeBrief(hasAnyField ? brief : null);
    };
  }
  if (clearBtn) {
    clearBtn.onclick = (e) => {
      e.stopPropagation();
      void writeBrief(null);
    };
  }
  if (cancelBtn) {
    cancelBtn.onclick = (e) => {
      e.stopPropagation();
      close();
    };
  }
  for (const field of [urlEl, siteEl, themeEl, rulesEl]) {
    if (!field) continue;
    field.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    field.addEventListener('click', (e) => e.stopPropagation());
  }
  setTimeout(() => {
    if (closed) return;
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydown);
  }, 10);
  activeCapsuleBriefClose = close;
  try { if (urlEl) urlEl.focus(); } catch {}

  void (async () => {
    try {
      const reply = await api.capsuleGetBrief(capsuleId);
      if (closed) return;
      if (reply && reply.ok === true) {
        const brief = reply.brief && typeof reply.brief === 'object' ? reply.brief : null;
        if (urlEl) urlEl.value = brief?.storefrontUrl || '';
        if (siteEl) siteEl.value = brief?.siteName || '';
        if (themeEl) themeEl.value = brief?.themeId || '';
        if (rulesEl) rulesEl.value = Array.isArray(brief?.rules) ? brief.rules.join('\n') : '';
      } else {
        const reason = reply && typeof reply.reason === 'string' ? reply.reason : 'INVALID_PAYLOAD';
        const message = reply && typeof reply.message === 'string' && reply.message ? ` — ${reply.message}` : '';
        setError(`Không đọc được ghi chú: ${reason}${message}`);
      }
    } catch (err) {
      if (!closed) setError(`Không đọc được ghi chú: ${bridgeErrorText(err)}`);
    }
  })();
}

/** Leader terminal's name as the sidebar and the board show it. */
function leaderDisplayName(session) {
  return (session && (session.displayLabel || session.name)) || (session && session.id) || '';
}

/**
 * Leader / worker marks on one row, stamped by Main's projection (`leader`, `workerOf`).
 * A crown marks a Leader; a worker carries the Leader's name in its tooltip. Both are
 * repainted every render because the Leader's name is live.
 */
function applyLeaderBadges(wrap, session) {
  const btn = wrap.querySelector('.terminal-tab');
  if (!btn) return;
  let leaderBadge = wrap.querySelector('.terminal-tab-leader-badge');
  if (session.leader === true && !session.splitOf) {
    if (!leaderBadge) {
      leaderBadge = document.createElement('span');
      leaderBadge.className = 'terminal-tab-leader-badge';
      leaderBadge.textContent = '👑';
      leaderBadge.title = 'Leader';
      btn.appendChild(leaderBadge);
    }
  } else if (leaderBadge) {
    leaderBadge.remove();
  }
  let workerBadge = wrap.querySelector('.terminal-tab-worker-badge');
  if (typeof session.workerOf === 'string' && session.workerOf && !session.splitOf) {
    if (!workerBadge) {
      workerBadge = document.createElement('span');
      workerBadge.className = 'terminal-tab-worker-badge';
      workerBadge.textContent = '⇠';
      btn.appendChild(workerBadge);
    }
    const owner = findSession(session.workerOf);
    // A worker whose owner is no longer a Leader here keeps its theme-push gate and is listed in the
    // board's orphan section, so the tooltip must not name a Leader. An owner row that is still on the
    // strip but unmarked is a former Leader; an owner missing from this window's list may simply live
    // in another window, so it is not claimed to be a former one.
    let title;
    if (!owner) title = `⇠ Worker mồ côi (Leader không có trong cửa sổ này: ${session.workerOf})`;
    else if (owner.leader !== true) title = `⇠ Worker mồ côi (Leader cũ: ${leaderDisplayName(owner)})`;
    else title = `⇠ Leader: ${leaderDisplayName(owner)}`;
    if (workerBadge.title !== title) workerBadge.title = title;
  } else if (workerBadge) {
    workerBadge.remove();
  }
}

// ---------------------------------------------------------------------------
// Worker board (Manager only): one section per Leader terminal with the workers it
// drives and each one's OMP run state. It only reads `sessions` and `runCards`, so it
// repaints from the same pushes that repaint the sidebar.
// ---------------------------------------------------------------------------

/** How often the open board re-reads "N giây trước", which goes stale between pushes. */
const LEADER_BOARD_TICK_MS = 20_000;

/**
 * One row's board status. `bucket` feeds the per-Leader tally; `attention` is what the
 * "Chỉ hiện dòng cần chú ý" filter keeps: a run waiting on the person, one that finished its
 * turn, one that went silent, or one that is over.
 */
function leaderBoardStatusOf(session) {
  if (session.state === 'exited') return { key: 'exited', label: 'đã thoát', bucket: 'ended', attention: true };
  const card = runCards.get(session.id);
  if (card) {
    // A silent run is projected as ended + stale; "kết thúc" would claim the agent finished,
    // so staleness is checked first and named for what is actually known.
    if (card.stale) {
      return {
        key: 'stale',
        label: 'không phản hồi',
        bucket: 'stale',
        attention: true,
        hint: 'Hook OMP không báo cáo hơn 45 giây hoặc tiến trình OMP đã mất',
      };
    }
    if (card.state === 'ended') {
      return { key: 'ended', label: RUN_CARD_STATE_LABELS.ended, bucket: 'ended', attention: true };
    }
    const label = RUN_CARD_STATE_LABELS[card.state] || card.state || '';
    if (card.state === 'running') return { key: 'running', label, bucket: 'running', attention: false };
    if (card.state === 'waiting_user') return { key: 'waiting_user', label, bucket: 'waiting_user', attention: true };
    // An idle run that has already answered at least one prompt is a finished turn the person
    // is expected to look at; an idle run that never ran one is just an open OMP.
    if (card.state === 'idle' && typeof card.runSeq === 'number' && card.runSeq >= 1) {
      return { key: 'done', label: 'xong lượt', bucket: 'done', attention: true };
    }
    return { key: 'idle', label, bucket: 'idle', attention: false };
  }
  if (session.state === 'sleeping') return { key: 'sleeping', label: 'ngủ', bucket: 'idle', attention: false };
  return { key: 'shell', label: 'shell', bucket: 'idle', attention: false };
}

/** `lastEventAt` as "5 giây trước"; empty when the run never reported one. */
function leaderBoardAgeText(timestamp) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 10) return 'vừa xong';
  if (seconds < 60) return `${seconds} giây trước`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} phút trước`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} giờ trước`;
  return `${Math.floor(hours / 24)} ngày trước`;
}

/**
 * Read the Leader job ledger through Main. A failed or malformed answer leaves the last good
 * rows on screen. One read at a time: a tick that arrives while a read is still in flight is
 * skipped, so a slow ledger read never stacks up behind the 20 s tick.
 */
async function fetchLeaderJobs() {
  if (typeof api?.getLeaderJobs !== 'function' || leaderJobsFetchInFlight) return;
  leaderJobsFetchInFlight = true;
  let reply;
  try {
    reply = await api.getLeaderJobs();
  } catch {
    return;
  } finally {
    leaderJobsFetchInFlight = false;
  }
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return;
  // Main answers `{ jobs, backlog }`; a bare map is still accepted so a stale Main keeps the rows.
  const envelope = !Array.isArray(reply.jobs) && reply.jobs && typeof reply.jobs === 'object' ? reply.jobs : reply;
  leaderJobsByLeader = envelope;
  leaderBacklogByLeader = reply.backlog && typeof reply.backlog === 'object' && !Array.isArray(reply.backlog) ? reply.backlog : {};
  refreshLeaderBoard();
}

/** A job state as the run-state chip classes the board already styles. */
const LEADER_JOB_STATE_CHIPS = {
  open: { key: 'idle', label: 'mới mở' },
  dispatched: { key: 'running', label: 'đang chạy' },
  settled: { key: 'done', label: 'worker xong lượt' },
  reported: { key: 'done', label: 'có báo cáo' },
  needs_input: { key: 'waiting_user', label: 'chờ bạn trả lời' },
  worker_dead: { key: 'ended', label: 'worker đã chết' },
  verified: { key: 'done', label: 'đã kiểm chứng' },
  'user-approved': { key: 'done', label: 'bạn đã duyệt' },
  closed: { key: 'ended', label: 'đã đóng' },
};

/** Rows of one Leader, needs-me first; the order Main sent is kept inside each group. */
function leaderJobRowsOf(leaderId) {
  const rows = leaderJobsByLeader && Array.isArray(leaderJobsByLeader[leaderId]) ? leaderJobsByLeader[leaderId] : [];
  const valid = rows.filter((r) => r && typeof r === 'object' && typeof r.job === 'string');
  const needs = valid.filter((r) => r.needsMe === true);
  const rest = valid.filter((r) => r.needsMe !== true);
  return [...needs, ...rest];
}

function buildLeaderJobRow(job) {
  const row = document.createElement('tr');
  row.className = `leader-job-row${job.needsMe === true ? ' is-attention' : ''}`;
  row.setAttribute('data-job', job.job);
  const hasRound = typeof job.round === 'number' && Number.isFinite(job.round);
  const roundText = hasRound ? `r${job.round}${typeof job.kind === 'string' && job.kind ? `/${job.kind}` : ''}` : '';
  const chipInfo = LEADER_JOB_STATE_CHIPS[job.state] || { key: 'idle', label: String(job.state ?? '') };
  const stateCell = document.createElement('td');
  const chip = document.createElement('span');
  chip.className = `leader-board-state run-${job.stale === true ? 'stale' : chipInfo.key}`;
  chip.textContent = job.stale === true ? `${chipInfo.label} · treo` : chipInfo.label;
  if (typeof job.blocking === 'string' && job.blocking) chip.title = job.blocking;
  stateCell.appendChild(chip);

  let silent = '';
  if (typeof job.silentMin === 'number' && Number.isFinite(job.silentMin)) {
    silent = `im lặng ${job.silentMin} phút`;
    if (typeof job.lastTool === 'string' && job.lastTool) silent += ` · ${job.lastTool}`;
  }
  const report = typeof job.reportStatus === 'string' ? job.reportStatus : '';

  const nameCell = buildLeaderBoardCell('', 'leader-board-cell-name', job.job);
  const terminalId = typeof job.worker === 'string' && job.worker && findSession(job.worker) ? job.worker : null;
  if (terminalId) {
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'leader-job-open';
    open.textContent = job.job;
    open.onclick = (e) => {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      focusTerminalFromBoard(terminalId);
    };
    nameCell.appendChild(open);
    row.onclick = () => focusTerminalFromBoard(terminalId);
  } else {
    nameCell.textContent = job.job;
  }
  row.append(
    nameCell,
    buildLeaderBoardCell(roundText, 'leader-job-cell-round', ''),
    stateCell,
    buildLeaderBoardCell(silent, 'leader-board-cell-age', silent),
    buildLeaderBoardCell(report, 'leader-job-cell-report', ''),
    buildLeaderBoardCell(job.needsMe === true ? 'Cần bạn' : '', 'leader-job-cell-needs', ''),
  );
  return row;
}

/** The jobs table of one Leader, or null when it has nothing to show. */
function buildLeaderJobsBlock(leaderId) {
  let jobs = leaderJobRowsOf(leaderId);
  if (leaderBoardAttentionOnly) jobs = jobs.filter((r) => r.needsMe === true);
  const backlogRow = leaderBacklogByLeader && leaderBacklogByLeader[leaderId];
  const backlog = backlogRow && typeof backlogRow === 'object' && Number.isFinite(backlogRow.pending) ? backlogRow : null;
  if (jobs.length === 0 && !backlog) return null;
  const block = document.createElement('div');
  block.className = 'leader-job-block';
  if (backlog && backlog.pending > 0) {
    // The wake watcher deferred these because the pane is busy or absent; the count and reason say
    // why a Leader that owns open jobs looks quiet, instead of leaving that to main.log.
    const note = document.createElement('div');
    note.className = 'leader-job-backlog';
    note.textContent = `${backlog.pending} lượt đánh thức đang chờ`;
    if (typeof backlog.reason === 'string' && backlog.reason) note.textContent += ` · ${backlog.reason}`;
    if (Number.isFinite(backlog.at) && backlog.at > 0) note.title = `Lần chờ gần nhất: ${new Date(backlog.at).toLocaleString('vi-VN')}`;
    block.appendChild(note);
  }
  if (jobs.length === 0) return block;
  const table = document.createElement('table');
  table.className = 'leader-board-table leader-job-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['Job', 'Vòng', 'Trạng thái', 'Im lặng', 'Báo cáo', '']) {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  const tbody = document.createElement('tbody');
  for (const job of jobs) tbody.appendChild(buildLeaderJobRow(job));
  table.append(thead, tbody);
  block.appendChild(table);
  return block;
}

/** Project a worker belongs to, by the folder Main stamped, else its capsule's name. */
function leaderBoardProjectOf(session) {
  if (session.folderLabel) return session.folderLabel;
  const capsuleId = capsuleIdOf(session);
  return capsuleId && capsuleIndex.has(capsuleId) ? capsuleLabelOf(capsuleId) : '';
}

/** Jump to a terminal from the board or a notification click: clear covering views first. */
function focusTerminalFromBoard(sessionId) {
  if (!findSession(sessionId)) return;
  closeLeaderBoard();
  clearWebSelection();
  closeAutomationsTab(true);
  stripSelectedGroupKey = '';
  if (sessionId !== activeId) {
    activateTabLocally(sessionId);
    reconcileSplitPanes();
    fitCurrentTerminal();
  } else {
    if (tabStripActive) renderTabs();
    api?.switchTerminal?.(sessionId);
    fitCurrentTerminal();
  }
  focusMainPane();
}

function buildLeaderBoardCell(text, className, title) {
  const cell = document.createElement('td');
  if (className) cell.className = className;
  cell.textContent = text;
  if (title) cell.title = title;
  return cell;
}

function buildLeaderBoardRow(worker) {
  const status = leaderBoardStatusOf(worker);
  const card = runCards.get(worker.id);
  const row = document.createElement('tr');
  row.className = `leader-board-row${status.attention ? ' is-attention' : ''}`;
  row.setAttribute('data-session-id', worker.id);
  const taskTitle = worker.workerTitle || worker.name || worker.id;
  const project = leaderBoardProjectOf(worker);
  const prompt = card && card.promptHead ? card.promptHead : '';
  // The name is a real button: it is the keyboard and screen-reader way into the terminal.
  // The row stays clickable for the mouse; the button stops the click so it opens once.
  const nameCell = buildLeaderBoardCell('', 'leader-board-cell-name', worker.name || '');
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'leader-board-row-open';
  open.textContent = taskTitle;
  open.onclick = (e) => {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    focusTerminalFromBoard(worker.id);
  };
  nameCell.appendChild(open);
  const stateCell = document.createElement('td');
  const chip = document.createElement('span');
  chip.className = `leader-board-state run-${status.key}`;
  chip.textContent = status.label;
  if (status.hint) chip.title = status.hint;
  stateCell.appendChild(chip);
  row.append(
    nameCell,
    buildLeaderBoardCell(project, 'leader-board-cell-project', worker.folderPath || worker.cwd || ''),
    stateCell,
    buildLeaderBoardCell(prompt, 'leader-board-cell-prompt', prompt),
    buildLeaderBoardCell(leaderBoardAgeText(card && card.lastEventAt), 'leader-board-cell-age', ''),
  );
  row.onclick = () => focusTerminalFromBoard(worker.id);
  return row;
}

/**
 * One board section. `leader` is the Leader terminal that drives `workers`; `null` builds the
 * orphan section, whose workers name a terminal that is no longer a Leader.
 */
function buildLeaderBoardSection(leader, workers) {
  const section = document.createElement('section');
  section.className = leader ? 'leader-board-section' : 'leader-board-section is-orphan';
  if (leader) section.setAttribute('data-leader-id', leader.id);
  else section.setAttribute('data-orphans', 'true');

  const head = document.createElement('div');
  head.className = 'leader-board-section-head';
  let name;
  if (leader) {
    name = document.createElement('button');
    name.type = 'button';
    name.className = 'leader-board-leader';
    name.textContent = `👑 ${leaderDisplayName(leader)}`;
    name.title = 'Mở terminal Leader';
    name.onclick = () => focusTerminalFromBoard(leader.id);
  } else {
    name = document.createElement('span');
    name.className = 'leader-board-orphan-title';
    name.textContent = 'Worker mồ côi';
  }
  const tally = { running: 0, waiting_user: 0, done: 0, idle: 0, ended: 0, stale: 0 };
  for (const worker of workers) tally[leaderBoardStatusOf(worker).bucket] += 1;
  const summary = document.createElement('span');
  summary.className = 'leader-board-summary';
  let summaryText = `${workers.length} worker · đang chạy ${tally.running} · chờ bạn ${tally.waiting_user} · xong lượt ${tally.done} · nghỉ ${tally.idle} · kết thúc ${tally.ended}`;
  if (tally.stale > 0) summaryText += ` · không phản hồi ${tally.stale}`;
  summary.textContent = summaryText;
  head.append(name, summary);
  section.appendChild(head);

  if (!leader) {
    const hint = document.createElement('div');
    hint.className = 'leader-board-orphan-hint';
    hint.textContent = 'Leader của các worker này đã bị bỏ hoặc đã đóng. Chúng vẫn bị chặn push theme; một Leader (cũ hoặc khác) ghi vào terminal của worker để nhận lại.';
    section.appendChild(hint);
  }

  if (leader) {
    const jobsBlock = buildLeaderJobsBlock(leader.id);
    if (jobsBlock) section.appendChild(jobsBlock);
  }

  const shown = leaderBoardAttentionOnly
    ? workers.filter((worker) => leaderBoardStatusOf(worker).attention)
    : workers;
  if (shown.length === 0) {
    const none = document.createElement('div');
    none.className = 'leader-board-none';
    none.textContent = workers.length === 0
      ? 'Nhờ OMP trong terminal Leader giao việc để worker xuất hiện ở đây.'
      : 'Không có dòng nào cần chú ý.';
    section.appendChild(none);
    return section;
  }

  const table = document.createElement('table');
  table.className = 'leader-board-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['Tên / việc', 'Project', 'Trạng thái', 'Prompt', 'Cập nhật']) {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  const tbody = document.createElement('tbody');
  for (const worker of shown) tbody.appendChild(buildLeaderBoardRow(worker));
  table.append(thead, tbody);
  section.appendChild(table);
  return section;
}

/**
 * Which board control holds focus, so a repaint can give it back. The board repaints on every
 * session push, every run-card push and the refresh tick, and rebuilding the body drops focus
 * to the page.
 */
function leaderBoardFocusTarget(body) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (!active || active === body || typeof active.closest !== 'function' || !body.contains(active)) return null;
  const row = active.closest('.leader-board-row');
  if (row) return { kind: 'row', id: row.getAttribute('data-session-id') };
  const section = active.closest('.leader-board-section');
  const leaderId = section ? section.getAttribute('data-leader-id') : null;
  return leaderId ? { kind: 'leader', id: leaderId } : null;
}

function restoreLeaderBoardFocus(body, target) {
  if (!target || !target.id) return;
  let el = null;
  if (target.kind === 'row') {
    const row = Array.from(body.querySelectorAll('.leader-board-row'))
      .find((candidate) => candidate.getAttribute('data-session-id') === target.id);
    el = row ? row.querySelector('.leader-board-row-open') : null;
  } else {
    const section = Array.from(body.querySelectorAll('.leader-board-section'))
      .find((candidate) => candidate.getAttribute('data-leader-id') === target.id);
    el = section ? section.querySelector('.leader-board-leader') : null;
  }
  try { if (el) el.focus({ preventScroll: true }); } catch {}
}

/** Rebuild the board body from the live `sessions` and `runCards`. */
function renderLeaderBoardBody(body) {
  const focusTarget = leaderBoardFocusTarget(body);
  body.innerHTML = '';
  while (body.firstChild) body.removeChild(body.firstChild);
  const list = Array.isArray(sessions) ? sessions : [];
  const leaders = list.filter((s) => s.leader === true && !s.splitOf);
  const leaderIds = new Set(leaders.map((s) => s.id));
  // A worker keeps its theme-push gate when its Leader is unmarked or closed; it is listed on
  // its own so it neither vanishes from the board nor reads as a normal terminal.
  const orphans = list.filter((s) => typeof s.workerOf === 'string' && s.workerOf && !leaderIds.has(s.workerOf) && !s.splitOf);
  if (leaders.length === 0 && orphans.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'leader-board-empty';
    empty.textContent = 'Chưa có Leader nào. Bấm chuột phải vào một terminal → “Đặt làm Leader”, rồi chạy OMP trong terminal đó để nó điều phối các terminal khác.';
    body.appendChild(empty);
    return;
  }
  for (const leader of leaders) {
    const workers = list.filter((s) => s.workerOf === leader.id && !s.splitOf);
    body.appendChild(buildLeaderBoardSection(leader, workers));
  }
  if (orphans.length > 0) body.appendChild(buildLeaderBoardSection(null, orphans));
  restoreLeaderBoardFocus(body, focusTarget);
}

/** Repaint the board if it is open; called from every session and run-card push. */
function refreshLeaderBoard() {
  if (typeof leaderBoardRender === 'function') leaderBoardRender();
}

/** Close the board if open (also the teardown path). */
function closeLeaderBoard() {
  if (typeof activeLeaderBoardClose === 'function') activeLeaderBoardClose();
}

function openLeaderBoard() {
  if (activeLeaderBoardClose) {
    activeLeaderBoardClose();
    return;
  }
  const dialog = document.getElementById('leaderBoardDialog');
  const body = document.getElementById('leaderBoardBody');
  if (!dialog || !body) return;
  const modal = dialog.querySelector('.leader-board-modal') || dialog;
  const attentionBox = document.getElementById('leaderBoardAttention');
  const closeBtn = document.getElementById('leaderBoardClose');

  let closed = false;
  let tick = null;
  // `returnFocus` is set only when the person dismissed the board from the board itself (Escape
  // or the close button); an outside click or a jump into a terminal puts focus elsewhere.
  const close = (returnFocus) => {
    if (closed) return;
    closed = true;
    dialog.style.display = 'none';
    document.removeEventListener('keydown', onDocumentKeydown);
    document.removeEventListener('click', onDocumentClick);
    clearInterval(tick);
    if (leaderBoardRender === render) leaderBoardRender = null;
    if (activeLeaderBoardClose === close) activeLeaderBoardClose = null;
    if (returnFocus === true) {
      const opener = document.getElementById('btnLeaderBoard');
      try { if (opener) opener.focus(); } catch {}
    }
  };
  const onDocumentClick = (e) => {
    if (!modal.contains(e.target)) close();
  };
  const onDocumentKeydown = (e) => {
    if (e.key === 'Escape') close(true);
  };
  const render = () => renderLeaderBoardBody(body);

  if (attentionBox) {
    attentionBox.checked = leaderBoardAttentionOnly;
    attentionBox.onchange = () => {
      leaderBoardAttentionOnly = Boolean(attentionBox.checked);
      render();
    };
  }
  if (closeBtn) closeBtn.onclick = (e) => { e.stopPropagation(); close(true); };

  leaderBoardRender = render;
  activeLeaderBoardClose = close;
  render();
  fetchLeaderJobs();
  dialog.style.display = 'flex';
  // The click that opened the board is still bubbling: listening for the outside click only
  // after it has passed keeps the board from closing on the gesture that opened it.
  setTimeout(() => {
    if (closed) return;
    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydown);
  }, 10);
  // "5 giây trước" goes stale between pushes, so the ages are re-read while the board is open.
  tick = setInterval(() => { if (!document.hidden) { fetchLeaderJobs(); render(); } }, LEADER_BOARD_TICK_MS);
  try { if (closeBtn) closeBtn.focus(); } catch {}
}

/**
 * A split row's tooltip names the tab it splits. The parent's name is live, so the
 * lookup happens per render rather than being baked in when the row is created: a
 * renamed parent has to show its new name in the child's tooltip.
 */
function splitGlyphTitle(session) {
  const parent = session && session.splitOf ? findSession(session.splitOf) : null;
  return (parent && parent.name)
    ? `Pane chia đôi của "${parent.name}"`
    : 'Pane chia đôi';
}

/**
 * Create-or-update the tab wrap for one session. Extracted from `renderTabs` so
 * the grouping pass can order wraps after every one of them exists.
 */
function ensureTerminalTabWrap(s, currentWraps) {
  let wrap = currentWraps.get(s.id);
  const isActive = s.id === activeId;

  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = `terminal-tab-wrap${isActive ? ' active' : ''}`;
    wrap.setAttribute('data-session-id', s.id);
    wrap.draggable = false;

    // Pointer drag, not HTML5 drag. Windows routes HTML5 drag through OLE / DirectUI
    // (DUI70.dll); that path null-deref'd the process while a tab was dragged onto a
    // group. No setPointerCapture: capturing then removing the row (a session
    // broadcast mid-drag) swallows every later click in this page.
    wrap.addEventListener('pointerdown', (e) => {
      // The strip has no drag: a tab stays where its project puts it.
      if (e.button !== 0 || s.splitOf || tabStripActive) return;
      if (e.target && e.target.closest && e.target.closest('.terminal-tab-close, .terminal-run-card')) return;
      pointerTabDrag = { sessionId: s.id, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, active: false, wrap };
    });

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'terminal-tab';

    const icon = document.createElement('span');
    icon.className = 'terminal-tab-icon';
    icon.innerHTML = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 5 8 8 4 11"/><line x1="9" y1="11" x2="13" y2="11"/></svg>`;

    const titleSpan = document.createElement('span');
    titleSpan.className = 'terminal-tab-title';
    titleSpan.textContent = s.displayLabel || s.name;

    // A split row is drawn one level in (CSS) and carries this glyph, so "Terminal
    // split-1" reads as a pane of the tab above it instead of a tab of its own.
    const splitGlyph = document.createElement('span');
    splitGlyph.className = 'terminal-tab-split-glyph';
    splitGlyph.textContent = '⤷';
    splitGlyph.title = splitGlyphTitle(s);

    const beacon = document.createElement('span');
    beacon.className = 'terminal-tab-status-beacon';
    if (isSessionSleeping(s.id)) beacon.classList.add('sleeping');

    b.append(icon, splitGlyph, titleSpan, beacon);
    b.title = `${s.name}${s.folderPath ? ` — ${s.folderPath}` : ''} (Nhấp đúp hoặc chuột phải để đổi tên, kéo thả để sắp xếp)`;

    b.onclick = () => {
      if (wrap.classList.contains('renaming')) return;
      // The Web Hub covers the terminal area: picking any terminal tab goes back to terminals,
      // the one being active included.
      if (webSelectedProjectId) clearWebSelection();
      if (s.id !== activeId) {
        activateTabLocally(s.id);
        // A split is a pane of the lower row of the tab that owns it, because the main
        // process keeps the active session base-scoped and resolves a split to its
        // parent: selecting any tab mounts that base's whole row, or none.
        reconcileSplitPanes();
        fitCurrentTerminal();
      }
      focusMainPane();
    };
    // Double click to rename
    b.ondblclick = (e) => {
      e.stopPropagation();
      if (wrap.classList.contains('renaming')) return;
      startInlineRename(s.id, wrap, titleSpan);
    };

    // Right click for context menu
    wrap.oncontextmenu = (e) => {
      showContextMenu(e, s.id);
    };

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'terminal-tab-close';
    close.innerHTML = `<svg width="8" height="8" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="2" y1="2" x2="10" y2="10"/><line x1="10" y1="2" x2="2" y2="10"/></svg>`;
    close.title = s.splitOf ? 'Đóng pane chia đôi' : 'Đóng terminal';
    close.onclick = (e) => {
      e.stopPropagation();
      // A split is not a base session: closing it goes through the split API, which
      // takes the split id directly.
      if (s.splitOf) api.unsplitTerminal?.(s.id);
      else void closeTerminalTab(s.id);
    };

    wrap.append(b, close);
    currentWraps.set(s.id, wrap);
    // Attach immediately: in-loop consumers (activity UI, category chip) resolve
    // the wrap through a selector, and `reorderTabChildren` fixes the final group
    // order once every header/wrap exists.
    const home = tabStripActive ? tabStripEl : tabsEl;
    if (wrap.parentNode !== home) {
      home.appendChild(wrap);
    }
  } else {
    wrap.classList.toggle('active', isActive);
    const titleSpan = wrap.querySelector('.terminal-tab-title');
    const shownName = s.displayLabel || s.name;
    if (titleSpan && !wrap.classList.contains('renaming') && titleSpan.textContent !== shownName) {
      titleSpan.textContent = shownName;
    }
    wrap.querySelector('.terminal-tab')?.setAttribute('title', `${s.name}${s.folderPath ? ` — ${s.folderPath}` : ''} (Nhấp đúp hoặc chuột phải để đổi tên, kéo thả để sắp xếp)`);
    // The glyph is created with the wrap, but the parent's name is live: a renamed
    // parent has to show up in the child's tooltip, not the name it had at creation.
    const splitGlyph = wrap.querySelector('.terminal-tab-split-glyph');
    if (splitGlyph) {
      const glyphTitle = splitGlyphTitle(s);
      if (splitGlyph.title !== glyphTitle) splitGlyph.title = glyphTitle;
    }
  }
  applyLeaderBadges(wrap, s);
  return wrap;
}

/** Create-or-refresh the collapsible group header for one section. The retired
 *  classification (and its 'Chưa phân nhóm' catch-all) renders no header — a flat
 *  list does not need a caption. Real sections (project, folder, capsule, the
 *  sleep bucket) still get one. */
function ensureCategoryHeader(group) {
  if (group.kind === 'category') {
    // A header cached from a render that still had categories must be deleted now:
    // the sweep keys on visible groups, so skipping here alone would leave it live.
    const stale = categoryHeaders.get(group.key);
    if (stale) { stale.remove(); categoryHeaders.delete(group.key); folderHeaderSessionIds.delete(group.key); }
    return null;
  }
  let header = categoryHeaders.get(group.key);
  if (!header) {
    header = document.createElement('div');
    header.className = 'terminal-tab-category-header';
    header.setAttribute('data-category', group.key);
    header.setAttribute('role', 'button');
    // A header is a group label, so it is never a drag SOURCE. It *is* a drop
    // target: dropping a tab on it re-assigns that tab's category. The drop never
    // splices the session list, so a header still cannot corrupt the tab order —
    // only group membership changes.
    header.draggable = false;
    // A `role="button"` a keyboard cannot reach is a lie, so the header takes focus and
    // answers Enter/Space exactly the way it answers a click.
    header.tabIndex = 0;

    const toggle = document.createElement('span');
    toggle.className = 'terminal-tab-category-toggle';
    toggle.textContent = '▾';

    const label = document.createElement('span');
    label.className = 'terminal-tab-category-label';

    // The `*` marker lives beside the name rather than inside it: the label must stay
    // exactly the group name the user typed, and a marker folded into that text would
    // leak into rename, search and the session's stored category.
    const star = document.createElement('span');
    star.className = 'terminal-tab-category-star';
    star.textContent = '*';
    star.title = 'Nhóm đã được đánh dấu *';

    // Marking, colouring and reordering are the same right as renaming, so they share
    // one guard: neither derived bucket can be renamed — the catch-all has no name to
    // change, and the sleep bucket's name is a state, not a category — and neither can
    // be marked, coloured or moved for the same reason. A folder or capsule section is out
    // for the same reason again: it is named by a record Main owns, not by the user, and
    // letting the group menu write one into `terminalCategories` would file a filesystem
    // path as a group. Dropping is the opposite — releasing a tab onto the catch-all is
    // precisely how a tab leaves its group — so the sleep bucket and the derived sections
    // refuse drops, because "file this terminal under a state" and "file this terminal
    // under a folder" are not operations a drag can mean.
    const isDerivedGroup = group.kind === 'capsule' || isFolderLikeGroup(group);
    const canManage = !isDerivedGroup && group.key !== UNCATEGORIZED_CATEGORY && group.key !== SLEEPING_CATEGORY;
    const canAcceptDrop = !isDerivedGroup && group.key !== SLEEPING_CATEGORY;

    // A rename affordance owned by the header itself: renaming a group is its own
    // operation and must not require right-clicking a tab.
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.className = 'terminal-tab-category-rename';
    rename.textContent = '✎';
    rename.title = 'Đổi tên nhóm';
    rename.setAttribute('aria-label', 'Đổi tên nhóm');
    // `stopPropagation` so renaming never also toggles the collapse underneath it.
    rename.onclick = (e) => {
      e.stopPropagation();
      const key = header.getAttribute('data-category');
      if (key && key !== UNCATEGORIZED_CATEGORY) beginRenameCategory(key);
    };

    // The occasional group operations (mark, colour, order) sit behind one menu instead
    // of three more icon buttons: the sidebar column is 220px wide by default, and the
    // header already carries a toggle, a label, a pencil and a count-free right edge.
    const menu = document.createElement('button');
    menu.type = 'button';
    menu.className = 'terminal-tab-category-menu';
    menu.textContent = '⋮';
    menu.title = 'Sắp xếp, đổi màu, đánh dấu * cho nhóm';
    menu.setAttribute('aria-label', 'Sắp xếp, đổi màu, đánh dấu * cho nhóm');
    menu.onclick = (e) => {
      e.stopPropagation();
      const key = header.getAttribute('data-category');
      if (key) showCategoryMenu(key, menu);
    };

    header.append(toggle, star, label);
    if (isDerivedGroup) header.addEventListener('contextmenu', (e) => showProjectHeaderMenu(e, header));
    if (isFolderLikeGroup(group)) {
      // Live run-state counts for the section: a span `renderTabs` fills and the run-card
      // push refreshes, so "đang chạy / chờ bạn" is read without opening the group.
      const counts = document.createElement('span');
      counts.className = 'terminal-tab-category-run-counts';
      header.appendChild(counts);
      // Status of the project's terminals, drawn beside its colour dot (see refreshHeaderActivity).
      const beacon = document.createElement('span');
      beacon.className = 'terminal-tab-status-beacon terminal-tab-project-beacon';
      beacon.setAttribute('data-role', 'project-beacon');
      header.appendChild(beacon);
    }
    if (isDerivedGroup) {
      // Indicators only: star and colour are read-outs of the project's appearance. Writing
      // them, like every other project action (opening its window too), lives in the
      // header's right-click menu, so the narrow sidebar row is the name and its status dot.
      const projectStar = document.createElement('span');
      projectStar.className = 'terminal-tab-project-star';
      projectStar.setAttribute('data-role', 'project-star');
      const projectColor = document.createElement('input');
      projectColor.type = 'color';
      projectColor.className = 'terminal-tab-project-color';
      projectColor.setAttribute('data-role', 'project-color');
      projectColor.tabIndex = -1;
      projectColor.title = 'Màu dự án';
      projectColor.setAttribute('aria-label', 'Màu dự án');
      projectColor.addEventListener('click', (e) => e.stopPropagation());
      projectColor.addEventListener('change', () => {
        const projectId = header.getAttribute('data-project-id') || '';
        if (projectId) void writeProjectAppearance(projectId, { color: projectColor.value });
      });
      header.append(projectColor, projectStar);
    }
    if (canManage) header.append(rename, menu);
    header.addEventListener('click', (e) => {
      e.stopPropagation();
      // The click that ends a project drag is not a request to collapse the section.
      if (swallowHeaderClick) return;
      if (tabStripActive) enterStripProject(header.getAttribute('data-category') || '');
      else toggleCategoryCollapsed(group.key);
    });
    // A project section in the manager is dragged by its header body; its buttons,
    // inputs and the arrow keep their own clicks.
    header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || tabSearchActive) return;
      if (!header.classList.contains('is-project-draggable')) return;
      const t = e.target;
      if (t && t !== header && t.closest && t.closest('button, input, .terminal-tab-category-toggle')) return;
      pointerProjectDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        header,
        key: header.getAttribute('data-category') || '',
        active: false,
      };
    });
    // Only when the header itself holds focus: the rename control lives inside it, and a
    // bubbled Enter there must open the rename, not also collapse the group underneath.
    header.addEventListener('keydown', (e) => {
      if (e.target !== header) return;
      // Keyboard twin of dragging a project section: Alt+Up / Alt+Down moves it one slot.
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && header.classList.contains('is-project-draggable')) {
        e.preventDefault();
        stepProjectGroup(header.getAttribute('data-category') || '', e.key === 'ArrowUp' ? -1 : 1);
        header.focus?.();
        return;
      }
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (tabStripActive) enterStripProject(header.getAttribute('data-category') || '');
      else toggleCategoryCollapsed(group.key);
    });
    header.addEventListener('dragstart', (e) => e.preventDefault());

    // Drop target for a dragged tab. The key is read back from the live attribute
    // rather than the captured `group` object: the header element is reused across
    // renders per key, so a captured object could be stale. The sleep bucket gets no
    // drop handlers at all, so no drag can ever write a state as a category.
    if (canAcceptDrop) {
      header.addEventListener('dragover', (e) => {
        if (!dragSourceSessionId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        header.classList.add('drag-over');
      });
      header.addEventListener('dragleave', () => {
        header.classList.remove('drag-over');
      });
      header.addEventListener('drop', (e) => {
        e.preventDefault();
        header.classList.remove('drag-over');
        const sourceId = e.dataTransfer.getData('text/plain');
        commitCategoryDrop(sourceId, header);
      });
    }

    categoryHeaders.set(group.key, header);
  }

  const label = header.querySelector('.terminal-tab-category-label');
  const shownLabel = typeof group.displayLabel === 'string' && group.displayLabel ? group.displayLabel : group.label;
  if (label && label.textContent !== shownLabel) label.textContent = shownLabel;
  // The group colour has to be visible in the layout the user actually works in. The
  // horizontal chip cannot carry it in the sidebar, so the header name does: an
  // uncoloured group falls back to the muted header CSS, and the derived palette gives
  // every real group a stable colour before the user picks one.
  if (label) {
    const labelColor = group.color || '';
    if (label.style.color !== labelColor) label.style.color = labelColor;
  }
  // The marker is a header class, so the `*` element is created once and the render
  // path only flips its visibility. It is a plain marker, not an ordering: the group
  // list stays wherever the user put it.
  header.classList.toggle('is-starred', starredCategories.has(group.key));
  // Which axis the section names is refreshed here rather than only at creation: a key is
  // reused across renders, and the marker is what tells a project section from a user group.
  header.classList.toggle('is-capsule-group', group.kind === 'capsule');
  header.classList.toggle('is-folder-group', isFolderLikeGroup(group));
  header.classList.toggle('is-project-group', group.kind === 'project');
  header.classList.toggle('is-awake-promoted', group.promoted === true);
  header.setAttribute('data-group-kind', group.kind === 'capsule' || group.kind === 'folder' || group.kind === 'project' || group.kind === 'shell' ? group.kind : 'category');
  // The tab count the strip will show; the right-click menu reads it instead of the row drawing it.
  if (tabStripActive) header.setAttribute('data-tab-count', String(group.items.filter((s) => s && !s.splitOf).length));
  else header.removeAttribute('data-tab-count');
  header.classList.toggle('is-strip-selected', tabStripActive && group.key === stripShownGroupKey);
  // A section nested under a Leader's is drawn indented; the class is refreshed every render
  // because the nesting is derived and dissolves with the Leader mark.
  header.classList.toggle('is-leader-nested', Boolean(group.nestedUnder));
  // A project section is only ordered among the sections of its own parent block.
  if (group.parentKey) header.setAttribute('data-parent-key', group.parentKey);
  else header.removeAttribute('data-parent-key');
  // The group's folder is stamped live because the capsule and path behind a reused header
  // can change while its key cannot: one folder, always the folder Main reports now.
  if (isFolderLikeGroup(group)) {
    header.setAttribute('data-folder-path', typeof group.folderPath === 'string' ? group.folderPath : '');
    if (typeof group.capsuleId === 'string' && group.capsuleId) header.setAttribute('data-capsule-id', group.capsuleId);
    else header.removeAttribute('data-capsule-id');
    const briefBtn = header.querySelector('.terminal-tab-category-brief');
    if (briefBtn) briefBtn.style.display = group.capsuleId ? '' : 'none';
    const mintBtn = header.querySelector('[data-role="mint"]');
    if (mintBtn) mintBtn.style.display = group.folderPath ? '' : 'none';
    const headerIds = group.items.map((item) => (item && typeof item.id === 'string') ? item.id : '').filter(Boolean);
    folderHeaderSessionIds.set(group.key, headerIds);
    for (const id of headerIds) headerKeyBySession.set(id, group.key);
    refreshFolderHeaderCounts(header);
    refreshHeaderActivity(header);
  } else {
    header.removeAttribute('data-folder-path');
    if (group.kind !== 'capsule') header.removeAttribute('data-capsule-id');
  }
  // Project appearance: a section that names a project carries its colour and star, and the
  // controls that write them. A user group has no project, so it keeps neither.
  const projectStarBtn = header.querySelector('[data-role="project-star"]');
  const projectColorInput = header.querySelector('[data-role="project-color"]');
  const groupProjectId = typeof group.projectId === 'string' ? group.projectId : '';
  const groupAppearance = groupProjectId ? (projectAppearance.get(groupProjectId) || {}) : {};
  if (groupProjectId) header.setAttribute('data-project-id', groupProjectId);
  else header.removeAttribute('data-project-id');
  header.classList.toggle('is-project-starred', Boolean(groupAppearance.starred));
  // Reconciled health from Main: LIVE / DEAD / STALE. STALE (folder gone) dims the section
  // and says why; LIVE wins over a missing path, so a running project is never marked stale.
  const groupStatus = groupProjectId ? (projectStatus.get(groupProjectId) || '') : '';
  if (groupStatus) header.setAttribute('data-project-status', groupStatus);
  else header.removeAttribute('data-project-status');
  header.classList.toggle('is-project-stale', groupStatus === 'STALE');
  if (projectStarBtn) {
    projectStarBtn.style.display = groupProjectId ? '' : 'none';
    const starred = Boolean(groupAppearance.starred);
    projectStarBtn.textContent = starred ? '★' : '☆';
    projectStarBtn.setAttribute('aria-pressed', starred ? 'true' : 'false');
    projectStarBtn.title = starred ? 'Bỏ đánh dấu sao dự án' : 'Đánh dấu sao dự án';
  }
  if (projectColorInput) {
    projectColorInput.style.display = groupProjectId ? '' : 'none';
    const shown = groupAppearance.color || '#64748b';
    if (projectColorInput.value !== shown) projectColorInput.value = shown;
  }
  // Only the shared manager lets a project section be dragged into place.
  const inManagerProject = group.kind === 'project' && Boolean(groupProjectId) && isSharedManagerShell();
  header.classList.toggle('is-project-draggable', inManagerProject);

  // While a filter is applied every surviving group is shown open: a collapsed group
  // hiding the very match the user just searched for would look like a failed search.
  const isCollapsed = isGroupCollapsed(group.key);
  header.classList.toggle('is-group-idle', idleGroupKeys.has(group.key));
  // In strip mode a header selects its project instead of folding it, so it reports the
  // selection, not an expanded state it can no longer change.
  if (tabStripActive) {
    header.removeAttribute('aria-expanded');
    if (group.key === stripShownGroupKey) header.setAttribute('aria-current', 'true');
    else header.removeAttribute('aria-current');
  } else {
    header.removeAttribute('aria-current');
    header.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
  }
  const collapseTitle = isCollapsed ? `Mở nhóm ${group.label}` : `Thu gọn nhóm ${group.label}`;
  // A capsule section names a project, and the name alone is not enough to tell two
  // storefronts with the same title apart — the workspace behind it does that.
  const staleNote = group.kind === 'project' && projectStatus.get(group.projectId) === 'STALE' ? 'thư mục dự án không còn tồn tại' : '';
  const titleHint = [group.hint, staleNote].filter(Boolean).join(' · ');
  const reorderHint = header.classList.contains('is-project-draggable')
    ? (group.promoted === true
      ? 'đang hoạt động: tạm đưa lên đầu, về chỗ cũ khi ngủ · kéo để sắp xếp (Alt+↑/↓)'
      : 'kéo để sắp xếp (Alt+↑/↓)')
    : '';
  const titleHintFull = [titleHint, reorderHint].filter(Boolean).join(' · ');
  header.title = titleHintFull ? `${collapseTitle} — ${titleHintFull}` : collapseTitle;
  return header;
}

/** Cached parent-folder block headers, by parent key. */
const parentHeaders = new Map();

/**
 * Create-or-refresh the header of one parent-folder block: the label, the project count
 * (and the names while there are only a few), the full path as the tooltip. Collapse goes
 * through the same `collapsedCategories` set and persistence as every other section.
 */
function ensureParentHeader(info) {
  let header = parentHeaders.get(info.key);
  if (!header) {
    header = document.createElement('div');
    header.className = 'terminal-tab-parent-header';
    header.setAttribute('data-parent-key', info.key);
    header.setAttribute('role', 'button');
    header.draggable = false;
    header.tabIndex = 0;
    const toggle = document.createElement('span');
    toggle.className = 'terminal-tab-parent-toggle';
    toggle.textContent = '▾';
    const label = document.createElement('span');
    label.className = 'terminal-tab-parent-label';
    const names = document.createElement('span');
    names.className = 'terminal-tab-parent-names';
    const count = document.createElement('span');
    count.className = 'terminal-tab-parent-count';
    header.append(toggle, label, names, count);
    header.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleCategoryCollapsed(header.getAttribute('data-parent-key') || '');
    });
    header.addEventListener('keydown', (e) => {
      if (e.target !== header || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      toggleCategoryCollapsed(header.getAttribute('data-parent-key') || '');
    });
    parentHeaders.set(info.key, header);
  }
  const setText = (selector, text) => {
    const el = header.querySelector(selector);
    if (el && el.textContent !== text) el.textContent = text;
  };
  setText('.terminal-tab-parent-label', info.label);
  setText('.terminal-tab-parent-names', info.names.length <= 3 ? info.names.join(' · ') : '');
  // `KHÁC` may also hold the folder sections of rows no project claims, so it counts entries.
  const isOther = info.key === OTHER_PARENT_KEY;
  setText('.terminal-tab-parent-count', `${info.names.length} ${isOther ? 'mục' : 'dự án'}`);
  header.setAttribute('data-parent-path', info.path);
  header.setAttribute('data-project-count', String(info.names.length));
  header.title = isOther ? OTHER_PARENT_TITLE : info.path;
  header.setAttribute('aria-expanded', isGroupCollapsed(info.key) ? 'false' : 'true');
  return header;
}

/** Session ids behind each live folder header, so a run-card push can re-count without a
 *  second render pass. Keys are folder group keys; entries die with the header itself. */
const folderHeaderSessionIds = new Map();

/** Repaint one folder header's "đang chạy / chờ bạn" tally from the pushed run cards. */
function refreshFolderHeaderCounts(header) {
  const counts = header && header.querySelector ? header.querySelector('.terminal-tab-category-run-counts') : null;
  if (!counts) return;
  const ids = folderHeaderSessionIds.get(header.getAttribute('data-category') || '') || [];
  let running = 0;
  let waiting = 0;
  for (const id of ids) {
    const card = runCards.get(id);
    if (!card) continue;
    if (card.state === 'running') running += 1;
    else if (card.state === 'waiting_user') waiting += 1;
  }
  let sleeping = 0;
  for (const id of ids) {
    const row = findSession(id);
    if (row && row.state === 'sleeping') sleeping += 1;
  }
  const text = [running ? `▶ ${running}` : '', waiting ? `◔ ${waiting}` : '', sleeping ? `☾ ${sleeping}` : '']
    .filter(Boolean)
    .join('  ');
  if (counts.textContent !== text) counts.textContent = text;
}

/** Re-count every live folder header after the run-card projection changes. */
function refreshAllFolderHeaderCounts() {
  for (const [key, header] of categoryHeaders) {
    if (isFolderLikeGroupKey(key)) refreshFolderHeaderCounts(header);
  }
}

/**
 * Mint a terminal bound to one folder and nothing else. `folder` of '' asks for the chooser;
 * a path is sent to Main as-is and resolved there — this call never moves a capsule, a cwd,
 * or another window's shell, which is what makes it safe for a group header to fire.
 */
async function createTerminalInFolder(folder) {
  if (!api?.newTerminalInFolder) {
    showTerminalNotice('Không tạo được Terminal: preload thiếu newTerminalInFolder');
    return;
  }
  const path = typeof folder === 'string' ? folder.trim() : '';
  try {
    const result = await api.newTerminalInFolder(path || undefined);
    if (result && typeof result === 'object' && result.ok === true) return;
    const reason = result && typeof result === 'object' ? result.reason : '';
    if (reason === 'CANCELLED') return;
    const text = reason === 'FOLDER_INVALID' ? 'Thư mục không hợp lệ hoặc không truy cập được'
      : reason === 'FOLDER_NOT_OWNED' ? 'Cửa sổ này chỉ mở Terminal trong đúng thư mục workspace của nó'
      : (result && typeof result === 'object' && typeof result.message === 'string' && result.message) || 'Không tạo được Terminal';
    showTerminalNotice(`Không tạo được Terminal: ${text}`);
  } catch (err) {
    showTerminalNotice(`Không tạo được Terminal: ${bridgeErrorText(err)}`);
  }
}

const SPACE_REFUSAL_TEXT = {
  NO_MANIFEST: 'Thư mục chưa có .antifan/space.json (chuột phải tiêu đề dự án → Tạo space.json từ trạng thái hiện tại)',
  MANIFEST_INVALID: 'space.json không hợp lệ',
  CONFIRM_MISMATCH: 'space.json đã đổi sau khi hiển thị lệnh; mở lại để xem lại',
  FOLDER_INVALID: 'Thư mục không hợp lệ hoặc không truy cập được',
  FOLDER_NOT_OWNED: 'Cửa sổ này chỉ mở Space của thư mục workspace của nó',
  ALREADY_EXISTS: 'space.json đã tồn tại, không ghi đè',
  SESSION_INVALID: 'Terminal này đã đóng hoặc chính nó là một ô split',
  NO_SPLITS: 'space.json không khai báo split nào (splitOf) cho terminal này',
};

/**
 * Open (or, with `create`, scaffold) the Space a folder declares. Main answers the first call with
 * the exact commands and a content hash; the confirming call echoes that hash, so what the user
 * approved is what runs.
 */
async function openFolderSpace(folder, create) {
  const path = typeof folder === 'string' ? folder.trim() : '';
  if (!path) return;
  try {
    if (create) {
      if (typeof api?.createSpaceManifest !== 'function') return;
      const made = await api.createSpaceManifest(path);
      showTerminalNotice(made && made.ok === true
        ? `Đã tạo .antifan/space.json — kiểm tra file rồi chuột phải tiêu đề dự án → Mở Space${made.gitignoreWarning ? '. Lưu ý: thư mục là repo git mà .gitignore chưa chặn .antifan/ (URL có thể riêng tư)' : ''}`
        : `Không tạo được space.json: ${SPACE_REFUSAL_TEXT[made?.reason] || made?.message || 'lỗi'}`);
      return;
    }
    let result = await api.openSpace(path);
    if (result && result.ok === false && result.reason === 'NEEDS_CONFIRM') {
      const lines = result.commands.map((c) => `  ${c.label}: ${c.command}`).join('\n');
      if (!window.confirm(`Space này sẽ chạy các lệnh sau trong Terminal:\n\n${lines}\n\nTiếp tục?`)) return;
      result = await api.openSpace(path, result.hash);
    }
    if (result && result.ok === true) {
      const skipped = Array.isArray(result.syncDuplicates) ? result.syncDuplicates : [];
      const dupNote = skipped.length
        ? ` - bỏ qua ${skipped.length} watcher sync trùng theme (đang chạy: ${skipped.map((d) => d.duplicate.label).join(', ')})`
        : '';
      showTerminalNotice(`Space: +${result.terminalsOpened} terminal, +${result.tabsOpened} tab (đã có: ${result.terminalsReused + result.tabsReused})${dupNote}`);
      return;
    }
    const detail = result && Array.isArray(result.errors) && result.errors.length
      ? `${result.errors[0].path}: ${result.errors[0].message}`
      : '';
    showTerminalNotice(`Không mở được Space: ${SPACE_REFUSAL_TEXT[result?.reason] || result?.message || 'lỗi'}${detail ? ` (${detail})` : ''}`);
  } catch (err) {
    showTerminalNotice(`Không mở được Space: ${bridgeErrorText(err)}`);
  }
}

/**
 * Remove a project from the list through the same two-step consent the picker uses: the
 * first ask reports what removal would interrupt, only the explicit answer removes it.
 * The folder on disk is never touched.
 */
async function removeProjectFromMenu(projectId, name) {
  if (!projectId || typeof api?.removeProject !== 'function') return;
  try {
    let result = await api.removeProject({ projectId });
    if (result && result.status === 'CONFIRM_REQUIRED') {
      const live = typeof result.liveSessions === 'number' ? result.liveSessions : 0;
      const ask = live > 0
        ? `Đóng ${live} Terminal đang chạy và bỏ “${name}” khỏi danh sách?`
        : `Bỏ “${name}” khỏi danh sách? (Không xoá thư mục)`;
      if (!window.confirm(ask)) return;
      result = await api.answerProjectRemove?.({ projectId, confirmed: true });
    }
    const status = result && typeof result === 'object' ? result.status : '';
    if (status === 'REMOVED') {
      showTerminalNotice(`Đã bỏ “${name}” khỏi danh sách`);
      await ensureProjectAppearance();
      if (typeof renderTabs === 'function') renderTabs();
      return;
    }
    const reason = result && typeof result.reason === 'string' && result.reason ? `: ${result.reason}` : '';
    showTerminalNotice(status === 'UNKNOWN_PROJECT' ? 'Dự án này không còn tồn tại' : `Không bỏ được dự án${reason}`);
  } catch (err) {
    showTerminalNotice(`Không bỏ được dự án: ${bridgeErrorText(err)}`);
  }
}

/** Open or focus one project's own window; a refusal is reported, never swallowed. */
function openProjectWindow(projectId) {
  return Promise.resolve(api.openProject(projectId)).then((result) => {
    if (result && result.status === 'FAILED') {
      showTerminalNotice(`Không mở được dự án: ${projectOpenFailureText(result.reason)}`);
    }
  }, (err) => showTerminalNotice(`Không mở được dự án: ${bridgeErrorText(err)}`));
}

let projectHeaderMenuEl = null;

function hideProjectHeaderMenu() {
  if (projectHeaderMenuEl) projectHeaderMenuEl.style.display = 'none';
}

/**
 * Every stored project that claims a folder path, compared with the separator/case
 * folding Windows needs. Usually 0 or 1 entries; a root that was opened before the
 * boot workspace attached can legitimately have two, and the caller lists each so
 * the user can pick which record to remove — silently picking one would merge
 * identities Main keeps separate.
 */
function projectIdsForFolderPath(folderPath) {
  const want = (typeof folderPath === 'string' ? folderPath : '')
    .replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  if (!want) return [];
  const out = [];
  for (const [projectId, info] of projectStoredInfo) {
    const ws = (typeof info?.workspacePath === 'string' ? info.workspacePath : '')
      .replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
    if (ws === want) out.push(projectId);
  }
  return out;
}

/**
 * The project section's action menu (right-click). Everything the header used to carry inline
 * (counts, new terminal, Space, brief, star, colour, open, remove) lives here so the header
 * stays a name and a status dot. Targets are read from the header's live attributes: the
 * element is reused across renders while its group object is rebuilt.
 */
function showProjectHeaderMenu(e, header) {
  e.preventDefault();
  e.stopPropagation();
  hideContextMenu();
  const capsuleKey = header.getAttribute('data-category') || '';
  let projectId = header.getAttribute('data-project-id') || '';
  if (!projectId && isProjectGroupKey(capsuleKey)) {
    projectId = capsuleKey.slice(PROJECT_GROUP_PREFIX.length);
  }
  const folderPath = header.getAttribute('data-folder-path') || '';
  const capsuleId = isCapsuleGroupKey(capsuleKey)
    ? capsuleKey.slice(CAPSULE_GROUP_PREFIX.length)
    : (header.getAttribute('data-capsule-id') || '');
  // A folder section carries no project id, but the stored inventory knows which project(s)
  // own that root, so the menu still offers the project's actions. Removing from a folder
  // section is the dangerous one: the folder's label can match a project header beside it,
  // and removal closes that project's terminals. So a remove row reached through the folder
  // names the exact record — stored name and id tail, in the row and in the confirm — and is
  // never the bare "remove project" a project's own header shows.
  const folderProjectIds = !projectId && folderPath ? projectIdsForFolderPath(folderPath) : [];
  const removeViaFolder = !projectId && folderProjectIds.length > 0;
  if (!projectId && folderProjectIds.length === 1) projectId = folderProjectIds[0];
  const starred = Boolean(projectId && (projectAppearance.get(projectId) || {}).starred);
  const items = [];
  // A read-out, not an action: how many tabs the strip shows and what their runs are doing.
  const tabCount = header.getAttribute('data-tab-count') || '';
  const runText = (header.querySelector('.terminal-tab-category-run-counts') || {}).textContent || '';
  const summary = [tabCount ? `${tabCount} terminal` : '', runText].filter(Boolean).join(' · ');
  if (summary) items.push({ info: true, label: summary }, { divider: true });
  if (folderPath && typeof api?.newTerminalInFolder === 'function') {
    items.push({ label: 'Terminal mới trong thư mục này', run: () => createTerminalInFolder(folderPath) });
  }
  if (folderPath && !isPopoutMode && typeof api?.openSpace === 'function') {
    items.push({ label: 'Mở Space (.antifan/space.json)', run: () => openFolderSpace(folderPath, false) });
    items.push({ label: 'Tạo space.json từ trạng thái hiện tại', run: () => openFolderSpace(folderPath, true) });
  }
  if (capsuleId && typeof api?.capsuleGetBrief === 'function') {
    items.push({ label: 'Ghi chú dự án…', run: () => openCapsuleBriefDialog(capsuleId) });
  }
  if (projectId) {
    items.push({ label: starred ? 'Bỏ đánh dấu sao' : 'Đánh dấu sao', run: () => writeProjectAppearance(projectId, { starred: !starred }) });
    const colorInput = header.querySelector('[data-role="project-color"]');
    if (colorInput) items.push({ label: 'Đổi màu dự án…', run: () => colorInput.click() });
  }
  if (projectId && isSharedManagerShell() && typeof api?.openProject === 'function') {
    items.push({ label: 'Mở dự án này', run: () => openProjectWindow(projectId) });
  }
  if (typeof api?.removeProject === 'function') {
    const removable = removeViaFolder ? folderProjectIds : (projectId ? [projectId] : []);
    if (removable.length > 0) items.push({ divider: true });
    for (const pid of removable) {
      const stored = (projectStoredInfo.get(pid) || {}).name || pid;
      if (removeViaFolder) {
        const named = `${stored} (…${pid.slice(-4)})`;
        items.push({ label: `Xóa dự án "${named}" của thư mục này`, danger: true, run: () => removeProjectFromMenu(pid, named) });
      } else {
        items.push({ label: 'Xóa dự án khỏi danh sách', danger: true, run: () => removeProjectFromMenu(pid, stored) });
      }
    }
  }
  if (!items.some((item) => item.run)) return;

  if (!projectHeaderMenuEl) {
    projectHeaderMenuEl = document.createElement('div');
    projectHeaderMenuEl.className = 'tab-context-menu';
    projectHeaderMenuEl.setAttribute('role', 'menu');
    document.body.appendChild(projectHeaderMenuEl);
    document.addEventListener('click', (ev) => {
      if (projectHeaderMenuEl && !projectHeaderMenuEl.contains(ev.target)) hideProjectHeaderMenu();
    });
    document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') hideProjectHeaderMenu(); });
    window.addEventListener('blur', hideProjectHeaderMenu);
  }
  const menu = projectHeaderMenuEl;
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  for (const item of items) {
    if (item.divider) {
      const divider = document.createElement('div');
      divider.className = 'context-divider';
      menu.appendChild(divider);
      continue;
    }
    const row = document.createElement('div');
    row.className = `context-item${item.danger ? ' danger' : ''}${item.info ? ' is-disabled context-info' : ''}`;
    row.setAttribute('role', 'menuitem');
    row.textContent = item.label;
    if (item.info) {
      row.setAttribute('aria-disabled', 'true');
      menu.appendChild(row);
      continue;
    }
    row.addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideProjectHeaderMenu();
      void item.run();
    });
    menu.appendChild(row);
  }
  menu.style.display = 'flex';
  const x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 10);
  const y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 10);
  menu.style.left = `${Math.max(10, x)}px`;
  menu.style.top = `${Math.max(10, y)}px`;
}

/**
 * Manager-only chrome: the "+ Terminal trong thư mục…" toolbar button and the folder
 * section affordances are the hub's own reach, so a shell Main has not described — or any
 * project shell — shows none of them.
 */
function refreshManagerHubButtons() {
  const visible = isSharedManagerShell() && typeof api?.newTerminalInFolder === 'function';
  if (btnNewInFolder) btnNewInFolder.style.display = visible ? 'flex' : 'none';
  if (newMenuBuilt) syncNewMenuToggle();
  const boardBtn = document.getElementById('btnLeaderBoard');
  if (boardBtn) boardBtn.style.display = isSharedManagerShell() ? '' : 'none';
  const autoTabBtn = document.getElementById('btnAutomationsTab');
  if (autoTabBtn) autoTabBtn.style.display = typeof api?.automationList === 'function' ? '' : 'none';
  // Every "own window" entry now opens the Terminal Manager; inside it they would only
  // re-focus the window already in front of the user.
  for (const id of ['btnPopoutWindow', 'btnNewTerminalWindow']) {
    const btn = document.getElementById(id);
    if (btn) btn.style.display = isSharedManagerShell() ? 'none' : '';
  }
}

/**
 * The rows "Chưa gắn dự án" presents and the group list must not: ownerless or
 * `unassigned`, awake or asleep, never `agent:` (Main refuses those, and offering
 * them would mint a dead click), never a split pane (its owning tab carries it).
 * One predicate shared by both render paths, so a row is painted exactly once.
 */
function isTriageHubRow(s) {
  if (!isSharedManagerShell() || !s || s.splitOf || isAgentOwnedSession(s)) return false;
  const owner = typeof s.ownerKey === 'string' ? s.ownerKey.trim() : '';
  return !owner || owner === 'unassigned';
}

/** Session rows the manager may hand to a project. */
function unassignedHubSessions() {
  if (!isSharedManagerShell()) return [];
  const list = Array.isArray(sessions) ? sessions : [];
  return list.filter((s) => isTriageHubRow(s));
}

/** The "Chưa gắn dự án" block at the top of the manager's tab strip, or null when the hub
 *  has nothing unassigned (and for every shell that is not the hub). */
let triageEl = null;
function ensureTriageSection() {
  const rows = unassignedHubSessions();
  if (rows.length === 0) {
    if (triageEl && triageEl.parentNode) triageEl.remove();
    return null;
  }
  if (!triageEl) {
    triageEl = document.createElement('div');
    triageEl.className = 'terminal-triage-section';
    const head = document.createElement('div');
    head.className = 'terminal-triage-header';
    const title = document.createElement('span');
    title.className = 'terminal-triage-title';
    title.textContent = 'Chưa gắn dự án';
    const count = document.createElement('span');
    count.className = 'terminal-triage-count';
    head.append(title, count);
    if (typeof api?.newTerminalInFolder === 'function') {
      // The same mint the toolbar button fires: folder-less means "ask the user".
      const mint = document.createElement('button');
      mint.type = 'button';
      mint.className = 'terminal-triage-mint';
      mint.textContent = '+ Terminal trong thư mục…';
      mint.title = 'Tạo Terminal mới trong một thư mục chọn';
      mint.onclick = (e) => { e.stopPropagation(); void createTerminalInFolder(''); };
      head.appendChild(mint);
    }
    const list = document.createElement('div');
    list.className = 'terminal-triage-list';
    triageEl.append(head, list);
  }
  const count = triageEl.querySelector('.terminal-triage-count');
  const countText = `${rows.length}`;
  if (count && count.textContent !== countText) count.textContent = countText;
  const list = triageEl.querySelector('.terminal-triage-list');
  if (list) {
    // The row set changes wholesale on every render: rebuilding it is what keeps a closed
    // session from leaving a dead assign button on screen.
    list.innerHTML = '';
    while (list.firstChild) list.removeChild(list.firstChild);
    for (const s of rows) list.appendChild(buildTriageRow(s));
  }
  return triageEl;
}

/** One triage row: the terminal's label and folder, its run state, and its assign button. */
function buildTriageRow(s) {
  const row = document.createElement('div');
  row.className = 'terminal-triage-row';
  row.setAttribute('data-session-id', s.id);
  const name = document.createElement('span');
  name.className = 'terminal-triage-name';
  name.textContent = s.displayLabel || s.name || s.id;
  name.title = s.name || '';
  const path = document.createElement('span');
  path.className = 'terminal-triage-path';
  path.textContent = s.folderPath || s.cwd || '';
  path.title = s.folderPath || s.cwd || '';
  const card = runCards.get(s.id);
  const state = document.createElement('span');
  state.className = `terminal-triage-state${card && card.state === 'waiting_user' ? ' is-waiting' : ''}`;
  state.textContent = card ? (RUN_CARD_STATE_LABELS[card.state] || card.state || '') : '';
  const assign = document.createElement('button');
  assign.type = 'button';
  assign.className = 'terminal-triage-assign';
  assign.textContent = 'Gắn vào…';
  assign.title = 'Chọn dự án để gắn Terminal này';
  assign.onclick = (e) => {
    e.stopPropagation();
    showCapsulePicker(s.id, assign, { newFromFolder: true });
  };
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'terminal-triage-close';
  close.innerHTML = '<svg width="8" height="8" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="2" y1="2" x2="10" y2="10"/><line x1="10" y1="2" x2="2" y2="10"/></svg>';
  close.title = 'Đóng terminal';
  close.setAttribute('aria-label', 'Đóng terminal');
  close.onclick = (e) => {
    e.stopPropagation();
    api?.closeTerminal?.(s.id);
  };
  row.append(name, path, state, assign, close);
  // The row itself opens the terminal; only the button is its own action.
  row.onclick = () => {
    try { api?.switchTerminal?.(s.id); } catch {}
  };
  return row;
}

function toggleCategoryCollapsed(key) {
  if (idleGroupKeys.has(key)) {
    // An idle section's fold is derived, so opening or closing it is session state only.
    // Opening one the user had also folded by hand clears that stored fold with it.
    if (isGroupCollapsed(key)) {
      expandedIdleGroups.add(key);
      if (collapsedCategories.delete(key)) persistTerminalTabPrefs();
    } else {
      expandedIdleGroups.delete(key);
    }
    renderTabs();
    return;
  }
  if (collapsedCategories.has(key)) collapsedCategories.delete(key);
  else collapsedCategories.add(key);
  persistTerminalTabPrefs();
  renderTabs();
}

/** Real, user-manageable category keys, in the order the sidebar paints them. */
function displayCategoryOrder() {
  const out = [];
  const seen = new Set();
  const add = (key) => {
    if (!key || key === UNCATEGORIZED_CATEGORY || key === SLEEPING_CATEGORY) return;
    // A folder or capsule section is drawn in the same sidebar but is not a user group:
    // this list is what the group menu reorders and writes back into `terminalCategories`,
    // which is the list Main persists, so a key the process derived must never enter it.
    if (isDerivedGroupKey(key)) return;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(key);
  };
  // `categoryOrder` is the sticky display order the grouping sorts by; the two loops
  // after it are defensive, so a key that somehow has no slot yet still counts and can
  // still be moved instead of silently dropping out of the menu.
  for (const key of categoryOrder) add(key);
  for (const key of terminalCategories) add(key);
  for (const s of (Array.isArray(sessions) ? sessions : [])) add(categoryKeyOf(s));
  return out;
}

/** Flip the `*` marker on one category. A marker only — never a re-order. */
function toggleCategoryStar(key) {
  if (!key || key === UNCATEGORIZED_CATEGORY || key === SLEEPING_CATEGORY) return;
  if (starredCategories.has(key)) starredCategories.delete(key);
  else starredCategories.add(key);
  renderTabs();
  persistTerminalTabPrefs();
}

/** Set (or, with `null`, reset) the chip colour of one category. */
function setCategoryColor(key, color) {
  if (!key || key === UNCATEGORIZED_CATEGORY || key === SLEEPING_CATEGORY) return;
  if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) categoryColors[key] = color;
  else delete categoryColors[key];
  renderTabs();
  persistTerminalTabPrefs();
}

/**
 * Move one category by `delta` slots and persist the result.
 *
 * The moved order is written back into `terminalCategories`, which is the list main
 * stores — the sticky `categoryOrder` is a render-time convenience that dies with the
 * process, so an order that only lived there would not survive a restart. A group that
 * existed only as a value on some tab is materialised into that list by the same write:
 * a group the user just rearranged is a group the user is managing.
 */
function moveCategory(key, delta) {
  const order = displayCategoryOrder();
  const from = order.indexOf(key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= order.length) return;
  order.splice(to, 0, order.splice(from, 1)[0]);
  terminalCategories = order.slice();
  categoryOrder.length = 0;
  for (const name of order) categoryOrder.push(name);
  // The catch-all keeps a trailing slot, so a group created later still lands with the
  // real groups rather than below the "no group" bucket.
  categoryOrder.push(UNCATEGORIZED_CATEGORY);
  renderTabs();
  persistTerminalTabPrefs();
}

/**
 * The group-level menu: mark with `*`, pick a colour, move the group. Follows the
 * `showCategoryPicker` conventions — same popover element, same anchor positioning,
 * same click-outside dismissal — so only one such surface can ever be open.
 */
function showCategoryMenu(key, anchorEl) {
  const popover = document.getElementById('categoryPickerPopover');
  if (!popover) return;
  if (!key || key === UNCATEGORIZED_CATEGORY || key === SLEEPING_CATEGORY || isDerivedGroupKey(key)) return;

  popover.innerHTML = '';
  // A group-level surface, so a leftover per-session binding must not linger.
  popover.removeAttribute('data-active-session-id');

  const header = document.createElement('div');
  header.className = 'terminal-category-picker-header';
  header.textContent = `Nhóm "${categoryLabelOf(key)}"`;
  popover.appendChild(header);

  const isStarred = starredCategories.has(key);
  const starItem = document.createElement('div');
  starItem.className = `terminal-category-picker-item${isStarred ? ' active' : ''}`;
  starItem.textContent = isStarred ? '✕ Bỏ đánh dấu *' : '* Đánh dấu nhóm';
  starItem.title = isStarred
    ? 'Bỏ dấu * khỏi nhóm này'
    : 'Đánh dấu * nhóm này (chỉ là dấu, không đổi thứ tự)';
  starItem.onclick = (ev) => {
    ev.stopPropagation();
    popover.style.display = 'none';
    toggleCategoryStar(key);
  };
  popover.appendChild(starItem);

  const swatchLabel = document.createElement('div');
  swatchLabel.className = 'terminal-category-picker-hint';
  swatchLabel.textContent = 'Màu nhóm';
  popover.appendChild(swatchLabel);

  const swatches = document.createElement('div');
  swatches.className = 'terminal-category-swatches';
  const currentColor = categoryColors[key];
  const auto = document.createElement('button');
  auto.type = 'button';
  // "Tự động" paints the colour the name derives on its own, so resetting is a visible
  // choice rather than a blind one.
  auto.className = `terminal-category-swatch auto${currentColor ? '' : ' active'}`;
  auto.style.background = derivedCategoryColorOf(key);
  auto.textContent = 'Tự động';
  auto.title = 'Màu suy ra từ tên nhóm';
  auto.onclick = (ev) => {
    ev.stopPropagation();
    popover.style.display = 'none';
    setCategoryColor(key, null);
  };
  swatches.appendChild(auto);
  CATEGORY_CHIP_COLORS.forEach((color) => {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = `terminal-category-swatch${currentColor === color ? ' active' : ''}`;
    swatch.style.background = color;
    swatch.title = color;
    swatch.setAttribute('aria-label', `Đặt màu nhóm ${color}`);
    swatch.onclick = (ev) => {
      ev.stopPropagation();
      popover.style.display = 'none';
      setCategoryColor(key, color);
    };
    swatches.appendChild(swatch);
  });
  popover.appendChild(swatches);

  const order = displayCategoryOrder();
  const at = order.indexOf(key);
  const addMove = (label, delta, enabled) => {
    const item = document.createElement('div');
    item.className = `terminal-category-picker-item${enabled ? '' : ' is-disabled'}`;
    item.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    item.textContent = label;
    if (enabled) {
      item.onclick = (ev) => {
        ev.stopPropagation();
        popover.style.display = 'none';
        moveCategory(key, delta);
      };
    }
    popover.appendChild(item);
  };
  addMove('↑ Chuyển lên', -1, at > 0);
  addMove('↓ Chuyển xuống', 1, at !== -1 && at < order.length - 1);

  const rect = anchorEl.getBoundingClientRect();
  popover.style.display = 'block';
  popover.style.left = `${Math.max(10, Math.min(window.innerWidth - 240, rect.left))}px`;
  popover.style.top = `${rect.bottom + 4}px`;

  const closeHandler = (e) => {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.style.display = 'none';
      document.removeEventListener('click', closeHandler);
    }
  };
  setTimeout(() => document.addEventListener('click', closeHandler), 10);
}

/**
 * The shared name popover for a group-level operation, anchored to the control the
 * user clicked. Reuses the category-picker element so only one name surface can ever
 * be open, and drops any stale per-session binding it carried.
 */
function promptCategoryName(anchorEl, options) {
  const popover = document.getElementById('categoryPickerPopover');
  if (!popover) return;
  const opts = options || {};
  popover.innerHTML = '';
  // Not a per-session action, so a leftover session binding must not linger.
  popover.removeAttribute('data-active-session-id');

  const header = document.createElement('div');
  header.className = 'terminal-category-picker-header';
  header.textContent = opts.title || 'Tên nhóm';
  popover.appendChild(header);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'terminal-category-picker-input';
  input.placeholder = opts.placeholder || 'Tên nhóm… (Enter để lưu)';
  input.value = typeof opts.initial === 'string' ? opts.initial : '';
  input.spellcheck = false;
  popover.appendChild(input);

  if (opts.hint) {
    const hint = document.createElement('div');
    hint.className = 'terminal-category-picker-hint';
    hint.textContent = opts.hint;
    popover.appendChild(hint);
  }

  const submit = () => {
    const value = input.value.trim();
    popover.style.display = 'none';
    if (typeof opts.onSubmit === 'function') opts.onSubmit(value);
  };

  const confirm = document.createElement('div');
  confirm.className = 'terminal-category-picker-item confirm';
  confirm.textContent = '✓ Lưu (Enter)';
  confirm.onclick = (ev) => {
    ev.stopPropagation();
    submit();
  };
  popover.appendChild(confirm);

  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      popover.style.display = 'none';
    }
  });

  const rect = (anchorEl && typeof anchorEl.getBoundingClientRect === 'function')
    ? anchorEl.getBoundingClientRect()
    : { left: 10, bottom: 10 };
  popover.style.display = 'block';
  popover.style.left = `${Math.max(10, Math.min(window.innerWidth - 240, rect.left))}px`;
  popover.style.top = `${rect.bottom + 4}px`;

  const closeHandler = (e) => {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.style.display = 'none';
      document.removeEventListener('click', closeHandler);
    }
  };
  setTimeout(() => document.addEventListener('click', closeHandler), 10);
  try { input.focus(); } catch {}
}

/**
 * Rename a group, or delete it when the new name is empty.
 *
 * Every tab filed under the old name follows the rename, so renaming can never
 * silently empty a group or strand its tabs under a name that no longer exists.
 */
function beginRenameCategory(key) {
  const anchorEl = categoryHeaders.get(key) || null;
  promptCategoryName(anchorEl, {
    title: 'Đổi tên nhóm',
    placeholder: 'Tên nhóm mới… (Enter để lưu)',
    initial: key,
    hint: 'Để trống rồi Enter = xoá nhóm (tab trở về "Chưa phân nhóm").',
    onSubmit: (value) => {
      if (value === key) return;
      const affected = (Array.isArray(sessions) ? sessions : []).filter(
        (s) => s && typeof s.category === 'string' && s.category.trim() === key,
      );
      if (!value) {
        // Delete: the group disappears and its tabs fall back to uncategorised.
        terminalCategories = terminalCategories.filter((name) => name !== key);
        collapsedCategories.delete(key);
        // A colour and a marker belong to the group, so they leave with it. A stale
        // entry would repaint a group that later reuses the same name.
        delete categoryColors[key];
        starredCategories.delete(key);
        for (const s of affected) applyCategoryToSession(s.id, '', null);
      } else {
        // A rename can collide with an existing group; de-dupe keeps a single header.
        const seen = new Set();
        terminalCategories = terminalCategories
          .map((name) => (name === key ? value : name))
          .filter((name) => {
            const folded = name.toLowerCase();
            if (seen.has(folded)) return false;
            seen.add(folded);
            return true;
          });
        // Carry the collapsed state across so a collapsed group stays collapsed.
        if (collapsedCategories.has(key)) {
          collapsedCategories.delete(key);
          collapsedCategories.add(value);
        }
        // The colour and the marker belong to the group, so they follow the name. A
        // rename that merges into an existing group keeps the survivor's own colour
        // rather than overwriting a choice the user already made for it.
        if (categoryColors[key]) {
          if (!categoryColors[value]) categoryColors[value] = categoryColors[key];
          delete categoryColors[key];
        }
        if (starredCategories.has(key)) {
          starredCategories.delete(key);
          starredCategories.add(value);
        }
        for (const s of affected) applyCategoryToSession(s.id, value, null);
      }
      persistTerminalTabPrefs();
      renderTabs();
    },
  });
}

/**
 * Horizontal mode conveys grouping with a colour chip on the pill instead.
 *
 * In the manager shell the chip names the capsule, because that is the grouping the row is
 * filed under and the only layout where the capsule is not already written above the row: a
 * project section header names it in the sidebar, so a row inside one carries no chip — a
 * sleeping row included, since the manager keeps parked rows inside their own section.
 */
function applyCategoryChip(wrap, group, isSidebarLayout, session) {
  const btn = wrap.querySelector('.terminal-tab');
  if (!btn) return;
  const existing = wrap.querySelector('.terminal-tab-category-chip');
  const capsuleId = isSharedManagerShell() ? capsuleIdOf(session) : '';
  // A project, folder or capsule section header already names the row's grouping, so a row
  // inside one carries no echo chip. A capsule the index cannot name (the 'default'
  // sentinel, a stale id) is plumbing, not a project, and never earns a "Dự án" chip.
  const headerNamesTheCapsule = isSidebarLayout
    && (group.kind === 'capsule' || group.kind === 'project' || group.kind === 'folder');
  const nameable = Boolean(capsuleId) && capsuleIndex.has(capsuleId);
  if (nameable && !headerNamesTheCapsule) {
    const chip = existing || createCategoryChip(wrap, btn);
    const label = capsuleLabelOf(capsuleId);
    const path = capsulePathOf(capsuleId);
    const className = 'terminal-tab-category-chip terminal-tab-capsule-chip';
    if (chip.className !== className) chip.className = className;
    chip.setAttribute('data-capsule-id', capsuleId);
    chip.removeAttribute('data-category');
    const tip = path ? `Dự án: ${label} — ${path}` : `Dự án: ${label}`;
    if (chip.title !== tip) chip.title = tip;
    chip.style.background = derivedCategoryColorOf(capsuleId);
    if (chip.textContent !== label) chip.textContent = label;
    return;
  }
  if (isSidebarLayout || group.key === UNCATEGORIZED_CATEGORY || group.key === SLEEPING_CATEGORY) {
    if (existing) existing.remove();
    return;
  }
  const chip = existing || createCategoryChip(wrap, btn);
  if (chip.className !== 'terminal-tab-category-chip') chip.className = 'terminal-tab-category-chip';
  chip.removeAttribute('data-capsule-id');
  chip.setAttribute('data-category', group.key);
  chip.title = `Nhóm: ${group.label}`;
  chip.style.background = group.color;
  if (chip.textContent !== group.label) chip.textContent = group.label;
}

/** The chip element every grouping label shares, placed before the status beacon. */
function createCategoryChip(wrap, btn) {
  const chip = document.createElement('span');
  chip.className = 'terminal-tab-category-chip';
  const beacon = btn.querySelector('.terminal-tab-status-beacon');
  if (beacon) btn.insertBefore(chip, beacon);
  else btn.appendChild(chip);
  return chip;
}

/**
 * Put every header/wrap child of the strip into the computed group order. The
 * "+" button stays pinned first so the sticky affordance never moves.
 */
/** Live tab-search query. Empty means "no filter" and is a strict no-op. */
let tabSearchQuery = '';
/** True while a filter is applied: groups render expanded and emptied ones drop out. */
let tabSearchActive = false;
/** The "no matches" notice, created once and then reused. */
let tabSearchEmptyEl = null;

/**
 * Fold text for matching: case-, accent- and `đ`-insensitive. This list is full of
 * Vietnamese names and paths, so "cau hinh" has to find "Cấu hình" and "don hang" has to
 * find "Đơn hàng" — a search box that cannot do that is useless in this workspace.
 */
function foldForSearch(value) {
  return String(value === null || value === undefined ? '' : value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function parseSearchTokens(query) {
  return foldForSearch(query).split(/\s+/).filter(Boolean);
}

/** True when `needle` occurs in `haystack` in order, gaps allowed. */
function isSubsequence(needle, haystack) {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j += 1) {
    if (haystack[j] === needle[i]) i += 1;
  }
  return i === needle.length;
}

/**
 * Smart match for one token: a literal substring always counts, while a fuzzy
 * subsequence counts only from three characters up and only inside ONE word, so "sh2"
 * finds "Seahorse2" but "true" cannot be assembled from "Terminal 2" plus the letters of
 * a path further along the row. The haystack is several fields and path segments joined,
 * so an unbounded subsequence matches almost any long row.
 */
function tokenMatchesHaystack(token, haystack) {
  if (haystack.includes(token)) return true;
  // A path fragment is matched literally: fuzzy-matching across a separator would let
  // "work\apps" match "work\don-hang apps", which is not the folder the user named.
  if (token.includes('\\') || token.includes('/')) return false;
  if (token.length < 3) return false;
  return haystack.split(/[^a-z0-9]+/).some((word) => word.length >= token.length && isSubsequence(token, word));
}

/** Folded searchable text of one session row. */
function sessionSearchText(session) {
  const capsuleId = capsuleIdOf(session);
  return [
    foldForSearch(session.name),
    // The minted row badge is searchable text: typing the folder a row paints is how a user
    // narrows a mixed hub strip to one project's terminals.
    foldForSearch(session.displayLabel),
    foldForSearch(session.folderLabel),
    foldForSearch(session.folderPath),
    foldForSearch(session.cwd),
    foldForSearch(session.category),
    // In the manager the capsule is the row's grouping, so a query that names a storefront
    // has to narrow to its terminals: searching "Comnieusiba" across a mixed strip is how a
    // user reaches that project's rows without scrolling past every other one.
    foldForSearch(capsuleId && isSharedManagerShell() ? `${capsuleLabelOf(capsuleId)} ${capsulePathOf(capsuleId)}` : ''),
  ].join(' ');
}

/**
 * Folded searchable fields of one section: the name its header paints and the folders it
 * names. The manager seeds a section for every stored project, terminal or not, so a
 * project with no live row is reachable only through these. Kept as separate, distinct
 * fields: a fuzzy token matched across one path repeated three times would find "zzz" in
 * "customizes".
 */
function groupSearchFields(group) {
  const paths = Array.isArray(group.folderPaths) ? group.folderPaths : [];
  // A multi-folder project's hint is its folders joined with ` · `: split it back so the
  // fuzzy match cannot run across two folders.
  const hints = typeof group.hint === 'string' ? group.hint.split(' · ') : [];
  const fields = [group.label, group.displayLabel, ...hints, group.folderPath, ...paths]
    .map(foldForSearch)
    .filter(Boolean);
  return Array.from(new Set(fields));
}

/**
 * The filtered copy of one section, or null when nothing in it matches. Every token must
 * match (AND), on the row or on the section it sits in, so "mnbakery 16" narrows the
 * Mnbakery section to its "Terminal 16". A section whose own name matches every token is
 * kept whole, header included even with no row under it.
 */
function narrowGroupForSearch(group, tokens) {
  const groupFields = groupSearchFields(group);
  const inGroup = (token) => groupFields.some((field) => tokenMatchesHaystack(token, field));
  if (tokens.every(inGroup)) return Object.assign({}, group);
  const items = group.items.filter((s) => {
    if (!s) return false;
    const rowText = sessionSearchText(s);
    return tokens.every((token) => tokenMatchesHaystack(token, rowText) || inGroup(token));
  });
  return items.length > 0 ? Object.assign({}, group, { items }) : null;
}

/** The single write path for the query, so field, filter and chrome never diverge. */
function setTabSearchQuery(value) {
  const next = typeof value === 'string' ? value : '';
  tabSearchQuery = next;
  if (tabSearchInput && tabSearchInput.value !== next) tabSearchInput.value = next;
  renderTabs();
  updateTabSearchUi();
}

/** Reflect query state on the field: the clear button only exists when it can act. */
function updateTabSearchUi() {
  const hasQuery = tabSearchQuery.length > 0;
  if (tabSearchField) tabSearchField.classList.toggle('has-query', hasQuery);
  if (btnClearTabSearch) btnClearTabSearch.style.display = hasQuery ? 'flex' : 'none';
}

function ensureSearchEmptyState() {
  if (!tabSearchEmptyEl) {
    tabSearchEmptyEl = document.createElement('div');
    tabSearchEmptyEl.className = 'terminal-tab-search-empty';
    tabSearchEmptyEl.setAttribute('role', 'status');
  }
  const text = `Không có tab nào khớp “${tabSearchQuery.trim()}”`;
  if (tabSearchEmptyEl.textContent !== text) tabSearchEmptyEl.textContent = text;
  return tabSearchEmptyEl;
}

/**
 * Order one group's sessions so a split pane renders directly under the tab it belongs
 * to. A split is a separate session with its own row, so leaving it wherever main's list
 * happens to put it is what makes a split read as a second tab the user never opened. A
 * split whose parent is in another group (or already closed) keeps its own slot rather
 * than being hidden: that row is the only way to reach and close the pane.
 */
function orderGroupItems(items) {
  const byId = new Map();
  for (const s of items) byId.set(s.id, s);
  const childrenByParent = new Map();
  const roots = [];
  for (const s of items) {
    const parentId = (s && typeof s.splitOf === 'string') ? s.splitOf : '';
    if (parentId && parentId !== s.id && byId.has(parentId)) {
      const list = childrenByParent.get(parentId);
      if (list) list.push(s);
      else childrenByParent.set(parentId, [s]);
    } else {
      roots.push(s);
    }
  }
  if (roots.length === items.length) return items;
  const out = [];
  for (const s of roots) {
    out.push(s);
    const children = childrenByParent.get(s.id);
    if (children) {
      for (const child of children) out.push(child);
    }
  }
  // Defensive: a session that somehow is neither a root nor a known parent's child
  // still has a row. A pane the sidebar drops is a pane that cannot be closed.
  if (out.length !== items.length) {
    const emitted = new Set(out.map((s) => s.id));
    for (const s of items) {
      if (!emitted.has(s.id)) out.push(s);
    }
  }
  return out;
}

function reorderTabChildren(ordered) {
  if (!tabsEl) return;
  // One pinned row instead of two loose buttons: the search field and both create
  // actions travel together, and no tab drag can reorder them apart.
  const pinned = (tabToolbar && tabToolbar.parentNode === tabsEl) ? tabToolbar : null;
  let ref = null;
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const el = ordered[i];
    if (ref && ref.parentNode === tabsEl) {
      tabsEl.insertBefore(el, ref);
    } else {
      tabsEl.appendChild(el);
    }
    ref = el;
  }
  if (pinned && tabsEl.firstChild !== pinned) {
    tabsEl.insertBefore(pinned, tabsEl.firstChild);
  }
}

/**
 * The strip layout and active tab the last reveal scrolled for. A render scrolls the active
 * tab into view only when one of them changed: folding a section, a session broadcast or any
 * other re-render keeps the scroll position the user left the strip at.
 */
let revealedActiveKey = '';

function renderTabs() {
  const currentWraps = new Map();
  forEachTabWrap((el) => {
    const sid = el.getAttribute('data-session-id');
    if (sid) currentWraps.set(sid, el);
  });

  const isSidebarLayout = terminalTabLayout === 'sidebar';

  // Smart search narrows INSIDE each group instead of pre-filtering the sessions that get
  // grouped. Grouping only the matching subset lets a filter rewrite the sticky group
  // order: a group with no match is pruned out of `categoryOrder` and comes back at the
  // end once the query is cleared. An empty query is a strict no-op.
  const searchTokens = parseSearchTokens(tabSearchQuery);
  tabSearchActive = searchTokens.length > 0;
  // The strip owns the tabs while the sidebar lists projects; a search lists the matching
  // rows in the sidebar instead, so it stays a switcher across every project.
  tabStripActive = isSidebarLayout && !tabSearchActive && Boolean(tabStripEl);
  if (tabsEl) tabsEl.classList.toggle('is-strip-mode', tabStripActive);
  const allSessions = Array.isArray(sessions) ? sessions : [];

  // In a project window sleeping sessions are a state, not a category, so they are
  // partitioned out before grouping into a "parked" bucket appended last. This is purely a
  // display split — `session.category` is never touched — which is exactly why waking a
  // tab puts it back in its own group without anything having to remember where it was.
  // The shared manager groups by project instead and keeps parked rows in their section.
  const groupedSessions = [];
  const sleepingSessions = [];
  // A pane's row belongs to the tab it splits, so a parked tab parks its rows. Main
  // parks a parent's panes in the same transition; this set covers the broadcast that
  // already shows the parent asleep before the pane's own state lands, which is the
  // window where the pane is filed by its own category — the parent it inherits its
  // group from is missing from the awake set — and leaks into another group.
  const sleepingParentIds = new Set(
    allSessions.filter((s) => s && s.state === 'sleeping' && !s.splitOf).map((s) => s.id),
  );
  for (const s of allSessions) {
    if (!s) continue;
    if (isTriageHubRow(s)) continue;
    if (s.state === 'sleeping') {
      // Sleeping split panes are implementation rows, not independent tabs.
      // The split toggle wakes the existing session when the row is hidden.
      if (s.splitOf) continue;
      // The shared manager's axis is the project: a parked row stays inside its own
      // project section, so one project is never shown in two places.
      if (isSharedManagerShell()) groupedSessions.push(s);
      else sleepingSessions.push(s);
      continue;
    }
    if (s.splitOf && sleepingParentIds.has(s.splitOf)) continue;
    groupedSessions.push(s);
  }
  const groups = groupSessionsByCategory(groupedSessions);
  // Recomputed from the unfiltered groups, so a search can never flip a section's idleness.
  idleGroupKeys.clear();
  if (isSharedManagerShell() && isSidebarLayout) {
    for (const g of groups) {
      if (!isDerivedGroupKey(g.key) || !g.items.length) continue;
      // The section holding the tab the user is looking at never folds over it.
      if (g.items.some((s) => s.id === activeId)) continue;
      if (g.items.every((s) => s.state === 'sleeping' || s.splitOf)) idleGroupKeys.add(g.key);
    }
  }
  for (const key of Array.from(expandedIdleGroups)) {
    if (!idleGroupKeys.has(key)) expandedIdleGroups.delete(key);
  }
  if (isSharedManagerShell() && isSidebarLayout) {
    promoteAwakeProjects(groups);
  } else {
    promotedProjectKeys = new Set();
    displayedProjectKeys = [];
    promotionPending = false;
  }
  const parentInfo = isSharedManagerShell() && isSidebarLayout ? buildParentInfo(groups) : new Map();
  if (sleepingSessions.length > 0) {
    groups.push({
      key: SLEEPING_CATEGORY,
      kind: 'sleep',
      label: SLEEPING_CATEGORY_LABEL,
      color: '',
      items: sleepingSessions,
    });
  }
  // A registered group that is genuinely empty keeps its header; one emptied by the
  // active filter drops out, because a header over nothing is noise while filtering. A
  // section whose own name matches stays: its header is the result. The horizontal strip
  // draws no header, so there an empty section has nothing to show and drops out.
  const visibleGroups = tabSearchActive
    ? groups
      .map((g) => narrowGroupForSearch(g, searchTokens))
      .filter((g) => g !== null && (g.items.length > 0 || isSidebarLayout))
    : groups;
  // The rule under the last awake section marks where the user's own order resumes. Placed
  // on the drawn list, so a search that hides either block never strands it.
  markPromotionBoundaries(visibleGroups);

  // Drop the wrap of every session that is gone, plus every tab the filter excludes. A
  // filtered-out wrap left in the DOM is invisible to `ordered`, so it could never be
  // positioned and would strand itself in the middle of the strip.
  let stripGroup = null;
  if (tabStripActive) {
    if (stripSelectedGroupKey && stripSelectedAtActiveId !== activeId) stripSelectedGroupKey = '';
    // An active id in no drawn group (just closed, not pushed yet, or filtered out) keeps the
    // project already on screen rather than jumping to the first one.
    stripGroup = (stripSelectedGroupKey && visibleGroups.find((g) => g.key === stripSelectedGroupKey))
      || visibleGroups.find((g) => g.items.some((s) => s.id === activeId))
      || (stripShownGroupKey && visibleGroups.find((g) => g.key === stripShownGroupKey && g.items.length > 0))
      || visibleGroups.find((g) => g.items.length > 0)
      || null;
    if (stripGroup && stripGroup.items.some((s) => s.id === activeId)) stripLastActiveByGroup.set(stripGroup.key, activeId);
    for (const [key, sid] of stripLastActiveByGroup) {
      if (!findSession(sid)) stripLastActiveByGroup.delete(key);
    }
  }
  // A Web tab belongs to the terminal the strip shows: another project or terminal drops it.
  if (webSelectedProjectId && (webProjectIdForStrip(stripGroup) !== webSelectedProjectId || activeId !== webSelectedAtActiveId)) clearWebSelection(false, true);
  stripShownGroupKey = stripGroup ? stripGroup.key : '';
  stripGroupsByKey = new Map(visibleGroups.map((g) => [g.key, g]));
  for (const sid of headerKeyBySession.keys()) {
    if (!findSession(sid)) { headerKeyBySession.delete(sid); headerActivityBySession.delete(sid); }
  }
  // In strip mode only the shown project's tabs have a wrap; split panes keep their own
  // pane header and are never strip tabs.
  const visibleSessionIds = new Set();
  for (const g of visibleGroups) {
    if (tabStripActive && g !== stripGroup) continue;
    for (const s of g.items) {
      if (tabStripActive && s.splitOf) continue;
      visibleSessionIds.add(s.id);
    }
  }
  for (const [sid, el] of currentWraps.entries()) {
    if (!visibleSessionIds.has(sid)) {
      el.remove();
      currentWraps.delete(sid);
    }
  }

  // Headers are a sidebar-only affordance: drop anything that is not live in the
  // current layout so a layout flip cannot strand an orphan header in the strip. This
  // reads `visibleGroups`: a group emptied by the active filter is not rendered, so its
  // header must be dropped too or it would be stranded outside the ordered run.
  const liveKeys = new Set(visibleGroups.map((g) => g.key));
  for (const [key, header] of Array.from(categoryHeaders.entries())) {
    // The category axis is retired: a header cached from a render that still knew it
    // keeps its key in `visibleGroups`, so the liveness check alone can never drop it.
    if (!isSidebarLayout || !liveKeys.has(key) || header.getAttribute('data-group-kind') === 'category') {
      header.remove();
      categoryHeaders.delete(key);
      folderHeaderSessionIds.delete(key);
    }
  }
  // Exactly the blocks a header is drawn for below: an awake section is lifted out of its
  // block, so a block whose every project is awake has no header to keep.
  const liveParentKeys = new Set(visibleGroups.map(drawnParentKeyOf).filter(Boolean));
  for (const [key, header] of Array.from(parentHeaders.entries())) {
    if (!isSidebarLayout || !liveParentKeys.has(key)) {
      header.remove();
      parentHeaders.delete(key);
    }
  }

  const ordered = [];
  // The triage block precedes every group: rows no window owns are the hub's first
  // business, and it stays reachable in the horizontal strip as a full-width row.
  const triageNode = ensureTriageSection();
  if (triageNode) ordered.push(triageNode);
  let lastParentKey = '';
  for (const group of visibleGroups) {
    const parentKey = isSidebarLayout ? drawnParentKeyOf(group) : '';
    if (parentKey && parentKey !== lastParentKey && parentInfo.has(parentKey)) {
      const parentHeader = ensureParentHeader(parentInfo.get(parentKey));
      parentHeader.classList.toggle('is-promotion-boundary', group.parentBoundary === true);
      ordered.push(parentHeader);
    }
    lastParentKey = parentKey;
    const parentCollapsed = parentKey ? isGroupCollapsed(parentKey) : false;
    if (isSidebarLayout) {
      // The flat list of a project window has no caption of its own; with the tabs in the
      // strip the sidebar still needs one row to name it.
      const header = ensureCategoryHeader(tabStripActive && group.kind === 'category' ? stripShellGroupOf(group) : group);
      if (header) {
        header.classList.toggle('is-parent-collapsed', parentCollapsed);
        ordered.push(header);
      }
    }
    if (tabStripActive) continue;
    const isCollapsed = parentCollapsed || (group.key !== UNCATEGORIZED_CATEGORY && isSidebarLayout && isGroupCollapsed(group.key));
    for (const s of orderGroupItems(group.items)) {
      const wrap = ensureTerminalTabWrap(s, currentWraps);
      wrap.classList.toggle('is-sleeping', s.state === 'sleeping');
      // A split pane keeps its row — it is how the pane is focused and closed — but it
      // is drawn as a child of the tab it splits, not as a peer the user has to tell
      // apart from a real tab.
      wrap.classList.toggle('is-split-pane', Boolean(s.splitOf));
      // A pane is moved by the tab that owns it, never on its own: a split cannot be
      // reordered away from its parent, and its group follows the parent's, so dragging a
      // pane row could only produce a drop the next render would undo.
      wrap.draggable = false;
      wrap.classList.toggle('is-category-collapsed', isCollapsed);
      applyCategoryChip(wrap, group, isSidebarLayout, s);
      updateTabActivityUi(s.id);
      applyRunCardToWrap(wrap, s.id);
      ordered.push(wrap);
    }
  }
  // A filtered-out strip says so rather than just looking empty. The notice joins the
  // ordered run so its position stays deterministic across renders.
  if (tabSearchActive && visibleGroups.length === 0) {
    ordered.push(ensureSearchEmptyState());
  } else if (tabSearchEmptyEl && tabSearchEmptyEl.parentNode === tabsEl) {
    tabSearchEmptyEl.remove();
  }
  reorderTabChildren(ordered);
  renderTabStrip(stripGroup, currentWraps, isSidebarLayout);

  // Directly scroll tabs bar if the newly active tab is clipped (no window-level scrolling).
  // The axis follows the tab-strip layout: the horizontal strip scrolls on X, the
  // sidebar scrolls on Y. Mutating `scrollLeft` while the sidebar is active is a
  // silent no-op, which would leave the active tab clipped out of view. Computed
  // from rects rather than `scrollIntoView` so a tab activation can never scroll
  // an ancestor outside the strip.
  const revealContainer = tabStripActive ? tabStripEl : tabsEl;
  const revealKey = activeId ? `${tabStripActive ? 'strip' : terminalTabLayout}|${activeId}` : '';
  if (revealKey && revealKey !== revealedActiveKey) {
    const activeWrap = revealContainer.querySelector(`.terminal-tab-wrap[data-session-id="${activeId}"]`);
    const tabRect = activeWrap ? activeWrap.getBoundingClientRect() : null;
    // A wrap with no box (its section is folded) has nothing to reveal yet; the first render
    // that lays it out does.
    if (tabRect && (tabRect.width > 0 || tabRect.height > 0)) {
      revealedActiveKey = revealKey;
      const containerRect = revealContainer.getBoundingClientRect();
      if (terminalTabLayout === 'sidebar' && !tabStripActive) {
        if (tabRect.top < containerRect.top) {
          tabsEl.scrollTop += (tabRect.top - containerRect.top) - 10;
        } else if (tabRect.bottom > containerRect.bottom) {
          tabsEl.scrollTop += (tabRect.bottom - containerRect.bottom) + 10;
        }
      } else if (tabRect.left < containerRect.left) {
        revealContainer.scrollLeft += (tabRect.left - containerRect.left) - 10;
      } else if (tabRect.right > containerRect.right) {
        revealContainer.scrollLeft += (tabRect.right - containerRect.right) + 10;
      }
    }
  }
}

/** The caption a flat (uncategorised) group gets in the projects sidebar. */
function stripShellGroupOf(group) {
  const label = isSharedManagerShell() ? 'Khác' : ((shellScope.title || '').trim() || 'Terminal');
  return Object.assign({}, group, { kind: 'shell', label, displayLabel: '' });
}

let tabStripHintEl = null;
let tabStripAddBtn = null;

function ensureTabStripChrome() {
  if (tabStripHintEl) return;
  tabStripHintEl = document.createElement('span');
  tabStripHintEl.className = 'terminal-tab-strip-hint';
  tabStripAddBtn = document.createElement('button');
  tabStripAddBtn.type = 'button';
  tabStripAddBtn.className = 'terminal-tab-strip-add';
  tabStripAddBtn.textContent = '+';
  tabStripAddBtn.title = 'Terminal mới trong dự án này';
  tabStripAddBtn.setAttribute('aria-label', 'Terminal mới trong dự án này');
  tabStripAddBtn.addEventListener('click', () => {
    const group = stripGroupsByKey.get(stripShownGroupKey);
    if (group && isFolderLikeGroup(group) && group.folderPath) void createTerminalInFolder(group.folderPath);
    else void createTerminal();
  });
}

/**
 * Draw the strip: one tab per terminal (no split panes) and a "+" that opens a terminal in
 * that project; the sidebar's highlighted header already names the project. While a search
 * lists rows in the sidebar the strip keeps its row (so the terminal does not jump) and only
 * says where the tabs went.
 */
function renderTabStrip(group, currentWraps, isSidebarLayout) {
  if (!tabStripEl) return;
  ensureTabStripChrome();
  const ordered = [];
  const tabs = tabStripActive && group ? orderGroupItems(group.items).filter((s) => !s.splitOf) : [];
  for (const s of tabs) {
    const wrap = ensureTerminalTabWrap(s, currentWraps);
    wrap.classList.toggle('is-sleeping', s.state === 'sleeping');
    wrap.classList.remove('is-split-pane', 'is-category-collapsed');
    wrap.draggable = false;
    applyCategoryChip(wrap, group, isSidebarLayout, s);
    updateTabActivityUi(s.id);
    applyRunCardToWrap(wrap, s.id);
    ordered.push(wrap);
  }
  const hint = !tabStripActive
    ? (isSidebarLayout ? 'Đang lọc: chọn terminal ở thanh bên' : '')
    : (tabs.length === 0 ? 'Chưa có terminal' : '');
  if (tabStripHintEl.textContent !== hint) tabStripHintEl.textContent = hint;
  if (hint) ordered.push(tabStripHintEl);
  // The sleeping bucket is no project, so a terminal opened from it would land elsewhere.
  if (tabStripActive && !(group && group.kind === 'sleep')) ordered.push(tabStripAddBtn);
  // Manager only: the project's pinned Web tab sits first.
  const webProjectId = isSharedManagerShell() && tabStripActive ? webProjectIdForStrip(group) : '';
  if (webProjectId && api && api.projectWeb) {
    ensureWebTabChrome();
    updateWebTabLabel(webProjectId);
    const selected = webSelectedProjectId === webProjectId;
    webTabBtn.classList.toggle('is-selected', selected);
    webTabBtn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    ordered.unshift(webTabBtn);
    if (selected) ordered.push(webDetachBtn);
  }
  tabStripEl.classList.toggle('is-web-active', Boolean(webProjectId) && webSelectedProjectId === webProjectId);
  // Only the project's Web tab would sit in this bar, with nothing to choose between: it steps
  // out of the way so the Web Hub keeps the height. Temporary (owner, 04/12/2026): hide it for
  // ~30 days, then delete this rule and its CSS if it never had to come back.
  tabStripEl.classList.toggle('is-web-only', Boolean(webProjectId) && tabStripActive && tabs.length === 0);
  document.body.classList.toggle('is-strip-empty', tabStripActive && Boolean(group) && group.kind !== 'sleep' && tabs.length === 0);
  // Move only what is out of place, so an unchanged strip costs no DOM writes.
  ordered.forEach((el, i) => {
    const at = tabStripEl.children[i];
    if (at !== el) tabStripEl.insertBefore(el, at || null);
  });
  while (tabStripEl.children.length > ordered.length) tabStripEl.removeChild(tabStripEl.lastChild);
}

/**
 * A project header clicked in the projects sidebar: show that project's strip and open the
 * tab last used there (else its first awake tab). A project with no terminal opens its Web
 * Hub instead: the window no longer dies with its last terminal (04/12/2026), so the Web tab
 * is what the project is reached through, and an empty "no terminal" pane would be a dead end.
 */
function selectStripGroup(key) {
  const group = stripGroupsByKey.get(key);
  if (!group) return;
  const tabs = group.items.filter((s) => s && !s.splitOf);
  const remembered = stripLastActiveByGroup.get(key);
  const target = tabs.find((s) => s.id === remembered)
    || tabs.find((s) => s.state !== 'sleeping')
    || tabs[0];
  if (!target) {
    const projectId = webProjectIdOfGroup(group);
    if (projectId && api && api.projectWeb && tabStripActive) {
      // The focused terminal belongs to another project and is hidden now: keys must not reach it.
      if (document.activeElement && container.contains(document.activeElement)) document.activeElement.blur();
      selectWebForProject(projectId);
      return;
    }
    stripSelectedGroupKey = key;
    stripSelectedAtActiveId = activeId;
    clearWebSelection(false, true);
    closeAutomationsTab(true);
    renderTabs();
    // The focused terminal belongs to another project and is hidden now: keys must not reach it.
    if (document.activeElement && container.contains(document.activeElement)) document.activeElement.blur();
    return;
  }
  stripSelectedGroupKey = '';
  clearWebSelection();
  closeAutomationsTab(true);
  if (target.id !== activeId) {
    activateTabLocally(target.id);
    reconcileSplitPanes();
    fitCurrentTerminal();
  } else {
    renderTabs();
  }
  focusMainPane();
}

/**
 * A project picked in the sidebar opens on its Web Hub (owner, 04/12/2026: "mặc định giờ luôn là
 * Web"); its terminals stay one click away in the strip. A project whose terminal is already on
 * screen keeps that terminal, so working in one is not interrupted by re-clicking its row.
 */
function enterStripProject(key) {
  const group = stripGroupsByKey.get(key);
  const projectId = webProjectIdOfGroup(group);
  const tabs = group ? group.items.filter((s) => s && !s.splitOf) : [];
  const onTerminalHere = tabs.some((s) => s.id === activeId);
  if (projectId && api && api.projectWeb && tabStripActive
    && (!onTerminalHere || webSelectedProjectId === projectId)) {
    if (document.activeElement && container.contains(document.activeElement)) document.activeElement.blur();
    selectWebForProject(projectId);
    return;
  }
  selectStripGroup(key);
}

// --- Pinned Web tab (issue AntiFan#8) -------------------------------------------------------------
// The Terminal Manager's strip starts with a "Web" tab per project. Selecting it asks Main to
// show that project's Web Hub — a native view, not DOM — over the terminal area (`#terminal`):
// Main docks the view at the rectangle this renderer reports. Selecting a terminal tab hides it
// again without destroying anything, so pages never reload when switching.

function webProjectIdOfGroup(group) {
  return group && group.kind === 'project' && typeof group.projectId === 'string' ? group.projectId : '';
}

/**
 * The project whose Web Hub the strip's Web tab shows: the strip's own project. A worker's terminal
 * is filed in its own project, so its pages and agent tabs live in that project's Web Hub; the
 * Leader reaches them through its control authority, not by hosting them.
 */
function webProjectIdForStrip(group) {
  return webProjectIdOfGroup(group);
}

const webSeenLive = new Set();

function applyWebState(state) {
  if (!state || typeof state !== 'object') return;
  if (state.projects && typeof state.projects === 'object') {
    webStateByProject = state.projects;
    // A project window closed while its Web Hub was shown leaves a blank slot: go back to terminals.
    for (const [id, info] of Object.entries(state.projects)) {
      if (info && info.live) webSeenLive.add(id);
      else if (info && webSeenLive.delete(id) && id === webSelectedProjectId) clearWebSelection(true);
    }
  }
  if (webTabBtn && stripShownGroupKey) {
    const group = stripGroupsByKey.get(stripShownGroupKey);
    updateWebTabLabel(webProjectIdForStrip(group));
  }
  if (typeof state.select === 'string' && state.select) selectWebForProject(state.select);
}

/** "🌐 Web 4": the Web Hub of the strip's project, with its open tab count. */
function updateWebTabLabel(projectId) {
  if (!webTabBtn) return;
  const count = webStateByProject[projectId] ? webStateByProject[projectId].tabCount : 0;
  const name = (projectAppearance.get(projectId) || {}).name || projectId;
  const text = `🌐 Web${count > 0 ? ` ${count}` : ''}`;
  if (webTabBtn.textContent !== text) webTabBtn.textContent = text;
  const title = `Web Hub của dự án ${name}${count > 0 ? ` (${count} tab)` : ' (chưa có tab nào)'}`;
  if (webTabBtn.title !== title) webTabBtn.title = title;
}

function ensureWebTabChrome() {
  if (webTabBtn) return;
  webTabBtn = document.createElement('button');
  webTabBtn.type = 'button';
  webTabBtn.className = 'terminal-tab-strip-web';
  webTabBtn.addEventListener('click', () => {
    const projectId = webProjectIdForStrip(stripGroupsByKey.get(stripShownGroupKey));
    if (projectId) selectWebForProject(projectId);
  });
  webDetachBtn = document.createElement('button');
  webDetachBtn.type = 'button';
  webDetachBtn.className = 'terminal-tab-strip-detach';
  webDetachBtn.textContent = '⇱ Tách cửa sổ';
  webDetachBtn.title = 'Mở Web Hub của dự án này trong cửa sổ riêng';
  webDetachBtn.addEventListener('click', () => {
    const projectId = webSelectedProjectId;
    if (!projectId) return;
    clearWebSelection(true);
    void api.projectWeb({ op: 'detach', projectId }).then(applyWebState).catch(() => {});
  });
}

function webSlotRect() {
  const r = container.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function selectWebForProject(projectId) {
  if (!api || !api.projectWeb || !tabStripActive) return;
  // The strip shows one project; bring it to the one whose terminal opens pages in `projectId`,
  // the strip on screen first.
  const shown = stripGroupsByKey.get(stripShownGroupKey);
  const key = shown && webProjectIdForStrip(shown) === projectId
    ? [stripShownGroupKey, shown]
    : [...stripGroupsByKey.entries()].find(([, g]) => webProjectIdForStrip(g) === projectId);
  if (!key) return;
  if (stripShownGroupKey !== key[0]) {
    stripSelectedGroupKey = key[0];
    stripSelectedAtActiveId = activeId;
  }
  webSelectedProjectId = projectId;
  webSelectedAtActiveId = activeId;
  closeAutomationsTab(true);
  document.body.classList.add('is-web-shown');
  renderTabs();
  webDockedProjectId = projectId;
  void api.projectWeb({ op: 'dock', projectId, rect: webSlotRect() }).then(applyWebState).catch(() => {});
}

/** Back to terminals: the Web Hub leaves the manager window (hidden, never closed). */
function clearWebSelection(skipHide, skipRender) {
  if (!webSelectedProjectId && !webDockedProjectId) return;
  const docked = webDockedProjectId;
  webSelectedProjectId = '';
  webDockedProjectId = '';
  webOverlayHidden = false;
  document.body.classList.remove('is-web-shown');
  if (docked && !skipHide && api && api.projectWeb) void api.projectWeb({ op: 'hide', projectId: docked }).then(applyWebState).catch(() => {});
  if (tabStripActive && !skipRender) renderTabs();
}

let webOverlayHidden = false;
const WEB_OVERLAY_SELECTOR = '[role="dialog"], [aria-modal="true"], [role="menu"], .terminal-tab-category-menu, .tab-context-menu';

function managerOverlayOpen() {
  for (const el of document.querySelectorAll(WEB_OVERLAY_SELECTOR)) if (el.getClientRects().length > 0) return true;
  return false;
}

// The native Web Hub paints above this document, so a menu or modal opened meanwhile would be
// invisible: the Web Hub steps back while one is open and returns when it closes.
function syncWebOverlay() {
  if (!webDockedProjectId || !api || !api.projectWeb) return;
  const open = managerOverlayOpen();
  if (open === webOverlayHidden) return;
  webOverlayHidden = open;
  if (open) void api.projectWeb({ op: 'hide', projectId: webDockedProjectId }).catch(() => {});
  else void api.projectWeb({ op: 'dock', projectId: webDockedProjectId, rect: webSlotRect() }).catch(() => {});
}

function scheduleWebRect() {
  if (!webDockedProjectId || webOverlayHidden || webRectFrame) return;
  webRectFrame = requestAnimationFrame(() => {
    webRectFrame = 0;
    if (webDockedProjectId && !webOverlayHidden) void api.projectWeb({ op: 'rect', projectId: webDockedProjectId, rect: webSlotRect() });
  });
}

// Runs once the shell scope is known (bootstrapTerminalState): isSharedManagerShell() reads it.
let webDockWired = false;
function wireWebDock() {
  if (webDockWired || !isSharedManagerShell() || !api || !api.projectWeb) return;
  webDockWired = true;
  if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleWebRect).observe(container);
  window.addEventListener('resize', scheduleWebRect);
  let overlayFrame = 0;
  if (typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (!webDockedProjectId || overlayFrame) return;
      overlayFrame = requestAnimationFrame(() => { overlayFrame = 0; syncWebOverlay(); });
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  }
  api.onProjectWebEvent((event) => {
    if (!event) return;
    if (event.kind === 'select' && typeof event.projectId === 'string') selectWebForProject(event.projectId);
    else if (event.kind === 'state') applyWebState(event);
  });
  // Main pushes a state event whenever a project's tabs change: one fetch now, no polling.
  void Promise.resolve(api.projectWeb({ op: 'state' })).then(applyWebState).catch(() => {});
}

let initialPushReceived = false;
api?.onTerminalSession((state) => {
  initialPushReceived = true;
  sessions = state.sessions || [];
  activeId = state.activeSessionId || activeId;
  if (closeKeepGroupKey && !sessions.some((s) => s.id === closeKeepSessionId)) {
    // The project's last tab just closed: main moved the active session elsewhere, the strip stays.
    stripSelectedGroupKey = closeKeepGroupKey;
    stripSelectedAtActiveId = activeId;
    closeKeepGroupKey = '';
  }
  reconcileSplitPanes();
  renderTabs();
  refreshLeaderBoard();
  syncTerminalPool(sessions, activeId, state.snapshot, state.snapshotThroughSeq || 0);
  // The pane for a woken session exists only after the pool sync above, so the
  // keystroke that caused the wake is delivered here.
  flushDeferredWakeInput();
});
// One handler for both channels. 'antifan:terminal:data' reaches this surface
// only for sessions it displays; 'antifan:terminal:activity' is the lightweight
// envelope main sends for every other admitted session. They share the whole
// path: the tab strip keeps its streaming indicator and the subscriber ack for
// either channel, and a chunk NEVER materializes an xterm — a session with no
// pane is acked and left to hydrate from the authoritative transcript the next
// time it is activated. An active pane on an activity chunk still applies it:
// main suppresses by surface visibility, which can lag a local activation by a
// projection push, and the live write is always the cheaper recovery.
function handleIncomingTerminalChunk({ sessionId, data, seq, generation, fromSeq, throughSeq }, isActivity = false) {
  __terminalBench?.record('T1', { sessionId, seq, len: data ? data.length : 0 });
  const chunkSeq = typeof seq === 'number' ? seq : 0;
  const chunkGen = typeof generation === 'number' ? generation : 0;
  const chunk = { seq: chunkSeq, generation: chunkGen, data, fromSeq, throughSeq };

  // Tab activity is tab-strip state, independent of which pane is mounted;
  // a background tab running an AI turn is exactly the tab the user cannot see;
  // updateTabActivityUi keeps the 💤 presentation for sleeping sessions.
  notifySessionActivity(sessionId, data);

  const splitPane = splitPanes.get(sessionId);
  if (splitPane) {
    // A split pane mounts outside the tab pool and carries no .active class —
    // it stays paused while document.hidden and buffers without painting.
    noteFocusedStreamChunk(sessionId, splitPane);
    processIncomingChunk(splitPane, chunk, true);
    return;
  }

  // A sleeping session must never be materialized here either. Its cursor is
  // still advanced and ACKed when a pane is somehow present, so a wake resumes
  // from the right sequence instead of walking a delta chain from stale state.
  if (isSessionSleeping(sessionId)) {
    const pooled = rawTerminalPool.get(sessionId);
    const end = (typeof throughSeq === 'number' && throughSeq > 0) ? throughSeq : chunkSeq;
    if (pooled) {
      pooled.needsRehydrate = true;
      try { pooled.pendingQueue?.invalidate?.('invalidated'); } catch {}
      if (chunkGen > 0) pooled.sessionGeneration = chunkGen;
      if (end > pooled.lastRenderedSeq) pooled.lastRenderedSeq = end;
      scheduleCoalescedAck(sessionId, pooled.sessionGeneration || 0, pooled.lastRenderedSeq);
    } else if (end > 0) {
      scheduleCoalescedAck(sessionId, chunkGen, end);
    }
    return;
  }

  // Peek, never get: terminalPool.get would build the pane on first data. A
  // session this surface does not display keeps no xterm at all — the burst
  // only moves the activity indicator and the ack cursor, and the transcript
  // lands in one hydrate on activation (tail + seq deltas via
  // atomicHydratePane/syncPaneWithBackend, full buffer if the seq chain broke).
  const item = rawTerminalPool.get(sessionId);
  if (!item) {
    const end = (typeof throughSeq === 'number' && throughSeq > 0) ? throughSeq : chunkSeq;
    if (end > 0) scheduleCoalescedAck(sessionId, chunkGen, end);
    return;
  }

  if (!item.paneEl.classList.contains('active') || document.hidden) {
    // Hidden pane (inactive tab, or minimized/occluded window): skip xterm parsing/painting
    // while buffering contiguous chunks in pendingQueue (capped at 1 MiB chars). Keep
    // lastRenderedSeq at what xterm actually rendered so activation/unhide can replay only
    // the missing delta without term.reset(), while still advancing lastAckedSeq so daemon
    // backpressure and subscriber retention stay unchanged.
    item.needsRehydrate = true;
    let generationChanged = false;
    if (chunkGen > 0) {
      if (item.sessionGeneration > 0 && chunkGen !== item.sessionGeneration) {
        generationChanged = true;
        item.lastRenderedSeq = 0;
        item.lastAckedSeq = 0;
        item.liveQueue = [];
        try { item.pendingQueue?.invalidate?.('generation'); } catch {}
      }
      item.sessionGeneration = chunkGen;
    }
    if (!generationChanged && item.pendingQueue) {
      if (item.activeHydratingEpoch !== null || item.syncState !== 'READY' || !item.hasAuthoritativeState) {
        item.pendingQueue.invalidate('invalidated');
      } else {
        const chunkData = typeof data === 'string' ? data : '';
        const truncated = Boolean(isActivity && chunkData.length >= ACTIVITY_TRUNCATION_CHARS);
        item.pendingQueue.enqueue({
          seq: chunkSeq,
          fromSeq,
          throughSeq,
          generation: chunkGen,
          data: chunkData,
          truncated,
        });
      }
    }
    const end = (typeof throughSeq === 'number' && throughSeq > 0) ? throughSeq : chunkSeq;
    if (end > (item.lastAckedSeq || 0)) item.lastAckedSeq = end;
    scheduleCoalescedAck(sessionId, item.sessionGeneration || 0, Math.max(item.lastAckedSeq || 0, item.lastRenderedSeq || 0));
    return;
  }

  noteFocusedStreamChunk(sessionId, item);
  processIncomingChunk(item, chunk, false);
}
api?.onTerminalData((payload) => handleIncomingTerminalChunk(payload, false));
api?.onTerminalActivity?.((payload) => handleIncomingTerminalChunk(payload, true));
// Which build this window is running: version + compile stamp + commit from the boot state, so a restart can be
// told apart from a stale process. A missing stamp still shows the version.
function applyBuildInfo(info) {
  const el = document.getElementById('brandVersion');
  if (!el) return;
  const version = info && typeof info.version === 'string' ? info.version.trim() : '';
  const commit = info && typeof info.commit === 'string' ? info.commit.trim() : '';
  const built = info && typeof info.builtAt === 'string' ? new Date(info.builtAt) : null;
  const builtAt = built && !Number.isNaN(built.getTime()) ? built : null;
  const builtLabel = builtAt
    ? `${builtAt.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' })} ${builtAt.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}`
    : '';
  // Two spans rather than one string: the narrow sidebar drops the commit and keeps version + build time on one
  // line, while the wide header still shows the joined form.
  const core = [version ? `v${version}` : '', builtLabel].filter(Boolean).join(' · ');
  if (!core && !commit) return;
  el.replaceChildren();
  if (core) {
    const coreEl = document.createElement('span');
    coreEl.className = 'bv-core';
    coreEl.textContent = core;
    el.appendChild(coreEl);
  }
  if (core && commit) {
    const sep = document.createElement('span');
    sep.className = 'bv-sep';
    sep.textContent = ' · ';
    el.appendChild(sep);
  }
  if (commit) {
    const sha = document.createElement('span');
    sha.className = 'bv-sha';
    sha.textContent = commit;
    el.appendChild(sha);
  }
  el.title = [
    version ? `Version ${version}` : '',
    builtAt ? `Build ${builtAt.toISOString()}` : 'Không có build stamp: chưa compile lại từ lần sửa cuối',
    commit ? `Commit ${commit}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  el.hidden = false;
}

async function bootstrapTerminalState() {
  let initialCwd = undefined;
  try {
    const s = await api?.getInitialState?.();
    // The shell's own project/workspace arrives here; every terminal this surface
    // creates is scoped by it rather than by whatever the main process considers
    // globally active.
    applyShellScope(s);
    applyBuildInfo(s?.buildInfo);
    wireWebDock();
    initialCwd = shellScope.workspacePath || undefined;
    // Paint the persisted tab-strip layout before the first terminal mounts, so
    // the initial grid geometry is the user's rather than a horizontal-then-reflow
    // flash. The main process already validated and clamped these values.
    applyCollapsedCategories(s?.terminalTabPrefs?.collapsedCategories);
    applyCategories(s?.terminalTabPrefs?.categories);
    applyCategoryColors(s?.terminalTabPrefs?.categoryColors);
    applyStarredCategories(s?.terminalTabPrefs?.starredCategories);
    applyProjectOrder(s?.terminalTabPrefs?.projectOrder);
    applyTerminalTabLayout(s?.terminalTabPrefs?.layout, s?.terminalTabPrefs?.sidebarWidth);
    // The boot projection paints the same cards the push channel maintains, so a
    // freshly mounted surface shows live runs before the first sweep lands.
    if (Array.isArray(s?.runCards)) applyRunCardStates(s.runCards);
  } catch {}
  try {
    await api?.startTerminal?.(initialCwd);
  } catch {}

  try {
    const listFn = api?.listTerminals || api?.listSessions;
    // The daemon proxy warms its session cache asynchronously after connect; a
    // list call that lands inside that window returns [] even though the host
    // owns dozens of live sessions. Treating that as "no terminals" both hides
    // every tab and mints a stray empty shell (the pile of "Terminal N" rows a
    // restart used to leave behind). Retry briefly before believing the empty
    // answer; only a still-empty list after the window means "really none".
    let sessionList = await listFn?.();
    for (let attempt = 0; (!Array.isArray(sessionList) || sessionList.length === 0) && attempt < 10; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      sessionList = await listFn?.();
    }
    if (Array.isArray(sessionList) && sessionList.length > 0) {
      sessions = sessionList;
      if (!activeId || !sessions.some((item) => item.id === activeId)) {
        const initialSessionId = urlParams.get('sessionId');
        if (initialSessionId && sessions.some((item) => item.id === initialSessionId)) {
          activeId = initialSessionId;
        } else {
          activeId = sessions[0]?.id || '';
        }
      }
      // A push that lands while the host cache is still cold renders an empty strip.
      // That must not suppress this corrective paint, or the sidebar stays blank until
      // the next host broadcast. When a push did render the list, the wraps are already
      // in the DOM and this is a no-op.
      if (!initialPushReceived || !hasAnyTabWrap()) {
        renderTabs();
        syncTerminalPool(sessions, activeId);
      }
    } else if (api?.newTerminal) {
      await createTerminal();
    }
  } catch {}
  lastBridgeRefreshAt = Date.now();
  void refreshBridgeStatus();
  if (!bridgePollInterval) {
    bridgePollInterval = setInterval(() => {
      if (document.hidden || document.body?.classList?.contains('af-quiet')) return;
      lastBridgeRefreshAt = Date.now();
      void refreshBridgeStatus();
    }, 10000);
    if (bridgePollInterval && typeof bridgePollInterval.unref === 'function') {
      bridgePollInterval.unref();
    }
  }
}
bootstrapTerminalState();

// Coalesced to at most one fit/refresh pass per animation frame: resize storms
// (window resize, split drags, observer bursts) collapse into a single pass.
let fitScheduledThisFrame = false;

function fitCurrentTerminal() {
  if (fitScheduledThisFrame) return;
  fitScheduledThisFrame = true;
  requestAnimationFrame(() => {
    fitScheduledThisFrame = false;
  });
  if (activeId && !isSessionSleeping(activeId)) {
    const item = terminalPool.get(activeId);
    if (item && item.paneEl.classList.contains('active')) {
      item.isProgrammaticScroll = true;
      try {
        let didResize = false;
        const propose = item.fit.proposeDimensions();
        if (propose && propose.cols >= MIN_TERMINAL_COLS && propose.rows >= MIN_TERMINAL_ROWS && (container?.clientWidth || 0) > 50) {
          if (item.term.cols !== propose.cols || item.term.rows !== propose.rows) {
            item.term.resize(propose.cols, propose.rows);
            api?.resizeTerminalTo(activeId, propose.cols, propose.rows);
            didResize = true;
          }
        }
        // Full-line refresh is only needed when the grid actually resized.
        if (didResize) {
          item.term.refresh(0, item.term.rows - 1);
        }
        if (!item.isUserScrolledUp && viewportAtBottom(item.term)) {
          item.term.scrollToBottom();
        }
      } catch {} finally {
        setTimeout(() => {
          if (item) item.isProgrammaticScroll = false;
        }, 80);
      }
    }
  }
  fitSplitPanes();
}
if (window.ResizeObserver) {
  globalResizeObserver = new ResizeObserver(() => {
    clearTimeout(resizeDebounceTimer);
    resizeDebounceTimer = setTimeout(() => {
      fitCurrentTerminal();
    }, 20);
  });
  if (container) globalResizeObserver.observe(container);
  if (mainPane) globalResizeObserver.observe(mainPane);
}

window.addEventListener('beforeunload', () => {
  if (bridgePollInterval) {
    clearInterval(bridgePollInterval);
    bridgePollInterval = null;
  }
  if (typeof bridgeStatusUnsubscribe === 'function') {
    try { bridgeStatusUnsubscribe(); } catch {}
    bridgeStatusUnsubscribe = null;
  }
  if (typeof runCardsUnsubscribe === 'function') {
    try { runCardsUnsubscribe(); } catch {}
    runCardsUnsubscribe = null;
  }
  closeCapsuleBriefDialog();
  closeLeaderBoard();
  if (globalResizeObserver) {
    try { globalResizeObserver.disconnect(); } catch {}
  }
});
window.addEventListener('unload', () => {
  if (bridgePollInterval) {
    clearInterval(bridgePollInterval);
    bridgePollInterval = null;
  }
  if (typeof bridgeStatusUnsubscribe === 'function') {
    try { bridgeStatusUnsubscribe(); } catch {}
    bridgeStatusUnsubscribe = null;
  }
  if (typeof runCardsUnsubscribe === 'function') {
    try { runCardsUnsubscribe(); } catch {}
    runCardsUnsubscribe = null;
  }
  closeCapsuleBriefDialog();
  closeLeaderBoard();
});

window.addEventListener('resize', () => {
  fitCurrentTerminal();
  requestAnimationFrame(() => fitCurrentTerminal());
});
document.fonts?.ready?.then?.(() => {
  requestAnimationFrame(() => {
    fitCurrentTerminal();
    setTimeout(() => fitCurrentTerminal(), 120);
  });
});

window.addEventListener('scroll', () => {
  if (window.scrollX !== 0 || window.scrollY !== 0) {
    window.scrollTo(0, 0);
  }
}, { passive: true });

const btnPopoutWindow = document.getElementById('btnPopoutWindow');
const btnNewTerminalWindow = document.getElementById('btnNewTerminalWindow');
const btnFullscreenHeader = document.getElementById('btnFullscreenHeader');


document.getElementById('btnOpenFolder')?.addEventListener('click', async () => {
  await api?.pickWorkspaceFolder?.(activeId);
});
document.getElementById('btnLeaderBoard')?.addEventListener('click', openLeaderBoard);
// The owner's own force restart. Main confirms in a native dialog; the button stays disabled while
// Main answers so a double click cannot queue two restarts.
document.getElementById('btnRestartApp')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnRestartApp');
  if (typeof api?.restartAntiFan !== 'function' || btn?.getAttribute('disabled') !== null) return;
  btn?.setAttribute('disabled', 'disabled');
  try {
    const reply = await api.restartAntiFan();
    if (!reply || reply.ok !== true) btn?.removeAttribute('disabled');
  } catch {
    btn?.removeAttribute('disabled');
  }
});
const openNewWin = () => {
  api?.openNewTerminalWindow?.(activeId);
};

btnNewTerminalWindow?.addEventListener('click', openNewWin);

btnPopoutWindow?.addEventListener('click', () => api?.popoutTerminal?.());

const toggleFs = () => api?.toggleFullScreen?.();
btnFullscreenHeader?.addEventListener('click', toggleFs);

window.addEventListener('keydown', (e) => {
  if (e.key === 'F11') {
    e.preventDefault();
    toggleFs();
  }
  const isCtrlOrCmd = e.ctrlKey || e.metaKey;
  if (isCtrlOrCmd && e.shiftKey && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    openNewWin();
  }
  // Alt+Up / Ctrl+Alt+Up: Focus Main Pane
  if ((e.altKey && (e.key === 'ArrowUp' || e.key === 'Up')) ||
      ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'ArrowUp' || e.key === 'Up'))) {
    e.preventDefault();
    focusMainPane();
  }
  // Alt+Down / Ctrl+Alt+Down: Focus Split Pane
  if ((e.altKey && (e.key === 'ArrowDown' || e.key === 'Down')) ||
      ((e.ctrlKey || e.metaKey) && e.altKey && (e.key === 'ArrowDown' || e.key === 'Down'))) {
    if (isSplitMounted()) {
      e.preventDefault();
      focusSplitPane();
    }
  }
}, true);

window.addEventListener('focus', () => {
  fitCurrentTerminal();
});

<<<<<<< HEAD
// ---------------------------------------------------------------------------
// "For Me" Owner Approval Modal & Unlock Banner
// ---------------------------------------------------------------------------
const forMeUnlockBannerEl = document.getElementById('forMeUnlockBanner');
const forMeUnlockBannerTextEl = document.getElementById('forMeUnlockBannerText');
const forMeBannerLockNowBtn = document.getElementById('forMeBannerLockNow');
const forMeApprovalOverlayEl = document.getElementById('forMeApprovalOverlay');
const forMeApprovalPendingBadgeEl = document.getElementById('forMeApprovalPendingCount');
const forMeApprovalAgentEl = document.getElementById('forMeApprovalAgent');
const forMeApprovalActionEl = document.getElementById('forMeApprovalAction');
const forMeApprovalTabEl = document.getElementById('forMeApprovalTab');
const forMeApprovalUrlRowEl = document.getElementById('forMeApprovalUrlRow');
const forMeApprovalUrlEl = document.getElementById('forMeApprovalUrl');
const forMeApprovalDenyBtn = document.getElementById('forMeApprovalDeny');
const forMeApprovalApproveBtn = document.getElementById('forMeApprovalApprove');
const forMeTtlBtns = Array.from(document.querySelectorAll('.for-me-ttl-btn'));

let forMeUiState = { pendingRequests: [], activeGrants: [] };
let forMeSelectedTtl = 20;
let forMeCountdownTimer = null;

function formatForMeCountdown(remainingMs) {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function formatForMeActionLabel(req) {
  const cap = typeof req?.capability === 'string' ? req.capability.trim() : '';
  const summary = typeof req?.actionSummary === 'string' ? req.actionSummary.trim() : '';
  if (summary && cap && summary !== cap) {
    return `${summary} (${cap})`;
  }
  return summary || cap;
}

function updateForMeTtlButtons() {
  for (const btn of forMeTtlBtns) {
    const val = Number(btn.getAttribute('data-for-me-ttl'));
    const selected = val === forMeSelectedTtl;
    btn.classList.toggle('is-selected', selected);
    btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
  }
}

function isViewingForMeProject() {
  return isPersonalOwnerProject(webSelectedProjectId) || isPersonalOwnerProject(shellScope.projectId);
}

function renderForMeLockUi() {
  const bannerWasVisible = Boolean(forMeUnlockBannerEl && !forMeUnlockBannerEl.hidden);
  if (!isViewingForMeProject()) {
    if (forMeUnlockBannerTextEl) forMeUnlockBannerTextEl.textContent = '';
    if (forMeUnlockBannerEl) forMeUnlockBannerEl.hidden = true;
    if (forMeApprovalOverlayEl) forMeApprovalOverlayEl.style.display = 'none';
    syncWebOverlay();
    if (bannerWasVisible) scheduleWebRect();
    if (forMeCountdownTimer) {
      clearInterval(forMeCountdownTimer);
      forMeCountdownTimer = null;
    }
    return;
  }

  const now = Date.now();
  const grants = Array.isArray(forMeUiState.activeGrants)
    ? forMeUiState.activeGrants.filter((g) => g && typeof g.expiresAt === 'number' && g.expiresAt > now)
    : [];
  const pending = Array.isArray(forMeUiState.pendingRequests) ? forMeUiState.pendingRequests : [];

  if (forMeUnlockBannerEl && forMeUnlockBannerTextEl) {
    if (grants.length > 0) {
      const nextExpiry = Math.max(...grants.map((g) => g.expiresAt));
      const label = grants.length === 1
        ? `🔓 Đang mở khoá “For Me” cho ${grants[0].agentLabel || 'Agent'} (${grants[0].capability || ''}) · còn ${formatForMeCountdown(nextExpiry - now)}`
        : `🔓 Đang mở ${grants.length} quyền tạm thời cho “For Me” · tối đa ${formatForMeCountdown(nextExpiry - now)}`;
      forMeUnlockBannerTextEl.textContent = label;
      forMeUnlockBannerEl.hidden = false;
    } else {
      forMeUnlockBannerTextEl.textContent = '';
      forMeUnlockBannerEl.hidden = true;
    }
    if (Boolean(forMeUnlockBannerEl.hidden) === bannerWasVisible) {
      scheduleWebRect();
    }
  }

  if (forMeApprovalOverlayEl) {
    const head = pending[0];
    if (head) {
      const agentText = head.agentPid ? `${head.agentLabel || 'Agent'} (PID ${head.agentPid})` : (head.agentLabel || 'Agent không rõ');
      if (forMeApprovalAgentEl) forMeApprovalAgentEl.textContent = agentText;
      if (forMeApprovalActionEl) forMeApprovalActionEl.textContent = formatForMeActionLabel(head);
      if (forMeApprovalTabEl) forMeApprovalTabEl.textContent = head.tabTitle || head.tabId || 'Dự án For Me';
      if (forMeApprovalUrlRowEl && forMeApprovalUrlEl) {
        if (head.tabUrl) {
          forMeApprovalUrlEl.textContent = head.tabUrl;
          forMeApprovalUrlRowEl.hidden = false;
        } else {
          forMeApprovalUrlEl.textContent = '';
          forMeApprovalUrlRowEl.hidden = true;
        }
      }
      if (forMeApprovalPendingBadgeEl) {
        if (pending.length > 1) {
          forMeApprovalPendingBadgeEl.textContent = `+${pending.length - 1} đang chờ`;
          forMeApprovalPendingBadgeEl.hidden = false;
        } else {
          forMeApprovalPendingBadgeEl.textContent = '';
          forMeApprovalPendingBadgeEl.hidden = true;
        }
      }
      forMeApprovalOverlayEl.style.display = 'flex';
      updateForMeTtlButtons();
    } else {
      forMeApprovalOverlayEl.style.display = 'none';
    }
    syncWebOverlay();
  }

  if (grants.length > 0 && !forMeCountdownTimer) {
    forMeCountdownTimer = setInterval(() => {
      renderForMeLockUi();
    }, 1000);
  } else if (grants.length === 0 && forMeCountdownTimer) {
    clearInterval(forMeCountdownTimer);
    forMeCountdownTimer = null;
  }
}

for (const btn of forMeTtlBtns) {
  btn.addEventListener('click', () => {
    const val = Number(btn.getAttribute('data-for-me-ttl'));
    if (val === 15 || val === 20 || val === 30) {
      forMeSelectedTtl = val;
      updateForMeTtlButtons();
    }
  });
}

forMeApprovalApproveBtn?.addEventListener('click', async () => {
  const head = Array.isArray(forMeUiState.pendingRequests) ? forMeUiState.pendingRequests[0] : null;
  if (!head || !api?.personalOwnerLock?.approve) return;
  try {
    await api.personalOwnerLock.approve(head.id, forMeSelectedTtl);
  } catch {}
});

forMeApprovalDenyBtn?.addEventListener('click', async () => {
  const head = Array.isArray(forMeUiState.pendingRequests) ? forMeUiState.pendingRequests[0] : null;
  if (!head || !api?.personalOwnerLock?.deny) return;
  try {
    await api.personalOwnerLock.deny(head.id);
  } catch {}
});

forMeBannerLockNowBtn?.addEventListener('click', async () => {
  if (!api?.personalOwnerLock?.lockNow) return;
  try {
    await api.personalOwnerLock.lockNow();
  } catch {}
});

api?.personalOwnerLock?.onStateChanged?.((nextState) => {
  if (nextState && typeof nextState === 'object') {
    forMeUiState = nextState;
    renderForMeLockUi();
  }
});

async function bootstrapWebHubState() {
  try {
    const s = await api?.getInitialState?.();
    applyShellScope(s);
    applyBuildInfo(s?.buildInfo);
    applyCollapsedCategories(s?.terminalTabPrefs?.collapsedCategories);
    applyProjectOrder(s?.terminalTabPrefs?.projectOrder);
    applySidebarWidth(s?.terminalTabPrefs?.sidebarWidth);
    wireWebDock();
  } catch {}
  try {
    const lockState = await api?.personalOwnerLock?.getState?.();
    if (lockState && typeof lockState === 'object') {
      forMeUiState = lockState;
      renderForMeLockUi();
    }
  } catch {}
  await ensureProjectAppearance();
  renderTabs();
||||||| 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
async function bootstrapWebHubState() {
  try {
    const s = await api?.getInitialState?.();
    applyShellScope(s);
    applyBuildInfo(s?.buildInfo);
    applyCollapsedCategories(s?.terminalTabPrefs?.collapsedCategories);
    applyProjectOrder(s?.terminalTabPrefs?.projectOrder);
    applySidebarWidth(s?.terminalTabPrefs?.sidebarWidth);
    wireWebDock();
  } catch {}
  await ensureProjectAppearance();
  renderTabs();
=======
if (activeId) {
  focusMainPane();
>>>>>>> parent of 1530bdff (refactor(renderer): strip UI to Web-Hub-only and nest worker workspaces)
}

// Smooth 60fps Right Sidebar Resizing with Pointer Capture
const resizeHandle = document.getElementById('resizeHandle');
if (resizeHandle) {
  let isResizing = false;
  let rafId = null;
  let pendingWidth = 0;

  resizeHandle.addEventListener('pointerdown', (e) => {
    isResizing = true;
    resizeHandle.setPointerCapture(e.pointerId);
    document.body.style.cursor = 'col-resize';
  });

  resizeHandle.addEventListener('pointermove', (e) => {
    if (!isResizing) return;
    pendingWidth = Math.max(280, Math.min(1000, window.innerWidth - e.clientX));
    if (!rafId) {
      rafId = requestAnimationFrame(() => {
        api?.setPanelWidth(pendingWidth);
        rafId = null;
      });
    }
  });

  const stopResize = (e) => {
    if (isResizing) {
      isResizing = false;
      try {
        resizeHandle.releasePointerCapture(e.pointerId);
      } catch {}
      document.body.style.cursor = '';
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (pendingWidth) {
        api?.setPanelWidth(pendingWidth);
      }
    }
  };

  resizeHandle.addEventListener('pointerup', stopResize);
  resizeHandle.addEventListener('pointercancel', stopResize);
}

// Smooth Terminal Vertical Split Divider Resizing
let splitting = false;
let splitRafId = null;
let pendingRatio = DEFAULT_MAIN_SPLIT_RATIO;

window.addEventListener('pointerdown', (e) => {
  if (e.target instanceof HTMLElement && e.target.id === 'terminal-divider') {
    splitting = true;
    pendingRatio = sessionSplitRatios.get(activeId) ?? DEFAULT_MAIN_SPLIT_RATIO;
    const divider = e.target;
    divider.classList.add('dragging');
    try {
      divider.setPointerCapture(e.pointerId);
    } catch {}
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    mainPane.style.pointerEvents = 'none';
    if (splitRowEl) splitRowEl.style.pointerEvents = 'none';
  }
});

window.addEventListener('pointermove', (e) => {
  if (!splitting || !isSplitMounted()) return;
  const geo = getSplitGeometry();
  if (geo.usable <= 0) return;

  const rect = container.getBoundingClientRect();
  // Compute pointer Y relative to content box, targeting divider centerline
  const relativeY = (e.clientY - rect.top) - geo.contentTopOffset - geo.dividerMarginTop - (geo.dividerHeight / 2);
  const clampedMain = Math.max(geo.paneMin, Math.min(geo.usable - geo.paneMin, Math.round(relativeY)));
  pendingRatio = clampedMain / geo.usable;
  sessionSplitRatios.set(activeId, pendingRatio);

  if (!splitRafId) {
    splitRafId = requestAnimationFrame(() => {
      applySplitRatio(pendingRatio, false);
      splitRafId = null;
    });
  }
});

const stopSplitting = (e) => {
  if (splitting) {
    splitting = false;
    const divider = document.getElementById('terminal-divider');
    divider?.classList.remove('dragging');
    try {
      if (divider && e.pointerId !== undefined) {
        divider.releasePointerCapture(e.pointerId);
      }
    } catch {}
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    mainPane.style.pointerEvents = '';
    if (splitRowEl) splitRowEl.style.pointerEvents = '';
    if (splitRafId) {
      cancelAnimationFrame(splitRafId);
      splitRafId = null;
    }
    applySplitRatio(pendingRatio, true);
  }
};

window.addEventListener('pointerup', stopSplitting);
window.addEventListener('pointercancel', stopSplitting);

// Horizontal resize between adjacent split panes (the dividers bind pointerdown themselves).
window.addEventListener('pointermove', moveSplitPaneDrag);
window.addEventListener('pointerup', endSplitPaneDrag);
window.addEventListener('pointercancel', endSplitPaneDrag);

// ---------------------------------------------------------------------------
// AUTOMATIONS TAB (Terminal Manager)
// ---------------------------------------------------------------------------
const AUTOMATION_STATUS_LABELS = Object.freeze({
  ok: 'Thành công',
  failed: 'Lỗi',
  timeout: 'Hết giờ',
  skipped_precheck: 'Bỏ qua precheck',
  missed: 'Bỏ lỡ',
});

const AUTOMATION_TRIGGER_LABELS = Object.freeze({
  manual: 'Thủ công',
  scheduled: 'Định kỳ',
});

let automationsTabOpen = false;
let automationsItems = [];
let automationsRefreshTimer = null;
let automationsPendingDeleteId = '';
let automationsRunningLocalIds = new Set();
let automationHistoryTargetId = '';
let automationFormEditId = '';

function formatAutomationDateTime(iso) {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(dt.getDate())}/${pad(dt.getMonth() + 1)} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function formatAutomationFullTime(iso) {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(dt.getDate())}/${pad(dt.getMonth() + 1)}/${dt.getFullYear()} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

function formatAutomationDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}p ${secs}s`;
}

function setAutomationsNotice(message, isError = false) {
  const el = document.getElementById('automationsNotice');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    el.classList.remove('is-error');
    return;
  }
  el.textContent = message;
  el.classList.toggle('is-error', Boolean(isError));
  el.hidden = false;
}

function createAutomationBadge(status, isRunning) {
  const badge = document.createElement('span');
  if (isRunning) {
    badge.className = 'automations-badge status-running';
    badge.textContent = 'Đang chạy…';
    return badge;
  }
  if (!status) {
    badge.className = 'automations-badge';
    badge.textContent = 'Chưa chạy';
    return badge;
  }
  badge.className = `automations-badge status-${status}`;
  badge.textContent = AUTOMATION_STATUS_LABELS[status] || status;
  return badge;
}

function renderAutomationsTable() {
  const tbody = document.getElementById('automationsTableBody');
  const emptyEl = document.getElementById('automationsEmpty');
  const summaryEl = document.getElementById('automationsSummary');
  if (!tbody) return;

  const total = automationsItems.length;
  const enabledCount = automationsItems.filter((item) => item.enabled).length;
  if (summaryEl) {
    summaryEl.textContent = `${total} tác vụ • ${enabledCount} đang bật`;
  }

  tbody.textContent = '';
  if (emptyEl) emptyEl.hidden = total > 0;

  for (const item of automationsItems) {
    const isRunning = Boolean(item.running) || automationsRunningLocalIds.has(item.id);
    const tr = document.createElement('tr');
    tr.className = 'automations-row';
    tr.setAttribute('data-automation-id', item.id);

    // 1. Tên
    const tdName = document.createElement('td');
    tdName.className = 'automations-name-cell';
    tdName.setAttribute('data-label', 'Tên');
    const nameMain = document.createElement('div');
    nameMain.className = 'automations-name-main';
    nameMain.textContent = item.name;
    const nameSub = document.createElement('div');
    nameSub.className = 'automations-name-sub';
    nameSub.textContent = item.command;
    nameSub.title = item.cwd ? `${item.command}\ncwd: ${item.cwd}` : item.command;
    tdName.append(nameMain, nameSub);

    // 2. Lịch
    const tdSchedule = document.createElement('td');
    tdSchedule.setAttribute('data-label', 'Lịch');
    const schedCode = document.createElement('code');
    schedCode.className = 'automations-schedule-code';
    schedCode.textContent = item.schedule;
    tdSchedule.appendChild(schedCode);

    // 3. Lần chạy tới
    const tdNext = document.createElement('td');
    tdNext.className = `automations-time-cell${item.enabled ? '' : ' is-muted'}`;
    tdNext.setAttribute('data-label', 'Lần chạy tới');
    tdNext.textContent = item.enabled ? formatAutomationDateTime(item.nextRunAt) : 'Đang tắt';

    // 4. Trạng thái lần cuối
    const tdStatus = document.createElement('td');
    tdStatus.setAttribute('data-label', 'Trạng thái lần cuối');
    tdStatus.appendChild(createAutomationBadge(item.lastRun?.status || '', isRunning));

    // 5. Thời lượng
    const tdDuration = document.createElement('td');
    tdDuration.className = `automations-time-cell${item.lastRun ? '' : ' is-muted'}`;
    tdDuration.setAttribute('data-label', 'Thời lượng');
    tdDuration.textContent = item.lastRun ? formatAutomationDuration(item.lastRun.durationMs) : '—';

    // 6. Công tắc Bật/Tắt
    const tdToggle = document.createElement('td');
    tdToggle.setAttribute('data-label', 'Bật/Tắt');
    const toggleLabel = document.createElement('label');
    toggleLabel.className = 'automations-switch';
    toggleLabel.title = item.enabled ? 'Đang bật — bấm để tắt' : 'Đang tắt — bấm để bật';
    const toggleInput = document.createElement('input');
    toggleInput.type = 'checkbox';
    toggleInput.setAttribute('role', 'switch');
    toggleInput.setAttribute('aria-label', `Bật hoặc tắt tác vụ ${item.name}`);
    toggleInput.checked = Boolean(item.enabled);
    toggleInput.addEventListener('change', () => {
      void handleAutomationToggle(item.id, toggleInput.checked, toggleInput);
    });
    const toggleTrack = document.createElement('span');
    toggleTrack.className = 'automations-switch-track';
    toggleLabel.append(toggleInput, toggleTrack);
    tdToggle.appendChild(toggleLabel);

    // 7. Thao tác
    const tdActions = document.createElement('td');
    tdActions.className = 'automations-actions-cell';
    tdActions.setAttribute('data-label', 'Thao tác');
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'automations-row-actions';

    const btnRun = document.createElement('button');
    btnRun.type = 'button';
    btnRun.className = 'automations-btn is-sm is-primary';
    btnRun.textContent = isRunning ? 'Đang chạy…' : 'Chạy ngay';
    btnRun.disabled = isRunning;
    btnRun.addEventListener('click', () => {
      void handleAutomationRunNow(item);
    });

    const btnHistory = document.createElement('button');
    btnHistory.type = 'button';
    btnHistory.className = 'automations-btn is-sm';
    btnHistory.textContent = 'Lịch sử';
    btnHistory.addEventListener('click', () => {
      void openAutomationHistoryDrawer(item);
    });

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'automations-btn is-sm';
    btnEdit.textContent = 'Sửa';
    btnEdit.addEventListener('click', () => {
      openAutomationFormModal(item);
    });

    actionsWrap.append(btnRun, btnHistory, btnEdit);

    if (automationsPendingDeleteId === item.id) {
      const btnConfirmDel = document.createElement('button');
      btnConfirmDel.type = 'button';
      btnConfirmDel.className = 'automations-btn is-sm is-danger';
      btnConfirmDel.textContent = 'Xác nhận xoá';
      btnConfirmDel.addEventListener('click', () => {
        void handleAutomationRemove(item.id);
      });
      const btnCancelDel = document.createElement('button');
      btnCancelDel.type = 'button';
      btnCancelDel.className = 'automations-btn is-sm';
      btnCancelDel.textContent = 'Huỷ';
      btnCancelDel.addEventListener('click', () => {
        automationsPendingDeleteId = '';
        renderAutomationsTable();
      });
      actionsWrap.append(btnConfirmDel, btnCancelDel);
    } else {
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'automations-btn is-sm is-danger';
      btnDel.textContent = 'Xoá';
      btnDel.addEventListener('click', () => {
        automationsPendingDeleteId = item.id;
        renderAutomationsTable();
      });
      actionsWrap.appendChild(btnDel);
    }

    tdActions.appendChild(actionsWrap);
    tr.append(tdName, tdSchedule, tdNext, tdStatus, tdDuration, tdToggle, tdActions);
    tbody.appendChild(tr);
  }
}

async function refreshAutomationsList(silent = false) {
  if (typeof api?.automationList !== 'function') return;
  try {
    const res = await api.automationList();
    if (!res || !res.ok) {
      if (!silent) setAutomationsNotice(res?.error || 'Không thể tải danh sách tác vụ.', true);
      return;
    }
    automationsItems = Array.isArray(res.automations) ? res.automations : [];
    renderAutomationsTable();
  } catch (err) {
    if (!silent) setAutomationsNotice(`Lỗi tải danh sách: ${err?.message || String(err)}`, true);
  }
}

async function handleAutomationToggle(id, enabled, inputEl) {
  if (typeof api?.automationSetEnabled !== 'function') return;
  inputEl.disabled = true;
  try {
    const res = await api.automationSetEnabled(id, enabled);
    if (!res || !res.ok) {
      inputEl.checked = !enabled;
      setAutomationsNotice(res?.error || 'Không thể đổi trạng thái tác vụ.', true);
    } else {
      setAutomationsNotice(`Đã ${enabled ? 'bật' : 'tắt'} tác vụ "${res.automation?.name || id}".`);
      await refreshAutomationsList(true);
    }
  } catch (err) {
    inputEl.checked = !enabled;
    setAutomationsNotice(`Lỗi cập nhật trạng thái: ${err?.message || String(err)}`, true);
  } finally {
    inputEl.disabled = false;
  }
}

async function handleAutomationRunNow(item) {
  if (typeof api?.automationRunNow !== 'function') return;
  automationsRunningLocalIds.add(item.id);
  renderAutomationsTable();
  setAutomationsNotice(`Đang chạy "${item.name}"…`);
  try {
    const res = await api.automationRunNow(item.id);
    if (!res || !res.ok) {
      setAutomationsNotice(res?.error || `Không thể chạy tác vụ "${item.name}".`, true);
    } else {
      const statusLabel = AUTOMATION_STATUS_LABELS[res.run?.status] || res.run?.status || '';
      const dur = formatAutomationDuration(res.run?.durationMs);
      const isErr = res.run?.status === 'failed' || res.run?.status === 'timeout';
      setAutomationsNotice(`Đã chạy xong "${item.name}": ${statusLabel} (${dur}).`, isErr);
    }
  } catch (err) {
    setAutomationsNotice(`Lỗi khi chạy "${item.name}": ${err?.message || String(err)}`, true);
  } finally {
    automationsRunningLocalIds.delete(item.id);
    await refreshAutomationsList(true);
    if (automationHistoryTargetId === item.id) {
      await refreshAutomationHistory();
    }
  }
}

async function handleAutomationRemove(id) {
  if (typeof api?.automationRemove !== 'function') return;
  try {
    const res = await api.automationRemove(id);
    automationsPendingDeleteId = '';
    if (!res || !res.ok) {
      setAutomationsNotice(res?.error || 'Không thể xoá tác vụ.', true);
    } else {
      setAutomationsNotice(`Đã xoá tác vụ "${id}".`);
      if (automationHistoryTargetId === id) closeAutomationHistoryDrawer();
      await refreshAutomationsList(true);
    }
  } catch (err) {
    setAutomationsNotice(`Lỗi xoá tác vụ: ${err?.message || String(err)}`, true);
  }
}

async function refreshAutomationHistory() {
  if (!automationHistoryTargetId || typeof api?.automationRuns !== 'function') return;
  const body = document.getElementById('automationHistoryBody');
  const statusSelect = document.getElementById('automationHistoryStatusFilter');
  if (!body) return;

  const statusVal = statusSelect ? statusSelect.value : '';
  const query = { automationId: automationHistoryTargetId, limit: 50 };
  if (statusVal) query.status = statusVal;

  try {
    const res = await api.automationRuns(query);
    if (!res || !res.ok) {
      body.textContent = res?.error || 'Không thể tải lịch sử chạy.';
      return;
    }
    const runs = Array.isArray(res.runs) ? res.runs : [];
    body.textContent = '';
    if (runs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'automations-empty';
      empty.textContent = 'Chưa có lượt chạy nào phù hợp.';
      body.appendChild(empty);
      return;
    }

    for (const run of runs) {
      const card = document.createElement('div');
      card.className = 'automations-run-card';

      const head = document.createElement('div');
      head.className = 'automations-run-head';
      head.appendChild(createAutomationBadge(run.status, false));
      const timeEl = document.createElement('span');
      timeEl.className = 'automations-time-cell';
      timeEl.textContent = formatAutomationFullTime(run.startedAt);
      head.appendChild(timeEl);

      const meta = document.createElement('div');
      meta.className = 'automations-run-meta';
      const triggerText = AUTOMATION_TRIGGER_LABELS[run.trigger] || run.trigger || '';
      const exitText = run.exitCode !== null && run.exitCode !== undefined ? `Mã thoát: ${run.exitCode}` : 'Mã thoát: —';
      const durText = `Thời lượng: ${formatAutomationDuration(run.durationMs)}`;
      meta.textContent = `${triggerText} • ${durText} • ${exitText}`;

      card.append(head, meta);

      if (run.error) {
        const errBox = document.createElement('div');
        errBox.className = 'automations-run-error';
        errBox.textContent = run.error;
        card.appendChild(errBox);
      }

      if (run.stdoutTail) {
        const block = document.createElement('div');
        block.className = 'automations-log-block';
        const lbl = document.createElement('span');
        lbl.className = 'automations-log-label';
        lbl.textContent = run.stdoutTruncated ? 'Đuôi stdout (đã cắt gọn)' : 'Đuôi stdout';
        const pre = document.createElement('pre');
        pre.className = 'automations-log-tail';
        pre.textContent = run.stdoutTail;
        block.append(lbl, pre);
        card.appendChild(block);
      }

      if (run.stderrTail) {
        const block = document.createElement('div');
        block.className = 'automations-log-block';
        const lbl = document.createElement('span');
        lbl.className = 'automations-log-label';
        lbl.textContent = run.stderrTruncated ? 'Đuôi stderr (đã cắt gọn)' : 'Đuôi stderr';
        const pre = document.createElement('pre');
        pre.className = 'automations-log-tail is-stderr';
        pre.textContent = run.stderrTail;
        block.append(lbl, pre);
        card.appendChild(block);
      }

      if (!run.stdoutTail && !run.stderrTail && !run.error) {
        const noOut = document.createElement('div');
        noOut.className = 'automations-hint';
        noOut.textContent = 'Không có dữ liệu stdout/stderr.';
        card.appendChild(noOut);
      }

      body.appendChild(card);
    }
  } catch (err) {
    body.textContent = `Lỗi tải lịch sử: ${err?.message || String(err)}`;
  }
}

async function openAutomationHistoryDrawer(item) {
  const drawer = document.getElementById('automationHistoryDrawer');
  const titleEl = document.getElementById('automationHistoryTitle');
  const metaEl = document.getElementById('automationHistoryMeta');
  const statusSelect = document.getElementById('automationHistoryStatusFilter');
  if (!drawer) return;

  automationHistoryTargetId = item.id;
  if (titleEl) titleEl.textContent = `Lịch sử chạy — ${item.name}`;
  if (metaEl) metaEl.textContent = `${item.id} • ${item.schedule}`;
  if (statusSelect) statusSelect.value = '';
  drawer.hidden = false;
  await refreshAutomationHistory();
}

function closeAutomationHistoryDrawer() {
  const drawer = document.getElementById('automationHistoryDrawer');
  automationHistoryTargetId = '';
  if (drawer) drawer.hidden = true;
}

function openAutomationFormModal(existingItem = null) {
  const overlay = document.getElementById('automationFormOverlay');
  const titleEl = document.getElementById('automationFormTitle');
  const errorEl = document.getElementById('automationFormError');
  const fName = document.getElementById('automationFieldName');
  const fSchedule = document.getElementById('automationFieldSchedule');
  const fCommand = document.getElementById('automationFieldCommand');
  const fCwd = document.getElementById('automationFieldCwd');
  const fPrecheck = document.getElementById('automationFieldPrecheck');
  const fTimeout = document.getElementById('automationFieldTimeout');
  const fEnabled = document.getElementById('automationFieldEnabled');
  if (!overlay) return;

  automationFormEditId = existingItem ? existingItem.id : '';
  if (titleEl) titleEl.textContent = existingItem ? `Chỉnh sửa tác vụ — ${existingItem.name}` : 'Thêm tác vụ tự động';
  if (errorEl) errorEl.textContent = '';

  if (fName) fName.value = existingItem ? existingItem.name : '';
  if (fSchedule) fSchedule.value = existingItem ? existingItem.schedule : '';
  if (fCommand) fCommand.value = existingItem ? existingItem.command : '';
  if (fCwd) fCwd.value = existingItem?.cwd || '';
  if (fPrecheck) fPrecheck.value = existingItem?.precheck || '';
  if (fTimeout) fTimeout.value = String(existingItem?.timeout || 300);
  if (fEnabled) fEnabled.checked = existingItem ? Boolean(existingItem.enabled) : false;

  overlay.style.display = 'flex';
  fName?.focus();
}

function closeAutomationFormModal() {
  const overlay = document.getElementById('automationFormOverlay');
  automationFormEditId = '';
  if (overlay) overlay.style.display = 'none';
}

async function submitAutomationForm(event) {
  event.preventDefault();
  const errorEl = document.getElementById('automationFormError');
  const saveBtn = document.getElementById('btnAutomationFormSave');
  const name = (document.getElementById('automationFieldName')?.value || '').trim();
  const schedule = (document.getElementById('automationFieldSchedule')?.value || '').trim();
  const command = (document.getElementById('automationFieldCommand')?.value || '').trim();
  const cwd = (document.getElementById('automationFieldCwd')?.value || '').trim();
  const precheck = (document.getElementById('automationFieldPrecheck')?.value || '').trim();
  const timeoutRaw = Number(document.getElementById('automationFieldTimeout')?.value || '300');
  const enabled = Boolean(document.getElementById('automationFieldEnabled')?.checked);

  if (!name || !schedule || !command) {
    if (errorEl) errorEl.textContent = 'Vui lòng điền đầy đủ Tên tác vụ, Lịch chạy và Lệnh thực thi.';
    return;
  }
  if (!Number.isFinite(timeoutRaw) || timeoutRaw < 1 || timeoutRaw > 86400) {
    if (errorEl) errorEl.textContent = 'Giới hạn thời gian phải nằm trong khoảng 1 đến 86400 giây.';
    return;
  }

  if (errorEl) errorEl.textContent = '';
  if (saveBtn) saveBtn.disabled = true;
  try {
    let res;
    if (automationFormEditId) {
      res = await api?.automationUpdate?.(automationFormEditId, {
        name,
        schedule,
        command,
        cwd: cwd || null,
        precheck: precheck || null,
        timeout: Math.floor(timeoutRaw),
        enabled,
      });
    } else {
      res = await api?.automationCreate?.({
        name,
        schedule,
        command,
        ...(cwd ? { cwd } : {}),
        ...(precheck ? { precheck } : {}),
        timeout: Math.floor(timeoutRaw),
        enabled,
      });
    }

    if (!res || !res.ok) {
      if (errorEl) errorEl.textContent = res?.error || 'Không thể lưu tác vụ.';
      return;
    }

    const wasEdit = Boolean(automationFormEditId);
    closeAutomationFormModal();
    setAutomationsNotice(wasEdit ? `Đã cập nhật tác vụ "${name}".` : `Đã tạo tác vụ "${name}".`);
    await refreshAutomationsList(true);
  } catch (err) {
    if (errorEl) errorEl.textContent = `Lỗi lưu tác vụ: ${err?.message || String(err)}`;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

function openAutomationsTab() {
  const panel = document.getElementById('automationsPanel');
  const btn = document.getElementById('btnAutomationsTab');
  if (!panel) return;
  clearWebSelection();
  automationsTabOpen = true;
  panel.hidden = false;
  document.body.classList.add('is-automations-shown');
  if (btn) {
    btn.classList.add('is-active');
    btn.setAttribute('aria-selected', 'true');
  }
  if (document.activeElement && container.contains(document.activeElement)) {
    document.activeElement.blur();
  }
  void refreshAutomationsList();
  if (!automationsRefreshTimer) {
    automationsRefreshTimer = setInterval(() => {
      if (automationsTabOpen && !document.hidden) void refreshAutomationsList(true);
    }, 30_000);
  }
}

function closeAutomationsTab(skipFocus = false) {
  if (!automationsTabOpen) return;
  const panel = document.getElementById('automationsPanel');
  const btn = document.getElementById('btnAutomationsTab');
  automationsTabOpen = false;
  closeAutomationFormModal();
  closeAutomationHistoryDrawer();
  if (panel) panel.hidden = true;
  document.body.classList.remove('is-automations-shown');
  if (btn) {
    btn.classList.remove('is-active');
    btn.setAttribute('aria-selected', 'false');
  }
  if (automationsRefreshTimer) {
    clearInterval(automationsRefreshTimer);
    automationsRefreshTimer = null;
  }
  if (!skipFocus) {
    fitCurrentTerminal();
    focusMainPane();
  }
}

document.getElementById('btnAutomationsTab')?.addEventListener('click', () => {
  if (automationsTabOpen) closeAutomationsTab();
  else openAutomationsTab();
});
document.getElementById('btnAutomationBack')?.addEventListener('click', () => closeAutomationsTab());

// --- Native chat pane (ACP) ---
// The composer echoes locally, so this pane is the lane to type in while the PTY terminals are
// saturated. Scope comes from the shell: a chat belongs to the workspace it was opened in.
if (window.AntifanChatPane) {
  window.AntifanChatPane.mount({
    getScope: () => ({
      chatId: shellScope.projectId || shellScope.workspacePath || 'default',
      cwd: shellScope.workspacePath || '',
    }),
    beforeOpen: () => {
      if (automationsTabOpen) closeAutomationsTab(true);
    },
    afterClose: () => {
      fitCurrentTerminal();
      focusMainPane();
    },
  });
}
document.getElementById('btnAutomationRefresh')?.addEventListener('click', () => void refreshAutomationsList());
document.getElementById('btnAutomationAdd')?.addEventListener('click', () => openAutomationFormModal(null));
document.getElementById('btnAutomationHistoryClose')?.addEventListener('click', closeAutomationHistoryDrawer);
document.getElementById('btnAutomationHistoryRefresh')?.addEventListener('click', () => void refreshAutomationHistory());
document.getElementById('automationHistoryStatusFilter')?.addEventListener('change', () => void refreshAutomationHistory());
document.getElementById('btnAutomationFormClose')?.addEventListener('click', closeAutomationFormModal);
document.getElementById('btnAutomationFormCancel')?.addEventListener('click', closeAutomationFormModal);
document.getElementById('automationForm')?.addEventListener('submit', (e) => void submitAutomationForm(e));
document.getElementById('automationFormOverlay')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeAutomationFormModal();
});
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !automationsTabOpen) return;
  const overlay = document.getElementById('automationFormOverlay');
  if (overlay && overlay.style.display !== 'none') {
    e.preventDefault();
    closeAutomationFormModal();
    return;
  }
  const drawer = document.getElementById('automationHistoryDrawer');
  if (drawer && !drawer.hidden) {
    e.preventDefault();
    closeAutomationHistoryDrawer();
  }
});

// --- Desktop Notification toggle & click-to-focus routing ---
(() => {
  const toggleBtn = document.getElementById('btnNotificationsToggle');
  let notifEnabled = true;

  function renderNotifToggle(enabled) {
    notifEnabled = enabled !== false;
    if (!toggleBtn) return;
    toggleBtn.setAttribute('aria-pressed', notifEnabled ? 'true' : 'false');
    toggleBtn.classList.toggle('is-active', notifEnabled);
    toggleBtn.style.opacity = notifEnabled ? '' : '0.45';
    toggleBtn.title = notifEnabled
      ? 'Thông báo Windows: Đang bật (bấm để tắt)'
      : 'Thông báo Windows: Đang tắt (bấm để bật)';
  }

  if (toggleBtn && typeof api?.getNotificationConfig === 'function') {
    void Promise.resolve(api.getNotificationConfig()).then((res) => {
      if (res && res.ok && res.config) renderNotifToggle(res.config.enabled);
    }).catch(() => {});

    toggleBtn.addEventListener('click', () => {
      if (typeof api?.setNotificationConfig !== 'function') return;
      const next = !notifEnabled;
      renderNotifToggle(next);
      void api.setNotificationConfig({ enabled: next }).then((res) => {
        if (res && res.ok && res.config) renderNotifToggle(res.config.enabled);
      }).catch(() => {});
    });
  }

  if (typeof api?.onNotificationFocusTarget === 'function') {
    api.onNotificationFocusTarget((payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.kind === 'automations') {
        openAutomationsTab();
        return;
      }
      if (payload.kind === 'terminal' && typeof payload.terminalSessionId === 'string' && payload.terminalSessionId) {
        if (automationsTabOpen) closeAutomationsTab(true);
        focusTerminalFromBoard(payload.terminalSessionId);
      }
    });
  }
})();
