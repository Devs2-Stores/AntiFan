import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  isControlPlaneId,
  makeControlPlaneId,
  type ProjectRecord,
  type WorkspaceRecord,
} from '../../shared/control-plane-contracts';
import type { ProjectRegistry } from './project-registry';
import type { WorkspaceCapsule, WorkspaceCapsuleManager } from './workspace-capsule';

export interface AutoProjectDeps {
  readonly registry: ProjectRegistry;
  readonly capsules: WorkspaceCapsuleManager;
  readonly dataRoot: string;
}

export interface AutoProjectResult {
  readonly projectId: string;
  readonly workspaceId: string;
  /** A new capsule, project and workspace were minted for this folder. */
  readonly created: boolean;
  /** An existing capsule was re-affiliated or its closed project was reopened. */
  readonly reopened: boolean;
}

function canonicalFolderPath(folder: string): string {
  const resolved = path.resolve(folder);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/** Path key for comparing workspace roots the way the registry does (case-insensitive on Windows). */
function folderKey(folder: string): string {
  const resolved = canonicalFolderPath(folder);
  const stripped = /^[A-Za-z]:[\\/]+$/.test(resolved)
    ? `${resolved.slice(0, 2)}\\`
    : (resolved.replace(/[\\/]+$/, '') || path.parse(resolved).root);
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

type AffiliatedCapsule = WorkspaceCapsule & { projectId: string; workspaceId: string };

/**
 * Finds the deepest ancestor capsule (longest workspace root enclosing `targetKey`)
 * that carries a valid non-default project/workspace affiliation. Returns `undefined`
 * if the deepest matching root has multiple distinct projectIds (ambiguous owner).
 */
function findBestAncestorCapsule(
  capsules: WorkspaceCapsuleManager,
  targetKey: string,
): AffiliatedCapsule | undefined {
  const byRootKey = new Map<string, AffiliatedCapsule[]>();
  for (const candidate of capsules.list()) {
    if (!candidate.workspacePath) continue;
    if (typeof candidate.projectId !== 'string' || typeof candidate.workspaceId !== 'string') continue;
    if (candidate.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID) continue;
    if (!isControlPlaneId(candidate.projectId, 'project') || !isControlPlaneId(candidate.workspaceId, 'workspace')) continue;
    let rootKey: string;
    try {
      rootKey = folderKey(candidate.workspacePath);
    } catch {
      continue;
    }
    if (!isInsideOrEqual(rootKey, targetKey)) continue;
    const list = byRootKey.get(rootKey);
    const affiliated = candidate as AffiliatedCapsule;
    if (list) list.push(affiliated);
    else byRootKey.set(rootKey, [affiliated]);
  }

  let bestRootKey: string | undefined;
  for (const rootKey of byRootKey.keys()) {
    if (!bestRootKey || rootKey.length > bestRootKey.length) {
      bestRootKey = rootKey;
    }
  }
  if (!bestRootKey) return undefined;

  const matches = byRootKey.get(bestRootKey) ?? [];
  const distinctProjectIds = new Set(matches.map((m) => m.projectId));
  if (distinctProjectIds.size !== 1) return undefined;

  return [...matches].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
}

function isInsideOrEqual(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The open project workspace whose root contains `cwd` (longest root wins), if any. */
export function findOpenWorkspaceByPath(
  registry: ProjectRegistry,
  cwd: string,
): WorkspaceRecord | undefined {
  let target: string;
  try {
    target = folderKey(cwd);
  } catch {
    return undefined;
  }
  let best: { workspace: WorkspaceRecord; rootLength: number } | undefined;
  for (const project of registry.listProjects()) {
    if (project.state !== 'open' || project.id === CONTROL_PLANE_DEFAULT_PROJECT_ID) continue;
    for (const workspace of registry.listWorkspaces(project.id)) {
      if (workspace.state !== 'attached' || !workspace.rootPath) continue;
      const root = folderKey(workspace.rootPath);
      if (!isInsideOrEqual(root, target)) continue;
      if (!best || root.length > best.rootLength) best = { workspace, rootLength: root.length };
    }
  }
  return best?.workspace;
}

function registerOpenProject(
  registry: ProjectRegistry,
  projectId: string,
  name: string,
  dataRoot: string,
  createdAt: number,
  updatedAt: number,
): ProjectRecord {
  let existing: ProjectRecord | undefined;
  try {
    existing = registry.getProject(projectId);
  } catch {
    existing = undefined;
  }
  if (!existing) {
    return registry.registerProject({
      id: projectId,
      name: name.trim() || 'Project',
      dataRoot,
      state: 'open',
      createdAt,
      updatedAt,
    });
  }
  if (existing.state === 'open') return existing;
  return registry.registerProject({ ...existing, state: 'open', updatedAt: Math.max(existing.updatedAt, updatedAt) });
}

function registerAttachedWorkspace(
  registry: ProjectRegistry,
  workspaceId: string,
  projectId: string,
  workspacePath: string,
  createdAt: number,
  updatedAt: number,
): WorkspaceRecord {
  let existing: WorkspaceRecord | undefined;
  try {
    existing = registry.getWorkspace(workspaceId, projectId);
  } catch {
    existing = undefined;
  }
  if (!existing) {
    return registry.registerWorkspace({
      id: workspaceId,
      projectId,
      rootPath: workspacePath,
      state: 'attached',
      createdAt,
      updatedAt,
    });
  }
  if (existing.state === 'attached' && folderKey(existing.rootPath) === folderKey(workspacePath)) return existing;
  return registry.registerWorkspace({ ...existing, rootPath: workspacePath, state: 'attached', updatedAt });
}

function mintAffiliation(
  deps: AutoProjectDeps,
  capsuleId: string,
  name: string,
  workspacePath: string,
): AutoProjectResult {
  const project = deps.registry.createProject(name.trim() || path.basename(workspacePath) || 'Project', deps.dataRoot);
  const workspace = deps.registry.ensureInitialWorkspace(
    project.id,
    makeControlPlaneId('workspace'),
    workspacePath,
    deps.dataRoot,
  );
  deps.capsules.setAffiliation(capsuleId, { projectId: project.id, workspaceId: workspace.id });
  return { projectId: project.id, workspaceId: workspace.id, created: true, reopened: false };
}

/**
 * Resolve (and, when allowed, create) the AntiFan project that owns `rawCwd`.
 *
 * A pairing client that runs in a folder nobody has opened yet — an Orca worktree on its first
 * session — has no project to bind to. This mints the capsule, project and workspace for that
 * exact folder, or reopens the project a capsule at that path already claims, so the cwd fallback
 * in the Control Plane resolves a real project on the very first pairing instead of the default.
 *
 * It only ever acts on the folder it is given: an existing open workspace containing `cwd` wins,
 * and a second call for the same folder returns the same ids.
 */
export async function ensureProjectForWorkspace(
  deps: AutoProjectDeps,
  rawCwd: string,
): Promise<AutoProjectResult | null> {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) return null;
  let cwd: string;
  let stat: fs.Stats;
  try {
    cwd = fs.realpathSync.native(path.resolve(rawCwd));
    stat = fs.statSync(cwd);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;

  const existingWorkspace = findOpenWorkspaceByPath(deps.registry, cwd);
  if (existingWorkspace) {
    return { projectId: existingWorkspace.projectId, workspaceId: existingWorkspace.id, created: false, reopened: false };
  }

  const targetKey = folderKey(cwd);
  const ancestor = findBestAncestorCapsule(deps.capsules, targetKey);
  if (ancestor) {
    const now = Date.now();
    const ancestorRoot = canonicalFolderPath(ancestor.workspacePath);
    registerOpenProject(deps.registry, ancestor.projectId, ancestor.name, deps.dataRoot, ancestor.createdAt || now, now);
    const workspace = registerAttachedWorkspace(
      deps.registry,
      ancestor.workspaceId,
      ancestor.projectId,
      ancestorRoot,
      ancestor.createdAt || now,
      now,
    );
    return { projectId: ancestor.projectId, workspaceId: workspace.id, created: false, reopened: true };
  }

  const capsule = deps.capsules
    .list()
    .find((candidate) => candidate.workspacePath && folderKey(candidate.workspacePath) === folderKey(cwd));
  if (!capsule) {
    const createdCapsule = deps.capsules.create(path.basename(cwd) || 'Workspace', cwd);
    return mintAffiliation(deps, createdCapsule.id, createdCapsule.name, cwd);
  }
  if (!capsule.projectId || !capsule.workspaceId) {
    return mintAffiliation(deps, capsule.id, capsule.name, cwd);
  }

  const now = Date.now();
  registerOpenProject(deps.registry, capsule.projectId, capsule.name, deps.dataRoot, capsule.createdAt || now, now);
  const workspace = registerAttachedWorkspace(
    deps.registry,
    capsule.workspaceId,
    capsule.projectId,
    cwd,
    capsule.createdAt || now,
    now,
  );
  return { projectId: capsule.projectId, workspaceId: workspace.id, created: false, reopened: true };
}
