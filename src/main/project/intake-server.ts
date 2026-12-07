/**
 * Loopback HTTP intake for externally-owned project registration (Orca plugin).
 *
 * The Web-Hub-only AntiFan no longer derives projects from terminal sessions; an outer
 * tool registers a workspace when it opens one and unregisters it on close. This module
 * is deliberately thin: it validates the request, maps it onto ProjectRegistry, and reports
 * the resulting ids. It owns no storage of its own, so a restart cannot diverge from the
 * registry the renderer reads.
 *
 * Invariants: bound to loopback only; any request carrying an Origin/Referer outside the
 * loopback intake origin is refused (403) so a web page cannot drive it; when
 * ANTIFAN_INTAKE_TOKEN is set every request must send it as x-antifan-intake-token (401).
 * Workspace paths are compared by realpath (falling back to the spelled path when it does
 * not exist) so junction spellings map onto one project.
 */
import * as path from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { normalizeProjectPath, type ProjectRegistry } from './project-registry';
import { StorageLocations } from '../config/storage-locations';
import {
  CONTROL_PLANE_DEFAULT_PROJECT_ID,
  PERSONAL_OWNER_LOCK_CODE,
  PERSONAL_OWNER_PROJECT_ID,
  PERSONAL_OWNER_WORKSPACE_ID,
  isPersonalOwnerProjectId,
  isPersonalOwnerWorkspaceId,
  type ProjectRecord,
  type WorkspaceRecord,
} from '../../shared/control-plane-contracts';

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_PORT = 20150;

export interface IntakeServerOptions {
  readonly registry: ProjectRegistry;
  /** AntiFan data root passed to new project records. */
  readonly dataRoot: string;
  /** Called after a project/workspace was created, attached, detached or closed. */
  readonly onChange?: (change: IntakeChange) => void;
  /** Opens the project's (or one workspace's) Web tab; true when the app opened it. */
  readonly onOpenTab?: (project: ProjectRecord, workspace: WorkspaceRecord) => boolean | Promise<boolean>;
  /**
   * Called for every project a prune closes, with the folders it owned, and the app's only
   * chance to make the close durable: the registry is rebuilt from capsules on each start, so
   * a closed row whose capsule still claims it — or whose folder a legacy capsule claims —
   * comes back on the next boot. True = the claim behind the row was withdrawn.
   */
  readonly onProjectPruned?: (projectId: string, workspacePaths: readonly string[]) => boolean;
  /**
   * Asked to sleep a project's tabs right before its row closes (Orca closed it, prune dropped
   * it). Fire-and-forget: the close must not wait on renderer unload probes. A live Web hub is
   * no longer a veto — its tabs sleep first and keep their placeholders, so the close orphans
   * nothing.
   */
  readonly onProjectSleep?: (projectId: string) => void | Promise<void>;
  readonly port?: number;
  readonly host?: string;
  readonly log?: (message: string) => void;
}

export type IntakeChange =
  | { kind: 'project-opened'; project: ProjectRecord; workspace: WorkspaceRecord }
  | { kind: 'project-closed'; projectId: string }
  | { kind: 'workspace-attached'; project: ProjectRecord; workspace: WorkspaceRecord }
  | { kind: 'workspace-detached'; projectId: string; workspaceId: string };

export interface IntakeOpenResult {
  readonly project: ProjectRecord;
  readonly workspace: WorkspaceRecord;
  /** True when this call created the project record (false = reused existing). */
  readonly created: boolean;
  /** True when the workspace was attached to an existing parent project instead of a new one. */
  readonly nested: boolean;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new IntakeError(413, 'body-too-large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve(undefined);
      try { resolve(JSON.parse(raw)); } catch { reject(new IntakeError(400, 'invalid-json')); }
    });
    req.on('error', reject);
  });
}

let tokenWarningLogged = false;

export class ProjectIntakeServer {
  private readonly registry: ProjectRegistry;
  private readonly dataRoot: string;
  private readonly onChange: ((change: IntakeChange) => void) | undefined;
  private readonly onOpenTab: ((project: ProjectRecord, workspace: WorkspaceRecord) => boolean | Promise<boolean>) | undefined;
  private readonly onProjectPruned: ((projectId: string, workspacePaths: readonly string[]) => boolean) | undefined;
  private readonly onProjectSleep: ((projectId: string) => void | Promise<void>) | undefined;
  private readonly requestedPort: number;
  private readonly host: string;
  private readonly log: (message: string) => void;
  private server: Server | null = null;
  private listeningPort = 0;

  constructor(options: IntakeServerOptions) {
    this.registry = options.registry;
    this.dataRoot = options.dataRoot;
    this.onChange = options.onChange;
    this.onOpenTab = options.onOpenTab;
    this.onProjectPruned = options.onProjectPruned;
    this.onProjectSleep = options.onProjectSleep;
    this.requestedPort = options.port ?? DEFAULT_PORT;
    this.host = options.host ?? '127.0.0.1';
    this.log = options.log ?? (() => {});
  }

  get port(): number {
    return this.listeningPort || this.requestedPort;
  }

  private isPersonalOwnerTargetPath(candidatePath: unknown): boolean {
    if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
    const normalizedCandidate = normalizeProjectPath(candidatePath);
    if (!normalizedCandidate) return false;
    const normalizedForMe = normalizeProjectPath(StorageLocations.getPersonalOwnerWorkspaceDir());
    if (
      normalizedForMe &&
      (normalizedCandidate === normalizedForMe || normalizedCandidate.startsWith(`${normalizedForMe}/`))
    ) {
      return true;
    }
    return (
      normalizedCandidate === 'antifan/for-me' ||
      normalizedCandidate.endsWith('/antifan/for-me') ||
      normalizedCandidate.includes('/antifan/for-me/') ||
      normalizedCandidate === 'partitions/for-me-owner' ||
      normalizedCandidate.endsWith('/partitions/for-me-owner') ||
      normalizedCandidate.includes('/partitions/for-me-owner/')
    );
  }

  private assertNotPersonalOwnerRequest(input: {
    projectId?: unknown;
    workspaceId?: unknown;
    path?: unknown;
    parentPath?: unknown;
    parentProjectId?: unknown;
    personalOwnerOnly?: unknown;
  }): void {
    const projectIdStr = typeof input.projectId === 'string' ? input.projectId.trim() : '';
    const parentProjectIdStr = typeof input.parentProjectId === 'string' ? input.parentProjectId.trim() : '';
    const workspaceIdStr = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : '';
    if (
      input.personalOwnerOnly === true ||
      isPersonalOwnerProjectId(projectIdStr) ||
      isPersonalOwnerProjectId(parentProjectIdStr) ||
      isPersonalOwnerWorkspaceId(workspaceIdStr) ||
      this.registry.isPersonalOwnerProject(projectIdStr) ||
      this.registry.isPersonalOwnerProject(parentProjectIdStr) ||
      this.isPersonalOwnerTargetPath(input.path) ||
      this.isPersonalOwnerTargetPath(input.parentPath)
    ) {
      throw new IntakeError(403, PERSONAL_OWNER_LOCK_CODE);
    }
  }

  /** Idempotent open: the same workspace path maps onto one project, never two. */
  openProject(input: unknown): IntakeOpenResult {
    const body = (input ?? {}) as {
      name?: unknown;
      path?: unknown;
      parentPath?: unknown;
      parentProjectId?: unknown;
      projectId?: unknown;
      personalOwnerOnly?: unknown;
    };
    this.assertNotPersonalOwnerRequest({
      projectId: body.projectId,
      path: body.path,
      parentPath: body.parentPath,
      parentProjectId: body.parentProjectId,
      personalOwnerOnly: body.personalOwnerOnly,
    });
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw new IntakeError(400, 'name-required');
    const workspacePath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!workspacePath) throw new IntakeError(400, 'path-required');
    const key = normalizeProjectPath(workspacePath);
    if (!key) throw new IntakeError(400, 'path-required');

    const existing = this.registry.findOpenByPath(workspacePath);
    if (existing) {
      if (existing.project.personalOwnerOnly === true || isPersonalOwnerProjectId(existing.project.id)) {
        throw new IntakeError(403, PERSONAL_OWNER_LOCK_CODE);
      }
      return { ...existing, created: false, nested: existing.nested };
    }

    const parent = this.resolveParent(body.parentPath, body.parentProjectId);
    if (parent) {
      if (parent.personalOwnerOnly === true || isPersonalOwnerProjectId(parent.id)) {
        throw new IntakeError(403, PERSONAL_OWNER_LOCK_CODE);
      }
      const workspace = this.registry.attachWorkspace(parent.id, workspacePath);
      this.onChange?.({ kind: 'workspace-attached', project: parent, workspace });
      this.log(`intake: attached ${workspace.rootPath} under ${parent.id}`);
      return { project: parent, workspace, created: false, nested: true };
    }

    const closed = this.registry.findClosedByPath(workspacePath);
    if (closed) {
      if (closed.project.personalOwnerOnly === true || isPersonalOwnerProjectId(closed.project.id)) {
        throw new IntakeError(403, PERSONAL_OWNER_LOCK_CODE);
      }
      const reopened = this.registry.reopenProject(closed.project.id, {
        name,
        dataRoot: this.dataRoot,
        workspaceRootPath: workspacePath,
      });
      const workspace = reopened.workspace ?? this.registry.attachWorkspace(reopened.project.id, workspacePath);
      if (body.parentPath !== undefined || body.parentProjectId !== undefined) {
        this.log(`intake: WARNING unresolved parent for ${workspacePath}; reopened top-level project ${reopened.project.id}`);
      }
      this.onChange?.({ kind: 'project-opened', project: reopened.project, workspace });
      this.log(`intake: reopened ${reopened.project.id} (${reopened.project.name}) at ${workspace.rootPath}`);
      return {
        project: reopened.project,
        workspace,
        created: false,
        nested: this.registry.listWorkspaces(reopened.project.id).length > 1,
      };
    }

    const project = this.registry.createProject(name, this.dataRoot, workspacePath);
    const workspace = this.registry.attachWorkspace(project.id, workspacePath);
    if (body.parentPath !== undefined || body.parentProjectId !== undefined) {
      this.log(`intake: WARNING unresolved parent for ${workspacePath}; created top-level project ${project.id}`);
    }
    this.onChange?.({ kind: 'project-opened', project, workspace });
    this.log(`intake: opened ${project.id} (${name}) at ${workspace.rootPath}`);
    return { project, workspace, created: true, nested: false };
  }

  async openTab(projectId: string, workspaceId?: string): Promise<boolean> {
    this.assertNotPersonalOwnerRequest({ projectId, workspaceId });
    let project: ProjectRecord;
    try {
      project = this.registry.getProject(projectId);
    } catch {
      return false;
    }
    if (project.personalOwnerOnly === true || project.id === PERSONAL_OWNER_PROJECT_ID) {
      throw new IntakeError(403, PERSONAL_OWNER_LOCK_CODE);
    }
    if (project.state !== 'open') return false;
    const workspaces = this.registry.listWorkspaces(project.id);
    const workspace = workspaceId
      ? workspaces.find((item) => item.id === workspaceId)
      : workspaces[0];
    if (!workspace) return false;
    const opened = (await this.onOpenTab?.(project, workspace)) ?? false;
    if (opened) this.log(`intake: opened tab for ${project.id}/${workspace.id}`);
    return opened;
  }

  detachWorkspace(projectId: string, workspaceId: string): boolean {
    this.assertNotPersonalOwnerRequest({ projectId, workspaceId });
    try {
      this.registry.detachWorkspace(workspaceId, projectId);
    } catch {
      return false;
    }
    this.onChange?.({ kind: 'workspace-detached', projectId, workspaceId });
    this.log(`intake: detached ${workspaceId} from ${projectId}`);
    return true;
  }

  closeProject(projectId: string): boolean {
    this.assertNotPersonalOwnerRequest({ projectId });
    let project: ProjectRecord;
    try {
      project = this.registry.getProject(projectId);
    } catch {
      return false;
    }
    if (project.personalOwnerOnly === true || project.id === PERSONAL_OWNER_PROJECT_ID) {
      throw new IntakeError(403, PERSONAL_OWNER_LOCK_CODE);
    }
    if (project.state === 'closed') return false;
    this.requestProjectSleep(projectId);
    this.registry.closeProject(projectId);
    this.onChange?.({ kind: 'project-closed', projectId });
    this.log(`intake: closed ${projectId}`);
    return true;
  }

  /**
   * Closes every open project outside `keepProjectIds` and asks the app to clear the capsule
   * affiliation behind it. Saved tabs and appearance are untouched: a prune removes the row, it
   * does not remove the project's history. A capsule left claiming a pruned project would
   * re-register it on the next boot, so an uncleared affiliation fails the project, not just a
   * log line.
   */
  pruneProjects(keepProjectIds: readonly string[]): { closed: string[]; kept: number; affiliationCleared: number; affiliationKept: string[] } {
    const keep = new Set(keepProjectIds.map((id) => id.trim()).filter((id) => id.length > 0));
    const closed: string[] = [];
    const affiliationKept: string[] = [];
    let affiliationCleared = 0;
    for (const project of this.registry.listProjects()) {
      // The control-plane lease identity and owner personal "For Me" project are never pruned via Orca sync.
      if (
        project.state !== 'open' ||
        keep.has(project.id) ||
        project.id === CONTROL_PLANE_DEFAULT_PROJECT_ID ||
        project.id === PERSONAL_OWNER_PROJECT_ID ||
        project.personalOwnerOnly === true
      ) continue;
      this.requestProjectSleep(project.id);
      // Closing detaches the workspaces, so the folders must be read before the close.
      const workspacePaths = this.registry.listWorkspaces(project.id).map((workspace) => workspace.rootPath);
      try {
        this.registry.closeProject(project.id);
      } catch {
        continue;
      }
      closed.push(project.id);
      if (!this.onProjectPruned) continue;
      try {
        if (this.onProjectPruned(project.id, workspacePaths)) {
          affiliationCleared++;
        } else {
          affiliationKept.push(project.id);
        }
      } catch {
        affiliationKept.push(project.id);
      }
    }
    for (const projectId of closed) this.onChange?.({ kind: 'project-closed', projectId });
    this.log(`intake: pruned ${closed.length} project(s); affiliations cleared ${affiliationCleared}, kept ${affiliationKept.length}`);
    return { closed, kept: keep.size, affiliationCleared, affiliationKept };
  }

  private requestProjectSleep(projectId: string): void {
    if (!this.onProjectSleep) return;
    try {
      void this.onProjectSleep(projectId);
    } catch (err) {
      this.log(`intake: sleep request failed for ${projectId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  list(): Array<{ project: ProjectRecord; workspaces: WorkspaceRecord[] }> {
    return this.registry
      .listProjects()
      .filter((project) => project.state === 'open')
      .filter((project) => project.id !== CONTROL_PLANE_DEFAULT_PROJECT_ID)
      .filter((project) => project.personalOwnerOnly !== true && !isPersonalOwnerProjectId(project.id))
      .map((project) => ({ project, workspaces: this.registry.listWorkspaces(project.id) }));
  }

  async start(): Promise<number> {
    if (this.server) return this.listeningPort;
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        const status = error instanceof IntakeError ? error.status : 500;
        sendJson(res, status, { error: error instanceof Error ? error.message : 'internal-error' });
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', onError);
        resolve();
      });
    });
    const address = server.address();
    this.listeningPort = typeof address === 'object' && address ? address.port : this.requestedPort;
    this.log(`intake: listening on http://${this.host}:${this.listeningPort}`);
    return this.listeningPort;
  }

  dispose(): void {
    this.server?.close();
    this.server = null;
    this.listeningPort = 0;
  }

  private resolveParent(parentPath: unknown, parentProjectId: unknown): ProjectRecord | undefined {
    if (typeof parentProjectId === 'string' && parentProjectId.trim()) {
      try {
        const project = this.registry.getProject(parentProjectId.trim());
        if (project.state === 'open') return project;
      } catch {
        return undefined;
      }
    }
    if (typeof parentPath !== 'string' || !parentPath.trim()) return undefined;
    return this.registry.findOpenByPath(parentPath)?.project;
  }

  /** Returns a rejection status for requests failing the loopback guards, else undefined. */
  private guard(req: IncomingMessage): { status: number; error: string } | undefined {
    const allowed = new Set([
      `http://127.0.0.1:${this.port}`, `http://localhost:${this.port}`,
      `http://127.0.0.1:${DEFAULT_PORT}`, `http://localhost:${DEFAULT_PORT}`,
    ]);
    const origin = req.headers.origin;
    if (origin !== undefined && !allowed.has(String(origin))) return { status: 403, error: 'origin-forbidden' };
    const referer = req.headers.referer;
    if (referer !== undefined) {
      let refererOrigin = '';
      try { refererOrigin = new URL(String(referer)).origin; } catch { /* malformed referer is rejected below */ }
      if (!allowed.has(refererOrigin)) return { status: 403, error: 'origin-forbidden' };
    }
    const token = process.env.ANTIFAN_INTAKE_TOKEN;
    if (token) {
      if (req.headers['x-antifan-intake-token'] !== token) return { status: 401, error: 'token-required' };
    } else if (!tokenWarningLogged) {
      tokenWarningLogged = true;
      this.log('intake: WARNING ANTIFAN_INTAKE_TOKEN is not set; accepting unauthenticated loopback requests');
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rejected = this.guard(req);
    if (rejected) return sendJson(res, rejected.status, { error: rejected.error });

    const url = new URL(req.url ?? '/', `http://${this.host}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && pathname === '/health') return sendJson(res, 200, { ok: true });
    if (req.method === 'GET' && pathname === '/projects') return sendJson(res, 200, { projects: this.list() });

    if (req.method === 'POST' && pathname === '/projects') {
      const result = this.openProject(await readJsonBody(req));
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/projects/prune') {
      const body = (await readJsonBody(req)) as { keep?: unknown } | undefined;
      const keep = Array.isArray(body?.keep)
        ? body.keep.filter((id): id is string => typeof id === 'string')
        : [];
      return sendJson(res, 200, this.pruneProjects(keep));
    }

    const openMatch = /^\/projects\/([^/]+)\/open$/.exec(pathname);
    if (openMatch && req.method === 'POST') {
      const body = (await readJsonBody(req)) as { workspaceId?: unknown } | undefined;
      const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId : undefined;
      const opened = await this.openTab(decodeURIComponent(openMatch[1]!), workspaceId);
      return sendJson(res, opened ? 200 : 409, { opened });
    }

    const workspaceMatch = /^\/projects\/([^/]+)\/workspaces\/([^/]+)$/.exec(pathname);
    if (workspaceMatch && req.method === 'DELETE') {
      const removed = this.detachWorkspace(decodeURIComponent(workspaceMatch[1]!), decodeURIComponent(workspaceMatch[2]!));
      return sendJson(res, removed ? 200 : 404, { removed });
    }

    const projectMatch = /^\/projects\/([^/]+)$/.exec(pathname);
    if (projectMatch && req.method === 'DELETE') {
      const removed = this.closeProject(decodeURIComponent(projectMatch[1]!));
      return sendJson(res, removed ? 200 : 404, { removed });
    }

    sendJson(res, 404, { error: 'not-found' });
  }
}

export class IntakeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
