import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_REGISTRY_PORT,
  REGISTRY_HOST,
  REGISTRY_PORT_ENV,
  createRegistryClient,
  checkHealth,
  listProjects,
  openProjectTab,
  registerProject,
  resolveRegistryPort,
  unregisterProject,
  unregisterWorkspace,
} from './src/registry-client.mjs';

export {
  DEFAULT_REGISTRY_PORT,
  REGISTRY_HOST,
  REGISTRY_PORT_ENV,
  createRegistryClient,
  checkHealth,
  listProjects,
  openProjectTab,
  registerProject,
  resolveRegistryPort,
  unregisterProject,
  unregisterWorkspace,
};

const WSL_PATH_RE = /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]/i;
const WINDOWS_DRIVE_OR_UNC_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const ORCA_WORKTREE_PATH_RE = /[\\/]orca[\\/]workspaces[\\/]([^\\/]+)[\\/]([^\\/]+)[\\/]*$/i;

export const PERSONAL_OWNER_PROJECT_ID = 'project-00000000-0000-4000-8000-000000000002';
export const PERSONAL_OWNER_WORKSPACE_ID = 'workspace-00000000-0000-4000-8000-000000000002';
export const PERSONAL_OWNER_DIR_ENV = 'ANTIFAN_FOR_ME_DIR';

function normalizeSlashKey(rawPath) {
  const normalized = normalizeWorkspacePath(rawPath);
  if (!normalized) return '';
  return normalized.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function getPersonalOwnerDirKey(env = process.env) {
  const override = typeof env?.[PERSONAL_OWNER_DIR_ENV] === 'string' ? env[PERSONAL_OWNER_DIR_ENV].trim() : '';
  if (override.length > 0) return normalizeSlashKey(override);
  const appData =
    typeof env?.APPDATA === 'string' && env.APPDATA.trim().length > 0
      ? env.APPDATA.trim()
      : path.join(os.homedir(), 'AppData', 'Roaming');
  return normalizeSlashKey(path.join(appData, 'AntiFan', 'for-me'));
}

function isPersonalOwnerPathKey(rawPath, env = process.env) {
  const candidate = normalizeSlashKey(rawPath);
  if (!candidate) return false;
  const forMeKey = getPersonalOwnerDirKey(env);
  if (forMeKey && (candidate === forMeKey || candidate.startsWith(`${forMeKey}/`))) {
    return true;
  }
  return candidate === 'antifan/for-me' || candidate.endsWith('/antifan/for-me') || candidate.includes('/antifan/for-me/');
}

/**
 * Dual guard protecting AntiFan's owner-only "For Me" personal project from being synced into Orca
 * or deleted during Orca->AntiFan reconciliation, by structural flag, fixed ID, or folder path.
 */
export function isPersonalOwnerRecord(recordOrWs, env = process.env) {
  if (!recordOrWs || typeof recordOrWs !== 'object') return false;
  if (recordOrWs.personalOwnerOnly === true || recordOrWs.project?.personalOwnerOnly === true) {
    return true;
  }
  const idCandidates = [
    recordOrWs.id,
    recordOrWs.projectId,
    recordOrWs.parentProjectId,
    recordOrWs.workspaceId,
    recordOrWs.project?.id,
  ];
  for (const id of idCandidates) {
    const trimmed = readTrimmed(id);
    if (trimmed === PERSONAL_OWNER_PROJECT_ID || trimmed === PERSONAL_OWNER_WORKSPACE_ID) {
      return true;
    }
  }
  const pathCandidates = [
    recordOrWs.path,
    recordOrWs.rootPath,
    recordOrWs.parentPath,
    recordOrWs.workspacePath,
    recordOrWs.worktreePath,
    recordOrWs.repoPath,
    recordOrWs.folder,
    recordOrWs.project?.path,
    recordOrWs.project?.rootPath,
  ];
  if (Array.isArray(recordOrWs.workspaces)) {
    for (const ws of recordOrWs.workspaces) {
      if (!ws || typeof ws !== 'object') continue;
      if (ws.personalOwnerOnly === true) return true;
      const wsId = readTrimmed(ws.id);
      const wsProjId = readTrimmed(ws.projectId);
      if (wsId === PERSONAL_OWNER_WORKSPACE_ID || wsProjId === PERSONAL_OWNER_PROJECT_ID) return true;
      pathCandidates.push(ws.path, ws.rootPath, ws.workspacePath);
    }
  }
  for (const p of pathCandidates) {
    if (isPersonalOwnerPathKey(p, env)) return true;
  }
  return false;
}

const disposables = [];
const registeredByPath = new Map();
const pathByWorkspaceId = new Map();
const inFlightByPath = new Map();
const orphanLoggedPaths = new Set();
// Realpath-resolved path keys; cleared on every host context refresh (see fetchHostContext).
const pathKeyCache = new Map();
let intakeOfflineLogged = false;
const OWNERSHIP_FLUSH_MS = 2000;
let ownershipFlushTimer = null;
let ownershipErrorLogged = false;
let isActivated = false;
let lifecycleGeneration = 0;
let reconcileInFlight = null;
let reconcileInFlightGeneration = 0;
let reconcilePending = false;
let reconcilePendingOrca = null;
let lastHealthOk = null;
let healthProbeTimer = null;
let healthProbeInFlight = null;

// Ownership persistence: the registry is shared with native AntiFan projects, so reconcile
// may only delete rows this plugin itself registered. The map is in-memory, but Orca restarts
// or crashes wipe it while rows survive server-side — persist it so ownership survives restarts.
// Losing the file leaks stale rows (safe); it must never cause foreign rows to be deleted.
function ownershipFilePath() {
  const override = readTrimmedEnv('ANTIFAN_HUB_OWNERSHIP_FILE');
  if (override.length > 0) return override;
  return path.join(os.homedir(), '.orca', 'antifan-web-hub-ownership.json');
}

function readTrimmedEnv(key) {
  const value = process.env[key];
  return typeof value === 'string' ? value.trim() : '';
}

function serializeOwnershipEntry(entry) {
  return {
    role: entry.role,
    projectId: entry.projectId,
    workspaceId: entry.workspaceId,
    parentPath: entry.parentPath ?? null,
    workspaceIds: [...(entry.workspaceIds ?? [])],
    path: entry.path,
    name: entry.name,
  };
}

function reportOwnershipError(action, err) {
  if (ownershipErrorLogged) return;
  ownershipErrorLogged = true;
  console.warn(
    `[antifan-hub] ownership ${action} failed (logged once per process): ${err instanceof Error ? err.message : String(err)}`,
  );
}

function cancelOwnershipFlush() {
  if (ownershipFlushTimer) {
    clearTimeout(ownershipFlushTimer);
    ownershipFlushTimer = null;
  }
}

// Writes are coalesced: a registration burst would otherwise rewrite the whole file per row
// (O(N^2) bytes). A crash may lose the unflushed tail; that is safe because the reconcile
// re-registers workspaces missing from the registry, and ownership is only ever needed to
// delete rows, where losing it leaks a stale row instead of deleting a foreign one.
function scheduleOwnershipPersist() {
  if (ownershipFlushTimer) return;
  ownershipFlushTimer = setTimeout(() => {
    ownershipFlushTimer = null;
    flushOwnership();
  }, OWNERSHIP_FLUSH_MS);
  ownershipFlushTimer.unref?.();
}

export function flushOwnership() {
  cancelOwnershipFlush();
  try {
    const filePath = ownershipFilePath();
    const entries = {};
    for (const [key, entry] of registeredByPath.entries()) {
      entries[key] = serializeOwnershipEntry(entry);
    }
    const body = JSON.stringify({ version: 1, entries });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, body, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    // Ownership loss only ever leaks stale rows; never fail the plugin over it.
    reportOwnershipError('write', err);
  }
}

function loadOwnership() {
  try {
    const filePath = ownershipFilePath();
    if (!fs.existsSync(filePath)) return;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entries = parsed && typeof parsed === 'object' ? parsed.entries : null;
    if (!entries || typeof entries !== 'object') return;
    for (const [key, raw] of Object.entries(entries)) {
      if (!raw || typeof raw !== 'object') continue;
      if (isPersonalOwnerRecord(raw)) continue;
      registeredByPath.set(key, {
        role: raw.role,
        projectId: raw.projectId ?? null,
        workspaceId: raw.workspaceId ?? null,
        parentPath: raw.parentPath ?? null,
        workspaceIds: new Set(Array.isArray(raw.workspaceIds) ? raw.workspaceIds : []),
        path: raw.path,
        name: raw.name,
      });
    }
  } catch (err) {
    // Corrupt or unreadable ownership file: start empty rather than guessing.
    reportOwnershipError('load', err);
  }
}

function readTrimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function safeLog(orca, message) {
  try {
    orca?.log?.(message);
  } catch {
    // Ignore logging errors during worker teardown.
  }
}

export function isWslPath(rawPath) {
  const trimmed = readTrimmed(rawPath);
  if (trimmed.length === 0) return false;
  return WSL_PATH_RE.test(trimmed);
}

export function isLocalWorkspace(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const rawPath = readTrimmed(entry.path);
  if (rawPath.length === 0) return false;
  if (isWslPath(rawPath)) return false;
  const hostId = entry.hostId;
  if (hostId === undefined || hostId === null) return true;
  return hostId === 'local';
}

export function normalizeWorkspacePath(rawPath) {
  const trimmed = readTrimmed(rawPath);
  if (trimmed.length === 0) return '';
  const isWinStyle = process.platform === 'win32' || WINDOWS_DRIVE_OR_UNC_RE.test(trimmed);
  const pathLib = isWinStyle ? path.win32 : path.posix;
  const resolved = pathLib.resolve(trimmed);
  const root = pathLib.parse(resolved).root;
  const stripped = resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return isWinStyle ? stripped.toLowerCase() : stripped;
}

const GENERIC_WORKSPACE_NAMES = new Set(['main', 'master', 'worker', 'haravan', 'sapo', 'shopify', 'client']);

export function deriveWorkspaceName(name, rawPath) {
  const trimmedName = readTrimmed(name);
  if (trimmedName.length > 0) return trimmedName;
  const trimmedPath = readTrimmed(rawPath);
  if (trimmedPath.length === 0) return 'workspace';
  const isWinStyle = process.platform === 'win32' || WINDOWS_DRIVE_OR_UNC_RE.test(trimmedPath);
  const pathLib = isWinStyle ? path.win32 : path.posix;
  const base = pathLib.basename(trimmedPath.replace(/[\\/]+$/, ''));
  return base.length > 0 ? base : 'workspace';
}

function formatParentLeafName(rawPath) {
  const trimmedPath = readTrimmed(rawPath);
  if (trimmedPath.length === 0) return '';
  const isWinStyle = process.platform === 'win32' || WINDOWS_DRIVE_OR_UNC_RE.test(trimmedPath);
  const pathLib = isWinStyle ? path.win32 : path.posix;
  const stripped = trimmedPath.replace(/[\\/]+$/, '');
  if (stripped.length === 0) return '';
  const root = pathLib.parse(stripped).root;
  if (stripped.length <= root.length) return '';
  const leaf = pathLib.basename(stripped);
  if (leaf.length === 0) return '';
  const parentDir = pathLib.dirname(stripped);
  const parentRoot = pathLib.parse(parentDir).root;
  const parentStripped =
    parentDir && parentDir !== stripped && parentDir.length > parentRoot.length
      ? parentDir.replace(/[\\/]+$/, '')
      : '';
  const parent = parentStripped.length > 0 ? pathLib.basename(parentStripped) : '';
  return parent.length > 0 ? `${parent}/${leaf}` : leaf;
}

function baseWorkspaceName(record, role, rawPath, context = {}) {
  if (role === 'project') {
    const fromProject = readTrimmed(record?.project);
    if (fromProject.length > 0) return fromProject;
    const recordProjectId = readTrimmed(record?.projectId);
    if (recordProjectId.length > 0 && Array.isArray(context.projects)) {
      const matched = context.projects.find((p) => readTrimmed(p?.id) === recordProjectId);
      const fromProjectList = readTrimmed(matched?.name);
      if (fromProjectList.length > 0) return fromProjectList;
    }
  }
  return deriveWorkspaceName(record?.name ?? record?.displayName, rawPath);
}

function buildNameIndex(records, context = {}) {
  const pathsByRoleName = new Map();
  const add = (role, name, normalizedPath) => {
    if (!normalizedPath) return;
    const trimmed = readTrimmed(name);
    if (trimmed.length === 0) return;
    const key = `${role}:${trimmed.toLowerCase()}`;
    let set = pathsByRoleName.get(key);
    if (!set) {
      set = new Set();
      pathsByRoleName.set(key, set);
    }
    set.add(normalizedPath);
  };

  const seen = new Set();
  for (const list of [records, context.workspaces]) {
    if (!Array.isArray(list)) continue;
    for (const ws of list) {
      if (!ws || seen.has(ws) || !isLocalWorkspace(ws)) continue;
      seen.add(ws);
      const wsRawPath = readTrimmed(ws.path);
      const wsNormPath = normalizeWorkspacePath(wsRawPath);
      if (wsNormPath.length === 0) continue;
      const res = resolveWorkspaceParent(ws, context);
      const base = baseWorkspaceName(ws, res.role, wsRawPath, context);
      add(res.role, base, wsNormPath);
    }
  }

  for (const [trackedPath, entry] of registeredByPath.entries()) {
    if (entry?.name) {
      add(entry.role ?? 'project', entry.name, trackedPath);
    }
  }

  return pathsByRoleName;
}

function resolveWorkspaceDisplayName(record, resolution, rawPath, normalizedPath, context = {}) {
  const role = resolution?.role ?? 'project';
  const base = baseWorkspaceName(record, role, rawPath, context);
  const key = base.toLowerCase();

  let collides = GENERIC_WORKSPACE_NAMES.has(key);
  if (!collides) {
    const index = context.nameIndex ?? buildNameIndex([record], context);
    const paths = index.get(`${role}:${key}`);
    if (paths) {
      for (const candidatePath of paths) {
        if (candidatePath !== normalizedPath) {
          collides = true;
          break;
        }
      }
    }
  }

  if (!collides) return base;
  const disambiguated = formatParentLeafName(rawPath);
  return disambiguated.length > 0 ? disambiguated : base;
}

export function extractOrcaWorktreeFolder(rawPath) {
  const trimmed = readTrimmed(rawPath);
  if (trimmed.length === 0) return null;
  const match = ORCA_WORKTREE_PATH_RE.exec(trimmed);
  if (!match) return null;
  const projectFolder = readTrimmed(match[1]);
  const worktreeName = readTrimmed(match[2]);
  if (projectFolder.length === 0 || worktreeName.length === 0) return null;
  return { projectFolder, worktreeName };
}

function isUnderOrcaWorkspaces(rawPath) {
  return extractOrcaWorktreeFolder(rawPath) !== null;
}

function collectWorkspaceIds(record) {
  const ids = [];
  for (const candidate of [record?.id, record?.workspaceId, record?.workspaceListId]) {
    const trimmed = readTrimmed(candidate);
    if (trimmed.length > 0 && !ids.includes(trimmed)) {
      ids.push(trimmed);
    }
  }
  return ids;
}

function indexWorkspaceIds(normalizedPath, entry, ids) {
  for (const id of ids) {
    entry.workspaceIds.add(id);
    pathByWorkspaceId.set(id, normalizedPath);
  }
}

function resolveOrchestrationRunId(record) {
  const fromRecord = readTrimmed(record?.orchestrationRunId);
  if (fromRecord.length > 0) return fromRecord;
  const fromEnv = readTrimmed(process.env.ORCA_ORCHESTRATION_RUN_ID);
  return fromEnv.length > 0 ? fromEnv : undefined;
}

function findDirectParentId(record) {
  const candidates = [
    record?.parentId,
    record?.parentWorkspaceId,
    record?.parentWorktreeId,
    record?.worktree?.parentId,
    record?.lineage?.parentWorktreeId,
  ];
  for (const candidate of candidates) {
    const trimmed = readTrimmed(candidate);
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

function findMatchingParentCandidate(candidates, projectFolder, normalizedSelf) {
  const folderKey = projectFolder.toLowerCase();
  for (const candidate of candidates) {
    if (!isLocalWorkspace(candidate)) continue;
    const candidatePath = readTrimmed(candidate.path);
    if (normalizeWorkspacePath(candidatePath) === normalizedSelf) continue;
    if (isUnderOrcaWorkspaces(candidatePath)) continue;

    const names = [
      readTrimmed(candidate.name),
      readTrimmed(candidate.project),
      deriveWorkspaceName('', candidatePath),
    ];
    if (names.some((n) => n.length > 0 && n.toLowerCase() === folderKey)) {
      return candidate;
    }
  }
  return null;
}

export function resolveWorkspaceParent(record, context = {}) {
  const workspaces = Array.isArray(context.workspaces) ? context.workspaces : [];
  const projects = Array.isArray(context.projects) ? context.projects : [];
  const rawPath = readTrimmed(record?.path);
  const normalizedSelf = normalizeWorkspacePath(rawPath);

  if (record?.kind === 'folder') {
    return { role: 'project', parentPath: null, source: 'kind-folder', orphan: false };
  }

  // Tier 1: Direct parent link field if exposed by Orca host.
  const directParentId = findDirectParentId(record);
  if (directParentId.length > 0) {
    const parentWs = workspaces.find((item) => collectWorkspaceIds(item).includes(directParentId));
    if (parentWs && isLocalWorkspace(parentWs)) {
      const parentPath = readTrimmed(parentWs.path);
      if (normalizeWorkspacePath(parentPath) !== normalizedSelf) {
        return { role: 'worker', parentPath, source: 'parent-field', orphan: false };
      }
    }
  }

  // Tier 2: Match project.list via projectId or project name (Host API 1.7+).
  const recordProjectId = readTrimmed(record?.projectId);
  const recordProjectName = readTrimmed(record?.project);
  if (recordProjectId.length > 0 || recordProjectName.length > 0) {
    const matchedProject =
      projects.find((p) => recordProjectId.length > 0 && readTrimmed(p?.id) === recordProjectId) ??
      projects.find(
        (p) =>
          recordProjectName.length > 0 &&
          readTrimmed(p?.name).toLowerCase() === recordProjectName.toLowerCase(),
      );
    if (matchedProject && isLocalWorkspace(matchedProject)) {
      const projectPath = readTrimmed(matchedProject.path);
      if (normalizeWorkspacePath(projectPath) === normalizedSelf) {
        return { role: 'project', parentPath: null, source: 'project-root', orphan: false };
      }
      return { role: 'worker', parentPath: projectPath, source: 'project-list', orphan: false };
    }
  }

  // Tier 3: Sibling parent in workspace.list sharing projectId or project name.
  if (recordProjectId.length > 0 || recordProjectName.length > 0) {
    const siblingParent = workspaces.find((w) => {
      if (!isLocalWorkspace(w)) return false;
      const wPath = readTrimmed(w.path);
      if (normalizeWorkspacePath(wPath) === normalizedSelf) return false;
      if (isUnderOrcaWorkspaces(wPath)) return false;
      if (recordProjectId.length > 0 && readTrimmed(w.projectId) === recordProjectId) return true;
      return (
        recordProjectName.length > 0 &&
        readTrimmed(w.project).toLowerCase() === recordProjectName.toLowerCase()
      );
    });
    if (siblingParent) {
      return {
        role: 'worker',
        parentPath: readTrimmed(siblingParent.path),
        source: 'sibling-project',
        orphan: false,
      };
    }
  }

  // Tier 4: Path convention fallback (<...>/orca/workspaces/<ProjectFolder>/<name>).
  const parsedWorktree = extractOrcaWorktreeFolder(rawPath);
  if (parsedWorktree) {
    const parentCandidate =
      findMatchingParentCandidate(projects, parsedWorktree.projectFolder, normalizedSelf) ??
      findMatchingParentCandidate(workspaces, parsedWorktree.projectFolder, normalizedSelf);
    if (parentCandidate) {
      return {
        role: 'worker',
        parentPath: readTrimmed(parentCandidate.path),
        source: 'path-fallback',
        orphan: false,
      };
    }
    return { role: 'worker', parentPath: null, source: 'orphan', orphan: true };
  }

  if (record?.isMainWorktree === false) {
    return { role: 'worker', parentPath: null, source: 'orphan', orphan: true };
  }

  return { role: 'project', parentPath: null, source: 'standalone', orphan: false };
}

function logIntakeFailure(orca, actionLabel, targetLabel, res) {
  if (res.status === 0) {
    lastHealthOk = false;
    if (!intakeOfflineLogged) {
      intakeOfflineLogged = true;
      safeLog(orca, `${actionLabel} offline (${res.error ?? 'intake unreachable'})`);
    }
    return;
  }
  intakeOfflineLogged = false;
  safeLog(orca, `${actionLabel} failed for '${targetLabel}': ${res.error ?? `status ${res.status}`}`);
}

async function registerWorkspaceRecord(orca, record, context = {}) {
  if (!isLocalWorkspace(record)) return null;
  if (isPersonalOwnerRecord(record)) return null;

  const rawPath = readTrimmed(record.path);
  const normalizedPath = normalizeWorkspacePath(rawPath);
  if (normalizedPath.length === 0) return null;

  const ids = collectWorkspaceIds(record);
  const existing = registeredByPath.get(normalizedPath);
  if (existing) {
    indexWorkspaceIds(normalizedPath, existing, ids);
    return existing;
  }

  const pending = inFlightByPath.get(normalizedPath);
  if (pending) {
    const settled = await pending;
    if (settled) {
      indexWorkspaceIds(normalizedPath, settled, ids);
    }
    return settled;
  }

  const resolution = resolveWorkspaceParent(record, context);
  if (resolution.parentPath && isPersonalOwnerRecord({ path: resolution.parentPath })) {
    return null;
  }
  if (resolution.orphan && !orphanLoggedPaths.has(normalizedPath)) {
    orphanLoggedPaths.add(normalizedPath);
    safeLog(orca, `orphan-worktree ${rawPath}`);
  }

  const parentNormalized = resolution.parentPath
    ? normalizeWorkspacePath(resolution.parentPath)
    : '';
  const parentTracked = parentNormalized ? registeredByPath.get(parentNormalized) : undefined;
  const parentProjectId = parentTracked?.projectId ?? undefined;

  const name = resolveWorkspaceDisplayName(record, resolution, rawPath, normalizedPath, context);
  const orchestrationRunId = resolveOrchestrationRunId(record);

  const task = (async () => {
    try {
      const res = await registerProject({
        name,
        path: rawPath,
        role: resolution.role,
        ...(resolution.parentPath ? { parentPath: resolution.parentPath } : {}),
        ...(parentProjectId ? { parentProjectId } : {}),
        ...(orchestrationRunId ? { orchestrationRunId } : {}),
      });
      if (!res.ok) {
        if (res.status === 0 && context.pass) context.pass.aborted = true;
        logIntakeFailure(orca, 'registerProject', rawPath, res);
        return null;
      }

      intakeOfflineLogged = false;
      let storedProjectId = null;
      let storedWorkspaceId = null;
      if (resolution.role === 'worker') {
        storedProjectId = res.projectId ?? parentProjectId ?? null;
        storedWorkspaceId =
          res.workspaceId ??
          (res.id && res.id !== storedProjectId ? res.id : null) ??
          ids[0] ??
          null;
      } else {
        storedProjectId = res.projectId ?? res.id ?? ids[0] ?? name;
        storedWorkspaceId = res.workspaceId ?? null;
      }

      const entry = {
        role: resolution.role,
        projectId: storedProjectId,
        workspaceId: storedWorkspaceId,
        parentPath: resolution.parentPath,
        workspaceIds: new Set(ids),
        path: rawPath,
        name,
      };
      entry.registeredAt = performance.now();
      registeredByPath.set(normalizedPath, entry);
      scheduleOwnershipPersist();
      indexWorkspaceIds(normalizedPath, entry, ids);
      return entry;
    } catch (err) {
      safeLog(
        orca,
        `registerProject error for '${rawPath}': ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      inFlightByPath.delete(normalizedPath);
    }
  })();

  inFlightByPath.set(normalizedPath, task);
  return task;
}

function removeTrackedRecord(normalizedPath, tracked, extraIds) {
  if (normalizedPath && registeredByPath.has(normalizedPath)) {
    registeredByPath.delete(normalizedPath);
    scheduleOwnershipPersist();
  }
  if (tracked) {
    for (const id of tracked.workspaceIds) {
      pathByWorkspaceId.delete(id);
    }
  }
  for (const id of extraIds) {
    pathByWorkspaceId.delete(id);
  }
}

async function unregisterTrackedEntry(orca, tracked, fallbackId = '') {
  if (isPersonalOwnerRecord(tracked) || isPersonalOwnerRecord({ id: fallbackId })) {
    return;
  }
  const isWorker = tracked?.role === 'worker' && tracked?.projectId && tracked?.workspaceId;
  try {
    if (isWorker) {
      const res = await unregisterWorkspace(tracked.projectId, tracked.workspaceId);
      if (res.ok) {
        intakeOfflineLogged = false;
      } else if (!res.notFound) {
        logIntakeFailure(
          orca,
          'unregisterWorkspace',
          `${tracked.projectId}/${tracked.workspaceId}`,
          res,
        );
      }
      return;
    }

    const targetProjectId = readTrimmed(tracked?.projectId) || readTrimmed(fallbackId);
    if (targetProjectId.length === 0) return;

    const res = await unregisterProject(targetProjectId);
    if (res.ok) {
      intakeOfflineLogged = false;
    } else if (!res.notFound) {
      logIntakeFailure(orca, 'unregisterProject', targetProjectId, res);
    }
  } catch (err) {
    safeLog(
      orca,
      `unregister error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function unregisterWorkspaceEvent(orca, event) {
  if (isPersonalOwnerRecord(event)) return;
  const ids = collectWorkspaceIds(event);
  let normalizedPath = normalizeWorkspacePath(event?.path);
  if (normalizedPath.length === 0) {
    for (const id of ids) {
      const mapped = pathByWorkspaceId.get(id);
      if (mapped) {
        normalizedPath = mapped;
        break;
      }
    }
  }

  const tracked = normalizedPath.length > 0 ? registeredByPath.get(normalizedPath) : undefined;
  removeTrackedRecord(normalizedPath, tracked, ids);
  await unregisterTrackedEntry(orca, tracked, ids[0] ?? '');
}

async function listOrcaWorkspaces(orca) {
  if (!orca?.host?.has?.('workspace.list')) {
    return { supported: false, ok: true, workspaces: [], truncated: false };
  }
  try {
    const result = await orca.host.call('workspace.list');
    return {
      supported: true,
      ok: true,
      workspaces: Array.isArray(result?.workspaces) ? result.workspaces : [],
      truncated: result?.truncated === true,
    };
  } catch (err) {
    safeLog(orca, `workspace.list failed: ${err instanceof Error ? err.message : String(err)}`);
    return { supported: true, ok: false, workspaces: [], truncated: false };
  }
}

async function listOrcaProjects(orca) {
  if (!orca?.host?.has?.('project.list')) {
    return { supported: false, ok: true, projects: [], truncated: false };
  }
  try {
    const result = await orca.host.call('project.list');
    return {
      supported: true,
      ok: true,
      projects: Array.isArray(result?.projects) ? result.projects : [],
      truncated: result?.truncated === true,
    };
  } catch (err) {
    safeLog(orca, `project.list failed: ${err instanceof Error ? err.message : String(err)}`);
    return { supported: true, ok: false, projects: [], truncated: false };
  }
}

async function fetchHostContext(orca) {
  const [wsRes, projRes] = await Promise.all([
    listOrcaWorkspaces(orca),
    listOrcaProjects(orca),
  ]);
  // Keys are realpath-based, so they are only valid for one view of the host state.
  pathKeyCache.clear();

  const projectListFailed = projRes.supported && (!projRes.ok || projRes.projects.length === 0);
  const workspaceListFailed = wsRes.supported && !wsRes.ok;
  const skipPass = projectListFailed || workspaceListFailed;

  if (projectListFailed && projRes.ok) {
    safeLog(orca, 'project.list returned empty; skipping sync/reconcile pass');
  }

  const workspaces = skipPass
    ? []
    : visibleWorkspaces(wsRes.workspaces, projRes.projects, {
        projectListSupported: projRes.supported,
      });

  return {
    workspaces,
    projects: projRes.projects,
    projectListSupported: projRes.supported,
    truncated: wsRes.truncated || projRes.truncated,
    workspacesTruncated: wsRes.truncated,
    projectsTruncated: projRes.truncated,
    skipPass,
  };
}

/**
 * Orca keeps a hidden project's workspaces in `workspace.list` after Remove Project; only
 * `project.list` marks it `hidden`. Mirror the sidebar the owner sees: drop those rows, so a
 * removed project never comes back on the next sync or reconcile.
 */
function visibleWorkspaces(workspaces, projects, { projectListSupported = false } = {}) {
  const rows = Array.isArray(projects) ? projects : [];
  // Older hosts expose no project.list; without it there is nothing to filter against.
  if (!projectListSupported) return workspaces;
  // Fail closed when project.list is supported but empty: never let hidden rows pass through.
  if (rows.length === 0) return [];
  const known = new Map(rows.map((project) => [String(project?.id ?? ''), project]));
  const hiddenKeys = rows
    .filter((project) => project?.hidden === true)
    .map((project) => normalizePathKey(project.path))
    .filter((key) => key.length > 0);
  const kept = new Set(rows.filter((project) => project?.hidden !== true).map((project) => String(project?.id ?? '')));
  return (Array.isArray(workspaces) ? workspaces : []).filter((workspace) => {
    if (isPersonalOwnerRecord(workspace)) return false;
    const projectId = String(workspace?.projectId ?? '');
    // A workspace whose project Orca does not list (or lists as hidden) is one the owner
    // removed from the sidebar; workspace.list keeps returning it, so drop it here.
    if (projectId.length === 0 || !known.has(projectId) || !kept.has(projectId)) return false;
    const key = normalizePathKey(workspace?.path ?? workspace?.rootPath);
    return !hiddenKeys.some((hiddenKey) => isInsidePath(key, hiddenKey));
  });
}

const REGISTER_CONCURRENCY = 4;

async function runPool(items, limit, fn) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(lanes);
}

// Parents register before their workers (workers read the parent's projectId); within a phase
// a small window runs concurrently. The first transport failure stops the rest of the pass:
// the intake is down, and every further attempt would only wait out the socket timeout.
async function registerRecords(orca, records, context) {
  const pass = { aborted: false };
  const nameIndex = buildNameIndex(records, context);
  const passContext = { ...context, pass, nameIndex };
  const projectRecords = [];
  const workerRecords = [];
  for (const ws of records) {
    const resolution = resolveWorkspaceParent(ws, context);
    if (resolution.role === 'worker') workerRecords.push(ws);
    else projectRecords.push(ws);
  }
  const register = async (ws) => {
    if (pass.aborted) return;
    await registerWorkspaceRecord(orca, ws, passContext);
  };
  await runPool(projectRecords, REGISTER_CONCURRENCY, register);
  await runPool(workerRecords, REGISTER_CONCURRENCY, register);
}

async function syncOpenWorkspaces(orca, options = {}) {
  const health = options.precheckedHealth ?? (await checkHealth());
  lastHealthOk = health.ok;
  if (!health.ok) {
    // Unreachable intake is logged once (shared with registration); a 5xx skips silently.
    if (health.status === 0) logIntakeFailure(orca, 'registerProject', '/health', health);
    return;
  }
  const context = await fetchHostContext(orca);
  if (context.skipPass) return;
  await registerRecords(orca, context.workspaces, context);
}

export function normalizePathKey(value) {
  const raw = String(value ?? '').trim();
  if (raw.length === 0) return '';
  const cached = pathKeyCache.get(raw);
  if (cached !== undefined) return cached;
  let resolved = raw;
  try {
    resolved = fs.realpathSync.native(raw);
  } catch {
    // Not on disk (or unreadable): compare the path as written.
  }
  const key = resolved.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
  pathKeyCache.set(raw, key);
  return key;
}

function collectOrcaPathKeys(context) {
  const keys = new Set();
  const add = (value) => {
    const key = normalizePathKey(value);
    if (key.length > 0) keys.add(key);
  };
  for (const ws of context.workspaces) {
    add(ws?.path);
    add(ws?.rootPath);
    add(ws?.worktreePath);
  }
  for (const project of context.projects) {
    if (project?.hidden === true) continue;
    add(project?.path);
    add(project?.rootPath);
    add(project?.folder);
    add(project?.repoPath);
  }
  return keys;
}

function isInsidePath(childKey, parentKey) {
  return (
    childKey === parentKey ||
    childKey.startsWith(parentKey + '\\') ||
    parentKey.startsWith(childKey + '\\')
  );
}

/**
 * Drops registry rows whose workspace paths no longer exist in Orca. Orca is the owner of the
 * project list, so a project removed there (or removed while the plugin was not running, so no
 * `workspace.removed` event was delivered) must not survive in AntiFan. Paths that nest inside
 * a live Orca workspace (the orca/workspaces worker folders) and paths known through the
 * parent resolution are kept.
 */
async function runReconcileRegistryPass(orca, context = null, gen = lifecycleGeneration, options = {}) {
  const health = options.precheckedHealth ?? (await checkHealth());
  if (gen !== lifecycleGeneration) return;
  const prevHealthOk = lastHealthOk;
  lastHealthOk = health.ok;
  if (!health.ok) return;
  if (!options.precheckedHealth && prevHealthOk === false) {
    await syncOpenWorkspaces(orca, { precheckedHealth: health });
    if (gen !== lifecycleGeneration) return;
  }
  const hostContext = context ?? (await fetchHostContext(orca));
  if (gen !== lifecycleGeneration) return;
  if (hostContext.skipPass) return;

  const listStartedAtMs = performance.now();
  const listed = await listProjects();
  if (gen !== lifecycleGeneration) return;
  if (!listed.ok) {
    if (listed.status !== 0) logIntakeFailure(orca, 'reconcile', '/projects', listed);
    return;
  }

  const knownKeys = collectOrcaPathKeys(hostContext);
  for (const workspace of hostContext.workspaces) {
    const resolution = resolveWorkspaceParent(workspace, hostContext);
    const parentKey = normalizePathKey(resolution.parentPath);
    if (parentKey.length > 0) knownKeys.add(parentKey);
  }

  const listStartedAt = listStartedAtMs;
  if (hostContext.truncated) {
    const sources = [
      hostContext.workspacesTruncated ? 'workspace.list' : null,
      hostContext.projectsTruncated ? 'project.list' : null,
    ].filter(Boolean);
    safeLog(
      orca,
      `reconcile: skipping deletion pass because host response was truncated (${sources.join(', ')})`,
    );
  } else if (knownKeys.size > 0) {
    const knownKeyList = [...knownKeys];

    // The registry is shared with native AntiFan projects (customer stores, app folders,
    // browser sessions). Reconcile may ONLY delete rows this plugin itself registered —
    // anything else is foreign state and must survive even when no Orca path matches it.
    const ownedProjectIds = new Set(
      [...registeredByPath.values()].map((entry) => entry.projectId).filter(Boolean),
    );

    for (const record of listed.projects) {
      if (gen !== lifecycleGeneration) return;
      if (isPersonalOwnerRecord(record)) continue;
      const projectId = readTrimmed(record?.project?.id);
      if (projectId.length === 0) continue;
      if (!ownedProjectIds.has(projectId)) continue;
      const rootKeys = (Array.isArray(record?.workspaces) ? record.workspaces : [])
        .map((workspace) => normalizePathKey(workspace?.rootPath))
        .filter((key) => key.length > 0);
      if (rootKeys.length === 0) continue;
      const kept = rootKeys.some((rootKey) =>
        knownKeyList.some((knownKey) => isInsidePath(rootKey, knownKey)),
      );
      if (kept) continue;

      const name = readTrimmed(record?.project?.name) || projectId;
      const res = await unregisterProject(projectId);
      if (gen !== lifecycleGeneration) return;
      if (res.ok || res.notFound) {
        const tracked = [...registeredByPath.entries()].filter(([, entry]) => entry.projectId === projectId);
        for (const [trackedPath, entry] of tracked) {
          removeTrackedRecord(trackedPath, entry, [...entry.workspaceIds]);
        }
        safeLog(orca, `reconciled removed project ${name}`);
      } else {
        logIntakeFailure(orca, 'reconcile', projectId, res);
      }
    }
  } else {
    return;
  }

  // Re-register what should exist but does not: rows lost while AntiFan was offline or wiped.
  // Untracked-and-absent workspaces are plain Orca state and registered like a sync would.
  // A tracked entry whose row vanished is dropped first so it can register again; entries
  // registered after the listing began are skipped, the listing cannot have seen them.
  // This also heals the tail of the debounced ownership file a crash may have lost.
  const registryKeys = new Set();
  for (const record of listed.projects) {
    for (const workspace of Array.isArray(record?.workspaces) ? record.workspaces : []) {
      const key = normalizePathKey(workspace?.rootPath);
      if (key.length > 0) registryKeys.add(key);
    }
    for (const value of [record?.project?.path, record?.project?.rootPath]) {
      const key = normalizePathKey(value);
      if (key.length > 0) registryKeys.add(key);
    }
  }
  const missing = [];
  for (const workspace of hostContext.workspaces) {
    if (!isLocalWorkspace(workspace)) continue;
    if (isPersonalOwnerRecord(workspace)) continue;
    const rawPath = readTrimmed(workspace?.path ?? workspace?.rootPath);
    const key = normalizePathKey(rawPath);
    if (key.length === 0 || registryKeys.has(key)) continue;
    const normalizedPath = normalizeWorkspacePath(rawPath);
    const tracked = registeredByPath.get(normalizedPath);
    if (tracked) {
      if ((tracked.registeredAt ?? 0) >= listStartedAt) continue;
      removeTrackedRecord(normalizedPath, tracked, []);
    }
    missing.push(workspace);
  }
  if (missing.length > 0 && gen === lifecycleGeneration) {
    await registerRecords(orca, missing, hostContext);
  }
}

// Single-flight reconcile guard: overlapping event/timer triggers coalesce into at most
// one trailing pass after the in-flight pass completes.
function reconcileRegistry(orca, context = null, options = {}) {
  const gen = lifecycleGeneration;
  if (reconcileInFlight && reconcileInFlightGeneration === gen) {
    reconcilePending = true;
    reconcilePendingOrca = orca;
    return reconcileInFlight;
  }

  const loop = (async () => {
    let nextOrca = orca;
    let nextContext = context;
    let nextOptions = options;
    try {
      while (true) {
        reconcilePending = false;
        reconcilePendingOrca = null;
        await runReconcileRegistryPass(nextOrca, nextContext, gen, nextOptions);
        if (!reconcilePending || gen !== lifecycleGeneration) break;
        nextOrca = reconcilePendingOrca ?? nextOrca;
        nextContext = null;
        nextOptions = {};
      }
    } finally {
      if (reconcileInFlight === loop) {
        reconcileInFlight = null;
        reconcileInFlightGeneration = 0;
        reconcilePending = false;
        reconcilePendingOrca = null;
      }
    }
  })();

  reconcileInFlight = loop;
  reconcileInFlightGeneration = gen;
  return loop;
}

export const RECONCILE_INTERVAL_MS = 300_000;
export const HEALTH_PROBE_INTERVAL_MS = 10_000;
let reconcileTimer = null;

// Lightweight /health probe to detect AntiFan restarts without paying full reconcile cost:
// steady pass and fail ticks are no-ops; a fail -> pass transition refills immediately.
export async function probeIntakeHealth(orca) {
  if (healthProbeInFlight) return healthProbeInFlight;
  const gen = lifecycleGeneration;
  const task = (async () => {
    const health = await checkHealth();
    if (gen !== lifecycleGeneration) return { ok: health.ok, recovered: false };
    const prev = lastHealthOk;
    lastHealthOk = health.ok;
    if (!health.ok) {
      return { ok: false, recovered: false };
    }
    if (prev === false) {
      safeLog(orca, 'intake health recovered; running sync and reconcile');
      await syncOpenWorkspaces(orca, { precheckedHealth: health });
      if (gen !== lifecycleGeneration) return { ok: true, recovered: true };
      await reconcileRegistry(orca, null, { precheckedHealth: health });
      return { ok: true, recovered: true };
    }
    return { ok: true, recovered: false };
  })().finally(() => {
    if (healthProbeInFlight === task) {
      healthProbeInFlight = null;
    }
  });
  healthProbeInFlight = task;
  return task;
}

function startHealthProbeTimer(orca) {
  stopHealthProbeTimer();
  healthProbeTimer = setInterval(() => {
    void probeIntakeHealth(orca).catch((err) => {
      safeLog(orca, `health probe error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, HEALTH_PROBE_INTERVAL_MS);
  healthProbeTimer.unref?.();
}

function stopHealthProbeTimer() {
  if (healthProbeTimer) {
    clearInterval(healthProbeTimer);
    healthProbeTimer = null;
  }
}

function startReconcileTimer(orca) {
  stopHealthProbeTimer();
  stopReconcileTimer();
  reconcileTimer = setInterval(() => {
    void reconcileRegistry(orca).catch((err) => {
      safeLog(orca, `reconcile error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();
}

function stopReconcileTimer() {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
}

async function handleWorkspaceChanged(orca, event) {
  const workspaceId = readTrimmed(event?.context?.workspaceId);
  if (workspaceId.length === 0) return;
  if (pathByWorkspaceId.has(workspaceId)) return;

  const displayName = readTrimmed(event?.context?.displayName);
  const context = await fetchHostContext(orca);
  if (context.skipPass) return;
  const match = context.workspaces.find((item) => readTrimmed(item?.id) === workspaceId);
  if (!match) return;

  await registerWorkspaceRecord(
    orca,
    {
      ...match,
      name: displayName || match.name,
    },
    context,
  );
}

async function readFocusedWorkspaceContext(orca) {
  if (!orca?.host?.has?.('workspace.readContext')) return null;
  try {
    const ctx = await orca.host.call('workspace.readContext');
    return ctx && typeof ctx === 'object' ? ctx : null;
  } catch (err) {
    safeLog(orca, `workspace.readContext failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function openFocusedWorkspaceTab(orca) {
  const ctx = await readFocusedWorkspaceContext(orca);
  const workspaceId = readTrimmed(ctx?.workspaceId);
  if (workspaceId.length === 0) {
    safeLog(orca, 'openTab: no focused workspace');
    return 'Chưa có workspace đang chọn để mở tab Web AntiFan.';
  }
  if (isPersonalOwnerRecord(ctx)) {
    safeLog(orca, `openTab: blocked personal owner workspace '${workspaceId}'`);
    return 'Project "For Me" là không gian cá nhân được khoá khỏi Orca.';
  }

  let normalizedPath = pathByWorkspaceId.get(workspaceId) ?? '';
  let tracked = normalizedPath ? registeredByPath.get(normalizedPath) : undefined;

  if (!tracked) {
    const context = await fetchHostContext(orca);
    const match = context.skipPass
      ? null
      : context.workspaces.find((item) => collectWorkspaceIds(item).includes(workspaceId));
    if (match && isLocalWorkspace(match)) {
      normalizedPath = normalizeWorkspacePath(match.path);
      tracked = normalizedPath ? registeredByPath.get(normalizedPath) : undefined;
      if (!tracked) {
        const resolution = resolveWorkspaceParent(match, context);
        if (resolution.parentPath) {
          const parentNorm = normalizeWorkspacePath(resolution.parentPath);
          if (!registeredByPath.has(parentNorm)) {
            const parentMatch = context.workspaces.find(
              (item) => isLocalWorkspace(item) && normalizeWorkspacePath(item.path) === parentNorm,
            );
            if (parentMatch) {
              await registerWorkspaceRecord(orca, parentMatch, context);
            }
          }
        }
        tracked = await registerWorkspaceRecord(
          orca,
          {
            ...match,
            name: readTrimmed(ctx?.displayName) || match.name,
          },
          context,
        );
      }
    }
  }

  if (!tracked || !tracked.projectId) {
    if (!intakeOfflineLogged) {
      safeLog(orca, `openTab: workspace '${workspaceId}' is not registered`);
    }
    return 'Workspace hiện tại chưa được đăng ký với AntiFan Web Hub.';
  }

  const targetWorkspaceId =
    tracked.role === 'worker' && readTrimmed(tracked.workspaceId).length > 0
      ? tracked.workspaceId
      : undefined;

  const res = await openProjectTab(tracked.projectId, targetWorkspaceId);
  if (res.ok && res.opened) {
    intakeOfflineLogged = false;
    return `Đã mở tab Web AntiFan cho '${tracked.name}'.`;
  }
  if (res.status === 409) {
    intakeOfflineLogged = false;
    safeLog(orca, `openProjectTab conflict (409) for '${tracked.path}' (${tracked.projectId})`);
    return `AntiFan chưa mở project/workspace '${tracked.name}' (409).`;
  }

  logIntakeFailure(orca, 'openProjectTab', tracked.path, res);
  return `Không thể mở tab Web AntiFan cho '${tracked.name}': ${res.error ?? 'lỗi không xác định'}.`;
}

function disposeListeners() {
  while (disposables.length > 0) {
    const item = disposables.pop();
    try {
      item?.dispose?.();
    } catch {
      // Ignore disposal errors during shutdown.
    }
  }
}

function clearTrackedState() {
  cancelOwnershipFlush();
  registeredByPath.clear();
  pathByWorkspaceId.clear();
  inFlightByPath.clear();
  orphanLoggedPaths.clear();
  pathKeyCache.clear();
  intakeOfflineLogged = false;
  lastHealthOk = null;
}

export default async function activate(orca) {
  lifecycleGeneration += 1;
  reconcilePending = false;
  reconcilePendingOrca = null;
  disposeListeners();
  clearTrackedState();
  loadOwnership();
  isActivated = true;

  disposables.push(
    orca.events.on('workspace.created', async (event) => {
      const context = await fetchHostContext(orca);
      if (context.skipPass) return;
      const eventIds = collectWorkspaceIds(event);
      const fromList = context.workspaces.find((item) =>
        collectWorkspaceIds(item).some((id) => eventIds.includes(id)),
      );
      await registerWorkspaceRecord(
        orca,
        fromList ?? {
          id: event?.workspaceListId ?? event?.workspaceId,
          workspaceId: event?.workspaceId,
          workspaceListId: event?.workspaceListId,
          kind: event?.kind,
          path: event?.path,
          hostId: 'local',
        },
        context,
      );
    }),
  );

  disposables.push(
    orca.events.on('workspace.removed', async (event) => {
      await unregisterWorkspaceEvent(orca, event);
      await reconcileRegistry(orca);
    }),
  );

  disposables.push(
    orca.events.on('workspace.changed', async (event) => {
      await handleWorkspaceChanged(orca, event);
    }),
  );

  if (orca?.commands?.register) {
    disposables.push(
      orca.commands.register('antifan-hub.openTab', async () => openFocusedWorkspaceTab(orca)),
    );
  }

  startReconcileTimer(orca);
  startHealthProbeTimer(orca);
  // Never block plugin readiness on a full Orca sync: 100+ workspaces exceed the host's
  // readiness budget. Tests await activationSettled() instead of the promise racing them.
  activationSettled = (async () => {
    await syncOpenWorkspaces(orca);
    await reconcileRegistry(orca);
  })().catch((err) => {
    console.warn('[antifan-hub] initial sync failed:', err instanceof Error ? err.message : String(err));
  });
  await Promise.race([activationSettled, new Promise((resolve) => setTimeout(resolve, 1500))]);
}

let activationSettled = Promise.resolve();
export function whenActivationSettled() {
  return activationSettled;
}

export async function deactivate() {
  lifecycleGeneration += 1;
  reconcilePending = false;
  reconcilePendingOrca = null;
  stopHealthProbeTimer();
  stopReconcileTimer();
  disposeListeners();
  // Rows stay registered across Orca restarts/reloads; reconcile owns deletion when Orca
  // actually removes workspaces. Flush ownership before clearing state so the next run keeps
  // track of rows this plugin owns.
  if (isActivated || ownershipFlushTimer !== null) {
    flushOwnership();
  }
  isActivated = false;
  clearTrackedState();
}
