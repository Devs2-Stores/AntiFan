import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  isControlPlaneId,
  isPersonalOwnerCapsuleId,
  isPersonalOwnerProjectId,
  parseShopId,
  type ProjectRecord,
  type ProjectShopBinding,
} from '../../shared/control-plane-contracts';
import { parseOwnerKey, uniqueValidatedClaim } from './project-context';
import type { ProjectRegistry } from './project-registry';
import type { WorkspaceCapsule } from './workspace-capsule';

export interface ProjectListShopBinding {
  shopId: string;
  host: string;
  platform: string;
  environment?: string;
}

export interface ProjectListEntry {
  projectId: string;
  workspaceId?: string;
  capsuleId?: string;
  name: string;
  workspacePath: string;
  liveWindow: boolean;
  tabCount: number;
  shopBindings: ProjectListShopBinding[];
}

export interface UnmatchedCapsuleEntry {
  capsuleId: string;
  name: string;
  workspacePath: string;
}

export interface ProjectListQuery {
  query?: string;
  workspacePath?: string;
  shopHost?: string;
  includeUnregistered?: boolean;
}

export interface ProjectListResult {
  projects: ProjectListEntry[];
  matchedProjectId?: string;
  liveProjectIds: string[];
  unmatchedCapsules?: UnmatchedCapsuleEntry[];
}

export interface ProjectRoutingDeps {
  registry: Pick<ProjectRegistry, 'listProjects' | 'listWorkspaces'> & {
    getProject?(projectId: string): ProjectRecord;
  };
  capsules: () => readonly WorkspaceCapsule[];
  hosts: () => ReadonlyArray<{ canHostTabs(): boolean; windowOwnerKey(): string; getTabList(): unknown[] }>;
  hostForProject: (projectId: string) => { canHostTabs(): boolean; getTabList(): unknown[] } | undefined;
  listAllShopBindings: () => Record<string, ProjectShopBinding[]>;
  isKnownProjectId: (projectId: string) => boolean;
}

/** Shared login/platform/loopback hosts that must never auto-route to a single shop project. */
export const SHARED_PLATFORM_HOSTS: ReadonlySet<string> = Object.freeze(
  new Set([
    'accounts.haravan.com',
    'partners.haravan.com',
    'apps.haravan.com',
    'accounts.google.com',
    'google.com',
    'localhost',
    '127.0.0.1',
  ]),
);

function isRealProjectId(projectId: unknown): projectId is string {
  if (typeof projectId !== 'string') return false;
  const trimmed = projectId.trim();
  return (
    Boolean(trimmed) &&
    trimmed !== CONTROL_PLANE_DEFAULT_PROJECT_ID &&
    trimmed !== 'default-project' &&
    !isPersonalOwnerProjectId(trimmed)
  );
}

function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  let real = resolved;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    real = resolved;
  }
  const stripped = /^[A-Za-z]:[\\/]+$/.test(real)
    ? `${real.slice(0, 2)}\\`
    : (real.replace(/[\\/]+$/, '') || path.parse(real).root);
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

function isInsideOrEqual(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Normalizes a URL or host string into a bare lowercase hostname without scheme, port, path, or trailing dot.
 */
export function normalizeShopHost(input: string): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    return host || undefined;
  } catch {
    return undefined;
  }
}

/** True when `host` is a shared platform/auth/loopback host shared across many projects. */
export function isSharedPlatformHost(host: string): boolean {
  const norm = normalizeShopHost(host);
  if (!norm) return false;
  return SHARED_PLATFORM_HOSTS.has(norm) || SHARED_PLATFORM_HOSTS.has(norm.replace(/^www\./, ''));
}

/** Collects all normalized hosts associated with a `ProjectShopBinding` (storefront domains, shopId identifier, admin origins). */
export function hostsOfShopBinding(binding: ProjectShopBinding): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushHost = (raw: string | undefined): void => {
    if (!raw) return;
    const norm = normalizeShopHost(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  for (const domain of binding.storefrontDomains ?? []) pushHost(domain);
  const parsedShop = parseShopId(binding.shopId);
  if (parsedShop?.identifier) pushHost(parsedShop.identifier);
  for (const origin of binding.adminOrigins ?? []) pushHost(origin);
  return out;
}

/** Primary display host for a `ProjectShopBinding` (prefers storefront domain, then shopId host, then admin origin). */
export function primaryHostOfShopBinding(binding: ProjectShopBinding): string {
  for (const domain of binding.storefrontDomains ?? []) {
    const norm = normalizeShopHost(domain);
    if (norm) return norm;
  }
  const parsedShop = parseShopId(binding.shopId);
  if (parsedShop?.identifier) {
    const norm = normalizeShopHost(parsedShop.identifier);
    if (norm) return norm;
  }
  for (const origin of binding.adminOrigins ?? []) {
    const norm = normalizeShopHost(origin);
    if (norm) return norm;
  }
  return '';
}

/**
 * Matches `host` against `allBindings` across known projects.
 * Returns the `projectId` only when exactly one known project matches; otherwise `undefined`.
 */
export function matchUniqueProjectByShopHost(
  host: string,
  allBindings: Record<string, ProjectShopBinding[]>,
  isKnownProjectId: (projectId: string) => boolean,
  options?: { skipSharedHosts?: boolean },
): string | undefined {
  const target = normalizeShopHost(host);
  if (!target) return undefined;
  if (options?.skipSharedHosts && isSharedPlatformHost(target)) return undefined;
  const targetBare = target.replace(/^www\./, '');

  const matched = new Set<string>();
  for (const [projectId, bindings] of Object.entries(allBindings)) {
    if (!isRealProjectId(projectId) || !isKnownProjectId(projectId)) continue;
    for (const binding of bindings ?? []) {
      const hosts = hostsOfShopBinding(binding);
      if (hosts.some((h) => h === target || h.replace(/^www\./, '') === targetBare)) {
        matched.add(projectId);
        break;
      }
    }
  }

  return matched.size === 1 ? Array.from(matched)[0] : undefined;
}

/**
 * Resolves a unique owning `projectId` for an `http(s)` URL from shop bindings, skipping shared platform hosts.
 */
export function resolveProjectForUrlFromDeps(
  url: string,
  deps: {
    listAllShopBindings: () => Record<string, ProjectShopBinding[]>;
    isKnownProjectId: (projectId: string) => boolean;
  },
): string | undefined {
  if (typeof url !== 'string' || !url.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  return matchUniqueProjectByShopHost(parsed.hostname, deps.listAllShopBindings(), deps.isKnownProjectId, {
    skipSharedHosts: true,
  });
}

function matchUniqueProjectByWorkspacePath(
  rawWorkspacePath: string,
  projectIds: ReadonlySet<string>,
  capsules: readonly WorkspaceCapsule[],
  deps: ProjectRoutingDeps,
): string | undefined {
  if (typeof rawWorkspacePath !== 'string' || !rawWorkspacePath.trim()) return undefined;
  let targetKey: string;
  try {
    targetKey = folderKey(rawWorkspacePath.trim());
  } catch {
    return undefined;
  }

  const byRootKey = new Map<string, Set<string>>();
  const recordRoot = (rootPath: string | undefined, projectId: string): void => {
    if (!rootPath || !rootPath.trim() || !isRealProjectId(projectId)) return;
    let rootKey: string;
    try {
      rootKey = folderKey(rootPath.trim());
    } catch {
      return;
    }
    if (!isInsideOrEqual(rootKey, targetKey)) return;
    let owners = byRootKey.get(rootKey);
    if (!owners) {
      owners = new Set<string>();
      byRootKey.set(rootKey, owners);
    }
    owners.add(projectId);
  };

  for (const projectId of projectIds) {
    const capsule = uniqueValidatedClaim(capsules, projectId);
    let registryProject: ProjectRecord | undefined;
    try {
      registryProject = deps.registry.getProject?.(projectId)
        ?? deps.registry.listProjects().find((p) => p.id === projectId);
    } catch {
      registryProject = undefined;
    }
    const isKnown = deps.isKnownProjectId(projectId);
    const isOpenOrReopenable = isKnown || registryProject?.state === 'open' || Boolean(capsule);
    if (!isOpenOrReopenable) continue;

    let workspaces: ReturnType<ProjectRegistry['listWorkspaces']> = [];
    try {
      workspaces = deps.registry.listWorkspaces(projectId);
    } catch {
      workspaces = [];
    }
    for (const ws of workspaces) {
      if (registryProject?.state === 'open' && ws.state !== 'attached') continue;
      recordRoot(ws.rootPath, projectId);
    }
    if (capsule?.workspacePath) {
      recordRoot(capsule.workspacePath, projectId);
    }
  }

  for (const capsule of capsules) {
    if (!capsule.workspacePath) continue;
    if (!isRealProjectId(capsule.projectId) || !isControlPlaneId(capsule.projectId, 'project')) continue;
    if (typeof capsule.workspaceId !== 'string' || !isControlPlaneId(capsule.workspaceId, 'workspace')) continue;
    recordRoot(capsule.workspacePath, capsule.projectId);
  }

  let bestRootKey: string | undefined;
  for (const rootKey of byRootKey.keys()) {
    if (!bestRootKey || rootKey.length > bestRootKey.length) {
      bestRootKey = rootKey;
    }
  }
  if (!bestRootKey) return undefined;
  const owners = byRootKey.get(bestRootKey);
  return owners && owners.size === 1 ? Array.from(owners)[0] : undefined;
}

/**
 * Lists AntiFan projects with live window state, tab counts, and sanitized shop bindings,
 * optionally matching a single owning project by `workspacePath` or `shopHost`.
 */
export function listProjectsFromDeps(
  deps: ProjectRoutingDeps,
  query?: ProjectListQuery,
): ProjectListResult {
  const allBindings = deps.listAllShopBindings();
  const capsules = deps.capsules();
  const hosts = deps.hosts();

  const liveProjectIds: string[] = [];
  for (const host of hosts) {
    if (!host.canHostTabs()) continue;
    try {
      const owner = parseOwnerKey(host.windowOwnerKey());
      if (owner.kind === 'project' && isRealProjectId(owner.projectId) && !liveProjectIds.includes(owner.projectId)) {
        liveProjectIds.push(owner.projectId);
      }
    } catch {
      // Ignore hosts with unreadable owner keys.
    }
  }

  const registryProjectsById = new Map<string, ProjectRecord>();
  const projectIds = new Set<string>();
  for (const project of deps.registry.listProjects()) {
    if (!isRealProjectId(project.id) || project.personalOwnerOnly === true) continue;
    registryProjectsById.set(project.id, project);
    projectIds.add(project.id);
  }
  for (const capsule of capsules) {
    if (capsule.personalOwnerOnly === true || isPersonalOwnerCapsuleId(capsule.id) || isPersonalOwnerProjectId(capsule.projectId)) {
      continue;
    }
    if (
      isRealProjectId(capsule.projectId) &&
      isControlPlaneId(capsule.projectId, 'project') &&
      typeof capsule.workspaceId === 'string' &&
      isControlPlaneId(capsule.workspaceId, 'workspace')
    ) {
      projectIds.add(capsule.projectId);
    }
  }
  for (const liveId of liveProjectIds) {
    projectIds.add(liveId);
  }

  const entries: ProjectListEntry[] = [];
  for (const projectId of projectIds) {
    const capsule = uniqueValidatedClaim(capsules, projectId);
    let registryProject = registryProjectsById.get(projectId);
    if (!registryProject && deps.registry.getProject) {
      try {
        registryProject = deps.registry.getProject(projectId);
      } catch {
        registryProject = undefined;
      }
    }
    let workspaces: ReturnType<ProjectRegistry['listWorkspaces']> = [];
    try {
      workspaces = deps.registry.listWorkspaces(projectId);
    } catch {
      workspaces = [];
    }
    const attachedWs =
      workspaces.find((w) => w.state === 'attached' && typeof w.rootPath === 'string' && w.rootPath.trim().length > 0)
      ?? workspaces.find((w) => typeof w.rootPath === 'string' && w.rootPath.trim().length > 0);
    const workspaceId = attachedWs?.id ?? capsule?.workspaceId;
    const workspacePath = attachedWs?.rootPath?.trim() || capsule?.workspacePath?.trim() || '';
    const name = capsule?.name?.trim() || registryProject?.name?.trim() || projectId;

    const liveHost = deps.hostForProject(projectId);
    const liveWindow = Boolean(liveHost && liveHost.canHostTabs());
    const tabCount = liveWindow && liveHost ? liveHost.getTabList().length : 0;

    const shopBindings: ProjectListShopBinding[] = (allBindings[projectId] ?? []).map((b) => ({
      shopId: b.shopId,
      host: primaryHostOfShopBinding(b),
      platform: b.platform,
      ...(b.environment ? { environment: b.environment } : {}),
    }));

    entries.push({
      projectId,
      ...(workspaceId ? { workspaceId } : {}),
      ...(capsule?.id ? { capsuleId: capsule.id } : {}),
      name,
      workspacePath,
      liveWindow,
      tabCount,
      shopBindings,
    });
  }

  const hasWorkspaceQuery = typeof query?.workspacePath === 'string' && query.workspacePath.trim().length > 0;
  const hasShopQuery = typeof query?.shopHost === 'string' && query.shopHost.trim().length > 0;
  const workspaceMatch = hasWorkspaceQuery
    ? matchUniqueProjectByWorkspacePath(query!.workspacePath!, projectIds, capsules, deps)
    : undefined;
  const shopMatch = hasShopQuery
    ? matchUniqueProjectByShopHost(query!.shopHost!, allBindings, deps.isKnownProjectId, { skipSharedHosts: false })
    : undefined;

  let matchedProjectId: string | undefined;
  if (hasWorkspaceQuery && hasShopQuery) {
    if (workspaceMatch && shopMatch) {
      matchedProjectId = workspaceMatch === shopMatch ? workspaceMatch : undefined;
    } else {
      matchedProjectId = workspaceMatch ?? shopMatch;
    }
  } else if (hasWorkspaceQuery) {
    matchedProjectId = workspaceMatch;
  } else if (hasShopQuery) {
    matchedProjectId = shopMatch;
  }

  const textFilter = typeof query?.query === 'string' ? query.query.trim().toLowerCase() : '';
  const filteredProjects = textFilter
    ? entries.filter(
        (entry) =>
          entry.name.toLowerCase().includes(textFilter) || entry.workspacePath.toLowerCase().includes(textFilter),
      )
    : entries;

  filteredProjects.sort((a, b) => {
    if (a.liveWindow !== b.liveWindow) return a.liveWindow ? -1 : 1;
    const nameCmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return nameCmp !== 0 ? nameCmp : a.projectId.localeCompare(b.projectId);
  });

  const result: ProjectListResult = {
    projects: filteredProjects,
    ...(matchedProjectId ? { matchedProjectId } : {}),
    liveProjectIds,
  };

  if (query?.includeUnregistered === true) {
    const unmatched = capsules
      .filter((c) => c.personalOwnerOnly !== true && !isPersonalOwnerCapsuleId(c.id) && !isPersonalOwnerProjectId(c.projectId))
      .filter((c) => !isRealProjectId(c.projectId) || !isControlPlaneId(c.projectId, 'project'))
      .filter((c) => {
        if (!textFilter) return true;
        return c.name.toLowerCase().includes(textFilter) || c.workspacePath.toLowerCase().includes(textFilter);
      })
      .map((c) => ({
        capsuleId: c.id,
        name: c.name,
        workspacePath: c.workspacePath,
      }));
    result.unmatchedCapsules = unmatched;
  }

  return result;
}
