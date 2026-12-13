/**
 * Custom Folder Groups & Bulk Directory Scanner for AntiFan projects/capsules.
 *
 * Design goals:
 * - Zero idle RAM / zero timers: pure in-memory O(1) cache backed by atomic JSON persistence
 *   at `<configDir>/folder-groups.json`.
 * - Exclusive group membership: a projectId or capsuleId belongs to at most one custom group
 *   regardless of where its folder lives on disk.
 * - Windows junction-safe bulk scanner: uses `lstatSync` + `statSync` + `realpathSync.native`
 *   to traverse junctions without cycles and deduplicate identical target directories.
 * - Smart leaf disambiguation: resolves colliding leaf names (e.g. multiple `Theme` folders)
 *   by prepending parent folder segment(s) like `Alpha / Theme`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { TERMINAL_CATEGORY_COLOR_PATTERN } from '../../shared/contracts';
import { canonicalFolderKey } from './workspace-capsule';

export const FOLDER_GROUPS_FILE = 'folder-groups.json';
export const FOLDER_GROUPS_MAX = 128;
export const FOLDER_GROUP_NAME_MAX = 80;
export const FOLDER_GROUP_MEMBERS_MAX = 1024;

export interface FolderGroup {
  id: string;
  name: string;
  color?: string;
  collapsed: boolean;
  order: number;
  /** Assigned project IDs (`project-...`) or capsule IDs (`capsule-...`). */
  memberIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface FolderGroupCreateInput {
  name: string;
  color?: string | null;
  collapsed?: boolean;
  memberIds?: readonly string[];
}

export interface FolderGroupStoreOptions {
  filePath: string;
  now?: () => number;
  idFactory?: () => string;
}

interface StoredFolderGroupsFile {
  version: 1;
  groups: FolderGroup[];
  updatedAt: number;
}

export type DetectedProjectKind =
  | 'git'
  | 'haravan-theme'
  | 'sapo-theme'
  | 'shopify-theme'
  | 'theme'
  | 'node';

export interface ScannedProjectCandidate {
  /** Smart disambiguated display name (e.g. `Alpha / Theme` when leaf `Theme` collides). */
  name: string;
  /** Raw folder basename (e.g. `Theme`). */
  leafName: string;
  /** Normalized absolute path as discovered under `rootDir`. */
  path: string;
  /** Canonical filesystem realpath (used to deduplicate junctions/symlinks). */
  realPath: string;
  /** Platform canonical folder key (lowercased realpath on Windows). */
  canonicalKey: string;
  /** Relative path from `rootDir` using `/` separators. */
  relativePath: string;
  /** Detected project classification. */
  kind: DetectedProjectKind;
  /** Matching project/theme markers relative to the candidate directory. */
  markers: string[];
  /** Traversal depth under `rootDir` (1 = direct child, 2 = grandchild). */
  depth: number;
  /** True when this directory or an ancestor under `rootDir` is a symlink or Windows junction. */
  isJunctionOrSymlink: boolean;
  /** True when `canonicalKey` matched one of `options.existingPaths`. */
  alreadyRegistered: boolean;
}

export interface ScanDirectoryOptions {
  /** Maximum subfolder depth under `rootDir` (default: 2, clamped to 1..4). */
  maxDepth?: number;
  /** Paths already registered in AntiFan (compared by canonical realpath). */
  existingPaths?: readonly string[];
  /** When true, omit candidates whose canonical path is already in `existingPaths`. Default: false. */
  excludeExisting?: boolean;
  /** Existing display names to disambiguate against (case-insensitive). */
  existingNames?: readonly string[];
  /** Directory basenames to ignore during traversal. */
  ignoreDirNames?: readonly string[];
  /** Hard cap on returned project candidates (default: 500). */
  maxResults?: number;
  /** Whether to descend inside a directory that already matched as a project (default: false). */
  descendIntoMatched?: boolean;
}

export interface ScanDirectoryResult {
  rootDir: string;
  rootRealPath: string;
  scannedDirs: number;
  skippedDuplicates: number;
  projects: ScannedProjectCandidate[];
}

const DEFAULT_IGNORE_DIR_NAMES = new Set<string>([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.compiled',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.vscode',
  'coverage',
  'tmp',
  'temp',
  '.antifan-data',
]);

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function normalizeGroupName(name: unknown): string {
  if (typeof name !== 'string') throw new Error('Folder group name is required');
  const trimmed = name.trim();
  if (!trimmed) throw new Error('Folder group name is required');
  if (trimmed.length > FOLDER_GROUP_NAME_MAX) {
    throw new Error(`Folder group name must be at most ${FOLDER_GROUP_NAME_MAX} characters`);
  }
  return trimmed;
}

function normalizeOptionalColor(color: unknown): string | undefined {
  if (color === undefined || color === null || color === '') return undefined;
  if (typeof color !== 'string' || !TERMINAL_CATEGORY_COLOR_PATTERN.test(color)) {
    throw new Error('Folder group color must be a 6-digit hex string (e.g. #3b82f6)');
  }
  return color.toLowerCase();
}

function normalizeMemberId(memberId: unknown): string {
  if (typeof memberId !== 'string') throw new Error('Project or capsule ID is required');
  const trimmed = memberId.trim();
  if (!trimmed || trimmed.length > 200) throw new Error('Project or capsule ID is invalid');
  return trimmed;
}

function cloneGroup(group: FolderGroup): FolderGroup {
  return {
    id: group.id,
    name: group.name,
    ...(group.color ? { color: group.color } : {}),
    collapsed: group.collapsed,
    order: group.order,
    memberIds: [...group.memberIds],
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

/**
 * Lightweight, O(1)-read persistent store for custom sidebar folder groups.
 * Holds an in-memory map + reverse member index so UI reads incur zero disk I/O.
 */
export class FolderGroupStore {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private groups = new Map<string, FolderGroup>();
  private memberToGroupId = new Map<string, string>();
  private lastLoadedMtimeMs: number | undefined;
  private lastLoadedSize: number | undefined;

  static forConfigDir(configDir: string, options?: Omit<FolderGroupStoreOptions, 'filePath'>): FolderGroupStore {
    return new FolderGroupStore({
      filePath: path.join(configDir, FOLDER_GROUPS_FILE),
      ...options,
    });
  }

  constructor(filePathOrOptions: string | FolderGroupStoreOptions) {
    if (typeof filePathOrOptions === 'string') {
      this.filePath = path.resolve(filePathOrOptions);
      this.now = Date.now;
      this.idFactory = () => randomUUID();
    } else {
      this.filePath = path.resolve(filePathOrOptions.filePath);
      this.now = filePathOrOptions.now ?? Date.now;
      this.idFactory = filePathOrOptions.idFactory ?? (() => randomUUID());
    }
    this.loadFromDisk();
  }

  getFilePath(): string {
    return this.filePath;
  }

  /** Reloads from disk if the file changed externally; returns the latest sorted groups. */
  reload(): FolderGroup[] {
    this.loadFromDisk();
    return this.listGroups();
  }

  /** O(N log N) over tiny group count (<=128) with zero disk I/O. */
  listGroups(): FolderGroup[] {
    return [...this.groups.values()]
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
      .map(cloneGroup);
  }

  /** O(1) in-memory lookup. */
  getGroup(groupId: string): FolderGroup | undefined {
    const found = this.groups.get(groupId);
    return found ? cloneGroup(found) : undefined;
  }

  /** O(1) reverse lookup: which custom group owns `memberId` (projectId or capsuleId). */
  findGroupForMember(memberId: string): FolderGroup | undefined {
    const groupId = this.memberToGroupId.get(memberId);
    if (!groupId) return undefined;
    const group = this.groups.get(groupId);
    return group ? cloneGroup(group) : undefined;
  }

  /** O(1) membership snapshot mapping memberId -> groupId. */
  getMemberGroupMap(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [memberId, groupId] of this.memberToGroupId) {
      out[memberId] = groupId;
    }
    return out;
  }

  createGroup(input: string | FolderGroupCreateInput): FolderGroup {
    if (this.groups.size >= FOLDER_GROUPS_MAX) {
      throw new Error(`Maximum folder groups limit reached (${FOLDER_GROUPS_MAX})`);
    }
    const spec: FolderGroupCreateInput = typeof input === 'string' ? { name: input } : input;
    const name = normalizeGroupName(spec.name);
    const color = normalizeOptionalColor(spec.color);
    const collapsed = spec.collapsed === true;
    const ts = this.now();
    const id = `fgrp-${this.idFactory()}`;

    const snapshot = this.captureSnapshot();
    const uniqueMembers: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(spec.memberIds)) {
      for (const rawId of spec.memberIds) {
        if (uniqueMembers.length >= FOLDER_GROUP_MEMBERS_MAX) break;
        const memberId = normalizeMemberId(rawId);
        if (seen.has(memberId)) continue;
        seen.add(memberId);
        this.detachMemberInMemory(memberId, ts);
        uniqueMembers.push(memberId);
      }
    }

    const group: FolderGroup = {
      id,
      name,
      ...(color ? { color } : {}),
      collapsed,
      order: this.groups.size,
      memberIds: uniqueMembers,
      createdAt: ts,
      updatedAt: ts,
    };

    this.groups.set(id, group);
    for (const memberId of uniqueMembers) {
      this.memberToGroupId.set(memberId, id);
    }
    this.normalizeOrdersInMemory();

    if (!this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error(`Failed to persist folder group "${name}"`);
    }
    return cloneGroup(group);
  }

  renameGroup(groupId: string, name: string): FolderGroup {
    const group = this.groups.get(groupId);
    if (!group) throw new Error(`Folder group not found: ${groupId}`);
    const nextName = normalizeGroupName(name);
    if (group.name === nextName) return cloneGroup(group);

    const snapshot = this.captureSnapshot();
    group.name = nextName;
    group.updatedAt = this.now();
    if (!this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error(`Failed to persist rename for folder group: ${groupId}`);
    }
    return cloneGroup(group);
  }

  deleteGroup(groupId: string): boolean {
    const existing = this.groups.get(groupId);
    if (!existing) return false;

    const snapshot = this.captureSnapshot();
    this.groups.delete(groupId);
    for (const memberId of existing.memberIds) {
      if (this.memberToGroupId.get(memberId) === groupId) {
        this.memberToGroupId.delete(memberId);
      }
    }
    this.normalizeOrdersInMemory();

    if (!this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error(`Failed to persist deletion for folder group: ${groupId}`);
    }
    return true;
  }

  reorderGroups(orderedIds: readonly string[]): FolderGroup[] {
    if (!Array.isArray(orderedIds)) {
      throw new Error('orderedIds must be an array');
    }
    const snapshot = this.captureSnapshot();
    const seen = new Set<string>();
    const ordered: FolderGroup[] = [];

    for (const id of orderedIds) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      const found = this.groups.get(id);
      if (!found) continue;
      seen.add(id);
      ordered.push(found);
    }

    const remaining = [...this.groups.values()]
      .filter((g) => !seen.has(g.id))
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    ordered.push(...remaining);

    const ts = this.now();
    let changed = false;
    ordered.forEach((group, index) => {
      if (group.order !== index) {
        group.order = index;
        group.updatedAt = ts;
        changed = true;
      }
    });

    if (changed && !this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error('Failed to persist folder group reorder');
    }
    return ordered.map(cloneGroup);
  }

  setGroupCollapsed(groupId: string, collapsed: boolean): FolderGroup {
    const group = this.groups.get(groupId);
    if (!group) throw new Error(`Folder group not found: ${groupId}`);
    if (typeof collapsed !== 'boolean') throw new Error('collapsed must be a boolean');
    if (group.collapsed === collapsed) return cloneGroup(group);

    const snapshot = this.captureSnapshot();
    group.collapsed = collapsed;
    group.updatedAt = this.now();
    if (!this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error(`Failed to persist collapsed state for folder group: ${groupId}`);
    }
    return cloneGroup(group);
  }

  setGroupColor(groupId: string, color: string | null): FolderGroup {
    const group = this.groups.get(groupId);
    if (!group) throw new Error(`Folder group not found: ${groupId}`);
    const nextColor = normalizeOptionalColor(color);
    if (group.color === nextColor) return cloneGroup(group);

    const snapshot = this.captureSnapshot();
    if (nextColor) group.color = nextColor;
    else delete group.color;
    group.updatedAt = this.now();

    if (!this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error(`Failed to persist color for folder group: ${groupId}`);
    }
    return cloneGroup(group);
  }

  /**
   * Assigns a projectId or capsuleId to `groupId`, moving it out of any prior group
   * so each item appears under at most one custom group.
   */
  assignProjectToGroup(groupId: string, memberId: string): FolderGroup {
    return this.assignProjectsToGroup(groupId, [memberId]);
  }

  /** Batch assignment with a single atomic write (ideal for Bulk Register). */
  assignProjectsToGroup(groupId: string, memberIds: readonly string[]): FolderGroup {
    const group = this.groups.get(groupId);
    if (!group) throw new Error(`Folder group not found: ${groupId}`);
    if (!Array.isArray(memberIds)) throw new Error('memberIds must be an array');

    const normalizedIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of memberIds) {
      const id = normalizeMemberId(rawId);
      if (!seen.has(id)) {
        seen.add(id);
        normalizedIds.push(id);
      }
    }
    if (normalizedIds.length === 0) return cloneGroup(group);

    const snapshot = this.captureSnapshot();
    const ts = this.now();
    let changed = false;

    for (const id of normalizedIds) {
      const currentOwner = this.memberToGroupId.get(id);
      if (currentOwner === groupId) continue;
      if (group.memberIds.length >= FOLDER_GROUP_MEMBERS_MAX) {
        this.restoreSnapshot(snapshot);
        throw new Error(`Folder group member cap reached (${FOLDER_GROUP_MEMBERS_MAX})`);
      }
      if (currentOwner) {
        this.detachMemberInMemory(id, ts);
      }
      group.memberIds.push(id);
      this.memberToGroupId.set(id, groupId);
      group.updatedAt = ts;
      changed = true;
    }

    if (changed && !this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error(`Failed to persist member assignment for folder group: ${groupId}`);
    }
    return cloneGroup(group);
  }

  /**
   * Removes `memberId` from `groupId` (or from whichever group currently holds it when `groupId`
   * is omitted). Idempotent; returns true when removed.
   */
  removeProjectFromGroup(memberId: string, groupId?: string): boolean {
    const id = normalizeMemberId(memberId);
    const ownerGroupId = this.memberToGroupId.get(id);
    if (!ownerGroupId) return false;
    if (groupId !== undefined && ownerGroupId !== groupId) return false;

    const snapshot = this.captureSnapshot();
    const removed = this.detachMemberInMemory(id, this.now());
    if (!removed) return false;

    if (!this.persist()) {
      this.restoreSnapshot(snapshot);
      throw new Error(`Failed to persist removal of "${id}" from folder group "${ownerGroupId}"`);
    }
    return true;
  }

  private detachMemberInMemory(memberId: string, ts: number): boolean {
    const ownerId = this.memberToGroupId.get(memberId);
    if (!ownerId) return false;
    this.memberToGroupId.delete(memberId);
    const owner = this.groups.get(ownerId);
    if (!owner) return false;
    const beforeLen = owner.memberIds.length;
    owner.memberIds = owner.memberIds.filter((item) => item !== memberId);
    if (owner.memberIds.length !== beforeLen) {
      owner.updatedAt = ts;
      return true;
    }
    return false;
  }

  private normalizeOrdersInMemory(): void {
    const sorted = [...this.groups.values()].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
    sorted.forEach((group, index) => {
      group.order = index;
    });
  }

  private captureSnapshot(): { groups: Map<string, FolderGroup>; memberToGroupId: Map<string, string> } {
    const groups = new Map<string, FolderGroup>();
    for (const [id, group] of this.groups) {
      groups.set(id, cloneGroup(group));
    }
    return {
      groups,
      memberToGroupId: new Map(this.memberToGroupId),
    };
  }

  private restoreSnapshot(snapshot: { groups: Map<string, FolderGroup>; memberToGroupId: Map<string, string> }): void {
    this.groups = snapshot.groups;
    this.memberToGroupId = snapshot.memberToGroupId;
  }

  private loadFromDisk(): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    if (this.lastLoadedMtimeMs === stat.mtimeMs && this.lastLoadedSize === stat.size) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      return;
    }
    const rawGroups = parsed && typeof parsed === 'object' ? (parsed as { groups?: unknown }).groups : undefined;
    if (!Array.isArray(rawGroups)) return;

    const loaded = new Map<string, FolderGroup>();
    const reverse = new Map<string, string>();

    for (const item of rawGroups) {
      if (loaded.size >= FOLDER_GROUPS_MAX) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const raw = item as Record<string, unknown>;
      if (typeof raw.id !== 'string' || !raw.id.trim()) continue;
      if (typeof raw.name !== 'string' || !raw.name.trim()) continue;
      const id = raw.id.trim();
      if (loaded.has(id)) continue;
      const name = raw.name.trim().slice(0, FOLDER_GROUP_NAME_MAX);
      const color =
        typeof raw.color === 'string' && TERMINAL_CATEGORY_COLOR_PATTERN.test(raw.color)
          ? raw.color.toLowerCase()
          : undefined;
      const collapsed = raw.collapsed === true;
      const order = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : loaded.size;
      const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : this.now();
      const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;

      const memberIds: string[] = [];
      if (Array.isArray(raw.memberIds)) {
        for (const m of raw.memberIds) {
          if (memberIds.length >= FOLDER_GROUP_MEMBERS_MAX) break;
          if (typeof m !== 'string') continue;
          const clean = m.trim();
          if (!clean || clean.length > 200 || reverse.has(clean)) continue;
          reverse.set(clean, id);
          memberIds.push(clean);
        }
      }

      loaded.set(id, {
        id,
        name,
        ...(color ? { color } : {}),
        collapsed,
        order,
        memberIds,
        createdAt,
        updatedAt,
      });
    }

    this.groups = loaded;
    this.memberToGroupId = reverse;
    this.normalizeOrdersInMemory();
    this.lastLoadedMtimeMs = stat.mtimeMs;
    this.lastLoadedSize = stat.size;
  }

  private persist(): boolean {
    const body: StoredFolderGroupsFile = {
      version: 1,
      groups: this.listGroups(),
      updatedAt: this.now(),
    };
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2), 'utf8');
      for (let attempt = 0; attempt <= 3; attempt++) {
        try {
          fs.renameSync(tmp, this.filePath);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if ((code === 'EPERM' || code === 'EBUSY') && attempt < 3) {
            sleepSyncMs(15);
            continue;
          }
          throw err;
        }
      }
      try {
        const stat = fs.statSync(this.filePath);
        if (stat.isFile()) {
          this.lastLoadedMtimeMs = stat.mtimeMs;
          this.lastLoadedSize = stat.size;
        }
      } catch {}
      return true;
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      return false;
    }
  }
}

interface MarkerDetection {
  kind: DetectedProjectKind;
  markers: string[];
}

function detectProjectMarkers(dirPath: string): MarkerDetection | null {
  const markers: string[] = [];
  const hasGit = fs.existsSync(path.join(dirPath, '.git'));
  const hasSettingsSchema = fs.existsSync(path.join(dirPath, 'config', 'settings_schema.json'));
  const hasSettingsHtml = fs.existsSync(path.join(dirPath, 'config', 'settings.html'));
  const hasThemeLiquid = fs.existsSync(path.join(dirPath, 'layout', 'theme.liquid'));
  const hasThemeBwt = fs.existsSync(path.join(dirPath, 'layout', 'theme.bwt'));
  const hasPackageJson = fs.existsSync(path.join(dirPath, 'package.json'));

  if (hasGit) markers.push('.git');
  if (hasSettingsSchema) markers.push('config/settings_schema.json');
  if (hasSettingsHtml) markers.push('config/settings.html');
  if (hasThemeLiquid) markers.push('layout/theme.liquid');
  if (hasThemeBwt) markers.push('layout/theme.bwt');
  if (hasPackageJson) markers.push('package.json');

  if (markers.length === 0) return null;

  let kind: DetectedProjectKind;
  if (hasThemeBwt) {
    kind = 'sapo-theme';
  } else if (hasSettingsHtml && (hasThemeLiquid || hasSettingsSchema)) {
    kind = 'haravan-theme';
  } else if (hasSettingsSchema && hasThemeLiquid) {
    kind = 'shopify-theme';
  } else if (hasThemeLiquid || hasSettingsSchema || hasSettingsHtml) {
    kind = 'theme';
  } else if (hasGit) {
    kind = 'git';
  } else {
    kind = 'node';
  }

  return { kind, markers };
}

function splitPathSegments(absPath: string): string[] {
  const parsed = path.parse(absPath);
  const withoutRoot = absPath.slice(parsed.root.length);
  return withoutRoot.split(/[\\/]+/).filter((seg) => seg.length > 0);
}

/**
 * Disambiguates colliding leaf display names by prepending parent folder segment(s)
 * (e.g. `Alpha / Theme`, `Beta / Theme`), escalating ancestor depth until unique.
 */
export function disambiguateProjectDisplayNames<T extends { path: string; leafName: string }>(
  items: readonly T[],
  existingNames?: readonly string[],
): string[] {
  const blockedNames = new Set<string>();
  if (existingNames) {
    for (const raw of existingNames) {
      if (typeof raw === 'string' && raw.trim()) {
        blockedNames.add(raw.trim().toLowerCase());
      }
    }
  }

  const segmentsList = items.map((item) => {
    const segs = splitPathSegments(item.path);
    return segs.length > 0 ? segs : [item.leafName];
  });
  const depthUsed = items.map(() => 1);
  const computeName = (index: number): string => {
    const segs = segmentsList[index]!;
    const count = Math.min(depthUsed[index]!, segs.length);
    return segs.slice(segs.length - count).join(' / ');
  };

  const names = items.map((_, i) => computeName(i));

  // Iteratively expand any colliding or pre-existing names until resolved or max ancestor depth reached.
  for (let round = 0; round < 8; round++) {
    const counts = new Map<string, number>();
    for (const name of names) {
      const key = name.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    let expandedAny = false;
    for (let i = 0; i < items.length; i++) {
      const key = names[i]!.toLowerCase();
      const collides = (counts.get(key) ?? 0) > 1 || blockedNames.has(key);
      if (collides && depthUsed[i]! < segmentsList[i]!.length) {
        depthUsed[i] = depthUsed[i]! + 1;
        names[i] = computeName(i);
        expandedAny = true;
      }
    }
    if (!expandedAny) break;
  }

  return names;
}

/**
 * Scans `rootDir` (depths 1..maxDepth, default 2) for Git repositories, Haravan/Sapo/Shopify
 * themes, and Node packages.
 *
 * - Traverses Windows junctions & symlinks safely via `lstatSync` + `statSync`.
 * - Deduplicates by canonical filesystem `realpathSync.native` so junctions/aliases never produce duplicates.
 * - Produces smart disambiguated display names when multiple folders share the same leaf name.
 */
export function scanDirectoryForProjects(
  rootDir: string,
  options: ScanDirectoryOptions = {},
): ScanDirectoryResult {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw new Error('rootDir is required');
  }
  const resolvedRoot = path.resolve(rootDir.trim());
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(resolvedRoot);
  } catch {
    throw new Error(`Directory does not exist: ${resolvedRoot}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolvedRoot}`);
  }

  let rootRealPath: string;
  try {
    rootRealPath = fs.realpathSync.native(resolvedRoot);
  } catch {
    rootRealPath = resolvedRoot;
  }
  const rootCanonicalKey = canonicalFolderKey(rootRealPath);

  const maxDepth = Math.max(1, Math.min(4, Math.floor(options.maxDepth ?? 2)));
  const maxResults = Math.max(1, Math.min(2000, Math.floor(options.maxResults ?? 500)));
  const descendIntoMatched = options.descendIntoMatched === true;
  const excludeExisting = options.excludeExisting === true;

  const ignoreSet = new Set<string>(DEFAULT_IGNORE_DIR_NAMES);
  if (options.ignoreDirNames) {
    for (const name of options.ignoreDirNames) {
      if (typeof name === 'string' && name.trim()) {
        ignoreSet.add(name.trim().toLowerCase());
      }
    }
  }

  const existingKeys = new Set<string>();
  if (options.existingPaths) {
    for (const existing of options.existingPaths) {
      if (typeof existing === 'string' && existing.trim()) {
        existingKeys.add(canonicalFolderKey(existing.trim()));
      }
    }
  }

  const visitedRealDirs = new Set<string>([rootCanonicalKey]);
  const rawCandidates: Array<Omit<ScannedProjectCandidate, 'name'>> = [];
  let scannedDirs = 0;
  let skippedDuplicates = 0;

  const walk = (currentDir: string, depth: number, inheritedLink: boolean): void => {
    if (depth > maxDepth || rawCandidates.length >= maxResults) return;

    let entryNames: string[];
    try {
      entryNames = fs.readdirSync(currentDir);
    } catch {
      return;
    }

    // Sort deterministically so disambiguation & results are stable across runs.
    entryNames.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    for (const entryName of entryNames) {
      if (rawCandidates.length >= maxResults) break;
      if (!entryName || entryName === '.' || entryName === '..') continue;
      if (ignoreSet.has(entryName.toLowerCase())) continue;

      const fullPath = path.join(currentDir, entryName);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }

      const isLink = lstat.isSymbolicLink();
      let isDir = false;
      if (isLink) {
        try {
          isDir = fs.statSync(fullPath).isDirectory();
        } catch {
          // Broken junction or unreadable target.
          continue;
        }
      } else {
        isDir = lstat.isDirectory();
      }
      if (!isDir) continue;

      let realPath: string;
      try {
        realPath = fs.realpathSync.native(fullPath);
      } catch {
        realPath = path.resolve(fullPath);
      }
      const key = process.platform === 'win32' ? realPath.toLowerCase() : realPath;

      if (visitedRealDirs.has(key)) {
        skippedDuplicates += 1;
        continue;
      }
      visitedRealDirs.add(key);
      scannedDirs += 1;

      const viaLink = inheritedLink || isLink;
      const detected = detectProjectMarkers(fullPath);
      if (detected) {
        const alreadyRegistered = existingKeys.has(key);
        if (!excludeExisting || !alreadyRegistered) {
          rawCandidates.push({
            leafName: entryName,
            path: path.resolve(fullPath),
            realPath,
            canonicalKey: key,
            relativePath: path.relative(resolvedRoot, fullPath).replace(/\\/g, '/'),
            kind: detected.kind,
            markers: detected.markers,
            depth,
            isJunctionOrSymlink: viaLink,
            alreadyRegistered,
          });
        }
        if (descendIntoMatched && depth < maxDepth) {
          walk(fullPath, depth + 1, viaLink);
        }
      } else if (depth < maxDepth) {
        walk(fullPath, depth + 1, viaLink);
      }
    }
  };

  walk(resolvedRoot, 1, false);

  const displayNames = disambiguateProjectDisplayNames(rawCandidates, options.existingNames);
  const projects: ScannedProjectCandidate[] = rawCandidates.map((item, idx) => ({
    ...item,
    name: displayNames[idx]!,
  }));

  return {
    rootDir: resolvedRoot,
    rootRealPath,
    scannedDirs,
    skippedDuplicates,
    projects,
  };
}
