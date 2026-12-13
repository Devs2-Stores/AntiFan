import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CapabilityError,
  ProjectRecord,
  WorkspaceRecord,
  ProjectShopBinding,
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  isControlPlaneId,
  makeControlPlaneId,
  parseShopId,
  sanitizeProjectShopBinding,
  validateControlPlaneId,
} from '../../shared/control-plane-contracts';
import type { ProjectAppearance, ProjectAppearancePatch } from './project-preferences';

/** What the registry needs from a durable appearance store (satisfied by `ProjectPreferences`). */
export interface ProjectAppearanceStore {
  get(projectId: string): ProjectAppearance;
  set(projectId: string, patch: ProjectAppearancePatch): ProjectAppearance | undefined;
  remove(projectId: string): boolean;
}

export const PROJECT_SHOP_BINDINGS_FILE = 'project-shop-bindings.json';
export const PROJECT_SHOP_BINDINGS_MAX_PROJECTS = 512;
export const REALPATH_CACHE_MAX = 512;

const realpathCache = new Map<string, string>();

function resolveRealPathCached(resolvedPath: string): string {
  const cached = realpathCache.get(resolvedPath);
  if (cached !== undefined) {
    // Refresh recency so eviction removes the least-recently-used entry instead of clearing wholesale.
    realpathCache.delete(resolvedPath);
    realpathCache.set(resolvedPath, cached);
    return cached;
  }
  let resolved = resolvedPath;
  try {
    resolved = fs.realpathSync.native(resolvedPath);
  } catch {
    /* nonexistent path keeps the resolved spelled form */
  }
  while (realpathCache.size >= REALPATH_CACHE_MAX) {
    const oldestKey = realpathCache.keys().next().value;
    if (oldestKey === undefined) break;
    realpathCache.delete(oldestKey);
  }
  realpathCache.set(resolvedPath, resolved);
  return resolved;
}

/**
 * Realpath-aware canonical path key shared by ProjectRegistry indexes and ProjectIntakeServer.
 * Resolves symlinks/junctions (falling back to the spelled path when nonexistent) so junction
 * and case/slash variants map onto one canonical key.
 */
export function normalizeProjectPath(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  return resolveRealPathCached(path.resolve(trimmed)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** @internal Read-only snapshot of the bounded realpath cache for eviction tests. */
export function getRealpathCacheInfo(): { size: number; max: number; keys: string[] } {
  return { size: realpathCache.size, max: REALPATH_CACHE_MAX, keys: Array.from(realpathCache.keys()) };
}

export interface ProjectShopBindingStorePort {
  get(projectId: string): ProjectShopBinding[];
  set(projectId: string, binding: ProjectShopBinding): ProjectShopBinding | undefined;
  remove(projectId: string, shopId: string): boolean;
  listAll(): Record<string, ProjectShopBinding[]>;
}

interface StoredShopBindingsFile {
  version: 1;
  projects: Record<string, ProjectShopBinding[]>;
  updatedAt?: number;
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function cloneShopBinding(binding: ProjectShopBinding): ProjectShopBinding {
  return JSON.parse(JSON.stringify(binding)) as ProjectShopBinding;
}

function cleanShopBindingsList(raw: unknown): ProjectShopBinding[] {
  if (!Array.isArray(raw)) return [];
  const byShopId = new Map<string, ProjectShopBinding>();
  for (const entry of raw) {
    const clean = sanitizeProjectShopBinding(entry);
    if (!clean) continue;
    byShopId.set(clean.shopId, clean);
  }
  return Array.from(byShopId.values());
}

/**
 * Durable per-project shop/environment bindings (`<configDir>/project-shop-bindings.json`).
 * Follows the same mtime/size-aware reload + atomic rename pattern as `ProjectPreferences`
 * so bindings updated via `scripts/antifan-project-binding.mjs` take effect without restarting
 * the running Electron process.
 */
export class ProjectShopBindingStore implements ProjectShopBindingStorePort {
  private static readonly sharedInstances = new Map<string, ProjectShopBindingStore>();
  private static readonly MAX_SHARED_INSTANCES = 128;

  /**
   * Returns a single shared `ProjectShopBindingStore` per canonical file path within this process
   * so multiple holders (e.g. `WorkspaceCapsuleManager` and `BridgeServer`) never race on the
   * same `project-shop-bindings.json` file.
   */
  static forFile(filePath: string): ProjectShopBindingStore {
    const resolved = path.resolve(filePath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    let existing = ProjectShopBindingStore.sharedInstances.get(key);
    if (!existing) {
      if (ProjectShopBindingStore.sharedInstances.size >= ProjectShopBindingStore.MAX_SHARED_INSTANCES) {
        const oldestKey = ProjectShopBindingStore.sharedInstances.keys().next().value;
        if (oldestKey !== undefined) {
          ProjectShopBindingStore.sharedInstances.delete(oldestKey);
        }
      }
      existing = new ProjectShopBindingStore(resolved);
      ProjectShopBindingStore.sharedInstances.set(key, existing);
    }
    return existing;
  }

  private entries = new Map<string, ProjectShopBinding[]>();
  private lastLoadedMtimeMs: number | undefined;
  private lastLoadedSize: number | undefined;

  constructor(private readonly filePath: string) {
    this.loadFromDisk();
  }

  private snapshotEntries(): Record<string, ProjectShopBinding[]> {
    const out: Record<string, ProjectShopBinding[]> = {};
    for (const [projectId, bindings] of this.entries) {
      if (bindings.length > 0) {
        out[projectId] = bindings.map(cloneShopBinding);
      }
    }
    return out;
  }

  private loadFromDisk(stat?: fs.Stats): void {
    let fileStat = stat;
    if (!fileStat) {
      try {
        fileStat = fs.statSync(this.filePath);
      } catch {
        return;
      }
    }
    if (!fileStat.isFile()) return;
    let text: string;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const projects = parsed && typeof parsed === 'object' ? (parsed as { projects?: unknown }).projects : undefined;
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return;
    const loaded = new Map<string, ProjectShopBinding[]>();
    for (const [projectId, value] of Object.entries(projects as Record<string, unknown>)) {
      if (loaded.size >= PROJECT_SHOP_BINDINGS_MAX_PROJECTS) break;
      if (!isControlPlaneId(projectId, 'project')) continue;
      const list = cleanShopBindingsList(value);
      if (list.length > 0) loaded.set(projectId, list);
    }
    this.entries = loaded;
    this.lastLoadedMtimeMs = fileStat.mtimeMs;
    this.lastLoadedSize = fileStat.size;
  }

  private syncFromDiskIfNewer(): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' && this.lastLoadedMtimeMs !== undefined) {
        this.entries.clear();
        this.lastLoadedMtimeMs = undefined;
        this.lastLoadedSize = undefined;
      }
      return;
    }
    if (!stat.isFile()) return;
    if (
      this.lastLoadedMtimeMs === undefined ||
      stat.mtimeMs > this.lastLoadedMtimeMs ||
      (stat.mtimeMs === this.lastLoadedMtimeMs && stat.size !== this.lastLoadedSize)
    ) {
      this.loadFromDisk(stat);
    }
  }

  get(projectId: string): ProjectShopBinding[] {
    this.syncFromDiskIfNewer();
    if (!isControlPlaneId(projectId, 'project')) return [];
    const found = this.entries.get(projectId);
    return found ? found.map(cloneShopBinding) : [];
  }

  listAll(): Record<string, ProjectShopBinding[]> {
    this.syncFromDiskIfNewer();
    return this.snapshotEntries();
  }

  set(projectId: string, binding: ProjectShopBinding): ProjectShopBinding | undefined {
    this.syncFromDiskIfNewer();
    if (!isControlPlaneId(projectId, 'project')) return undefined;
    const sanitized = sanitizeProjectShopBinding({
      ...binding,
      updatedAt: typeof binding.updatedAt === 'number' ? binding.updatedAt : Date.now(),
      updatedBy: binding.updatedBy ?? 'owner',
    });
    if (!sanitized) return undefined;
    if (!this.entries.has(projectId) && this.entries.size >= PROJECT_SHOP_BINDINGS_MAX_PROJECTS) {
      return undefined;
    }

    const before = new Map<string, ProjectShopBinding[]>(
      Array.from(this.entries.entries()).map(([k, v]) => [k, v.map(cloneShopBinding)]),
    );
    const current = this.entries.get(projectId) ?? [];
    const next = current.filter((item) => item.shopId !== sanitized.shopId);
    next.push(sanitized);
    this.entries.set(projectId, next);

    if (!this.persist()) {
      this.entries = before;
      return undefined;
    }
    return cloneShopBinding(sanitized);
  }

  remove(projectId: string, shopId: string): boolean {
    this.syncFromDiskIfNewer();
    if (!isControlPlaneId(projectId, 'project')) return false;
    const parsedShop = parseShopId(shopId);
    if (!parsedShop) return false;
    const current = this.entries.get(projectId);
    if (!current || current.length === 0) return true;
    const filtered = current.filter((item) => item.shopId !== parsedShop.shopId);
    if (filtered.length === current.length) return true;

    const before = new Map<string, ProjectShopBinding[]>(
      Array.from(this.entries.entries()).map(([k, v]) => [k, v.map(cloneShopBinding)]),
    );
    if (filtered.length === 0) this.entries.delete(projectId);
    else this.entries.set(projectId, filtered);

    if (!this.persist()) {
      this.entries = before;
      return false;
    }
    return true;
  }

  private persist(): boolean {
    const body: StoredShopBindingsFile = {
      version: 1,
      projects: this.snapshotEntries(),
      updatedAt: Date.now(),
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
      try { fs.unlinkSync(tmp); } catch {}
      return false;
    }
  }
}

export class ProjectRegistry {
  private readonly projects = new Map<string, ProjectRecord>();
  private readonly workspaces = new Map<string, WorkspaceRecord>();
  /** O(1) index: normalized realpath -> open owning project & attached workspace. */
  private readonly openPathIndex = new Map<string, { projectId: string; workspaceId: string }>();
  /** O(1) index: normalized realpath -> most recently closed project & its workspace for reopen-on-readd. */
  private readonly closedPathIndex = new Map<string, { projectId: string; workspaceId: string }>();
  /** Tracks the normalized path key currently indexed for each workspace id to prevent stale entries. */
  private readonly workspacePathKey = new Map<string, string>();
  private readonly projectWorkspaceIds = new Map<string, Set<string>>();
  private readonly attachedWorkspaceIds = new Map<string, Set<string>>();
  private appearanceStore: ProjectAppearanceStore | undefined;
  private shopBindingStore: ProjectShopBindingStorePort | undefined;
  private readonly inMemoryShopBindings = new Map<string, ProjectShopBinding[]>();

  createProject(name: string, dataRoot: string, workspaceRootPath?: string): ProjectRecord {
    const trimmedName = name.trim();
    if (!trimmedName) throw new Error('Project name is required');
    const pathKey = normalizeProjectPath(workspaceRootPath);
    if (pathKey) {
      const openMatch = this.findOpenByPathKey(pathKey);
      if (openMatch) return openMatch.project;
      const closedMatch = this.findClosedByPathKey(pathKey);
      if (closedMatch) {
        return this.reopenProject(closedMatch.project.id, {
          name: trimmedName,
          dataRoot,
          workspaceRootPath: workspaceRootPath!,
        }).project;
      }
    }
    const now = Date.now();
    const project: ProjectRecord = {
      id: makeControlPlaneId('project'),
      name: trimmedName,
      dataRoot: path.resolve(dataRoot),
      state: 'open',
      createdAt: now,
      updatedAt: now,
    };
    const stored = this.withStoredAppearance(project);
    this.projects.set(stored.id, stored);
    if (pathKey && workspaceRootPath) {
      this.attachWorkspace(stored.id, workspaceRootPath);
    }
    return { ...stored };
  }

  registerProject(project: ProjectRecord): ProjectRecord {
    const id = validateControlPlaneId(project.id, 'project');
    const previous = this.projects.get(id);
    const record: ProjectRecord = this.withStoredAppearance({
      ...project,
      id,
      dataRoot: path.resolve(project.dataRoot),
    });
    this.projects.set(id, record);
    if (id !== CONTROL_PLANE_DEFAULT_PROJECT_ID) {
      if (record.state === 'closed') {
        const attachedIds = this.attachedWorkspaceIds.get(id);
        if (attachedIds) {
          for (const wsId of attachedIds) {
            const ws = this.workspaces.get(wsId);
            if (!ws) continue;
            const key = this.workspacePathKey.get(wsId) ?? normalizeProjectPath(ws.rootPath);
            if (!key) continue;
            const openEntry = this.openPathIndex.get(key);
            if (openEntry && openEntry.workspaceId === wsId) {
              this.openPathIndex.delete(key);
            }
            if (!this.openPathIndex.has(key)) {
              this.closedPathIndex.set(key, { projectId: id, workspaceId: wsId });
              this.workspacePathKey.set(wsId, key);
            }
          }
        }
      } else if (record.state === 'open') {
        if (previous?.state === 'closed') {
          this.clearClosedIndexForProject(id);
        }
        const attachedIds = this.attachedWorkspaceIds.get(id);
        if (attachedIds) {
          for (const wsId of attachedIds) {
            const ws = this.workspaces.get(wsId);
            if (!ws || ws.state !== 'attached') continue;
            const key = normalizeProjectPath(ws.rootPath);
            if (!key) continue;
            const existingOwner = this.openPathIndex.get(key);
            if (!existingOwner || existingOwner.projectId === id) {
              this.closedPathIndex.delete(key);
              this.openPathIndex.set(key, { projectId: id, workspaceId: wsId });
              this.workspacePathKey.set(wsId, key);
            }
          }
        }
      }
    }
    return { ...record };
  }

  /**
   * Reopen a closed project in place, preserving its id, appearance, and shop bindings while
   * refreshing mutable fields and optionally re-attaching a workspace at `workspaceRootPath`.
   */
  reopenProject(
    projectId: string,
    options?: { name?: string; dataRoot?: string; workspaceRootPath?: string },
  ): { project: ProjectRecord; workspace?: WorkspaceRecord } {
    const existing = this.getProject(projectId);
    const now = Date.now();
    const nextName = options?.name?.trim() ? options.name.trim() : existing.name;
    const nextDataRoot = options?.dataRoot ? path.resolve(options.dataRoot) : existing.dataRoot;
    const reopened: ProjectRecord = this.withStoredAppearance({
      ...existing,
      name: nextName,
      dataRoot: nextDataRoot,
      state: 'open',
      updatedAt: now,
    });
    this.projects.set(reopened.id, reopened);
    this.clearClosedIndexForProject(reopened.id);

    let workspace: WorkspaceRecord | undefined;
    if (options?.workspaceRootPath && options.workspaceRootPath.trim()) {
      workspace = this.attachWorkspace(reopened.id, options.workspaceRootPath);
    }
    return { project: { ...reopened }, workspace };
  }

  /**
   * Back colour/star with a durable store. The store is authoritative for those two fields:
   * every registration (boot re-sync, rename, create) re-reads it, so a record can never
   * drift from what the user last chose. Records already registered are hydrated now.
   */
  attachAppearanceStore(store: ProjectAppearanceStore): void {
    this.appearanceStore = store;
    for (const [id, record] of this.projects) this.projects.set(id, this.withStoredAppearance(record));
  }

  /** Persist a colour/star change and reflect it on the record. `undefined` = refused or unknown. */
  setProjectAppearance(projectId: string, patch: ProjectAppearancePatch): ProjectRecord | undefined {
    const id = validateControlPlaneId(projectId, 'project');
    const existing = this.projects.get(id);
    if (!existing || !this.appearanceStore) return undefined;
    if (!this.appearanceStore.set(id, patch)) return undefined;
    const record = this.withStoredAppearance({ ...existing, updatedAt: Date.now() });
    this.projects.set(id, record);
    return { ...record };
  }

  /**
   * Forget a project's appearance durably (project removed from the list). Returns false when
   * the deletion could not be persisted; the record then keeps what the store still holds.
   */
  forgetProjectAppearance(projectId: string): boolean {
    const id = validateControlPlaneId(projectId, 'project');
    const forgotten = this.appearanceStore ? this.appearanceStore.remove(id) : true;
    const existing = this.projects.get(id);
    if (existing) this.projects.set(id, this.withStoredAppearance(existing));
    return forgotten;
  }

  /**
   * Back durable project↔shop bindings with an external store (authoritative across reloads and
   * out-of-process CLI edits).
   */
  attachShopBindingStore(store: ProjectShopBindingStorePort): void {
    this.shopBindingStore = store;
  }

  hasShopBindingStore(): boolean {
    return Boolean(this.shopBindingStore);
  }

  getShopBindings(projectId: string): ProjectShopBinding[] {
    const id = validateControlPlaneId(projectId, 'project');
    if (this.shopBindingStore) {
      return this.shopBindingStore.get(id);
    }
    const existing = this.inMemoryShopBindings.get(id);
    return existing ? existing.map(cloneShopBinding) : [];
  }

  findShopBinding(projectId: string, shopId: string): ProjectShopBinding | undefined {
    const parsed = parseShopId(shopId);
    if (!parsed) return undefined;
    return this.getShopBindings(projectId).find((item) => item.shopId === parsed.shopId);
  }

  setShopBinding(projectId: string, binding: ProjectShopBinding): ProjectShopBinding | undefined {
    const id = validateControlPlaneId(projectId, 'project');
    const sanitized = sanitizeProjectShopBinding({
      ...binding,
      updatedAt: typeof binding.updatedAt === 'number' ? binding.updatedAt : Date.now(),
      updatedBy: binding.updatedBy ?? 'owner',
    });
    if (!sanitized) return undefined;
    if (this.shopBindingStore) {
      return this.shopBindingStore.set(id, sanitized);
    }
    const current = this.inMemoryShopBindings.get(id) ?? [];
    const next = current.filter((item) => item.shopId !== sanitized.shopId);
    next.push(sanitized);
    this.inMemoryShopBindings.set(id, next);
    return cloneShopBinding(sanitized);
  }

  removeShopBinding(projectId: string, shopId: string): boolean {
    const id = validateControlPlaneId(projectId, 'project');
    const parsed = parseShopId(shopId);
    if (!parsed) return false;
    if (this.shopBindingStore) {
      return this.shopBindingStore.remove(id, parsed.shopId);
    }
    const current = this.inMemoryShopBindings.get(id);
    if (!current) return true;
    const next = current.filter((item) => item.shopId !== parsed.shopId);
    if (next.length === 0) this.inMemoryShopBindings.delete(id);
    else this.inMemoryShopBindings.set(id, next);
    return true;
  }

  listAllShopBindings(): Record<string, ProjectShopBinding[]> {
    if (this.shopBindingStore) {
      return this.shopBindingStore.listAll();
    }
    const out: Record<string, ProjectShopBinding[]> = {};
    for (const [id, list] of this.inMemoryShopBindings) {
      if (list.length > 0) out[id] = list.map(cloneShopBinding);
    }
    return out;
  }

  private withStoredAppearance(record: ProjectRecord): ProjectRecord {
    if (!this.appearanceStore) return record;
    const { color, starred, ...rest } = record;
    const stored = this.appearanceStore.get(record.id);
    const next: ProjectRecord = { ...rest };
    if (stored.color) next.color = stored.color;
    if (stored.starred) next.starred = true;
    return next;
  }

  private hydrateAndStoreAppearance(record: ProjectRecord): ProjectRecord {
    const hydrated = this.withStoredAppearance(record);
    this.projects.set(record.id, hydrated);
    return hydrated;
  }

  private unindexWorkspaceFromPathMaps(workspaceId: string): void {
    const prevKey = this.workspacePathKey.get(workspaceId);
    if (prevKey === undefined) return;
    const openEntry = this.openPathIndex.get(prevKey);
    if (openEntry && openEntry.workspaceId === workspaceId) {
      this.openPathIndex.delete(prevKey);
    }
    const closedEntry = this.closedPathIndex.get(prevKey);
    if (closedEntry && closedEntry.workspaceId === workspaceId) {
      this.closedPathIndex.delete(prevKey);
    }
    this.workspacePathKey.delete(workspaceId);
  }

  private clearClosedIndexForProject(projectId: string): void {
    const wsIds = this.projectWorkspaceIds.get(projectId);
    if (!wsIds) return;
    for (const wsId of wsIds) {
      const key = this.workspacePathKey.get(wsId);
      if (key === undefined) continue;
      const closedEntry = this.closedPathIndex.get(key);
      if (closedEntry && closedEntry.projectId === projectId) {
        this.closedPathIndex.delete(key);
      }
    }
  }

  private indexWorkspace(record: WorkspaceRecord, previous?: WorkspaceRecord): void {
    if (previous) {
      if (previous.projectId !== record.projectId) {
        this.projectWorkspaceIds.get(previous.projectId)?.delete(previous.id);
        this.attachedWorkspaceIds.get(previous.projectId)?.delete(previous.id);
      }
      this.unindexWorkspaceFromPathMaps(previous.id);
    }

    let allSet = this.projectWorkspaceIds.get(record.projectId);
    if (!allSet) {
      allSet = new Set<string>();
      this.projectWorkspaceIds.set(record.projectId, allSet);
    }
    allSet.add(record.id);

    let attachedSet = this.attachedWorkspaceIds.get(record.projectId);
    if (record.state === 'attached') {
      if (!attachedSet) {
        attachedSet = new Set<string>();
        this.attachedWorkspaceIds.set(record.projectId, attachedSet);
      }
      attachedSet.add(record.id);
    } else {
      attachedSet?.delete(record.id);
    }

    if (record.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID) return;
    const key = normalizeProjectPath(record.rootPath);
    if (!key) return;

    const project = this.projects.get(record.projectId);
    if (record.state === 'attached' && project && project.state === 'open') {
      this.closedPathIndex.delete(key);
      this.openPathIndex.set(key, { projectId: record.projectId, workspaceId: record.id });
      this.workspacePathKey.set(record.id, key);
    } else if (record.state === 'attached' && project && project.state === 'closed') {
      if (!this.openPathIndex.has(key)) {
        this.closedPathIndex.set(key, { projectId: record.projectId, workspaceId: record.id });
        this.workspacePathKey.set(record.id, key);
      }
    }
  }

  private findOpenByPathKey(
    key: string,
  ): { project: ProjectRecord; workspace: WorkspaceRecord; nested: boolean } | undefined {
    const entry = this.openPathIndex.get(key);
    if (!entry) return undefined;
    const rawProject = this.projects.get(entry.projectId);
    const workspace = this.workspaces.get(entry.workspaceId);
    if (!rawProject || rawProject.state !== 'open' || !workspace || workspace.state !== 'attached') {
      this.openPathIndex.delete(key);
      return undefined;
    }
    const project = this.appearanceStore ? this.hydrateAndStoreAppearance(rawProject) : rawProject;
    const attachedCount = this.attachedWorkspaceIds.get(project.id)?.size ?? 0;
    return { project: { ...project }, workspace: { ...workspace }, nested: attachedCount > 1 };
  }

  private findClosedByPathKey(key: string): { project: ProjectRecord; workspace: WorkspaceRecord } | undefined {
    const entry = this.closedPathIndex.get(key);
    if (!entry) return undefined;
    const rawProject = this.projects.get(entry.projectId);
    const workspace = this.workspaces.get(entry.workspaceId);
    if (!rawProject || rawProject.state !== 'closed' || !workspace) {
      this.closedPathIndex.delete(key);
      return undefined;
    }
    const project = this.appearanceStore ? this.hydrateAndStoreAppearance(rawProject) : rawProject;
    return { project: { ...project }, workspace: { ...workspace } };
  }

  /** O(1) realpath-aware lookup of the open project and attached workspace owning `rootPath`. */
  findOpenByPath(rootPath: string): { project: ProjectRecord; workspace: WorkspaceRecord; nested: boolean } | undefined {
    const key = normalizeProjectPath(rootPath);
    if (!key) return undefined;
    return this.findOpenByPathKey(key);
  }

  /** O(1) realpath-aware lookup of a closed project that previously owned `rootPath`. */
  findClosedByPath(rootPath: string): { project: ProjectRecord; workspace: WorkspaceRecord } | undefined {
    const key = normalizeProjectPath(rootPath);
    if (!key) return undefined;
    return this.findClosedByPathKey(key);
  }

  registerWorkspace(workspace: WorkspaceRecord): WorkspaceRecord {
    const id = validateControlPlaneId(workspace.id, 'workspace');
    const projectId = validateControlPlaneId(workspace.projectId, 'project');
    const resolvedRoot = workspace.rootPath && typeof workspace.rootPath === 'string' && workspace.rootPath.trim().length > 0
      ? path.resolve(workspace.rootPath)
      : '';
    const pathKey = resolvedRoot ? normalizeProjectPath(resolvedRoot) : undefined;
    const targetProject = this.projects.get(projectId);

    // Single-owner invariant across all creators (boot capsule sync, auto-project, ensureInitialWorkspace):
    // keep the existing attached workspace on its open owner rather than creating dual ownership,
    // and drop an empty duplicate project row that has no workspaces of its own.
    if (
      workspace.state === 'attached' &&
      pathKey &&
      projectId !== CONTROL_PLANE_DEFAULT_PROJECT_ID &&
      (!targetProject || targetProject.state === 'open')
    ) {
      const openOwner = this.openPathIndex.get(pathKey);
      if (openOwner && openOwner.workspaceId !== id) {
        const ownerWs = this.workspaces.get(openOwner.workspaceId);
        const ownerProject = this.projects.get(openOwner.projectId);
        if (ownerWs && ownerWs.state === 'attached' && ownerProject && ownerProject.state === 'open') {
          console.warn(
            `[project-registry] refusing to register workspace "${resolvedRoot}" (${id}) on ${projectId}: already attached to open project ${openOwner.projectId} (${openOwner.workspaceId})`,
          );
          if (openOwner.projectId !== projectId && targetProject) {
            const targetWsSet = this.projectWorkspaceIds.get(projectId);
            if (!targetWsSet || targetWsSet.size === 0) {
              this.projects.delete(projectId);
            }
          }
          return { ...ownerWs };
        }
        this.openPathIndex.delete(pathKey);
      }
    }

    const previous = this.workspaces.get(id);
    const record: WorkspaceRecord = {
      ...workspace,
      id,
      projectId,
      rootPath: resolvedRoot,
    };
    this.workspaces.set(id, record);
    this.indexWorkspace(record, previous);
    return { ...record };
  }
  getProject(projectId: string): ProjectRecord {
    const project = this.projects.get(validateControlPlaneId(projectId, 'project'));
    if (!project) throw new Error(`Project not found: ${projectId}`);
    if (this.appearanceStore) {
      return { ...this.hydrateAndStoreAppearance(project) };
    }
    return { ...project };
  }

  /**
   * Rename a registered project in place while preserving its id, appearance (colour/star),
   * shop bindings, state, and workspace path indexes.
   */
  renameProject(projectId: string, name: string): ProjectRecord {
    const validId = validateControlPlaneId(projectId, 'project');
    const existing = this.projects.get(validId);
    if (!existing) throw new Error(`Project not found: ${projectId}`);
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('Project name is required');
    }
    const trimmedName = name.trim();
    const updated = this.withStoredAppearance({
      ...existing,
      name: trimmedName,
      updatedAt: Date.now(),
    });
    this.projects.set(validId, updated);
    return { ...updated };
  }

  /**
   * Relocate an existing workspace to a new root directory in place while keeping the owning
   * project id, appearance (colour/star), and shop bindings intact, and updating path indexes.
   * Refuses if the target canonical path is already owned by a different open project.
   */
  relocateWorkspace(projectId: string, workspaceId: string, newRootPath: string): WorkspaceRecord {
    const validProjectId = validateControlPlaneId(projectId, 'project');
    const validWorkspaceId = validateControlPlaneId(workspaceId, 'workspace');
    const project = this.projects.get(validProjectId);
    if (!project) throw new Error(`Project not found: ${projectId}`);
    const existing = this.workspaces.get(validWorkspaceId);
    if (!existing) throw new Error(`Workspace not found: ${workspaceId}`);
    if (existing.projectId !== validProjectId) {
      throw new Error('Workspace does not belong to Project');
    }
    if (typeof newRootPath !== 'string' || !newRootPath.trim()) {
      throw new Error('New workspace rootPath is required');
    }

    const resolved = path.resolve(newRootPath.trim());
    let canonicalRoot = resolved;
    try {
      canonicalRoot = fs.realpathSync.native(resolved);
    } catch {
      // Allow callers/tests to relocate to a resolved path even if realpath cannot resolve it.
    }
    const newPathKey = normalizeProjectPath(canonicalRoot);

    if (
      newPathKey &&
      validProjectId !== CONTROL_PLANE_DEFAULT_PROJECT_ID &&
      existing.state === 'attached' &&
      project.state === 'open'
    ) {
      const openOwner = this.openPathIndex.get(newPathKey);
      if (openOwner && openOwner.projectId !== validProjectId) {
        const ownerWs = this.workspaces.get(openOwner.workspaceId);
        const ownerProject = this.projects.get(openOwner.projectId);
        if (ownerWs && ownerWs.state === 'attached' && ownerProject && ownerProject.state === 'open') {
          throw new Error(
            `Cannot relocate workspace "${canonicalRoot}" for ${validProjectId}: already attached to open project ${openOwner.projectId} (${openOwner.workspaceId})`,
          );
        }
        this.openPathIndex.delete(newPathKey);
      }
    }

    const now = Date.now();
    const updated: WorkspaceRecord = {
      ...existing,
      rootPath: canonicalRoot,
      updatedAt: now,
    };
    this.workspaces.set(validWorkspaceId, updated);
    this.indexWorkspace(updated, existing);

    const refreshedProject = this.withStoredAppearance({
      ...project,
      updatedAt: now,
    });
    this.projects.set(validProjectId, refreshedProject);
    return { ...updated };
  }

  closeProject(projectId: string): ProjectRecord {
    const project = this.getProject(projectId);
    if (project.state === 'closed') return project;
    project.state = 'closed';
    project.updatedAt = Date.now();
    this.projects.set(project.id, project);
    const wsIds = this.projectWorkspaceIds.get(project.id);
    if (wsIds) {
      for (const wsId of wsIds) {
        const workspace = this.workspaces.get(wsId);
        if (!workspace) continue;
        const wasAttached = workspace.state === 'attached';
        workspace.updatedAt = project.updatedAt;
        if (wasAttached) {
          workspace.state = 'detached';
          this.attachedWorkspaceIds.get(project.id)?.delete(wsId);
          if (project.id !== CONTROL_PLANE_DEFAULT_PROJECT_ID) {
            const key = this.workspacePathKey.get(wsId) ?? normalizeProjectPath(workspace.rootPath);
            if (key) {
              const openEntry = this.openPathIndex.get(key);
              if (openEntry && openEntry.workspaceId === wsId) {
                this.openPathIndex.delete(key);
              }
              if (!this.openPathIndex.has(key)) {
                this.closedPathIndex.set(key, { projectId: project.id, workspaceId: wsId });
                this.workspacePathKey.set(wsId, key);
              }
            }
          }
        }
      }
    }
    return { ...project };
  }

  attachWorkspace(projectId: string, rootPath: string): WorkspaceRecord {
    const project = this.getProject(projectId);
    if (project.state !== 'open') throw new Error('Cannot attach a Workspace to a closed Project');
    const normalized = path.resolve(rootPath);
    const pathKey = normalizeProjectPath(rootPath);

    // Single-owner semantics: if another open project already owns this realpath, no-op and
    // return the existing owner's workspace rather than duplicating or destructively moving it.
    if (pathKey && project.id !== CONTROL_PLANE_DEFAULT_PROJECT_ID) {
      const openOwner = this.openPathIndex.get(pathKey);
      if (openOwner) {
        const ownerWs = this.workspaces.get(openOwner.workspaceId);
        const ownerProject = this.projects.get(openOwner.projectId);
        if (ownerWs && ownerWs.state === 'attached' && ownerProject && ownerProject.state === 'open') {
          if (openOwner.projectId === project.id) return { ...ownerWs };
          console.warn(
            `[project-registry] refusing to attach workspace "${normalized}" to ${project.id}: already attached to open project ${openOwner.projectId} (${openOwner.workspaceId})`,
          );
          return { ...ownerWs };
        }
        this.openPathIndex.delete(pathKey);
      }
    }

    const projectWsIds = this.projectWorkspaceIds.get(project.id);
    let existing: WorkspaceRecord | undefined;
    if (projectWsIds) {
      for (const wsId of projectWsIds) {
        const candidate = this.workspaces.get(wsId);
        if (!candidate) continue;
        if (pathKey) {
          const candidateKey = this.workspacePathKey.get(wsId) ?? normalizeProjectPath(candidate.rootPath);
          if (candidateKey === pathKey) {
            existing = candidate;
            break;
          }
        } else if (candidate.rootPath.toLowerCase() === normalized.toLowerCase()) {
          existing = candidate;
          break;
        }
      }
    }
    if (existing && existing.state === 'attached') return { ...existing };
    const now = Date.now();
    const workspace: WorkspaceRecord = existing ? {
      ...existing,
      rootPath: normalized,
      state: 'attached',
      updatedAt: now,
    } : {
      id: makeControlPlaneId('workspace'),
      projectId: project.id,
      rootPath: normalized,
      state: 'attached',
      createdAt: now,
      updatedAt: now,
    };
    this.workspaces.set(workspace.id, workspace);
    this.indexWorkspace(workspace, existing);
    return { ...workspace };
  }

  getWorkspace(workspaceId: string, projectId?: string): WorkspaceRecord {
    const workspace = this.workspaces.get(validateControlPlaneId(workspaceId, 'workspace'));
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    if (projectId && workspace.projectId !== validateControlPlaneId(projectId, 'project')) throw new Error('Workspace does not belong to Project');
    if (workspace.state !== 'attached') throw new Error('Workspace is detached');
    return { ...workspace };
  }

  detachWorkspace(workspaceId: string, projectId: string): WorkspaceRecord {
    const workspace = this.getWorkspace(workspaceId, projectId);
    const previous = this.workspaces.get(workspace.id);
    workspace.state = 'detached';
    workspace.updatedAt = Date.now();
    this.workspaces.set(workspace.id, workspace);
    this.indexWorkspace(workspace, previous);
    return { ...workspace };
  }

  listWorkspaces(projectId: string): WorkspaceRecord[] {
    const id = validateControlPlaneId(projectId, 'project');
    const attachedIds = this.attachedWorkspaceIds.get(id);
    if (!attachedIds || attachedIds.size === 0) return [];
    const result: WorkspaceRecord[] = [];
    for (const wsId of attachedIds) {
      const item = this.workspaces.get(wsId);
      if (item && item.state === 'attached') result.push({ ...item });
    }
    return result;
  }

  listProjects(): ProjectRecord[] {
    if (this.appearanceStore) {
      const result: ProjectRecord[] = [];
      for (const [, project] of this.projects) {
        result.push({ ...this.hydrateAndStoreAppearance(project) });
      }
      return result;
    }
    return Array.from(this.projects.values()).map((p) => ({ ...p }));
  }

  listAllWorkspaces(): WorkspaceRecord[] {
    return Array.from(this.workspaces.values()).map((w) => ({ ...w }));
  }

  findWorkspaceById(workspaceId: string): WorkspaceRecord | undefined {
    try {
      const id = validateControlPlaneId(workspaceId, 'workspace');
      const ws = this.workspaces.get(id);
      return ws ? { ...ws } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The attached workspaces that make a folder some project's own. The control plane's default
   * lease is left out: the runtime binds its workspace to the cwd of whichever terminal pairs
   * first, yet it is no project (no window can own it), so a folder resolved through it would
   * hand a terminal or a folder pick to a project nothing can open.
   */
  findWorkspacesByRoot(rootPath: string): WorkspaceRecord[] {
    const key = normalizeProjectPath(rootPath);
    if (!key) return [];
    const entry = this.openPathIndex.get(key);
    if (!entry) return [];
    const ws = this.workspaces.get(entry.workspaceId);
    if (!ws || ws.state !== 'attached' || ws.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID) return [];
    return [{ ...ws }];
  }

  ensureInitialWorkspace(projectId: string, workspaceId: string, rootPath: string, dataRoot: string): WorkspaceRecord {
    const validProjectId = validateControlPlaneId(projectId, 'project');
    const validWorkspaceId = validateControlPlaneId(workspaceId, 'workspace');

    let project = this.projects.get(validProjectId);
    if (!project) {
      project = this.registerProject({
        id: validProjectId,
        name: `Project-${validProjectId}`,
        dataRoot: path.resolve(dataRoot),
        state: 'open',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    } else if (project.state !== 'open') {
      throw new Error('Cannot initialize a Workspace on a closed Project');
    }
    const existingWs = this.workspaces.get(validWorkspaceId);
    if (existingWs) {
      if (existingWs.projectId !== validProjectId) {
        throw new Error(`Cannot initialize workspace '${validWorkspaceId}': already registered to another project '${existingWs.projectId}'`);
      }
      if (existingWs.state === 'detached') {
        throw new Error(`Cannot initialize workspace '${validWorkspaceId}': workspace is detached`);
      }
      return { ...existingWs };
    }

    const resolvedRoot = rootPath && typeof rootPath === 'string' && rootPath.trim().length > 0
      ? path.resolve(rootPath)
      : '';

    return this.registerWorkspace({
      id: validWorkspaceId,
      projectId: validProjectId,
      rootPath: resolvedRoot,
      state: 'attached',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }
}
