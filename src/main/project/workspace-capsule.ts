import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProjectRegistry, ProjectShopBindingStore, PROJECT_SHOP_BINDINGS_FILE } from './project-registry';
import type { CapsuleBrief, CapsuleBriefReason, CapsuleBriefResult } from '../../shared/contracts.js';
import {
  sanitizeProjectShopBinding,
  type ProjectShopBinding,
} from '../../shared/control-plane-contracts';

export interface CapsuleBrowserTab {
  id: string;
  url: string;
  title?: string;
  devicePresetId?: string;
  zoomFactor?: number;
}

export interface CapsuleTerminalTab {
  id: string;
  name: string;
  cwd: string;
  splitSessionId?: string;
  splitRatio?: number;
}

export interface WorkspaceCapsuleState {
  browserTabs: CapsuleBrowserTab[];
  activeBrowserTabId?: string;
  terminalTabs: CapsuleTerminalTab[];
  activeTerminalTabId?: string;
  sidebarOpen: boolean;
  sidebarWidth: number;
  appZoomFactor: number;
  devicePresetId: string;
  chromeProfileId?: string;
}

export interface CapsuleAffiliation {
  projectId: string;
  workspaceId: string;
}

export type CapsuleAffiliationMarker = 'explicit' | 'legacy';

export interface WorkspaceCapsule {
  id: string;
  name: string;
  workspacePath: string;
  state: WorkspaceCapsuleState;
  createdAt: number;
  updatedAt: number;
  projectId?: string;
  workspaceId?: string;
  migrationMarker?: CapsuleAffiliationMarker;
  sessionPartition?: string;
  brief?: CapsuleBrief;
  shopBindings?: ProjectShopBinding[];
}

export interface CapsuleCompactionSummary {
  beforeCount: number;
  afterCount: number;
  removedDeadCount: number;
  mergedDuplicateCount: number;
  nextActiveCapsuleId: string;
}

export interface CompactCapsulesOptions {
  protectedCapsuleIds?: ReadonlySet<string>;
  protectedProjectIds?: ReadonlySet<string>;
  pathExists?: (targetPath: string) => boolean;
  rootExists?: (rootPath: string) => boolean;
  canonicalKey?: (folder: string) => string;
}

export interface CompactCapsulesResult {
  capsules: WorkspaceCapsule[];
  summary: CapsuleCompactionSummary;
}

export interface WorkspaceCapsuleManagerOptions {
  filePath: string;
  now?: () => number;
  idFactory?: () => string;
  affiliationAuthority?: { projectRegistry: ProjectRegistry };
  compactOnLoad?: boolean;
  onCompacted?: (summary: CapsuleCompactionSummary) => void;
}

export interface RelocateCapsuleOptions {
  /** When true (default), verify `newPath` exists on disk and is a directory before relocating. */
  requireExistingDir?: boolean;
}

export interface RemoveCapsuleOptions {
  /**
   * When true (default), removing the active capsule switches `activeCapsuleId` to the newest
   * remaining capsule (or `''` if none remain). When false, refuses removing the active capsule.
   */
  allowActive?: boolean;
  /**
   * When true (default), closes the affiliated project in `ProjectRegistry` when no other
   * remaining capsule claims that projectId. Never touches files on disk.
   */
  closeProject?: boolean;
}

export interface RemoveCapsuleResult {
  removed: WorkspaceCapsule;
  nextActiveCapsuleId: string;
  closedProjectId?: string;
}

const DEFAULT_STATE: WorkspaceCapsuleState = {
  browserTabs: [],
  terminalTabs: [],
  sidebarOpen: false,
  sidebarWidth: 380,
  appZoomFactor: 1,
  devicePresetId: 'responsive',
};

export function resolveUniqueAffiliationByRoot(
  capsule: WorkspaceCapsule,
  projectRegistry: ProjectRegistry,
): CapsuleAffiliation | undefined {
  if (capsule.projectId && capsule.workspaceId) {
    return {
      projectId: capsule.projectId,
      workspaceId: capsule.workspaceId,
    };
  }

  return resolveUniqueAffiliationForRoot(capsule.workspacePath, projectRegistry);
}

/**
 * The one open project + workspace a directory belongs to, or undefined when it belongs to none or
 * to several.
 *
 * This is the ownership question a caller asks before treating a record of a directory as a
 * project's own: a directory attached by two projects has no single owner, so nothing may be
 * adopted into either of them on the strength of the path alone.
 */
export function resolveUniqueAffiliationForRoot(
  workspacePath: string,
  projectRegistry: ProjectRegistry,
): CapsuleAffiliation | undefined {
  const workspaces = projectRegistry.findWorkspacesByRoot(workspacePath);
  const matchingPairs: CapsuleAffiliation[] = [];
  const seenPairs = new Set<string>();

  for (const ws of workspaces) {
    try {
      const project = projectRegistry.getProject(ws.projectId);
      if (project.state !== 'open') continue;
      const key = `${project.id}::${ws.id}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        matchingPairs.push({ projectId: project.id, workspaceId: ws.id });
      }
    } catch {
      continue;
    }
  }

  if (matchingPairs.length === 1) {
    return matchingPairs[0];
  }

  return undefined;
}

/**
 * The one identity a folder has, however it was spelled: the filesystem's own path for it (so a
 * junction, an 8.3 name or a trailing separator collapse onto the directory they name), lowercased
 * on Windows where `E:\Work` and `e:\work` are the same directory. A folder that cannot be resolved
 * — deleted, or on a drive that is offline — keys by its resolved spelling instead of throwing, so a
 * row for a vanished folder still groups with its siblings.
 */
export function canonicalFolderKey(folder: string): string {
  let canonical: string;
  try {
    canonical = fs.realpathSync.native(folder);
  } catch {
    canonical = path.resolve(folder);
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Where a workspace folder chooser opens. The Windows chooser hands `defaultPath` to
 * `SHCreateItemFromParsingName`, which rejects forward slashes (`E:/Work` → E_INVALIDARG) and the
 * dialog then silently falls back to its last-used folder, so the path is normalised to the
 * platform separator here rather than spelled in whichever form the probe happened to find.
 */
export function workspaceDialogDefaultPath(): string {
  const preferred = path.normalize('E:\\Work');
  return fs.existsSync(preferred) ? preferred : path.normalize(process.cwd());
}

function capsulePriorityScore(
  capsule: WorkspaceCapsule,
  activeCapsuleId: string,
  protectedIds: ReadonlySet<string>,
  protectedProjects: ReadonlySet<string>,
): number {
  let score = 0;
  if (capsule.id === activeCapsuleId) score += 1000;
  if (protectedIds.has(capsule.id)) score += 200;
  if (capsule.projectId && protectedProjects.has(capsule.projectId)) score += 100;
  if (capsule.migrationMarker === 'explicit' && capsule.projectId && capsule.workspaceId) score += 40;
  if (capsule.shopBindings && capsule.shopBindings.length > 0) score += 20;
  if (capsule.brief) score += 10;
  return score;
}

function mergeDuplicateCapsules(
  items: readonly WorkspaceCapsule[],
  activeCapsuleId: string,
  protectedIds: ReadonlySet<string>,
  protectedProjects: ReadonlySet<string>,
): WorkspaceCapsule {
  const sorted = [...items].sort((a, b) => {
    const scoreDiff =
      capsulePriorityScore(b, activeCapsuleId, protectedIds, protectedProjects) -
      capsulePriorityScore(a, activeCapsuleId, protectedIds, protectedProjects);
    if (scoreDiff !== 0) return scoreDiff;
    return b.updatedAt - a.updatedAt;
  });
  const winner = JSON.parse(JSON.stringify(sorted[0]!)) as WorkspaceCapsule;
  let minCreated = winner.createdAt;
  let maxUpdated = winner.updatedAt;

  const byShopId = new Map<string, ProjectShopBinding>();
  for (const b of winner.shopBindings ?? []) {
    byShopId.set(b.shopId, b);
  }

  for (let i = 1; i < sorted.length; i++) {
    const dup = sorted[i]!;
    if (dup.createdAt < minCreated) minCreated = dup.createdAt;
    if (dup.updatedAt > maxUpdated) maxUpdated = dup.updatedAt;
    if (!winner.brief && dup.brief) {
      winner.brief = JSON.parse(JSON.stringify(dup.brief)) as CapsuleBrief;
    }
    if (dup.shopBindings) {
      for (const b of dup.shopBindings) {
        if (!byShopId.has(b.shopId)) {
          byShopId.set(b.shopId, b);
        }
      }
    }
    if (!winner.projectId && dup.migrationMarker === 'explicit' && dup.projectId && dup.workspaceId) {
      winner.projectId = dup.projectId;
      winner.workspaceId = dup.workspaceId;
      winner.migrationMarker = 'explicit';
    }
  }

  winner.createdAt = minCreated;
  winner.updatedAt = maxUpdated;
  if (byShopId.size > 0) {
    winner.shopBindings = Array.from(byShopId.values());
  }
  return winner;
}

/**
 * Deduplicate capsules sharing a canonical folder path and drop entries whose
 * folder no longer exists on disk, while protecting the active capsule, open
 * project capsules, and entries living on currently unmounted drives.
 */
export function compactWorkspaceCapsules(
  capsules: readonly WorkspaceCapsule[],
  activeCapsuleId: string,
  options: CompactCapsulesOptions = {},
): CompactCapsulesResult {
  const protectedIds = new Set(options.protectedCapsuleIds ?? []);
  if (activeCapsuleId) protectedIds.add(activeCapsuleId);
  const protectedProjects = options.protectedProjectIds ?? new Set<string>();
  const pathExists = options.pathExists ?? fs.existsSync;
  const rootExists = options.rootExists ?? fs.existsSync;
  const canonicalKey = options.canonicalKey ?? canonicalFolderKey;

  const resolveDriveRoot = (workspacePath: string): string => {
    try {
      return path.parse(path.resolve(workspacePath)).root;
    } catch {
      return '';
    }
  };

  let removedDeadCount = 0;
  const alive: WorkspaceCapsule[] = [];
  for (const capsule of capsules) {
    const protectedById = protectedIds.has(capsule.id);
    const protectedByProject = Boolean(capsule.projectId && protectedProjects.has(capsule.projectId));
    const driveRoot = resolveDriveRoot(capsule.workspacePath);
    const driveMounted = driveRoot.length > 0 && rootExists(driveRoot);
    if (!protectedById && !protectedByProject && driveMounted && !pathExists(capsule.workspacePath)) {
      removedDeadCount += 1;
      continue;
    }
    alive.push(capsule);
  }

  // Group by canonical folder path; keep capsules belonging to distinct protected open projects separate.
  const byFolder = new Map<string, WorkspaceCapsule[]>();
  for (const capsule of alive) {
    const key = canonicalKey(capsule.workspacePath);
    const list = byFolder.get(key);
    if (list) list.push(capsule);
    else byFolder.set(key, [capsule]);
  }

  const compacted: WorkspaceCapsule[] = [];
  let mergedDuplicateCount = 0;

  for (const group of byFolder.values()) {
    if (group.length === 1) {
      compacted.push(JSON.parse(JSON.stringify(group[0]!)) as WorkspaceCapsule);
      continue;
    }
    const distinctProtectedProjects = new Set(
      group
        .map((c) => c.projectId)
        .filter((pid): pid is string => Boolean(pid && protectedProjects.has(pid))),
    );
    if (distinctProtectedProjects.size <= 1) {
      compacted.push(mergeDuplicateCapsules(group, activeCapsuleId, protectedIds, protectedProjects));
      mergedDuplicateCount += group.length - 1;
    } else {
      const subGroups = new Map<string, WorkspaceCapsule[]>();
      for (const item of group) {
        const subKey = item.projectId && protectedProjects.has(item.projectId) ? item.projectId : '__unpinned__';
        const subList = subGroups.get(subKey);
        if (subList) subList.push(item);
        else subGroups.set(subKey, [item]);
      }
      for (const subItems of subGroups.values()) {
        if (subItems.length === 1) {
          compacted.push(JSON.parse(JSON.stringify(subItems[0]!)) as WorkspaceCapsule);
        } else {
          compacted.push(mergeDuplicateCapsules(subItems, activeCapsuleId, protectedIds, protectedProjects));
          mergedDuplicateCount += subItems.length - 1;
        }
      }
    }
  }

  const nextActiveCapsuleId =
    activeCapsuleId && compacted.some((c) => c.id === activeCapsuleId) ? activeCapsuleId : '';

  return {
    capsules: compacted,
    summary: {
      beforeCount: capsules.length,
      afterCount: compacted.length,
      removedDeadCount,
      mergedDuplicateCount,
      nextActiveCapsuleId,
    },
  };
}

/**
 * Capsules whose workspace folder is the same directory as `resolvedRoot`, compared by canonical
 * key on both sides: the filesystem's own spelling (junctions and 8.3 names collapse), lowercased
 * only where the platform's filesystem is case-insensitive, so `Foo` and `foo` stay distinct on
 * POSIX and identical on Windows.
 */
function matchesByRoot(capsules: WorkspaceCapsule[], resolvedRoot: string): WorkspaceCapsule[] {
  const targetKey = canonicalFolderKey(resolvedRoot);
  return capsules.filter((capsule) => typeof capsule.workspacePath === 'string'
    && capsule.workspacePath.trim().length > 0
    && canonicalFolderKey(capsule.workspacePath) === targetKey);
}

/** The active match wins, then the most recently touched one. */
function preferActiveThenNewest(matches: WorkspaceCapsule[], activeCapsuleId: string): WorkspaceCapsule | null {
  if (matches.length === 0) return null;
  const active = matches.find((capsule) => capsule.id === activeCapsuleId);
  if (active) return active;
  return matches.reduce((best, capsule) => (capsule.updatedAt > best.updatedAt ? capsule : best));
}

/**
 * The capsule a folder open should adopt instead of minting a new one, or null when the folder has
 * none. Only capsules that claim no project are candidates: a capsule already affiliated to a
 * project is that project's durable record, and re-pointing it at a new project would leave the old
 * one with no capsule, and so no way back after the next boot.
 *
 * The active capsule wins, then the most recently touched one: the user's working context survives
 * being folded into a project, and a folder that accumulated duplicates folds into the row that was
 * used last rather than an arbitrary one.
 */
export function findReusableCapsule(
  capsules: WorkspaceCapsule[],
  resolvedRoot: string,
  activeCapsuleId: string,
): WorkspaceCapsule | null {
  const unaffiliated = capsules.filter((capsule) => !capsule.projectId && !capsule.workspaceId);
  if (unaffiliated.length === 0) return null;
  return preferActiveThenNewest(matchesByRoot(unaffiliated, resolvedRoot), activeCapsuleId);
}

/**
 * The capsule that already records `resolvedRoot`, of any affiliation, or null when the folder has
 * none yet.
 *
 * A capsule is a workspace record, and the same folder has one record no matter which project it
 * was later folded into. Pointing a shell at a folder it already has a capsule for — the sidebar's
 * workspace switcher, which only re-points the shell and never moves affiliations — must adopt that
 * record instead of minting a second one: duplicates are what turned one folder into nine
 * identically named rows that a folder open then had to fold back together.
 *
 * A row that claims no project wins over one that does. The free row is the row a folder open
 * adopts and affiliates, so both paths land on the same row and no third one appears; handing the
 * shell the project's own row would leave the free row unused by every path that adopts.
 *
 * This selects a row, it does not merge or delete any: rows a folder already accumulated stay in
 * the store until something removes them, so duplicates are prevented here, never cleaned up.
 */
export function findCapsuleByRoot(
  capsules: WorkspaceCapsule[],
  resolvedRoot: string,
  activeCapsuleId: string,
): WorkspaceCapsule | null {
  const matches = matchesByRoot(capsules, resolvedRoot);
  const free = matches.filter((capsule) => !capsule.projectId && !capsule.workspaceId);
  return preferActiveThenNewest(free.length > 0 ? free : matches, activeCapsuleId);
}

const THEME_ID_PATTERN = /^[0-9A-Za-z_-]+$/;
const ALLOWED_BRIEF_KEYS: Record<string, true> = {
  storefrontUrl: true,
  siteName: true,
  themeId: true,
  rules: true,
};

export function isValidStorefrontUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 300 || url.length > 300) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isValidThemeId(themeId: unknown): themeId is string {
  if (typeof themeId !== 'string') return false;
  const trimmed = themeId.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && THEME_ID_PATTERN.test(trimmed);
}

export function isValidRules(rules: unknown): rules is string[] {
  if (!Array.isArray(rules) || rules.length > 8) return false;
  for (const entry of rules) {
    if (typeof entry !== 'string' || entry.length > 200 || entry.trim().length > 200) {
      return false;
    }
  }
  return true;
}

export function sanitizeCapsuleBrief(
  input: unknown,
): { ok: true; brief: CapsuleBrief } | { ok: false; reason: CapsuleBriefReason } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, reason: 'INVALID_BRIEF' };
  }

  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_BRIEF_KEYS[key]) {
      return { ok: false, reason: 'INVALID_BRIEF' };
    }
  }

  const brief: CapsuleBrief = {};

  if (raw.storefrontUrl !== undefined) {
    if (!isValidStorefrontUrl(raw.storefrontUrl)) {
      return { ok: false, reason: 'INVALID_BRIEF' };
    }
    brief.storefrontUrl = raw.storefrontUrl.trim();
  }

  if (raw.siteName !== undefined) {
    if (typeof raw.siteName !== 'string' || raw.siteName.length > 80 || raw.siteName.trim().length > 80) {
      return { ok: false, reason: 'INVALID_BRIEF' };
    }
    const trimmed = raw.siteName.trim();
    if (trimmed) {
      brief.siteName = trimmed;
    }
  }

  if (raw.themeId !== undefined) {
    if (!isValidThemeId(raw.themeId)) {
      return { ok: false, reason: 'INVALID_BRIEF' };
    }
    brief.themeId = raw.themeId.trim();
  }

  if (raw.rules !== undefined) {
    if (!isValidRules(raw.rules)) {
      return { ok: false, reason: 'INVALID_BRIEF' };
    }
    brief.rules = raw.rules.map((r) => r.trim());
  }

  return { ok: true, brief };
}

function loadTolerantBrief(raw: unknown): CapsuleBrief | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const item = raw as Record<string, unknown>;
  const brief: CapsuleBrief = {};
  let hasAny = false;

  if (item.storefrontUrl !== undefined && isValidStorefrontUrl(item.storefrontUrl)) {
    brief.storefrontUrl = item.storefrontUrl.trim();
    hasAny = true;
  }
  if (item.siteName !== undefined && typeof item.siteName === 'string' && item.siteName.length <= 80 && item.siteName.trim().length <= 80) {
    const trimmed = item.siteName.trim();
    if (trimmed) {
      brief.siteName = trimmed;
      hasAny = true;
    }
  }
  if (item.themeId !== undefined && isValidThemeId(item.themeId)) {
    brief.themeId = item.themeId.trim();
    hasAny = true;
  }
  if (item.rules !== undefined && Array.isArray(item.rules)) {
    const validRules: string[] = [];
    for (const rule of item.rules) {
      if (typeof rule === 'string' && rule.length <= 200 && rule.trim().length <= 200) {
        const trimmed = rule.trim();
        validRules.push(trimmed);
        if (validRules.length === 8) break;
      }
    }
    if (validRules.length > 0) {
      brief.rules = validRules;
      hasAny = true;
    }
  }

  return hasAny ? brief : undefined;
}

function loadTolerantShopBindings(raw: unknown): ProjectShopBinding[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byShopId = new Map<string, ProjectShopBinding>();
  for (const item of raw) {
    const clean = sanitizeProjectShopBinding(item);
    if (!clean) continue;
    byShopId.set(clean.shopId, clean);
  }
  const out = Array.from(byShopId.values());
  return out.length > 0 ? out : undefined;
}

export class WorkspaceCapsuleManager {
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private capsules = new Map<string, WorkspaceCapsule>();
  private activeCapsuleId = '';

  constructor(private readonly options: WorkspaceCapsuleManagerOptions) {
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    const registry = options.affiliationAuthority?.projectRegistry;
    if (registry && !registry.hasShopBindingStore()) {
      registry.attachShopBindingStore(
        ProjectShopBindingStore.forFile(path.join(path.dirname(options.filePath), PROJECT_SHOP_BINDINGS_FILE)),
      );
    }
    this.load();
    if (options.compactOnLoad === true && this.capsules.size > 0) {
      try {
        const summary = this.compact();
        if (summary.removedDeadCount > 0 || summary.mergedDuplicateCount > 0) {
          options.onCompacted?.(summary);
        }
      } catch {
        // Best-effort housekeeping on boot must never prevent loading surviving capsules.
      }
    }
  }

  compact(options?: CompactCapsulesOptions): CapsuleCompactionSummary {
    const protectedProjects = new Set<string>(options?.protectedProjectIds ?? []);
    const registry = this.options.affiliationAuthority?.projectRegistry;
    if (registry) {
      try {
        for (const proj of registry.listProjects()) {
          if (proj.state === 'open') protectedProjects.add(proj.id);
        }
      } catch {}
    }
    const { capsules, summary } = compactWorkspaceCapsules([...this.capsules.values()], this.activeCapsuleId, {
      ...options,
      protectedProjectIds: protectedProjects,
    });
    if (summary.removedDeadCount > 0 || summary.mergedDuplicateCount > 0 || summary.nextActiveCapsuleId !== this.activeCapsuleId) {
      this.capsules.clear();
      for (const c of capsules) {
        this.capsules.set(c.id, c);
      }
      this.activeCapsuleId = summary.nextActiveCapsuleId;
      this.persist();
    }
    return summary;
  }

  create(name: string, workspacePath: string, state?: Partial<WorkspaceCapsuleState>): WorkspaceCapsule {
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error('Capsule name is required');
    const normalizedPath = this.normalizeWorkspacePath(workspacePath);
    const now = this.now();
    const capsule: WorkspaceCapsule = {
      id: `capsule-${this.idFactory()}`,
      name: trimmedName,
      workspacePath: normalizedPath,
      state: this.mergeState(DEFAULT_STATE, state),
      createdAt: now,
      updatedAt: now,
      migrationMarker: 'legacy',
    };
    this.capsules.set(capsule.id, capsule);
    if (!this.activeCapsuleId) this.activeCapsuleId = capsule.id;
    this.persist();
    return this.clone(capsule);
  }

  list(): WorkspaceCapsule[] {
    return [...this.capsules.values()].map((capsule) => this.clone(capsule));
  }

  /** Resolve the current scope without cloning every capsule (including briefs) for each tab. */
  lookupAffiliation(capsuleId: string): { capsuleId: string; projectId?: string; workspaceId?: string } | undefined {
    const row = this.capsules.get(capsuleId);
    return row && { capsuleId: row.id, projectId: row.projectId, workspaceId: row.workspaceId };
  }

  get(capsuleId: string): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);
    return this.clone(capsule);
  }

  getActive(): WorkspaceCapsule | null {
    return this.activeCapsuleId ? this.get(this.activeCapsuleId) : null;
  }

  /**
   * The one open project this directory belongs to, or undefined when it belongs to none or to
   * several.
   *
   * A caller that finds a record of a directory and needs to know whose it is asks here rather than
   * inferring ownership from the path: two projects may attach one directory, and a record that
   * outlived its window carries no project of its own, so only a registry answer can say whether
   * adopting it into a project would be unambiguous.
   */
  uniqueAffiliationByRoot(workspacePath: string): CapsuleAffiliation | undefined {
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) return undefined;
    const registry = this.options.affiliationAuthority?.projectRegistry;
    if (!registry) return undefined;
    try {
      return resolveUniqueAffiliationForRoot(this.normalizeWorkspacePath(workspacePath), registry);
    } catch {
      return undefined;
    }
  }

  /**
   * Whether `folder` is one of the project's attached workspace roots or lies inside one. A caller
   * that already holds the project (a Leader filing its worker) asks this to keep a subfolder in that
   * project; nothing is adopted on the strength of a path no project is named for.
   */
  folderWithinProject(folder: string, projectId: string): boolean {
    const registry = this.options.affiliationAuthority?.projectRegistry;
    if (!registry || typeof folder !== 'string' || !folder.trim()) return false;
    let roots: Array<{ rootPath: string }>;
    try {
      roots = registry.listWorkspaces(projectId);
    } catch {
      return false;
    }
    const target = canonicalFolderKey(folder);
    return roots.some((workspace) => {
      const root = canonicalFolderKey(workspace.rootPath);
      return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
    });
  }

  switchTo(capsuleId: string): WorkspaceCapsule {
    const capsule = this.get(capsuleId);
    this.activeCapsuleId = capsule.id;
    this.persist();
    return capsule;
  }

  updateState(capsuleId: string, state: Partial<WorkspaceCapsuleState>): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);
    capsule.state = this.mergeState(capsule.state, state);
    capsule.updatedAt = this.now();
    this.persist();
    return this.clone(capsule);
  }

  updateActiveState(state: Partial<WorkspaceCapsuleState>): WorkspaceCapsule {
    if (!this.activeCapsuleId) throw new Error('No active capsule');
    return this.updateState(this.activeCapsuleId, state);
  }

  rename(capsuleId: string, name: string): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);
    if (typeof name !== 'string' || !name.trim()) throw new Error('Capsule name is required');
    const prevName = capsule.name;
    const prevUpdatedAt = capsule.updatedAt;
    capsule.name = name.trim();
    capsule.updatedAt = this.now();
    try {
      this.persist();
    } catch (err) {
      capsule.name = prevName;
      capsule.updatedAt = prevUpdatedAt;
      throw err;
    }
    return this.clone(capsule);
  }

  /**
   * Safe UI-facing capsule rename: persists the new capsule name and keeps the affiliated
   * `ProjectRegistry` record's name in sync while preserving colour, star, and shop bindings.
   */
  renameCapsule(capsuleId: string, name: string): WorkspaceCapsule {
    const renamed = this.rename(capsuleId, name);
    const registry = this.options.affiliationAuthority?.projectRegistry;
    if (registry && renamed.projectId) {
      try {
        registry.renameProject(renamed.projectId, renamed.name);
      } catch {
        // Project may not be hydrated in this registry instance yet; capsule remains authoritative.
      }
    }
    return renamed;
  }

  /**
   * Safe UI-facing capsule relocation: validates the new directory path, canonicalizes realpath
   * (collapsing Windows junctions/case), updates `ProjectRegistry` in place without losing
   * appearance (colour/star) or shop bindings, and persists atomically with rollback on failure.
   */
  relocateCapsule(
    capsuleId: string,
    newPath: string,
    options?: RelocateCapsuleOptions,
  ): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);

    const resolved = this.normalizeWorkspacePath(newPath);
    if (options?.requireExistingDir !== false) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        throw new Error(`Relocation target directory does not exist: ${resolved}`);
      }
      if (!stat.isDirectory()) {
        throw new Error(`Relocation target is not a directory: ${resolved}`);
      }
    }

    let canonicalPath = resolved;
    try {
      canonicalPath = fs.realpathSync.native(resolved);
    } catch {
      canonicalPath = resolved;
    }

    const registry = this.options.affiliationAuthority?.projectRegistry;
    if (registry) {
      const existingOwner = registry.findOpenByPath(canonicalPath);
      if (existingOwner && existingOwner.project.id !== capsule.projectId) {
        throw new Error(
          `Cannot relocate capsule "${capsuleId}" to "${canonicalPath}": folder is already owned by project ${existingOwner.project.id}`,
        );
      }
    }

    const prevWorkspacePath = capsule.workspacePath;
    const prevUpdatedAt = capsule.updatedAt;
    let relocatedRegistryWorkspace = false;
    let prevRegistryRootPath: string | undefined;

    if (registry && capsule.projectId && capsule.workspaceId) {
      const existingWs = registry.findWorkspaceById(capsule.workspaceId);
      if (existingWs && existingWs.projectId === capsule.projectId) {
        prevRegistryRootPath = existingWs.rootPath;
        registry.relocateWorkspace(capsule.projectId, capsule.workspaceId, canonicalPath);
        relocatedRegistryWorkspace = true;
      }
    }

    capsule.workspacePath = canonicalPath;
    capsule.updatedAt = this.now();
    try {
      this.persist();
    } catch (err) {
      capsule.workspacePath = prevWorkspacePath;
      capsule.updatedAt = prevUpdatedAt;
      if (relocatedRegistryWorkspace && registry && capsule.projectId && capsule.workspaceId && prevRegistryRootPath !== undefined) {
        try {
          registry.relocateWorkspace(capsule.projectId, capsule.workspaceId, prevRegistryRootPath);
        } catch {}
      }
      throw err;
    }

    return this.clone(capsule);
  }

  setAffiliation(capsuleId: string, affiliation: CapsuleAffiliation): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) {
      throw new Error(`Capsule not found: ${capsuleId}`);
    }
    if (!affiliation || typeof affiliation.projectId !== 'string' || typeof affiliation.workspaceId !== 'string') {
      throw new Error('Project ID and Workspace ID are required for affiliation');
    }

    const authority = this.options.affiliationAuthority;
    if (!authority || !authority.projectRegistry) {
      throw new Error('Affiliation authority is unavailable');
    }

    const project = authority.projectRegistry.getProject(affiliation.projectId);
    const workspace = authority.projectRegistry.getWorkspace(affiliation.workspaceId, affiliation.projectId);

    capsule.projectId = project.id;
    capsule.workspaceId = workspace.id;
    capsule.migrationMarker = 'explicit';
    capsule.updatedAt = this.now();
    this.persist();
    return this.clone(capsule);
  }

  /**
   * Sever a capsule's project/workspace claim without touching the capsule itself —
   * name, path, state and brief all stay, so removing the project from the list never
   * deletes or loses the workspace the capsule still describes. This is the removal
   * counterpart of `setAffiliation`: a sync pass reads only capsules whose affiliation
   * validates, so the cleared record stops re-registering the closed project at boot.
   * The `explicit` marker stays: the claim was made deliberately, its withdrawal does
   * not make the capsule a migration legacy.
   */
  clearAffiliation(capsuleId: string): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);
    if (!capsule.projectId && !capsule.workspaceId) return this.clone(capsule);
    delete capsule.projectId;
    delete capsule.workspaceId;
    capsule.updatedAt = this.now();
    this.persist();
    return this.clone(capsule);
  }

  /**
   * Withdraw a legacy capsule's right to auto-create a project. The boot sync mints a project
   * for every legacy capsule on an unclaimed folder, so a folder the owner pruned comes back
   * through its legacy twin unless that record is marked `explicit` — the marker the sync
   * already skips. Name, path, state and brief stay; opening the capsule by hand still works.
   */
  suppressLegacyMint(capsuleId: string): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);
    if (capsule.migrationMarker === 'explicit') return this.clone(capsule);
    capsule.migrationMarker = 'explicit';
    capsule.updatedAt = this.now();
    this.persist();
    return this.clone(capsule);
  }

  /**
   * Drop a capsule record. Only the record leaves the store: the workspace folder is never touched. The
   * active capsule is refused, so the manager is never left pointing at nothing. A store that cannot be
   * written keeps the record in memory too, so memory and disk never disagree.
   */
  remove(capsuleId: string): void {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);
    if (this.activeCapsuleId === capsuleId) throw new Error('The active capsule cannot be removed');
    this.capsules.delete(capsuleId);
    try {
      this.persist();
    } catch (err) {
      this.capsules.set(capsuleId, capsule);
      throw err;
    }
  }

  /**
   * Safe UI-facing capsule removal: removes the capsule from sidebar/registry without ever
   * touching files on disk. By default allows removing the active capsule (promoting the newest
   * remaining capsule or `''`) and closes the affiliated project in `ProjectRegistry` when no
   * other capsule still references that project.
   */
  removeCapsule(capsuleId: string, options?: RemoveCapsuleOptions): RemoveCapsuleResult {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) throw new Error(`Capsule not found: ${capsuleId}`);
    if (this.activeCapsuleId === capsuleId && options?.allowActive === false) {
      throw new Error('The active capsule cannot be removed');
    }

    const previousActiveId = this.activeCapsuleId;
    const removedSnapshot = this.clone(capsule);

    this.capsules.delete(capsuleId);
    if (this.activeCapsuleId === capsuleId) {
      let newest: WorkspaceCapsule | null = null;
      for (const candidate of this.capsules.values()) {
        if (!newest || candidate.updatedAt > newest.updatedAt) {
          newest = candidate;
        }
      }
      this.activeCapsuleId = newest ? newest.id : '';
    }

    try {
      this.persist();
    } catch (err) {
      this.capsules.set(capsuleId, capsule);
      this.activeCapsuleId = previousActiveId;
      throw err;
    }

    let closedProjectId: string | undefined;
    const registry = this.options.affiliationAuthority?.projectRegistry;
    if (options?.closeProject !== false && registry && removedSnapshot.projectId) {
      const stillReferenced = [...this.capsules.values()].some(
        (other) => other.projectId === removedSnapshot.projectId,
      );
      if (!stillReferenced) {
        try {
          registry.closeProject(removedSnapshot.projectId);
          closedProjectId = removedSnapshot.projectId;
        } catch {
          // Project might not be registered in this registry instance.
        }
      }
    }

    return {
      removed: removedSnapshot,
      nextActiveCapsuleId: this.activeCapsuleId,
      ...(closedProjectId ? { closedProjectId } : {}),
    };
  }

  getBrief(capsuleId: string): CapsuleBriefResult {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) {
      return {
        ok: false,
        reason: 'UNKNOWN_CAPSULE',
        message: `Capsule not found: ${capsuleId}`,
      };
    }
    return {
      ok: true,
      capsuleId: capsule.id,
      brief: capsule.brief ? JSON.parse(JSON.stringify(capsule.brief)) : null,
    };
  }

  setBrief(
    capsuleId: string,
    brief: unknown,
  ): CapsuleBriefResult & { capsule?: WorkspaceCapsule } {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) {
      return {
        ok: false,
        reason: 'UNKNOWN_CAPSULE',
        message: `Capsule not found: ${capsuleId}`,
      };
    }

    if (brief === null) {
      delete capsule.brief;
      capsule.updatedAt = this.now();
      this.persist();
      return {
        ok: true,
        capsuleId: capsule.id,
        brief: null,
        capsule: this.clone(capsule),
      };
    }

    const sanitized = sanitizeCapsuleBrief(brief);
    if (!sanitized.ok) {
      return {
        ok: false,
        reason: sanitized.reason,
        message: 'Invalid capsule brief',
      };
    }

    capsule.brief = sanitized.brief;
    capsule.updatedAt = this.now();
    this.persist();
    return {
      ok: true,
      capsuleId: capsule.id,
      brief: JSON.parse(JSON.stringify(capsule.brief)),
      capsule: this.clone(capsule),
    };

  }

  getShopBindings(capsuleId: string): ProjectShopBinding[] {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) {
      throw new Error(`Capsule not found: ${capsuleId}`);
    }
    return capsule.shopBindings ? JSON.parse(JSON.stringify(capsule.shopBindings)) : [];
  }

  setShopBindings(capsuleId: string, bindings: unknown[]): WorkspaceCapsule {
    const capsule = this.capsules.get(capsuleId);
    if (!capsule) {
      throw new Error(`Capsule not found: ${capsuleId}`);
    }
    if (!Array.isArray(bindings)) {
      throw new Error('shopBindings must be an array');
    }
    const previousShopIds = new Set((capsule.shopBindings ?? []).map((item) => item.shopId));
    const byShopId = new Map<string, ProjectShopBinding>();
    const now = this.now();
    for (const item of bindings) {
      const sanitized = sanitizeProjectShopBinding({
        ...(typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}),
        updatedAt: now,
        updatedBy: 'owner',
      });
      if (!sanitized) {
        throw new Error('Invalid ProjectShopBinding entry');
      }
      if (!sanitized.workspaceId && capsule.workspaceId) {
        sanitized.workspaceId = capsule.workspaceId;
      }
      byShopId.set(sanitized.shopId, sanitized);
    }
    const nextBindings = Array.from(byShopId.values());
    if (nextBindings.length === 0) {
      delete capsule.shopBindings;
    } else {
      capsule.shopBindings = nextBindings;
    }
    capsule.updatedAt = now;
    this.persist();

    const registry = this.options.affiliationAuthority?.projectRegistry;
    if (registry && capsule.projectId) {
      for (const oldShopId of previousShopIds) {
        if (!byShopId.has(oldShopId)) {
          registry.removeShopBinding(capsule.projectId, oldShopId);
        }
      }
      for (const binding of nextBindings) {
        registry.setShopBinding(capsule.projectId, binding);
      }
    }

    return this.clone(capsule);
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.options.filePath, 'utf8')) as {
        version?: number;
        activeCapsuleId?: string;
        capsules?: Array<WorkspaceCapsule & {
          projectId?: string;
          workspaceId?: string;
          migrationMarker?: CapsuleAffiliationMarker;
        }>;
      };
      if (!Array.isArray(raw.capsules)) return;
      for (const item of raw.capsules) {
        if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.workspacePath !== 'string') continue;
        const capsule: WorkspaceCapsule = {
          id: item.id,
          name: item.name,
          workspacePath: this.normalizeWorkspacePath(item.workspacePath),
          state: this.mergeState(DEFAULT_STATE, item.state),
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : this.now(),
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : this.now(),
        };
        if (typeof item.projectId === 'string' && item.projectId.trim()) {
          capsule.projectId = item.projectId.trim();
        }
        if (typeof item.workspaceId === 'string' && item.workspaceId.trim()) {
          capsule.workspaceId = item.workspaceId.trim();
        }
        if (item.migrationMarker === 'explicit' || item.migrationMarker === 'legacy') {
          capsule.migrationMarker = item.migrationMarker;
        } else if (capsule.projectId && capsule.workspaceId) {
          capsule.migrationMarker = 'explicit';
        } else {
          capsule.migrationMarker = 'legacy';
        }
        if (typeof item.sessionPartition === 'string' && item.sessionPartition.trim()) {
          capsule.sessionPartition = item.sessionPartition.trim();
        }
        const brief = loadTolerantBrief(item.brief);
        if (brief) {
          capsule.brief = brief;
        }
        const shopBindings = loadTolerantShopBindings(item.shopBindings);
        if (shopBindings) {
          capsule.shopBindings = shopBindings;
        }
        this.capsules.set(capsule.id, capsule);
      }
      if (raw.activeCapsuleId && this.capsules.has(raw.activeCapsuleId)) this.activeCapsuleId = raw.activeCapsuleId;
    } catch {
      this.capsules.clear();
      this.activeCapsuleId = '';
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.options.filePath), { recursive: true });
    const tempPath = `${this.options.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    try {
      fs.writeFileSync(
        tempPath,
        JSON.stringify(
          {
            version: 2,
            activeCapsuleId: this.activeCapsuleId,
            capsules: this.list(),
            updatedAt: this.now(),
          },
          null,
          2,
        ),
        'utf8',
      );
      for (let attempt = 0; attempt <= 3; attempt++) {
        try {
          fs.renameSync(tempPath, this.options.filePath);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if ((code === 'EPERM' || code === 'EBUSY') && attempt < 3) {
            try {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
            } catch {}
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      // A failed swap must not leave the staged file behind (Windows can hold the
      // destination open past the write); the caller sees the original error.
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
      throw err;
    }
  }

  private normalizeWorkspacePath(workspacePath: string): string {
    if (!workspacePath.trim() || !path.isAbsolute(workspacePath)) throw new Error('Capsule workspace must be an absolute path');
    return path.resolve(workspacePath);
  }

  private mergeState(base: WorkspaceCapsuleState, patch?: Partial<WorkspaceCapsuleState>): WorkspaceCapsuleState {
    return {
      browserTabs: patch?.browserTabs ? patch.browserTabs.map((tab) => ({ ...tab })) : base.browserTabs.map((tab) => ({ ...tab })),
      activeBrowserTabId: patch?.activeBrowserTabId ?? base.activeBrowserTabId,
      terminalTabs: patch?.terminalTabs ? patch.terminalTabs.map((tab) => ({ ...tab })) : base.terminalTabs.map((tab) => ({ ...tab })),
      activeTerminalTabId: patch?.activeTerminalTabId ?? base.activeTerminalTabId,
      sidebarOpen: patch?.sidebarOpen ?? base.sidebarOpen,
      sidebarWidth: patch?.sidebarWidth ?? base.sidebarWidth,
      appZoomFactor: patch?.appZoomFactor ?? base.appZoomFactor,
      devicePresetId: patch?.devicePresetId ?? base.devicePresetId,
      chromeProfileId: patch?.chromeProfileId ?? base.chromeProfileId,
    };
  }

  private clone(capsule: WorkspaceCapsule): WorkspaceCapsule {
    return JSON.parse(JSON.stringify(capsule)) as WorkspaceCapsule;
  }
}
