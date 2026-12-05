/**
 * Workspace shape resolution for edit-mode enforcement.
 *
 * The guard's question is never "which tool", it is "which file". This module
 * answers that from the session cwd alone: the nearest annotation-bound ancestor
 * (`.antifan/`, the same rule `theme-qa-gate` uses), the nearest theme root, and
 * the small set of directories a scoped session is allowed to write.
 *
 * Fail closed: a cwd that looks like neither a theme nor an AntiFan workspace has
 * no editable roots, so every write is refused until the person leaves the mode.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const THEME_SUBDIRS = [
  "layout",
  "layouts",
  "templates",
  "sections",
  "snippets",
  "assets",
  "config",
  "configs",
  "locales",
];

/** Directories a scoped session may still use for its own bookkeeping. */
const BOOKKEEPING_SUBDIRS = [".antifan", ".qa", "plans", "reports", "docs", "specs", "tmp"];

/** Root-level files a scoped session may write (theme metadata, workspace docs). */
const ROOT_FILE_EXTS = [".json", ".md", ".liquid", ".txt"];

const HRV_MARKER = ".hrv-sync-state.json";
const MAX_WALK_UP = 12;

/**
 * Strong theme evidence. A lone `config/` or `assets/` directory is far too common
 * (dotfiles, app configs) to call a workspace a theme; a theme always ships
 * `templates/` next to at least one of the Liquid content directories, or carries
 * the Haravan sync marker.
 */
function looksLikeThemeRoot(dir: string): boolean {
  if (isFile(path.join(dir, HRV_MARKER))) return true;
  if (!isDirectory(path.join(dir, "templates"))) return false;
  return ["layout", "layouts", "sections", "snippets"].some((sub) => isDirectory(path.join(dir, sub)));
}

export interface EditGuardConfig {
  allowExtraPaths: string[];
  error: string | null;
}

export interface WorkspaceShape {
  cwd: string;
  /** Nearest annotation root, else theme root, else cwd. */
  workspaceRoot: string;
  annotationRoot: string | null;
  themeRoot: string | null;
  /** Absolute directories whose subtrees are writable in a scoped mode. */
  editableRoots: string[];
  /** Absolute directories where a root-level ROOT_FILE_EXTS file is writable. */
  rootFileDirs: string[];
  allowExtraPaths: string[];
  configError: string | null;
}

export type WriteVerdict =
  | { decision: "allow"; absPath: string }
  | {
      decision: "block";
      code: "REFUSED_EDIT_SCOPE" | "REFUSED_THEME_ROOT_UNRESOLVED";
      absPath: string;
      reason: string;
    };

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/** True when `child` is `parent` or below it, Windows-case-insensitively. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

/** `%ANTIFAN_DATA_ROOT%/edit-guard.json`, the only way to widen the allow-list. */
export function loadEditGuardConfig(
  env: Record<string, string | undefined> = process.env,
): EditGuardConfig {
  const root = env.ANTIFAN_DATA_ROOT;
  if (typeof root !== "string" || root.trim().length === 0) {
    return { allowExtraPaths: [], error: null };
  }
  const configPath = path.join(root.trim(), "edit-guard.json");
  if (!isFile(configPath)) return { allowExtraPaths: [], error: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      allowExtraPaths?: unknown;
    };
    const raw = Array.isArray(parsed?.allowExtraPaths) ? parsed.allowExtraPaths : [];
    const allowExtraPaths = raw
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => path.resolve(entry.trim()));
    return { allowExtraPaths, error: null };
  } catch (error) {
    return {
      allowExtraPaths: [],
      error: error instanceof Error ? error.message : "unreadable edit-guard.json",
    };
  }
}

export function resolveWorkspaceShape(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): WorkspaceShape {
  const start = path.resolve(cwd && cwd.trim().length > 0 ? cwd : process.cwd());
  let annotationRoot: string | null = null;
  let themeRoot: string | null = null;
  let dir = start;
  for (let depth = 0; depth <= MAX_WALK_UP; depth += 1) {
    if (annotationRoot === null && isDirectory(path.join(dir, ".antifan"))) {
      annotationRoot = dir;
    }
    if (themeRoot === null && looksLikeThemeRoot(dir)) {
      themeRoot = dir;
    }
    if (annotationRoot !== null && themeRoot !== null) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const workspaceRoot = annotationRoot ?? themeRoot ?? start;
  const editableRoots: string[] = [];
  if (themeRoot !== null) {
    for (const sub of THEME_SUBDIRS) {
      const candidate = path.join(themeRoot, sub);
      if (isDirectory(candidate)) editableRoots.push(candidate);
    }
  }
  for (const sub of BOOKKEEPING_SUBDIRS) {
    const candidate = path.join(workspaceRoot, sub);
    if (isDirectory(candidate)) editableRoots.push(candidate);
  }

  const rootFileDirs: string[] = [];
  if (themeRoot !== null) rootFileDirs.push(themeRoot);
  if (workspaceRoot !== themeRoot) rootFileDirs.push(workspaceRoot);

  const config = loadEditGuardConfig(env);

  return {
    cwd: start,
    workspaceRoot,
    annotationRoot,
    themeRoot,
    editableRoots,
    rootFileDirs,
    allowExtraPaths: config.allowExtraPaths,
    configError: config.error,
  };
}

/**
 * Resolves one write target. `rawTarget` may be relative (hook cwd is the session
 * cwd) or absolute; a missing or non-string target is a refusal, never a pass.
 */
export function classifyWritePath(shape: WorkspaceShape, rawTarget: unknown): WriteVerdict {
  const raw = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (raw.length === 0) {
    return {
      decision: "block",
      code: "REFUSED_EDIT_SCOPE",
      absPath: "",
      reason: "write target path is missing or not a string",
    };
  }
  const absPath = path.resolve(shape.cwd, raw);
  for (const root of shape.editableRoots) {
    if (isInside(root, absPath)) return { decision: "allow", absPath };
  }
  for (const extra of shape.allowExtraPaths) {
    if (isInside(extra, absPath)) return { decision: "allow", absPath };
  }
  if (shape.rootFileDirs.some((dir) => path.dirname(absPath) === dir)) {
    if (ROOT_FILE_EXTS.includes(path.extname(absPath).toLowerCase())) {
      return { decision: "allow", absPath };
    }
  }
  if (shape.themeRoot === null && shape.annotationRoot === null) {
    return {
      decision: "block",
      code: "REFUSED_THEME_ROOT_UNRESOLVED",
      absPath,
      reason: `no theme root and no .antifan/ found walking up from ${shape.cwd}; ask the user to re-send the request in Core mode (the [🧠Core-Context] tag) to leave the mode`,
    };
  }
  return {
    decision: "block",
    code: "REFUSED_EDIT_SCOPE",
    absPath,
    reason: `outside the writable set of ${shape.themeRoot ?? shape.workspaceRoot}`,
  };
}

export interface ShopIdentityTuple {
  orgId: string;
  themeId: string;
  themeName?: string;
  source: "cli_local" | "workspace_context" | "sapo_cli_local";
  platform?: "haravan" | "sapo";
}

export function resolveShopIdentity(workspaceRoot: string): ShopIdentityTuple | null {
  if (!workspaceRoot || typeof workspaceRoot !== "string") return null;

  const cliLocalPath = path.join(workspaceRoot, ".haravan-cli_local.json");
  try {
    if (fs.existsSync(cliLocalPath)) {
      const raw = fs.readFileSync(cliLocalPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const orgId = parsed.org_id != null ? String(parsed.org_id).trim() : "";
        const themeId = parsed.theme_id != null ? String(parsed.theme_id).trim() : "";
        if (orgId.length > 0 && themeId.length > 0) {
          const themeName =
            typeof parsed.theme_name === "string" && parsed.theme_name.trim().length > 0
              ? parsed.theme_name.trim()
              : undefined;
          return {
            orgId,
            themeId,
            themeName,
            source: "cli_local",
            platform: "haravan",
          };
        }
      }
    }
  } catch {
    // Malformed JSON or unreadable file: fall through to fallback
  }

  const sapoLocalPath = path.join(workspaceRoot, ".sapo-cli_local.json");
  try {
    if (fs.existsSync(sapoLocalPath)) {
      const raw = fs.readFileSync(sapoLocalPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const themeId = parsed.theme_id != null ? String(parsed.theme_id).trim() : "";
        if (themeId.length > 0) {
          const storePrefix = typeof parsed.store_prefix === "string" ? parsed.store_prefix.trim() : "";
          const storeDomain = typeof parsed.store_domain === "string" ? parsed.store_domain.trim() : "";
          const themeName =
            typeof parsed.theme_name === "string" && parsed.theme_name.trim().length > 0
              ? parsed.theme_name.trim()
              : undefined;
          return {
            orgId: storePrefix || storeDomain || "sapo",
            themeId,
            themeName,
            source: "sapo_cli_local",
            platform: "sapo",
          };
        }
      }
    }
  } catch {
  }

  const candidateContextFiles = [
    path.join(workspaceRoot, ".workspace-context.json"),
    path.join(workspaceRoot, "workspace-context.json"),
  ];

  for (const ctxPath of candidateContextFiles) {
    try {
      if (fs.existsSync(ctxPath)) {
        const raw = fs.readFileSync(ctxPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          const haravan = parsed.haravan;
          if (haravan && typeof haravan === "object") {
            const orgId =
              haravan.org_id != null
                ? String(haravan.org_id).trim()
                : haravan.orgId != null
                  ? String(haravan.orgId).trim()
                  : "";
            const themeId =
              haravan.theme_id != null
                ? String(haravan.theme_id).trim()
                : haravan.themeId != null
                  ? String(haravan.themeId).trim()
                  : "";
            if (orgId.length > 0 && themeId.length > 0) {
              const themeName =
                typeof haravan.theme_name === "string" && haravan.theme_name.trim().length > 0
                  ? haravan.theme_name.trim()
                  : typeof haravan.themeName === "string" && haravan.themeName.trim().length > 0
                    ? haravan.themeName.trim()
                    : undefined;
              return {
                orgId,
                themeId,
                themeName,
                source: "workspace_context",
                platform: "haravan",
              };
            }
          }
        }
      }
    } catch {
      // Continue to next candidate
    }
  }

  return null;
}

/**
 * Shared workspace folders that group many theme projects (`E:/Work/customizes/<shop>`,
 * `E:/Work/themes/devs2/<theme>`). A binding file that happens to sit in one of them (a stray
 * `.haravan-cli_local.json`) must never become the binding of every project below it, so the
 * walk up from a nested folder stops at the first one instead of reading it. A theme folder that
 * itself carries the binding file (`start`) is always honoured, whatever its name.
 */
const CONTAINER_DIR_NAMES: ReadonlySet<string> = new Set(["customizes", "themes", "devs2", "f1genz", "shopify", "apps", "work"]);

/** True for a shared container folder or a drive/filesystem root. Names compare case-insensitively (Windows paths). */
function isContainerDir(dir: string): boolean {
  if (path.parse(dir).root === dir) return true;
  return CONTAINER_DIR_NAMES.has(path.basename(dir).toLowerCase());
}

/** Nearest folder at or above `start` that holds `fileName`, never reading a container folder reached from below `start`. */
function findBindingFileRoot(start: string, fileName: string): string | null {
  const origin = path.resolve(start);
  let current = origin;
  for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
    if (current !== origin && isContainerDir(current)) return null;
    if (fs.existsSync(path.join(current, fileName))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** Nearest folder at or above `start` that holds `.haravan-cli_local.json`, stopping before a shared container folder. */
export function findBindingRoot(start: string): string | null {
  return findBindingFileRoot(start, ".haravan-cli_local.json");
}

/** Nearest folder at or above `start` that holds `.sapo-cli_local.json` (the file `sapo select` writes), stopping before a shared container folder. */
export function findSapoBindingRoot(start: string): string | null {
  return findBindingFileRoot(start, ".sapo-cli_local.json");
}

/** The numeric `theme_id` that `sapo select` stored in `<root>/.sapo-cli_local.json`; null when absent, unreadable or not numeric. */
export function readSapoBoundThemeId(root: string): string | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, ".sapo-cli_local.json"), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !("theme_id" in parsed)) return null;
    const id = String(parsed.theme_id ?? "").trim();
    return /^[1-9]\d{0,19}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}
