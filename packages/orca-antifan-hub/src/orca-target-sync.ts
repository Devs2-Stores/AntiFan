import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const PROJECT_PREFERENCES_FILE = 'project-preferences.json';
export const WORKSPACE_CAPSULES_FILE = 'workspace-capsules.json';
export const PROJECT_PREFERENCES_MAX = 512;

/**
 * Valid Orca target format accepted by this plugin (and accepted by AntiFan's ProjectPreferences):
 * starts with alphanumeric, followed by up to 127 chars in [A-Za-z0-9:_.-].
 */
export const ORCA_TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/;

const CONTROL_PLANE_PROJECT_ID_PATTERN = /^project-[a-z0-9-]{0,25}[0-9a-f-]{20,}$/;
const FULL_PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{1,32}-[0-9a-f-]{20,}$/;

export function isValidProjectId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return (
    value.startsWith('project-') &&
    FULL_PROJECT_ID_PATTERN.test(value) &&
    CONTROL_PLANE_PROJECT_ID_PATTERN.test(value)
  );
}

export function isValidOrcaTarget(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && ORCA_TARGET_PATTERN.test(trimmed);
}

export interface WorkspaceCapsuleRecord {
  id: string;
  name: string;
  workspacePath: string;
  projectId: string;
  workspaceId: string;
  updatedAt: number;
}

export interface CapsuleMatchResult {
  projectId: string;
  workspaceId: string;
  capsuleId: string;
  capsuleName: string;
  workspacePath: string;
  matchedVia: 'prefix' | 'worktree';
}

export interface ProjectPreferenceEntry {
  color?: string;
  starred?: boolean;
  orcaTarget?: string;
  [key: string]: unknown;
}

export interface ProjectPreferencesDocument {
  version: number;
  projects: Record<string, ProjectPreferenceEntry>;
  [key: string]: unknown;
}

function isWindowsPathStyle(value: string): boolean {
  return process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function normalizeForPrefixMatch(rawPath: string): string {
  const pathLib = isWindowsPathStyle(rawPath) ? path.win32 : path;
  const resolved = pathLib.resolve(rawPath);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    const missing: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = pathLib.dirname(current);
      if (parent === current) break;
      missing.push(pathLib.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync.native(current);
        canonical = pathLib.join(realAncestor, ...missing.reverse());
        break;
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
  const rootPart = pathLib.parse(canonical).root;
  const trimmed = canonical.length > rootPart.length ? canonical.replace(/[\\/]+$/, '') : canonical;
  return isWindowsPathStyle(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function isPrefixInsideOrEqual(ancestorNormalized: string, candidateNormalized: string): boolean {
  const pathLib = isWindowsPathStyle(ancestorNormalized) ? path.win32 : path;
  const rel = pathLib.relative(ancestorNormalized, candidateNormalized);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathLib.sep}`) && !pathLib.isAbsolute(rel));
}

function resolveWorktreeCommonGitDir(
  gitdirPath: string,
  segmentEquals: (a: string, b: string) => boolean,
): string | undefined {
  const commondirPath = path.join(gitdirPath, 'commondir');
  try {
    const stat = fs.statSync(commondirPath);
    if (stat.isFile() && stat.size > 0 && stat.size <= 4096) {
      const rawCommon = fs.readFileSync(commondirPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim();
      if (rawCommon && !rawCommon.includes('\0')) {
        return path.resolve(gitdirPath, rawCommon);
      }
    }
  } catch {
    // Fall through to standard .git/worktrees/<name> heuristic.
  }
  const worktreesDir = path.dirname(gitdirPath);
  const parentGitDir = path.dirname(worktreesDir);
  if (
    worktreesDir !== gitdirPath &&
    parentGitDir !== worktreesDir &&
    segmentEquals(path.basename(worktreesDir), 'worktrees') &&
    segmentEquals(path.basename(parentGitDir), '.git')
  ) {
    return parentGitDir;
  }
  return undefined;
}

export function resolveGitWorktreeMainPath(workspacePath: string): string | undefined {
  const normalizedInput = path.resolve(workspacePath);
  const isWin = isWindowsPathStyle(normalizedInput);
  const segmentEquals = (a: string, b: string): boolean => (isWin ? a.toLowerCase() === b.toLowerCase() : a === b);
  let current = normalizedInput;

  for (;;) {
    const dotGitPath = path.join(current, '.git');
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(dotGitPath);
    } catch {
      stat = undefined;
    }
    if (stat) {
      if (stat.isDirectory()) return undefined;
      if (!stat.isFile() || stat.size === 0 || stat.size > 65_536) return undefined;
      let rawContent: string;
      try {
        rawContent = fs.readFileSync(dotGitPath, 'utf8');
      } catch {
        return undefined;
      }
      const firstLine = rawContent.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]?.trim() ?? '';
      const match = /^gitdir:\s*(.+)$/.exec(firstLine);
      const gitdirRaw = match?.[1]?.trim();
      if (!gitdirRaw || gitdirRaw.includes('\0')) return undefined;
      const gitdirPath = path.resolve(current, gitdirRaw);
      const commonGitDir = resolveWorktreeCommonGitDir(gitdirPath, segmentEquals);
      if (!commonGitDir || !segmentEquals(path.basename(commonGitDir), '.git')) return undefined;
      const mainRepoRoot = path.dirname(commonGitDir);
      if (!mainRepoRoot || mainRepoRoot === commonGitDir) return undefined;
      const relFromWorktree = path.relative(current, normalizedInput);
      return relFromWorktree ? path.join(mainRepoRoot, relFromWorktree) : mainRepoRoot;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function readWorkspaceCapsules(dataRoot: string): {
  capsules: WorkspaceCapsuleRecord[];
  activeCapsuleId: string | null;
} {
  const filePath = path.join(dataRoot, 'config', WORKSPACE_CAPSULES_FILE);
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { capsules: [], activeCapsuleId: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { capsules: [], activeCapsuleId: null };
  }

  let rows: unknown[] = [];
  let activeCapsuleId: string | null = null;
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.capsules)) rows = rec.capsules;
    if (typeof rec.activeCapsuleId === 'string' && rec.activeCapsuleId.trim()) {
      activeCapsuleId = rec.activeCapsuleId.trim();
    }
  }

  const capsules: WorkspaceCapsuleRecord[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const rec = row as Record<string, unknown>;
    const projectId = typeof rec.projectId === 'string' ? rec.projectId.trim() : '';
    const workspaceId = typeof rec.workspaceId === 'string' ? rec.workspaceId.trim() : '';
    const workspacePath = typeof rec.workspacePath === 'string' ? rec.workspacePath.trim() : '';
    if (!isValidProjectId(projectId) || !workspaceId || !workspacePath) continue;

    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `${projectId}::${workspaceId}`;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : path.basename(workspacePath);
    const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;

    capsules.push({
      id,
      name,
      workspacePath,
      projectId,
      workspaceId,
      updatedAt,
    });
  }

  return { capsules, activeCapsuleId };
}

function matchLongestPrefix(
  capsules: readonly WorkspaceCapsuleRecord[],
  activeCapsuleId: string | null,
  targetPath: string,
  matchedVia: 'prefix' | 'worktree',
): CapsuleMatchResult | null {
  const normalizedTarget = normalizeForPrefixMatch(targetPath);
  const candidates: Array<{ capsule: WorkspaceCapsuleRecord; rootLength: number }> = [];

  for (const capsule of capsules) {
    const normalizedRoot = normalizeForPrefixMatch(capsule.workspacePath);
    if (!normalizedRoot) continue;
    if (isPrefixInsideOrEqual(normalizedRoot, normalizedTarget)) {
      candidates.push({ capsule, rootLength: normalizedRoot.length });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (b.rootLength !== a.rootLength) return b.rootLength - a.rootLength;
    const aActive = activeCapsuleId !== null && a.capsule.id === activeCapsuleId ? 1 : 0;
    const bActive = activeCapsuleId !== null && b.capsule.id === activeCapsuleId ? 1 : 0;
    if (bActive !== aActive) return bActive - aActive;
    return b.capsule.updatedAt - a.capsule.updatedAt;
  });

  const best = candidates[0]?.capsule;
  if (!best) return null;
  return {
    projectId: best.projectId,
    workspaceId: best.workspaceId,
    capsuleId: best.id,
    capsuleName: best.name,
    workspacePath: best.workspacePath,
    matchedVia,
  };
}

export function resolveAntiFanProjectForWorkspace(
  dataRoot: string,
  workspacePath: string | null | undefined,
): CapsuleMatchResult | null {
  if (!dataRoot || !workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
    return null;
  }

  const { capsules, activeCapsuleId } = readWorkspaceCapsules(dataRoot);
  if (capsules.length === 0) return null;

  const direct = matchLongestPrefix(capsules, activeCapsuleId, workspacePath, 'prefix');
  if (direct) return direct;

  const worktreeMain = resolveGitWorktreeMainPath(workspacePath);
  if (worktreeMain) {
    return matchLongestPrefix(capsules, activeCapsuleId, worktreeMain, 'worktree');
  }

  return null;
}

export function getProjectPreferencesPath(dataRoot: string): string {
  return path.join(dataRoot, 'config', PROJECT_PREFERENCES_FILE);
}

export function readProjectPreferencesDocument(dataRoot: string): ProjectPreferencesDocument {
  const filePath = getProjectPreferencesPath(dataRoot);
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { version: 1, projects: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { version: 1, projects: {} };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { version: 1, projects: {} };
  }

  const rec = parsed as Record<string, unknown>;
  const rawProjects = rec.projects;
  const projects: Record<string, ProjectPreferenceEntry> = {};

  if (rawProjects && typeof rawProjects === 'object' && !Array.isArray(rawProjects)) {
    for (const [key, val] of Object.entries(rawProjects as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      projects[key] = { ...(val as ProjectPreferenceEntry) };
    }
  }

  return {
    ...rec,
    version: typeof rec.version === 'number' && Number.isFinite(rec.version) ? rec.version : 1,
    projects,
  };
}

export function getProjectOrcaTarget(dataRoot: string, projectId: string): string | null {
  if (!isValidProjectId(projectId)) return null;
  const doc = readProjectPreferencesDocument(dataRoot);
  const entry = doc.projects[projectId];
  if (!entry || typeof entry !== 'object') return null;
  return isValidOrcaTarget(entry.orcaTarget) ? entry.orcaTarget.trim() : null;
}

const RENAME_RETRY_DELAYS_MS = [20, 40];
const MAX_RENAME_ATTEMPTS = 3;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, ms);
    return;
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // Fallback wait when SharedArrayBuffer is unavailable.
    }
  }
}

export function writeJsonAtomic(
  filePath: string,
  payload: unknown,
  hooks?: {
    renameSync?: (oldPath: fs.PathLike, newPath: fs.PathLike) => void;
    sleepSync?: (ms: number) => void;
  },
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const renameFn = hooks?.renameSync ?? fs.renameSync;
  const waitFn = hooks?.sleepSync ?? sleepSync;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
    for (let attempt = 0; attempt < MAX_RENAME_ATTEMPTS; attempt += 1) {
      try {
        renameFn(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < MAX_RENAME_ATTEMPTS - 1) {
          waitFn(RENAME_RETRY_DELAYS_MS[attempt] ?? 40);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw err;
  }
}

export type OrcaTargetUpdateResult =
  | { ok: true; projectId: string; orcaTarget: string | null }
  | { ok: false; code: 'INVALID_PROJECT_ID' | 'INVALID_ORCA_TARGET' | 'PREFERENCES_CAP_EXCEEDED' | 'WRITE_FAILED'; error: string };

export function setProjectOrcaTarget(
  dataRoot: string,
  projectId: string,
  target: string,
): OrcaTargetUpdateResult {
  if (!isValidProjectId(projectId)) {
    return {
      ok: false,
      code: 'INVALID_PROJECT_ID',
      error: `projectId không hợp lệ: '${String(projectId)}'`,
    };
  }
  if (!isValidOrcaTarget(target)) {
    return {
      ok: false,
      code: 'INVALID_ORCA_TARGET',
      error: `Đích Orca '${String(target)}' không khớp ${ORCA_TARGET_PATTERN.source}`,
    };
  }

  const trimmedTarget = target.trim();
  const doc = readProjectPreferencesDocument(dataRoot);
  const existing = doc.projects[projectId];
  if (!existing && Object.keys(doc.projects).length >= PROJECT_PREFERENCES_MAX) {
    return {
      ok: false,
      code: 'PREFERENCES_CAP_EXCEEDED',
      error: `Đã chạm ngưỡng tối đa ${PROJECT_PREFERENCES_MAX} project trong project-preferences.json`,
    };
  }

  const nextEntry: ProjectPreferenceEntry = {
    ...(existing ?? {}),
    orcaTarget: trimmedTarget,
  };
  const nextDoc: ProjectPreferencesDocument = {
    ...doc,
    version: doc.version || 1,
    projects: {
      ...doc.projects,
      [projectId]: nextEntry,
    },
  };

  try {
    writeJsonAtomic(getProjectPreferencesPath(dataRoot), nextDoc);
    return { ok: true, projectId, orcaTarget: trimmedTarget };
  } catch (err) {
    return {
      ok: false,
      code: 'WRITE_FAILED',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function clearProjectOrcaTarget(dataRoot: string, projectId: string): OrcaTargetUpdateResult {
  if (!isValidProjectId(projectId)) {
    return {
      ok: false,
      code: 'INVALID_PROJECT_ID',
      error: `projectId không hợp lệ: '${String(projectId)}'`,
    };
  }

  const doc = readProjectPreferencesDocument(dataRoot);
  const existing = doc.projects[projectId];
  if (!existing || !('orcaTarget' in existing)) {
    return { ok: true, projectId, orcaTarget: null };
  }

  const { orcaTarget: _removed, ...restEntry } = existing;
  void _removed;

  const nextProjects = { ...doc.projects };
  if (Object.keys(restEntry).length === 0) {
    delete nextProjects[projectId];
  } else {
    nextProjects[projectId] = restEntry;
  }

  const nextDoc: ProjectPreferencesDocument = {
    ...doc,
    version: doc.version || 1,
    projects: nextProjects,
  };

  try {
    writeJsonAtomic(getProjectPreferencesPath(dataRoot), nextDoc);
    return { ok: true, projectId, orcaTarget: null };
  } catch (err) {
    return {
      ok: false,
      code: 'WRITE_FAILED',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
