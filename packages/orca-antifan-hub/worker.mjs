import * as path from 'node:path';
import {
  DEFAULT_REGISTRY_PORT,
  REGISTRY_HOST,
  REGISTRY_PORT_ENV,
  createRegistryClient,
  registerProject,
  resolveRegistryPort,
  unregisterProject,
} from './src/registry-client.mjs';

export {
  DEFAULT_REGISTRY_PORT,
  REGISTRY_HOST,
  REGISTRY_PORT_ENV,
  createRegistryClient,
  registerProject,
  resolveRegistryPort,
  unregisterProject,
};

const WSL_PATH_RE = /^(?:\\\\|\/\/)wsl(?:\.localhost|\$)[\\/]/i;
const WINDOWS_DRIVE_OR_UNC_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

const disposables = [];
const registeredByPath = new Map();
const pathByWorkspaceId = new Map();
const inFlightByPath = new Map();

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

async function registerWorkspaceRecord(orca, record) {
  if (!isLocalWorkspace(record)) return null;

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

  const name = deriveWorkspaceName(record.name ?? record.displayName, rawPath);
  const orchestrationRunId = resolveOrchestrationRunId(record);

  const task = (async () => {
    try {
      const res = await registerProject({
        name,
        path: rawPath,
        ...(orchestrationRunId ? { orchestrationRunId } : {}),
      });
      if (!res.ok) {
        safeLog(orca, `registerProject failed for '${rawPath}': ${res.error ?? `status ${res.status}`}`);
        return null;
      }

      const registryId = res.id ?? ids[0] ?? name;
      const entry = {
        registryId,
        workspaceIds: new Set(ids),
        path: rawPath,
        name,
      };
      registeredByPath.set(normalizedPath, entry);
      indexWorkspaceIds(normalizedPath, entry, ids);
      return entry;
    } catch (err) {
      safeLog(orca, `registerProject error for '${rawPath}': ${err instanceof Error ? err.message : String(err)}`);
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

async function unregisterWorkspaceEvent(orca, event) {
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
  const targetId = tracked?.registryId ?? ids[0] ?? '';
  removeTrackedRecord(normalizedPath, tracked, ids);

  if (targetId.length === 0) return;

  try {
    const res = await unregisterProject(targetId);
    if (!res.ok && !res.notFound) {
      safeLog(orca, `unregisterProject failed for '${targetId}': ${res.error ?? `status ${res.status}`}`);
    }
  } catch (err) {
    safeLog(orca, `unregisterProject error for '${targetId}': ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function listOrcaWorkspaces(orca) {
  if (!orca?.host?.has?.('workspace.list')) return [];
  try {
    const result = await orca.host.call('workspace.list');
    return Array.isArray(result?.workspaces) ? result.workspaces : [];
  } catch (err) {
    safeLog(orca, `workspace.list failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

async function syncOpenWorkspaces(orca) {
  const workspaces = await listOrcaWorkspaces(orca);
  for (const ws of workspaces) {
    await registerWorkspaceRecord(orca, ws);
  }
}

async function handleWorkspaceChanged(orca, event) {
  const workspaceId = readTrimmed(event?.context?.workspaceId);
  if (workspaceId.length === 0) return;
  if (pathByWorkspaceId.has(workspaceId)) return;

  const displayName = readTrimmed(event?.context?.displayName);
  const workspaces = await listOrcaWorkspaces(orca);
  const match = workspaces.find((item) => readTrimmed(item?.id) === workspaceId);
  if (!match) return;

  await registerWorkspaceRecord(orca, {
    ...match,
    name: displayName || match.name,
  });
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
  registeredByPath.clear();
  pathByWorkspaceId.clear();
  inFlightByPath.clear();
}

export default async function activate(orca) {
  disposeListeners();
  clearTrackedState();

  disposables.push(
    orca.events.on('workspace.created', async (event) => {
      await registerWorkspaceRecord(orca, {
        id: event?.workspaceListId ?? event?.workspaceId,
        workspaceId: event?.workspaceId,
        workspaceListId: event?.workspaceListId,
        path: event?.path,
        hostId: 'local',
      });
    }),
  );

  disposables.push(
    orca.events.on('workspace.removed', async (event) => {
      await unregisterWorkspaceEvent(orca, event);
    }),
  );

  disposables.push(
    orca.events.on('workspace.changed', async (event) => {
      await handleWorkspaceChanged(orca, event);
    }),
  );

  await syncOpenWorkspaces(orca);
}

export async function deactivate() {
  disposeListeners();
  const entries = [...registeredByPath.values()];
  clearTrackedState();

  if (entries.length === 0) return;
  await Promise.allSettled(entries.map((entry) => unregisterProject(entry.registryId)));
}
