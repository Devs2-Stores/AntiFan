import * as fs from 'node:fs';
import * as path from 'node:path';
import {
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
  private appearanceStore: ProjectAppearanceStore | undefined;
  private shopBindingStore: ProjectShopBindingStorePort | undefined;
  private readonly inMemoryShopBindings = new Map<string, ProjectShopBinding[]>();

  createProject(name: string, dataRoot: string): ProjectRecord {
    if (!name.trim()) throw new Error('Project name is required');
    const now = Date.now();
    const project: ProjectRecord = {
      id: makeControlPlaneId('project'),
      name: name.trim(),
      dataRoot: path.resolve(dataRoot),
      state: 'open',
      createdAt: now,
      updatedAt: now,
    };
    const stored = this.withStoredAppearance(project);
    this.projects.set(stored.id, stored);
    return { ...stored };
  }

  registerProject(project: ProjectRecord): ProjectRecord {
    const id = validateControlPlaneId(project.id, 'project');
    const record: ProjectRecord = this.withStoredAppearance({
      ...project,
      id,
      dataRoot: path.resolve(project.dataRoot),
    });
    this.projects.set(id, record);
    return { ...record };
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

  registerWorkspace(workspace: WorkspaceRecord): WorkspaceRecord {
    const id = validateControlPlaneId(workspace.id, 'workspace');
    const projectId = validateControlPlaneId(workspace.projectId, 'project');
    const resolvedRoot = workspace.rootPath && typeof workspace.rootPath === 'string' && workspace.rootPath.trim().length > 0
      ? path.resolve(workspace.rootPath)
      : '';
    const record: WorkspaceRecord = {
      ...workspace,
      id,
      projectId,
      rootPath: resolvedRoot,
    };
    this.workspaces.set(id, record);
    return { ...record };
  }
  getProject(projectId: string): ProjectRecord {
    const project = this.projects.get(validateControlPlaneId(projectId, 'project'));
    if (!project) throw new Error(`Project not found: ${projectId}`);
    if (this.appearanceStore) {
      const hydrated = this.withStoredAppearance(project);
      this.projects.set(project.id, hydrated);
      return { ...hydrated };
    }
    return { ...project };
  }

  closeProject(projectId: string): ProjectRecord {
    const project = this.getProject(projectId);
    if (project.state === 'closed') return project;
    project.state = 'closed';
    project.updatedAt = Date.now();
    this.projects.set(project.id, project);
    for (const workspace of this.workspaces.values()) {
      if (workspace.projectId === project.id) {
        workspace.state = 'detached';
        workspace.updatedAt = project.updatedAt;
      }
    }
    return { ...project };
  }

  attachWorkspace(projectId: string, rootPath: string): WorkspaceRecord {
    const project = this.getProject(projectId);
    if (project.state !== 'open') throw new Error('Cannot attach a Workspace to a closed Project');
    const normalized = path.resolve(rootPath);
    const existing = Array.from(this.workspaces.values()).find((item) => item.projectId === project.id && item.rootPath.toLowerCase() === normalized.toLowerCase());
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
    workspace.state = 'detached';
    workspace.updatedAt = Date.now();
    this.workspaces.set(workspace.id, workspace);
    return { ...workspace };
  }

  listWorkspaces(projectId: string): WorkspaceRecord[] {
    const id = validateControlPlaneId(projectId, 'project');
    return Array.from(this.workspaces.values()).filter((item) => item.projectId === id && item.state === 'attached').map((item) => ({ ...item }));
  }

  listProjects(): ProjectRecord[] {
    if (this.appearanceStore) {
      const result: ProjectRecord[] = [];
      for (const [id, project] of this.projects) {
        const hydrated = this.withStoredAppearance(project);
        this.projects.set(id, hydrated);
        result.push({ ...hydrated });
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
    const normalized = path.resolve(rootPath);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    return Array.from(this.workspaces.values()).filter((item) => {
      if (item.projectId === CONTROL_PLANE_DEFAULT_PROJECT_ID) return false;
      const itemKey = process.platform === 'win32' ? item.rootPath.toLowerCase() : item.rootPath;
      return itemKey === key && item.state === 'attached';
    }).map((item) => ({ ...item }));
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
