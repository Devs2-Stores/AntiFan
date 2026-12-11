const api = window.antifanStandalone;
const container = document.getElementById('terminal');
const tabsEl = document.getElementById('terminalTabs');
const tabStripEl = document.getElementById('terminalTabStrip');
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
let stripSelectedGroupKey = '';
let stripGroupsByKey = new Map();
let stripShownGroupKey = '';
let webSelectedProjectId = '';
let webDockedProjectId = '';
/** projectId -> { docked, tabCount, live } as last reported by Main. */
let webStateByProject = {};
/** Selected nested worker workspace when a worker row's Web tab is active. */
let webSelectedWorkspace = null;
let webTabBtn = null;
let webStripAddBtn = null;
let webDetachBtn = null;
let tabStripHintEl = null;
let webRectFrame = 0;

// ---------------------------------------------------------------------------
// Shell scope: manager or single-project shell identity from Main.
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
let newMenuBuilt = false;

function isSharedManagerShell() {
  return shellScope.ownerKind === 'unassigned';
}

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

  if (isSharedManagerShell()) {
    void ensureProjectAppearance().then((changed) => {
      if (changed && typeof renderTabs === 'function') renderTabs();
    });
  }
  if (typeof renderForMeLockUi === 'function') renderForMeLockUi();
}

function shellScopeActionPlan(scope) {
  const described = Boolean(scope && scope.ownerKind);
  return { chipVisible: described && scope.ownerKind !== 'unassigned', openProjectVisible: described };
}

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
    shellScopeChip.style.display = 'none';
    shellScopeChip.removeAttribute('title');
    if (newMenuBuilt) {
      btnOpenProject.style.display = plan.openProjectVisible ? 'flex' : 'none';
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
  }
}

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
  } catch (err) {
    reportShellScope(err instanceof Error ? err.message : String(err), true);
  }
}

function projectOpenFailureText(reason) {
  if (reason === 'PROJECT_FOLDER_INVALID') return 'Thư mục không hợp lệ hoặc không truy cập được';
  if (reason === 'AMBIGUOUS_PROJECT_FOLDER') return 'Nhiều dự án cùng dùng thư mục này';
  if (reason === 'UNKNOWN_PROJECT') return 'Dự án này không còn tồn tại';
  if (reason === 'INVALID_PROJECT_ID') return 'Mã dự án không hợp lệ';
  return typeof reason === 'string' && reason ? reason : 'không rõ nguyên nhân';
}

function reportShellScope(message, isError) {
  showTerminalNotice(message, isError ? 'error' : 'success');
}

let terminalNoticeEl = null;
let terminalNoticeTimer = null;

const TERMINAL_NOTICE_BASE_STYLE = 'position:fixed;top:10px;right:12px;z-index:60;max-width:min(440px,70%);'
  + 'padding:8px 10px;border-radius:8px;font-size:11px;line-height:1.35;'
  + 'box-shadow:0 6px 18px rgba(0,0,0,0.35);display:none;pointer-events:none;word-break:break-word;';

const TERMINAL_NOTICE_TONES = {
  error: 'border:1px solid rgba(248,113,113,0.55);background:rgba(69,10,10,0.94);color:#fecaca;',
  success: 'border:1px solid rgba(74,222,128,0.5);background:rgba(6,45,26,0.94);color:#bbf7d0;',
  info: 'border:1px solid rgba(148,163,184,0.5);background:rgba(15,23,42,0.94);color:#cbd5e1;',
};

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

// ---------------------------------------------------------------------------
// Sidebar width & animations
// ---------------------------------------------------------------------------
const TERMINAL_SIDEBAR_MIN_WIDTH = 140;
const TERMINAL_SIDEBAR_MAX_WIDTH = 400;
const TERMINAL_SIDEBAR_DEFAULT_WIDTH = 220;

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

function applySidebarWidth(width) {
  if (typeof width === 'number') {
    terminalSidebarWidth = clampTerminalSidebarWidth(width);
  }
  if (standaloneRoot) {
    standaloneRoot.classList.add('tabs-sidebar');
    standaloneRoot.style.setProperty('--term-sidebar-w', terminalSidebarWidth + 'px');
  }
  if (tabsSidebarResizer) {
    tabsSidebarResizer.setAttribute('aria-hidden', 'false');
    tabsSidebarResizer.setAttribute('aria-valuenow', String(terminalSidebarWidth));
    tabsSidebarResizer.setAttribute('aria-valuemin', String(TERMINAL_SIDEBAR_MIN_WIDTH));
    tabsSidebarResizer.setAttribute('aria-valuemax', String(TERMINAL_SIDEBAR_MAX_WIDTH));
    tabsSidebarResizer.tabIndex = 0;
  }
  scheduleWebRect();
}

function persistTerminalTabPrefs() {
  try {
    const result = api?.setTerminalTabPrefs?.({
      layout: 'sidebar',
      sidebarWidth: terminalSidebarWidth,
      collapsedCategories: Array.from(collapsedCategories).filter((key) => !isParentGroupKey(key)),
      projectOrder: projectOrder.slice(),
    });
    if (result && typeof result.then === 'function') {
      result
        .then((applied) => {
          if (applied && typeof applied === 'object') {
            if (Array.isArray(applied.collapsedCategories)) {
              applyCollapsedCategories(applied.collapsedCategories);
              if (typeof renderTabs === 'function') renderTabs();
            }
            if (Array.isArray(applied.projectOrder)) {
              applyProjectOrder(applied.projectOrder);
              if (typeof renderTabs === 'function') renderTabs();
            }
            applySidebarWidth(applied.sidebarWidth);
          }
        })
        .catch(() => {});
    }
  } catch {}
}

function sidebarWidthFromPointer(clientX) {
  const tabColumn = standaloneRoot?.querySelector('.controls');
  if (!tabColumn) return terminalSidebarWidth;
  return clampTerminalSidebarWidth(clientX - tabColumn.getBoundingClientRect().left);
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
    applySidebarWidth(pendingSidebarWidth);
    persistTerminalTabPrefs();
  };

  tabsSidebarResizer.addEventListener('pointerdown', (e) => {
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
      applySidebarWidth(pendingSidebarWidth);
    });
  });

  tabsSidebarResizer.addEventListener('pointerup', stopSidebarResize);
  tabsSidebarResizer.addEventListener('pointercancel', stopSidebarResize);

  tabsSidebarResizer.addEventListener('keydown', (e) => {
    let next = null;
    if (e.key === 'ArrowLeft') next = terminalSidebarWidth - 16;
    else if (e.key === 'ArrowRight') next = terminalSidebarWidth + 16;
    else if (e.key === 'Home') next = TERMINAL_SIDEBAR_MIN_WIDTH;
    else if (e.key === 'End') next = TERMINAL_SIDEBAR_MAX_WIDTH;
    if (next === null) return;
    e.preventDefault();
    applySidebarWidth(next);
    persistTerminalTabPrefs();
  });
}

// ---------------------------------------------------------------------------
// Project grouping, parent-folder blocks, LIVE promotion, search & ordering
// ---------------------------------------------------------------------------
const PROJECT_GROUP_PREFIX = 'project:';
const PARENT_GROUP_PREFIX = 'parent:';
const PARENT_LABEL_ROOT = 'E:\\Work';
const PARENT_LABEL_SEPARATOR = ' › ';
const OTHER_PARENT_KEY = `${PARENT_GROUP_PREFIX}*`;
const OTHER_PARENT_LABEL = 'KHÁC';
const OTHER_PARENT_TITLE = 'Dự án chưa rõ thư mục';
const CATEGORY_CHIP_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#22d3ee', '#f472b6', '#84cc16'];

const categoryHeaders = new Map();
const parentHeaders = new Map();
const workspaceContainers = new Map();
const categoryOrder = [];
const collapsedCategories = new Set();
const projectParentByKey = new Map();

let projectOrder = [];
let promotedProjectKeys = new Set();
let displayedProjectKeys = [];
let promotionPending = false;
let sidebarPointerInside = false;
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

function isSidebarReorderFrozen() {
  return sidebarPointerInside || Boolean(pointerProjectDrag);
}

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
}

function isGroupEntryLive(group) {
  if (!group || group.kind !== 'project') return false;
  if (isProjectAwake(group.projectId)) return true;
  return Array.isArray(group.workspaces) && group.workspaces.some(isWorkspaceLive);
}

function awakeProjectKeys(groups) {
  const keys = new Set();
  for (const g of groups) {
    if (isGroupEntryLive(g)) keys.add(g.key);
  }
  return keys;
}

function sameKeySet(a, b) {
  if (a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

function promoteAwakeProjects(groups) {
  const awake = awakeProjectKeys(groups);
  if (isSidebarReorderFrozen()) {
    promotionPending = !sameKeySet(awake, promotedProjectKeys);
  } else {
    promotedProjectKeys = awake;
    promotionPending = false;
  }
  const promoted = [];
  const promotedProjectIds = new Set();
  const promotedPaths = new Set();
  const rest = [];
  for (const g of groups) {
    if (promotedProjectKeys.has(g.key)) {
      g.promoted = true;
      promoted.push(g);
      if (g.projectId) promotedProjectIds.add(g.projectId);
      const normPath = normalizePathForCompare(g.folderPath);
      if (normPath) promotedPaths.add(normPath);
    } else {
      g.promoted = false;
      rest.push(g);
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
  const arranged = promoted.slice();
  for (const parentKey of parentKeys) arranged.push(...blocks.get(parentKey));
  groups.splice(0, groups.length, ...arranged);
  displayedProjectKeys = groups.map((g) => g.key).filter((key) => isProjectGroupKey(key));
}

function drawnParentKeyOf(group) {
  return group.parentKey && group.promoted !== true ? group.parentKey : '';
}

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

function markPromotionBoundaries(visibleGroups) {
  const derived = visibleGroups.filter((g) => isProjectGroupKey(g.key));
  if (!derived.some((g) => g.promoted === true)) return;
  const firstRest = derived.find((g) => g.promoted !== true);
  if (firstRest && drawnParentKeyOf(firstRest)) firstRest.parentBoundary = true;
}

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
window.addEventListener('focus', () => {
  colorPickerPending = false;
});
window.addEventListener('blur', () => {
  sidebarPointerInside = false;
  flushPendingPromotion();
  if (!colorPickerPending) {
    hideProjectHeaderMenu();
    if (projectSelectOpen) closeProjectSelect();
  }
});
window.addEventListener('pointerup', () => { setTimeout(flushPendingPromotion, 0); });

function isGroupCollapsed(key) {
  // A search forces every group open so results cannot hide inside a collapsed folder.
  if (tabSearchActive) return false;
  return collapsedCategories.has(key);
}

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
  renderTabs();
}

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
  if ((header.getAttribute('data-parent-key') || '') !== (drag.header.getAttribute('data-parent-key') || '')) return null;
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

// ---------------------------------------------------------------------------
// Project inventory from Main (`api.listProjects` + `onProjectInventoryChanged`)
// ---------------------------------------------------------------------------
let projectIds = [];
let projectAppearance = new Map();
let projectAppearancePending = null;
let projectStatus = new Map();
let projectStoredInfo = new Map();
let projectWorkspacePaths = new Map();
let projectWorkerWorkspaces = new Map();
let nestedProjectParentById = new Map();

function normalizePathForCompare(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let text = rawPath.trim().replace(/\//g, '\\');
  if (!text) return '';
  const unc = text.startsWith('\\\\');
  text = text.replace(/\\+/g, '\\');
  if (unc && !text.startsWith('\\\\')) text = '\\' + text;
  if (text.length > 1 && !/^[a-zA-Z]:\\$/.test(text)) {
    text = text.replace(/\\+$/, '');
  }
  return text.toLowerCase();
}

function pathBasename(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

function isRootWorkspaceRole(role) {
  if (typeof role !== 'string') return false;
  const folded = role.trim().toLowerCase();
  return folded === 'root' || folded === 'main' || folded === 'primary';
}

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
      if (!reply || typeof reply !== 'object' || (!Array.isArray(reply.candidates) && !Array.isArray(reply.stored))) {
        return false;
      }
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
        }
      }

      const nestedMapByParent = new Map();
      const workerPathToParent = new Map();
      const upsertNested = (parentId, entry) => {
        if (!parentId || !byId.has(parentId)) return;
        let map = nestedMapByParent.get(parentId);
        if (!map) {
          map = new Map();
          nestedMapByParent.set(parentId, map);
        }
        const normRoot = normalizePathForCompare(entry.rootPath);
        const dedupeKey = normRoot
          || (entry.workspaceId ? `id:${entry.workspaceId}` : (entry.projectId ? `pid:${entry.projectId}` : `lbl:${(entry.label || '').toLowerCase()}`));
        if (!dedupeKey) return;
        const existing = map.get(dedupeKey);
        if (!existing) {
          const item = {
            key: `${parentId}::${dedupeKey}`,
            parentProjectId: parentId,
            workspaceId: entry.workspaceId || '',
            projectId: entry.projectId || '',
            rootPath: entry.rootPath || '',
            label: entry.label || '',
            role: entry.role || '',
            tabCount: typeof entry.tabCount === 'number' ? entry.tabCount : 0,
            live: entry.live === true,
            status: entry.status || '',
          };
          map.set(dedupeKey, item);
          if (normRoot && !workerPathToParent.has(normRoot)) {
            workerPathToParent.set(normRoot, { parentId, dedupeKey });
          }
          return;
        }
        if (!existing.workspaceId && entry.workspaceId) existing.workspaceId = entry.workspaceId;
        if (!existing.projectId && entry.projectId) existing.projectId = entry.projectId;
        if (!existing.rootPath && entry.rootPath) existing.rootPath = entry.rootPath;
        if (!existing.label && entry.label) existing.label = entry.label;
        if (!existing.role && entry.role) existing.role = entry.role;
        if (typeof entry.tabCount === 'number' && entry.tabCount > existing.tabCount) existing.tabCount = entry.tabCount;
        if (entry.live === true) existing.live = true;
        if (!existing.status && entry.status) existing.status = entry.status;
        if (normRoot && !workerPathToParent.has(normRoot)) {
          workerPathToParent.set(normRoot, { parentId, dedupeKey });
        }
      };

      // Pass 1: workspaces[] attached to project inventory records
      for (const rec of byId.values()) {
        for (const rawWs of rec.workspaces) {
          if (!rawWs) continue;
          const wsObj = typeof rawWs === 'string' ? { rootPath: rawWs } : (typeof rawWs === 'object' ? rawWs : null);
          if (!wsObj) continue;
          const wsRoot = typeof wsObj.rootPath === 'string' && wsObj.rootPath.trim()
            ? wsObj.rootPath.trim()
            : (typeof wsObj.workspacePath === 'string' && wsObj.workspacePath.trim()
              ? wsObj.workspacePath.trim()
              : (typeof wsObj.path === 'string' ? wsObj.path.trim() : ''));
          const wsRole = typeof wsObj.role === 'string' ? wsObj.role.trim() : '';
          const explicitParent = typeof wsObj.parentProjectId === 'string' && wsObj.parentProjectId.trim()
            ? wsObj.parentProjectId.trim()
            : '';
          const targetParentId = explicitParent && byId.has(explicitParent) ? explicitParent : rec.projectId;
          const parentRec = byId.get(targetParentId);
          const parentRoot = parentRec ? parentRec.workspacePath : '';

          if (isRootWorkspaceRole(wsRole)) continue;
          if (wsRoot && parentRoot && normalizePathForCompare(wsRoot) === normalizePathForCompare(parentRoot)) continue;

          const wsId = typeof wsObj.workspaceId === 'string' && wsObj.workspaceId.trim()
            ? wsObj.workspaceId.trim()
            : (typeof wsObj.id === 'string' ? wsObj.id.trim() : '');
          const wsProjectId = typeof wsObj.projectId === 'string' && wsObj.projectId.trim() && wsObj.projectId.trim() !== targetParentId
            ? wsObj.projectId.trim()
            : '';
          const label = pathBasename(wsRoot)
            || (typeof wsObj.name === 'string' ? wsObj.name.trim() : '')
            || (typeof wsObj.label === 'string' ? wsObj.label.trim() : '')
            || wsId
            || wsProjectId;
          if (!label) continue;
          upsertNested(targetParentId, {
            workspaceId: wsId,
            projectId: wsProjectId,
            rootPath: wsRoot,
            label,
            role: wsRole,
            tabCount: typeof wsObj.tabCount === 'number' ? wsObj.tabCount : 0,
            live: wsObj.live === true || wsObj.status === 'LIVE',
            status: typeof wsObj.status === 'string' ? wsObj.status : '',
          });
        }
      }

      // Pass 2: match flat top-level worker records carrying parentProjectId or matching a nested rootPath
      const nextNestedParent = new Map();
      for (const rec of byId.values()) {
        if (rec.parentProjectId && rec.parentProjectId !== rec.projectId && byId.has(rec.parentProjectId)) {
          const parentRec = byId.get(rec.parentProjectId);
          if (!parentRec.parentProjectId) {
            nextNestedParent.set(rec.projectId, rec.parentProjectId);
            const isSameRoot = rec.workspacePath && parentRec.workspacePath
              && normalizePathForCompare(rec.workspacePath) === normalizePathForCompare(parentRec.workspacePath);
            if (!isRootWorkspaceRole(rec.role) && !isSameRoot) {
              const label = pathBasename(rec.workspacePath) || rec.name || rec.projectId;
              upsertNested(rec.parentProjectId, {
                workspaceId: '',
                projectId: rec.projectId,
                rootPath: rec.workspacePath,
                label,
                role: rec.role,
                tabCount: 0,
                live: rec.status === 'LIVE',
                status: rec.status,
              });
            }
            continue;
          }
        }
        const normRoot = normalizePathForCompare(rec.workspacePath);
        if (normRoot && workerPathToParent.has(normRoot)) {
          const match = workerPathToParent.get(normRoot);
          if (match && match.parentId !== rec.projectId) {
            nextNestedParent.set(rec.projectId, match.parentId);
            upsertNested(match.parentId, {
              workspaceId: '',
              projectId: rec.projectId,
              rootPath: rec.workspacePath,
              label: pathBasename(rec.workspacePath) || rec.name || rec.projectId,
              role: rec.role,
              tabCount: 0,
              live: rec.status === 'LIVE',
              status: rec.status,
            });
          }
        }
      }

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
      projectStoredInfo = nextInfo;
      projectWorkspacePaths = nextPaths;
      projectWorkerWorkspaces = nextWorkersByParent;
      nestedProjectParentById = nextNestedParent;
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

async function refreshProjectInventory() {
  if (projectAppearancePending) await projectAppearancePending.catch(() => false);
  const changed = await ensureProjectAppearance();
  if (changed && typeof renderTabs === 'function') renderTabs();
}
api?.onProjectInventoryChanged?.(() => { void refreshProjectInventory(); });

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
  showTerminalNotice('Không lưu được màu/sao của dự án', 'error');
  return false;
}

function buildProjectGroups() {
  const groups = [];
  for (const projectId of projectIds) {
    const key = PROJECT_GROUP_PREFIX + projectId;
    const appearance = projectAppearance.get(projectId) || {};
    const stored = projectStoredInfo.get(projectId) || {};
    const folderPath = projectWorkspacePaths.get(projectId) || stored.workspacePath || '';
    const label = stored.name || appearance.name || projectId;
    const color = appearance.color || derivedCategoryColorOf(key);
    if (!categoryOrder.includes(key)) categoryOrder.push(key);
    const workspaces = (projectWorkerWorkspaces.get(projectId) || []).map((ws) => Object.assign({}, ws));
    groups.push({
      key,
      kind: 'project',
      projectId,
      folderPath,
      folderPaths: folderPath ? [folderPath] : [],
      workspaces,
      label,
      displayLabel: '',
      color,
      hint: folderPath,
      parentKey: '',
      parentPath: '',
      parentLabel: '',
      promoted: false,
    });
  }
  const liveKeys = new Set(groups.map((g) => g.key));
  for (let i = categoryOrder.length - 1; i >= 0; i -= 1) {
    if (!liveKeys.has(categoryOrder[i])) categoryOrder.splice(i, 1);
  }
  applyStoredProjectOrder();
  groups.sort((a, b) => categoryOrder.indexOf(a.key) - categoryOrder.indexOf(b.key));
  disambiguateProjectGroupLabels(groups);
  assignParentFolders(groups);
  return groups;
}

function disambiguateProjectGroupLabels(groups) {
  const candidateGroups = groups.filter((g) => g && (g.kind === 'project' || g.kind === 'folder'));
  for (const g of candidateGroups) g.displayLabel = '';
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
        fg.displayLabel = `${fg.label.trim()} · thư mục`;
      } else {
        const folderSuffixes = projectFolderSuffixes(foldedLabel, folders);
        folders.forEach((fg, i) => {
          const seg = folderSuffixes[i];
          fg.displayLabel = seg ? `${fg.label.trim()} · thư mục · ${seg}` : `${fg.label.trim()} · thư mục`;
        });
      }
    }
  }
}

function projectFolderSuffixes(label, bucket) {
  const foldedLabel = label.toLowerCase();
  const segments = bucket.map((g) => (typeof g.folderPath === 'string' ? g.folderPath : '')
    .trim()
    .split(/[\\/]+/)
    .filter(Boolean));
  const folded = segments.map((parts) => parts.map((part) => part.toLowerCase()));
  const idTail = (g) => (typeof g.projectId === 'string' && g.projectId ? '…' + g.projectId.slice(-4) : '');
  const picked = bucket.map((_g, i) => {
    const parts = segments[i];
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const own = folded[i][parts.length - depth];
      if (own === foldedLabel) continue;
      const shared = folded.some((other, j) => j !== i && other[other.length - depth] === own);
      if (!shared) return parts[parts.length - depth];
    }
    return '';
  });
  const counts = new Map();
  for (const s of picked) if (s) counts.set(s.toLowerCase(), (counts.get(s.toLowerCase()) || 0) + 1);
  return bucket.map((g, i) => {
    const s = picked[i];
    return s && counts.get(s.toLowerCase()) === 1 ? s : idTail(g);
  });
}

// ---------------------------------------------------------------------------
// Sidebar toolbar: project search + Open Project action
// ---------------------------------------------------------------------------
function iconSvg(paths, sizePx) {
  const size = sizePx || 14;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
}

const ICON_LAYERS = '<path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="M3 14l9 5 9-5"/>';
const ICON_SEARCH = '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>';
const ICON_CLOSE = '<path d="M6 6l12 12"/><path d="M18 6 6 18"/>';

const tabToolbar = document.createElement('div');
tabToolbar.className = 'terminal-tab-toolbar';

const tabSearchInput = document.createElement('input');
tabSearchInput.type = 'search';
tabSearchInput.className = 'terminal-tab-search-input';
tabSearchInput.placeholder = 'Tìm dự án…';
tabSearchInput.setAttribute('aria-label', 'Tìm dự án theo tên hoặc thư mục');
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

const btnOpenProject = document.createElement('button');
btnOpenProject.type = 'button';
btnOpenProject.id = 'btnOpenProject';
btnOpenProject.className = 'terminal-tab-open-project';
btnOpenProject.style.display = 'none';
btnOpenProject.title = 'Mở dự án…';
btnOpenProject.setAttribute('aria-label', 'Mở dự án…');
const openProjIcon = document.createElement('span');
openProjIcon.className = 'terminal-new-menu-icon';
openProjIcon.innerHTML = iconSvg(ICON_LAYERS, 14);
const openProjLabel = document.createElement('span');
openProjLabel.textContent = 'Mở dự án…';
btnOpenProject.append(openProjIcon, openProjLabel);
btnOpenProject.onclick = (e) => {
  e.stopPropagation();
  void openProjectFromScope();
};

tabToolbar.append(tabSearchField, btnOpenProject);
newMenuBuilt = true;
renderShellScopeChip();
if (tabsEl) tabsEl.insertBefore(tabToolbar, tabsEl.firstChild);

tabSearchInput.addEventListener('input', () => {
  tabSearchQuery = tabSearchInput.value;
  renderTabs();
  updateTabSearchUi();
});
tabSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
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
    e.preventDefault();
    const first = tabsEl.querySelector('.terminal-tab-category-header[data-project-id]');
    const pid = first ? first.getAttribute('data-project-id') : '';
    if (pid) {
      openWebTabForProject(pid);
      tabSearchInput.blur();
    }
  }
});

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
  };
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
}

async function removeProjectFromMenu(projectId, name) {
  if (!projectId || typeof api?.removeProject !== 'function') return;
  try {
    let result = await api.removeProject({ projectId });
    if (result && result.status === 'CONFIRM_REQUIRED') {
      const ask = `Bỏ “${name}” khỏi danh sách? (Không xoá thư mục)`;
      if (!window.confirm(ask)) return;
      result = await api.answerProjectRemove?.({ projectId, confirmed: true });
    }
    const status = result && typeof result === 'object' ? result.status : '';
    if (status === 'REMOVED') {
      showTerminalNotice(`Đã bỏ “${name}” khỏi danh sách`, 'success');
      if (webSelectedProjectId === projectId) clearWebSelection(true);
      await ensureProjectAppearance();
      if (typeof renderTabs === 'function') renderTabs();
      return;
    }
    const reason = result && typeof result.reason === 'string' && result.reason ? `: ${result.reason}` : '';
    showTerminalNotice(status === 'UNKNOWN_PROJECT' ? 'Dự án này không còn tồn tại' : `Không bỏ được dự án${reason}`, 'error');
  } catch (err) {
    showTerminalNotice(`Không bỏ được dự án: ${bridgeErrorText(err)}`, 'error');
  }
}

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
  }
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
  }
  if (typeof api?.removeProject === 'function' && !isPersonalOwnerProject(projectId)) {
    const stored = (projectStoredInfo.get(projectId) || {}).name || (projectAppearance.get(projectId) || {}).name || projectId;
    items.push({ divider: true });
    items.push({ label: 'Xóa dự án khỏi danh sách', danger: true, run: () => removeProjectFromMenu(projectId, stored) });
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
}

// ---------------------------------------------------------------------------
// Search helpers
// ---------------------------------------------------------------------------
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

function isSubsequence(needle, haystack) {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j += 1) {
    if (haystack[j] === needle[i]) i += 1;
  }
  return i === needle.length;
}

function tokenMatchesHaystack(token, haystack) {
  if (haystack.includes(token)) return true;
  if (token.includes('\\') || token.includes('/')) return false;
  if (token.length < 3) return false;
  return haystack.split(/[^a-z0-9]+/).some((word) => word.length >= token.length && isSubsequence(token, word));
}

function groupSearchFields(group) {
  const paths = Array.isArray(group.folderPaths) ? group.folderPaths : [];
  const hints = typeof group.hint === 'string' ? group.hint.split(' · ') : [];
  const fields = [group.label, group.displayLabel, ...hints, group.folderPath, ...paths]
    .map(foldForSearch)
    .filter(Boolean);
  return Array.from(new Set(fields));
}

function narrowGroupForSearch(group, tokens) {
  const groupFields = groupSearchFields(group);
  const inGroup = (token) => groupFields.some((field) => tokenMatchesHaystack(token, field));
  if (tokens.every(inGroup)) return Object.assign({}, group);
  const workspaces = Array.isArray(group.workspaces) ? group.workspaces : [];
  if (workspaces.length === 0) return null;
  const matchedWorkspaces = workspaces.filter((ws) => {
    const wsFields = [
      ...groupFields,
      foldForSearch(ws.label),
      foldForSearch(ws.rootPath),
    ].filter(Boolean);
    return tokens.every((token) => wsFields.some((field) => tokenMatchesHaystack(token, field)));
  });
  if (matchedWorkspaces.length === 0) return null;
  return Object.assign({}, group, { workspaces: matchedWorkspaces });
}

function setTabSearchQuery(value) {
  const next = typeof value === 'string' ? value : '';
  tabSearchQuery = next;
  if (tabSearchInput && tabSearchInput.value !== next) tabSearchInput.value = next;
  renderTabs();
  updateTabSearchUi();
}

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
  const text = `Không có dự án nào khớp “${tabSearchQuery.trim()}”`;
  if (tabSearchEmptyEl.textContent !== text) tabSearchEmptyEl.textContent = text;
  return tabSearchEmptyEl;
}

function reorderTabChildren(ordered) {
  if (!tabsEl) return;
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

function updateEmptyStateDisplay(hasShownWeb) {
  if (!container) return;
  let emptyEl = document.getElementById('webHubEmptyState');
  if (hasShownWeb) {
    if (emptyEl) emptyEl.remove();
    return;
  }
  if (!emptyEl) {
    emptyEl = document.createElement('div');
    emptyEl.id = 'webHubEmptyState';
    emptyEl.className = 'web-hub-empty-state';
    emptyEl.textContent = 'Chọn một dự án ở ô chọn phía trên để mở Web Hub.';
    container.appendChild(emptyEl);
  }
}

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
  }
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
}

function ensureTabStripChrome() {
  if (tabStripHintEl) return;
  tabStripHintEl = document.createElement('span');
  tabStripHintEl.className = 'terminal-tab-strip-hint';
  ensureWebTabChrome();
}

function ensureWebTabChrome() {
  if (webTabBtn) return;
  webTabBtn = document.createElement('button');
  webTabBtn.type = 'button';
  webTabBtn.className = 'terminal-tab-strip-web';
  webTabBtn.addEventListener('click', () => {
    const group = stripGroupsByKey.get(stripShownGroupKey);
    if (!group) return;
    if (webSelectedWorkspace && webSelectedWorkspace.parentProjectId === group.projectId) {
      openWebTabForWorkspace(group.projectId, webSelectedWorkspace);
      return;
    }
    if (group.projectId) selectWebForProject(group.projectId);
  });

  webStripAddBtn = document.createElement('button');
  webStripAddBtn.type = 'button';
  webStripAddBtn.className = 'terminal-tab-strip-add';
  webStripAddBtn.setAttribute('data-role', 'strip-new-web-tab');
  webStripAddBtn.textContent = '+ Web tab';
  webStripAddBtn.title = 'Mở Web tab mới cho dự án này';
  webStripAddBtn.setAttribute('aria-label', 'Mở Web tab mới cho dự án này');
  webStripAddBtn.addEventListener('click', () => {
    const group = stripGroupsByKey.get(stripShownGroupKey);
    if (!group) return;
    if (webSelectedWorkspace && webSelectedWorkspace.parentProjectId === group.projectId) {
      openWebTabForWorkspace(group.projectId, webSelectedWorkspace);
      return;
    }
    if (group.projectId) openWebTabForProject(group.projectId);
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
    void api?.projectWeb?.({ op: 'detach', projectId })?.then(applyWebState)?.catch(() => {});
  });
}

function updateWebTabLabel(projectId, workspaceLabel) {
  if (!webTabBtn) return;
  const count = webTabCountOf(projectId);
  const name = workspaceLabel || (projectAppearance.get(projectId) || {}).name || projectId;
  const text = `🌐 Web${count > 0 ? ` ${count}` : ''}`;
  if (webTabBtn.textContent !== text) webTabBtn.textContent = text;
  const title = `Web Hub của dự án ${name}${count > 0 ? ` (${count} tab)` : ' (chưa có tab nào)'}`;
  if (webTabBtn.title !== title) webTabBtn.title = title;
}

function renderTabStrip(group) {
  if (!tabStripEl) return;
  ensureTabStripChrome();
  const ordered = [];
  const projectId = group && typeof group.projectId === 'string' ? group.projectId : '';
  const activeWs = webSelectedWorkspace && webSelectedWorkspace.parentProjectId === projectId
    ? webSelectedWorkspace
    : null;
  const activeProjectId = (activeWs && activeWs.projectId) || projectId;
  if (projectId && api && api.projectWeb) {
    updateWebTabLabel(activeProjectId, activeWs ? activeWs.label : '');
    const selected = Boolean(webSelectedProjectId)
      && (activeWs ? webSelectedProjectId === activeProjectId : webSelectedProjectId === projectId);
    const webCount = webTabCountOf(activeProjectId);
    webTabBtn.classList.toggle('is-selected', selected);
    webTabBtn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    ordered.push(webTabBtn);
    if (webCount === 0) ordered.push(webStripAddBtn);
    if (selected) ordered.push(webDetachBtn);
  } else {
    const hint = 'Chọn dự án ở thanh bên để mở Web Hub';
    if (tabStripHintEl.textContent !== hint) tabStripHintEl.textContent = hint;
    ordered.push(tabStripHintEl);
  }
  tabStripEl.classList.toggle('is-web-active', Boolean(projectId) && webSelectedProjectId === activeProjectId);
  ordered.forEach((el, i) => {
    const at = tabStripEl.children[i];
    if (at !== el) tabStripEl.insertBefore(el, at || null);
  });
  while (tabStripEl.children.length > ordered.length) tabStripEl.removeChild(tabStripEl.lastChild);
}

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
}

function webSlotRect() {
  if (!container) return { x: 0, y: 0, width: 0, height: 0 };
  const r = container.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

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
  };
  document.body.classList.add('is-web-shown');
  renderTabs();
  webDockedProjectId = targetProjectId;
  if (typeof renderForMeLockUi === 'function') renderForMeLockUi();
  const payload = { op: 'dock', projectId: targetProjectId, rect: webSlotRect() };
  if (ws.workspaceId) payload.workspaceId = ws.workspaceId;
  if (ws.rootPath) payload.workspaceRoot = ws.rootPath;
  void api.projectWeb(payload).then(applyWebState).catch(() => {});
  if (projectSelectOpen) closeProjectSelect({ clearSearch: Boolean(options && options.clearSearch) });
}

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
    }
    // No Web state yet (zero tabs, never docked): Main creates the shell on dock, so the row
    // switches to its OWN hub instead of leaving the previous project's Web tab shown.
    stripSelectedGroupKey = PROJECT_GROUP_PREFIX + projectId;
  } else {
    stripSelectedGroupKey = key[0];
  }
  webSelectedWorkspace = null;
  webSelectedProjectId = projectId;
  document.body.classList.add('is-web-shown');
  renderTabs();
  webDockedProjectId = projectId;
  if (typeof renderForMeLockUi === 'function') renderForMeLockUi();
  void api.projectWeb({ op: 'dock', projectId, rect: webSlotRect() }).then(applyWebState).catch(() => {});
  if (projectSelectOpen) closeProjectSelect({ clearSearch: Boolean(options && options.clearSearch) });
}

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

let webOverlayActive = false;
const WEB_OVERLAY_SELECTOR = '[role="dialog"], [aria-modal="true"], [role="menu"], .tab-context-menu, .project-select-popover.is-open';

function managerOverlayOpen() {
  for (const el of document.querySelectorAll(WEB_OVERLAY_SELECTOR)) {
    if (typeof el.getClientRects === 'function' && el.getClientRects().length > 0) return true;
  }
  return false;
}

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

function scheduleWebRect() {
  if (!webDockedProjectId || webRectFrame) return;
  webRectFrame = requestAnimationFrame(() => {
    webRectFrame = 0;
    if (webDockedProjectId) {
      void api?.projectWeb?.({ op: 'rect', projectId: webDockedProjectId, rect: webSlotRect() });
    }
  });
}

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
  });
  void Promise.resolve(api.projectWeb({ op: 'state' })).then(applyWebState).catch(() => {});
}

// ---------------------------------------------------------------------------
// The in-window "Mở dự án" picker (`PROJECT_OPEN_PICKER`)
// ---------------------------------------------------------------------------
const projectOpenOverlay = document.getElementById('projectOpenOverlay');
const projectOpenInput = document.getElementById('projectOpenInput');
const projectOpenResults = document.getElementById('projectOpenResults');
const projectOpenFolderBtn = document.getElementById('projectOpenFolder');
const projectOpenCancelBtn = document.getElementById('projectOpenCancel');
const projectOpenSubtitle = document.getElementById('projectOpenSubtitle');

let projectOpenRequestId = '';
let projectOpenCandidates = [];
let projectOpenRowElements = [];
let projectOpenRowCandidates = [];
let projectOpenActiveIndex = -1;
let projectOpenReturnFocus = null;
let projectOpenRenamingId = '';
let projectOpenRemovingId = '';
let projectOpenRemoveLive = 0;
let projectOpenRowError = null;

function projectOpenFocusables() {
  const rowControls = projectOpenResults
    ? Array.from(projectOpenResults.querySelectorAll('.project-open-row-action, .project-open-row-rename-input, .project-open-row-confirm-btn'))
    : [];
  return [projectOpenInput, projectOpenFolderBtn, projectOpenCancelBtn, ...rowControls].filter(Boolean);
}

function answerProjectOpen(choice) {
  if (!projectOpenRequestId) return;
  const payload = { requestId: projectOpenRequestId, choice };
  projectOpenRequestId = '';
  hideProjectOpenPicker();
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
  if (returnTo && typeof returnTo.focus === 'function' && document.contains && document.contains(returnTo)) {
    try { returnTo.focus(); } catch {}
  }
}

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

    const rowIsPersonal = candidate.personalOwnerOnly === true || isPersonalOwnerProject(candidate.projectId);
    if (!isRemoving && !isRenaming && !rowIsPersonal) {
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
    if (!isRenaming && !isRemoving) {
      row.addEventListener('click', () => {
        answerProjectOpen({ kind: 'project', projectId: candidate.projectId });
      });
    }
    projectOpenResults.appendChild(row);
    projectOpenRowElements.push(row);
  });
  projectOpenResults.dataset.state = 'results';
  setProjectOpenActive(0);
}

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

function beginProjectRename(candidate) {
  projectOpenRemovingId = '';
  projectOpenRowError = null;
  projectOpenRenamingId = candidate.projectId;
  paintProjectOpenRows();
}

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
    if (projectOpenRenamingId !== projectId) return;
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

function finishProjectRemove(candidate) {
  projectOpenRemovingId = '';
  projectOpenRemoveLive = 0;
  projectOpenRowError = null;
  projectOpenCandidates = projectOpenCandidates.filter((entry) => entry.projectId !== candidate.projectId);
  paintProjectOpenRows();
  paintProjectOpenSubtitle();
}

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

function onProjectOpenKeydown(e) {
  if (!projectOpenRequestId) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    if (projectOpenRenamingId || projectOpenRemovingId) {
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

// ---------------------------------------------------------------------------
// Build info, header actions & bootstrap
// ---------------------------------------------------------------------------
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

const btnFullscreenHeader = document.getElementById('btnFullscreenHeader');
const toggleFs = () => api?.toggleFullScreen?.();
btnFullscreenHeader?.addEventListener('click', toggleFs);

window.addEventListener('keydown', (e) => {
  if (e.key === 'F11') {
    e.preventDefault();
    toggleFs();
  }
}, true);

window.addEventListener('scroll', () => {
  if (window.scrollX !== 0 || window.scrollY !== 0) {
    window.scrollTo(0, 0);
  }
}, { passive: true });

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
}

void bootstrapWebHubState();
