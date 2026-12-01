// packages/orca-theme-guard/src/worker.ts
import * as fs2 from "node:fs";
import * as path4 from "node:path";

// src/omp-hooks/edit-guard-policy.ts
import * as path2 from "node:path";

// src/omp-hooks/edit-mode.ts
var EDIT_MODE_ENV = "ANTIFAN_EDIT_MODE";
var EDIT_MODES = ["unset", "core", "direct", "fast"];
var SCOPED_MODES = ["direct", "fast"];
var MODE_LABELS = {
  unset: "unset",
  core: "Core-Context",
  direct: "Direct-Edit",
  fast: "Super-Fast"
};
function readEditModeEnv(env = process.env) {
  const raw = env[EDIT_MODE_ENV];
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  return EDIT_MODES.includes(value) ? value : null;
}

// src/omp-hooks/theme-paths.ts
import * as fs from "node:fs";
import * as path from "node:path";
var THEME_SUBDIRS = [
  "layout",
  "layouts",
  "templates",
  "sections",
  "snippets",
  "assets",
  "config",
  "configs",
  "locales"
];
var BOOKKEEPING_SUBDIRS = [".antifan", ".qa", "plans", "reports", "docs", "specs", "tmp"];
var ROOT_FILE_EXTS = [".json", ".md", ".liquid", ".txt"];
var HRV_MARKER = ".hrv-sync-state.json";
var MAX_WALK_UP = 12;
function looksLikeThemeRoot(dir) {
  if (isFile(path.join(dir, HRV_MARKER))) return true;
  if (!isDirectory(path.join(dir, "templates"))) return false;
  return ["layout", "layouts", "sections", "snippets"].some((sub) => isDirectory(path.join(dir, sub)));
}
function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}
function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}
function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}
function loadEditGuardConfig(env = process.env) {
  const root = env.ANTIFAN_DATA_ROOT;
  if (typeof root !== "string" || root.trim().length === 0) {
    return { allowExtraPaths: [], error: null };
  }
  const configPath = path.join(root.trim(), "edit-guard.json");
  if (!isFile(configPath)) return { allowExtraPaths: [], error: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const raw = Array.isArray(parsed?.allowExtraPaths) ? parsed.allowExtraPaths : [];
    const allowExtraPaths = raw.filter((entry) => typeof entry === "string" && entry.trim().length > 0).map((entry) => path.resolve(entry.trim()));
    return { allowExtraPaths, error: null };
  } catch (error) {
    return {
      allowExtraPaths: [],
      error: error instanceof Error ? error.message : "unreadable edit-guard.json"
    };
  }
}
function resolveWorkspaceShape(cwd, env = process.env) {
  const start = path.resolve(cwd && cwd.trim().length > 0 ? cwd : process.cwd());
  let annotationRoot = null;
  let themeRoot = null;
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
  const editableRoots = [];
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
  const rootFileDirs = [];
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
    configError: config.error
  };
}
function classifyWritePath(shape, rawTarget) {
  const raw = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (raw.length === 0) {
    return {
      decision: "block",
      code: "REFUSED_EDIT_SCOPE",
      absPath: "",
      reason: "write target path is missing or not a string"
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
      reason: `no theme root and no .antifan/ found walking up from ${shape.cwd}; ask the user to re-send the request in Core mode (the [\u{1F9E0}Core-Context] tag) to leave the mode`
    };
  }
  return {
    decision: "block",
    code: "REFUSED_EDIT_SCOPE",
    absPath,
    reason: `outside the writable set of ${shape.themeRoot ?? shape.workspaceRoot}`
  };
}
function resolveShopIdentity(workspaceRoot) {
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
          const themeName = typeof parsed.theme_name === "string" && parsed.theme_name.trim().length > 0 ? parsed.theme_name.trim() : void 0;
          return {
            orgId,
            themeId,
            themeName,
            source: "cli_local",
            platform: "haravan"
          };
        }
      }
    }
  } catch {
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
          const themeName = typeof parsed.theme_name === "string" && parsed.theme_name.trim().length > 0 ? parsed.theme_name.trim() : void 0;
          return {
            orgId: storePrefix || storeDomain || "sapo",
            themeId,
            themeName,
            source: "sapo_cli_local",
            platform: "sapo"
          };
        }
      }
    }
  } catch {
  }
  const candidateContextFiles = [
    path.join(workspaceRoot, ".workspace-context.json"),
    path.join(workspaceRoot, "workspace-context.json")
  ];
  for (const ctxPath of candidateContextFiles) {
    try {
      if (fs.existsSync(ctxPath)) {
        const raw = fs.readFileSync(ctxPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          const haravan = parsed.haravan;
          if (haravan && typeof haravan === "object") {
            const orgId = haravan.org_id != null ? String(haravan.org_id).trim() : haravan.orgId != null ? String(haravan.orgId).trim() : "";
            const themeId = haravan.theme_id != null ? String(haravan.theme_id).trim() : haravan.themeId != null ? String(haravan.themeId).trim() : "";
            if (orgId.length > 0 && themeId.length > 0) {
              const themeName = typeof haravan.theme_name === "string" && haravan.theme_name.trim().length > 0 ? haravan.theme_name.trim() : typeof haravan.themeName === "string" && haravan.themeName.trim().length > 0 ? haravan.themeName.trim() : void 0;
              return {
                orgId,
                themeId,
                themeName,
                source: "workspace_context",
                platform: "haravan"
              };
            }
          }
        }
      }
    } catch {
    }
  }
  return null;
}
function findBindingRoot(start) {
  let current = path.resolve(start);
  for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
    if (fs.existsSync(path.join(current, ".haravan-cli_local.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}
function findSapoBindingRoot(start) {
  let current = path.resolve(start);
  for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
    if (fs.existsSync(path.join(current, ".sapo-cli_local.json"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}
function readSapoBoundThemeId(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, ".sapo-cli_local.json"), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !("theme_id" in parsed)) return null;
    const id = String(parsed.theme_id ?? "").trim();
    return /^[1-9]\d{0,19}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// src/omp-hooks/edit-guard-policy.ts
var REFUSAL_CODES = {
  EDIT_SCOPE: "REFUSED_EDIT_SCOPE",
  THEME_ROOT_UNRESOLVED: "REFUSED_THEME_ROOT_UNRESOLVED",
  FAST_MODE_TOOL: "REFUSED_FAST_MODE_TOOL",
  FAST_MODE_MCP: "REFUSED_FAST_MODE_MCP",
  /**
   * `config/settings_data.json` is writable in every mode, but only after a scoped
   * `hrv theme fetch --only config/settings_data.json` refreshed it from the shop.
   * The fetch runs in `edit-guard.ts`; this is the code it refuses with on failure.
   */
  SETTINGS_DATA_FETCH_FAILED: "REFUSED_SETTINGS_DATA_FETCH_FAILED",
  SETTINGS_DATA_FETCH_REQUIRED: "REFUSED_SETTINGS_DATA_FETCH_REQUIRED",
  SETTINGS_DATA_CHANGED_ON_SHOP: "REFUSED_SETTINGS_DATA_CHANGED_ON_SHOP",
  /** The wiring failed before the policy could classify the call. See `edit-guard.ts`. */
  GUARD_ERROR: "REFUSED_GUARD_ERROR",
  /**
   * An `eval` JS cell starts a process from `process.execPath` (or `argv0` / `argv[0]`). In the eval
   * kernel that path is the `omp` binary, so the call opens a child agent session. See `planEvalSelfSpawn`.
   */
  EVAL_SELF_SPAWN: "REFUSED_EVAL_SELF_SPAWN",
  /** A Leader's worker names the otp-inbox key file, reads an `ANTIFAN_SECRET_*` variable or dumps the environment. See `planSecretExposure`. */
  SECRET_EXPOSURE: "REFUSED_SECRET_EXPOSURE"
};
var ENV_REF = String.raw`(?:process\s*\.\s*env|os\s*\.\s*environ)`;
var ENV_DUMP_CALL_RE = new RegExp(
  String.raw`\b(?:console\s*\.\s*(?:log|dir|info|error|warn)|JSON\s*\.\s*stringify|util\s*\.\s*inspect|print|pprint|json\s*\.\s*dumps)\s*\(\s*(?:(?:dict|sorted|list)\s*\(\s*)?${ENV_REF}\s*[,)]|\bObject\s*\.\s*(?:entries|values)\s*\(\s*${ENV_REF}\s*\)`
);
var SECRET_EXPOSURE_REASON = `${REFUSAL_CODES.SECRET_EXPOSURE}: the otp-inbox read key lives in %USERPROFILE%/.antifan/otp-inbox*.env and in the ANTIFAN_SECRET_* variables, and every tool result is copied verbatim into the session log. Only scripts/leader/otp-fetch.mjs reads them: run \`node E:/Work/apps/AntiFan/scripts/leader/otp-fetch.mjs ...\` (it prints {found,len,ageSec} only) and never print, read, copy or list that file, the content of the %USERPROFILE%/.antifan folder, those variables or the whole environment. Printing the whole environment is refused; naming one variable (process.env.NODE_ENV, printenv PATH) and passing it to a child process (Object.assign({}, process.env, {...})) are fine.`;
var PATH_INPUT_KEYS = ["path", "file", "filePath", "target", "filename"];
var WRITE_TOOLS = {
  write: true,
  edit: true,
  multi_edit: true,
  patch: true,
  ast_edit: true,
  create_file: true,
  delete_file: true,
  append: true
};
var READ_TOOLS = {
  read: true,
  read_file: true,
  "file.read": true,
  view: true
};
var FAST_BLOCKED_TOOLS = {
  task: true,
  eval: true,
  bash: true,
  web_search: true
};
var DEVICE_PATH_RE = /^(?:xd|mcp):\/\//i;
var MCP_DEVICE_RE = /^(?:xd:\/\/mcp__|mcp:\/\/)/i;
var MCP_TOOL_NAME_RE = /^(?:anti|theme|browser)\.|mcp__antifan_browser_/i;
function extractTargetPaths(input) {
  if (!input) return [];
  const targets = [];
  for (const key of PATH_INPUT_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) targets.push(value.trim());
  }
  const raw = input.input;
  if (typeof raw === "string") {
    const headerRe = /\[([^#\]]+)#[^\]]*\]/g;
    let match;
    while ((match = headerRe.exec(raw)) !== null) {
      const target = match[1]?.trim();
      if (target) targets.push(target);
    }
  }
  return Array.from(new Set(targets));
}
function deviceLabel(device) {
  const trimmed = device.replace(DEVICE_PATH_RE, "");
  const stripped = trimmed.replace(/^mcp__antifan_browser_/, "").replace(/^mcp__/, "");
  const dotted = stripped.replace(/^(anti|theme|browser)_/, (_all, head) => `${head}.`);
  return dotted.replace(/_/g, ".");
}
function planToolCall(params) {
  const { mode, input, shape } = params;
  const tool = (params.tool ?? "").trim().toLowerCase();
  const rawTargets = extractTargetPaths(input);
  const device = rawTargets.find((target) => DEVICE_PATH_RE.test(target)) ?? null;
  const fileTargets = rawTargets.filter((target) => !DEVICE_PATH_RE.test(target)).map((target) => path2.resolve(shape.cwd, target));
  const isMcp = device !== null ? MCP_DEVICE_RE.test(device) : MCP_TOOL_NAME_RE.test(tool);
  if (!SCOPED_MODES.includes(mode)) {
    return { decision: "allow", code: "MODE_UNSET", reason: "", targets: fileTargets, device };
  }
  if (mode === "direct") {
    return { decision: "allow", code: "ALLOWED", reason: "", targets: fileTargets, device };
  }
  const label = MODE_LABELS[mode];
  if (FAST_BLOCKED_TOOLS[tool] === true) {
    return {
      decision: "block",
      code: REFUSAL_CODES.FAST_MODE_TOOL,
      reason: `${REFUSAL_CODES.FAST_MODE_TOOL}: '${tool}' is disabled in Super-Fast (${label} edits files directly; no shell, no dispatch). Use the file edit tools instead, or ask the user to re-send the request in Core mode (the [\u{1F9E0}Core-Context] tag) to run it.`,
      targets: fileTargets,
      device
    };
  }
  if (isMcp || device !== null) {
    return {
      decision: "block",
      code: REFUSAL_CODES.FAST_MODE_MCP,
      reason: `${REFUSAL_CODES.FAST_MODE_MCP}: ${device ? deviceLabel(device) : tool} is a live-browser/device call and is disabled in Super-Fast. Ask the user to re-send the request in Core mode (the [\u{1F9E0}Core-Context] tag) to use it.`,
      targets: fileTargets,
      device
    };
  }
  if (WRITE_TOOLS[tool] === true) {
    if (isMcp && fileTargets.length === 0) {
      return { decision: "allow", code: "MCP_DEVICE_WRITE", reason: "", targets: [], device };
    }
    if (fileTargets.length === 0) {
      return {
        decision: "block",
        code: REFUSAL_CODES.EDIT_SCOPE,
        reason: `${REFUSAL_CODES.EDIT_SCOPE}: '${tool}' names no target path, so the writable set cannot be checked. Scoped modes refuse what they cannot verify.`,
        targets: [],
        device
      };
    }
    for (const target of fileTargets) {
      const verdict = classifyWritePath(shape, target);
      if (verdict.decision === "block") {
        return {
          decision: "block",
          code: verdict.code,
          reason: `${verdict.code}: ${verdict.absPath || target} \u2014 ${verdict.reason}`,
          targets: fileTargets,
          device
        };
      }
    }
  }
  return { decision: "allow", code: "ALLOWED", reason: "", targets: fileTargets, device };
}

// src/omp-hooks/theme-push-policy.ts
import * as path3 from "node:path";
var THEME_PUSH_CODES = {
  /** publish / delete / rename / duplicate / share, any Shopify write, or an unknown action. */
  REMOTE_OP: "REFUSED_THEME_REMOTE_OP",
  /** `--force` or `--prune`, or a Shopify push that is not scoped to named files. */
  PUSH_SCOPE: "REFUSED_THEME_PUSH_SCOPE",
  /** `hrv theme push` without `--nodelete`: the CLI would delete every remote file this folder does not hold. Fix: add `--nodelete`. */
  PUSH_NODELETE: "REFUSED_THEME_PUSH_NODELETE",
  /** `hrv theme push` that would send `config/settings_data.json` without naming it: add `--ignore config/settings_data.json` or name the files with `--only`. */
  PUSH_SETTINGS_DATA: "REFUSED_THEME_PUSH_SETTINGS_DATA",
  /** The command names a theme id other than the bound `.haravan-cli_local.json` one. */
  PUSH_FOREIGN_THEME: "REFUSED_THEME_PUSH_FOREIGN_THEME",
  /** `hrv theme dev` (a watcher that keeps writing) on the shop's live (`main`) theme, or a Shopify push with a live flag. */
  PUSH_LIVE: "REFUSED_THEME_PUSH_LIVE",
  /** No binding, or `hrv theme info` could not prove it reports the bound theme id. */
  PUSH_UNVERIFIED: "REFUSED_THEME_PUSH_UNVERIFIED",
  /** An `eval` cell names the theme CLI: a subprocess there escapes the shell-line checks. */
  VIA_EVAL: "REFUSED_THEME_VIA_EVAL",
  /** The line names the theme CLI in a shape the rules cannot read: wrapper, subshell, quoted, line-continued. */
  COMPLEX: "REFUSED_THEME_COMPLEX"
};
var HRV_READ_ACTIONS = {
  list: true,
  info: true,
  fetch: true,
  pull: true,
  export: true,
  lint: true,
  console: true,
  help: true
};
var HRV_SYNC_ACTIONS = { push: true, dev: true };
var SHOPIFY_READ_ACTIONS = {
  list: true,
  info: true,
  pull: true,
  check: true,
  package: true,
  open: true,
  init: true,
  console: true,
  profile: true,
  "language-server": true,
  help: true
};
var KNOWN_ACTIONS = {
  ...HRV_READ_ACTIONS,
  ...HRV_SYNC_ACTIONS,
  ...SHOPIFY_READ_ACTIONS,
  publish: true,
  delete: true,
  rename: true,
  duplicate: true,
  share: true,
  upload: true
};
var DIR_CHANGE_WORDS = {
  cd: true,
  pushd: true,
  popd: true,
  chdir: true,
  "set-location": true,
  "push-location": true,
  "pop-location": true,
  sl: true
};
function isDirChangeToken(token) {
  const lower = token.toLowerCase();
  return DIR_CHANGE_WORDS[lower] === true || /^(?:cd|chdir|sl)[.\\/]/.test(lower) || /^[a-z]:$/.test(lower);
}
function parserSegments(command) {
  return command.replace(/["'`]/g, " ").split(/&&|\|\||[;|\r\n&]/);
}
function cliOf(token) {
  const base = path3.win32.basename(path3.posix.basename(token)).toLowerCase().replace(/\.(cmd|exe|ps1|bat|js|mjs|cjs)$/, "");
  if (base === "hrv" || base === "haravan" || base === "haravan-cli") return "hrv";
  if (base === "shopify") return "shopify";
  if (base === "sapo") return "sapo";
  if (base === "bizweb") return "bizweb";
  return null;
}
function parseThemeCommands(command, opts = {}) {
  if (typeof command !== "string" || command.length === 0) return [];
  const found = [];
  const segments = parserSegments(command);
  const chained = segments.filter((segment) => segment.trim().length > 0).length > 1 || /[<>]/.test(segments.join(" "));
  let dirChanged = false;
  for (const segment of segments) {
    const tokens = segment.split(/\s+/).filter(Boolean);
    const first = tokens[0];
    if (first !== void 0 && isDirChangeToken(first)) dirChanged = true;
    for (let i = 0; i < tokens.length; i += 1) {
      const cli = cliOf(tokens[i] ?? "");
      if (cli === null) continue;
      if (cli === "sapo") {
        const top = tokens.slice(i + 1).find((token) => !token.startsWith("-"));
        if (top !== void 0 && SAPO_TOP_SET[top.toLowerCase()] === true) {
          found.push({
            cli,
            action: top.toLowerCase() === "pull" ? "fetch" : top.toLowerCase(),
            themeId: null,
            flags: tokens.slice(i + 1).filter((token) => token.startsWith("-")).map((token) => token.toLowerCase()),
            dirChanged,
            chained,
            text: tokens.slice(i).join(" ")
          });
          break;
        }
      }
      if (cli === "hrv" && opts.auth !== false) {
        const word = tokens.slice(i + 1).find((token) => !token.startsWith("-"))?.toLowerCase();
        if (word !== void 0 && HRV_AUTH_SET[word] === true) {
          found.push({
            cli,
            action: word,
            themeId: null,
            flags: tokens.slice(i + 1).filter((token) => token.startsWith("-")).map((token) => token.toLowerCase()),
            dirChanged,
            chained,
            text: tokens.slice(i).join(" "),
            auth: true
          });
          break;
        }
      }
      const themeAt = tokens.indexOf("theme", i + 1);
      if (themeAt === -1) continue;
      if (tokens.slice(i + 1, themeAt).some((token) => !token.startsWith("-"))) continue;
      const rest = tokens.slice(themeAt + 1);
      const positionals = rest.filter((token) => !token.startsWith("-"));
      const action = positionals.find((token) => KNOWN_ACTIONS[token.toLowerCase()] === true)?.toLowerCase() ?? positionals[0]?.toLowerCase() ?? "";
      const afterAction = action ? rest.slice(rest.findIndex((token) => token.toLowerCase() === action) + 1) : [];
      const themeId = afterAction.find((token) => /^\d+$/.test(token)) ?? null;
      found.push({
        cli,
        action,
        themeId,
        flags: rest.filter((token) => token.startsWith("-")).map((token) => token.toLowerCase()),
        dirChanged,
        chained,
        text: tokens.slice(i).join(" ")
      });
      i = tokens.length;
    }
  }
  return found;
}
var ASK = "Stop and report STATUS: NEEDS_INPUT to the Leader with the exact command; only the user can approve it.";
var HRV_AUTH_WORDS = "login|logout|select|whoiam|refresh-all";
var HRV_AUTH_SET = Object.fromEntries(HRV_AUTH_WORDS.split("|").map((word) => [word, true]));
var HRV_AUTH_ALLOWED_TEXT = "hrv whoiam, hrv refresh-all (no --force), hrv select <org_id>, hrv login --no-open";
function planHrvAuthCommand(cmd, boundOrgId = null) {
  const block = (why) => ({
    decision: "block",
    code: THEME_PUSH_CODES.REMOTE_OP,
    reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' ${why} Haravan sign-in is approved only by the Leader in the worker's prompt (E:/Work/AGENTS.md \xA78, bullet "\u0110\u0103ng nh\u1EADp Haravan do Leader duy\u1EC7t"), and only as ${HRV_AUTH_ALLOWED_TEXT}, each alone on its line. ${ASK}`
  });
  const tokens = cmd.text.split(/\s+/).filter(Boolean);
  if ((tokens[1] ?? "").startsWith("-")) return block("has an option before the command word.");
  const args = tokens.slice(2).map((token) => token.toLowerCase());
  if (args.some((arg) => arg === "--help" || arg === "-h")) return { decision: "allow" };
  if (cmd.chained) {
    return block("is chained with another command on the same line (;, &&, ||, |, &, line break, or a redirect such as 2>&1).");
  }
  if (cmd.dirChanged) {
    return block("may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal.");
  }
  switch (cmd.action) {
    case "whoiam":
      return args.length === 0 ? { decision: "allow" } : block("takes no argument or option.");
    case "refresh-all":
      if (args.length === 0) return { decision: "allow" };
      if (args.some((arg) => arg === "--force" || arg.startsWith("--force=") || isShortBundleWith(arg, "f"))) {
        return block("uses --force, which rotates the token of every org, fresh ones included.");
      }
      return block("takes no argument or option.");
    case "select":
      if (!(args.length === 1 && /^\d+$/.test(args[0] ?? ""))) {
        return block("must be 'select <org_id>' with one numeric org id and nothing else; a bare select opens an interactive menu.");
      }
      if (boundOrgId !== null && args[0] !== boundOrgId) {
        return block(
          `selects org ${args[0]}, but the theme folder this line runs in is bound to org ${boundOrgId} (.haravan-cli_local.json org_id). Run 'hrv select ${boundOrgId}' only; if org ${boundOrgId} is not in the OrgSelect list of the account that signed in, select nothing and report STATUS: NEEDS_INPUT naming the shops you can see (names only).`
        );
      }
      return { decision: "allow" };
    case "login":
      return args.length === 1 && args[0] === "--no-open" ? { decision: "allow" } : block("must be exactly 'login --no-open'; a bare login opens a browser, and -t/--token, --print-url or any other option is refused.");
    default:
      return block(`is '${cmd.action}', which a worker may not run.`);
  }
}
var PRINT_ONLY_ACTIONS = { list: true, info: true, help: true, lint: true, check: true, "": true };
function planWorkerThemeCommand(cmd, boundThemeId, boundOrgId = null) {
  const plan = planThemeCommand(cmd, boundThemeId, boundOrgId);
  if (plan.decision === "block" || !cmd.chained || cmd.flags.some((flag) => flag === "--help" || flag === "-h") || PRINT_ONLY_ACTIONS[cmd.action] === true) {
    if (plan.decision === "allow" && cmd.cli === "hrv" && cmd.action === "fetch" && cmd.themeId !== null && boundThemeId !== null && cmd.themeId !== boundThemeId && !cmd.flags.some((flag) => flag === "--help" || flag === "-h")) {
      return {
        decision: "block",
        code: THEME_PUSH_CODES.PUSH_FOREIGN_THEME,
        reason: `${THEME_PUSH_CODES.PUSH_FOREIGN_THEME}: '${cmd.text}' fetches theme ${cmd.themeId}, but this workspace is bound to theme ${boundThemeId} (.haravan-cli_local.json), and hrv theme fetch <id> re-points the folder at <id> (a later push would go there). Fetch only the bound id here; a copy of a file from another theme goes through the other theme's own folder. ${ASK}`
      };
    }
    return plan;
  }
  return {
    decision: "block",
    code: THEME_PUSH_CODES.COMPLEX,
    reason: `${THEME_PUSH_CODES.COMPLEX}: '${cmd.text}' shares its line with another command or a redirect (;, &&, ||, |, &, line break, or a redirect such as >out, >/dev/null, 2>&1). A theme command must be one plain command alone on its line (E:/Work/AGENTS.md \xA78), run with the bash tool's cwd set to the theme folder and no output filter; read its output as it comes. ${ASK}`
  };
}
function planThemeCommand(cmd, boundThemeId, boundOrgId = null) {
  const action = cmd.action;
  if (cmd.cli === "bizweb") {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' runs the legacy Bizweb CLI, which a Leader worker may not use. Use the Sapo CLI instead (${SAPO_ALLOWED_TEXT}).`
    };
  }
  if (cmd.cli === "sapo") return planSapoCommand(cmd, boundThemeId);
  if (cmd.auth === true) return planHrvAuthCommand(cmd, boundOrgId);
  if (cmd.cli === "hrv" && cmd.flags.some((flag) => flag === "--prune" || flag.startsWith("--prune="))) {
    if (!cmd.flags.some((flag) => flag === "--help" || flag === "-h")) {
      return {
        decision: "block",
        code: THEME_PUSH_CODES.PUSH_SCOPE,
        reason: `${THEME_PUSH_CODES.PUSH_SCOPE}: '${cmd.text}' uses --prune, which deletes local files that are not on the remote theme. ${ASK}`
      };
    }
  }
  if (action === "" || (cmd.cli === "hrv" ? HRV_READ_ACTIONS : SHOPIFY_READ_ACTIONS)[action] === true) {
    return { decision: "allow" };
  }
  if (cmd.flags.some((flag) => flag === "--help" || flag === "-h")) {
    return { decision: "allow" };
  }
  if (cmd.cli === "shopify" && action === "push") return planShopifyPush(cmd);
  if (cmd.cli !== "hrv" && action === "dev") {
    const namesExistingTheme = cmd.flags.some(
      (flag) => flag === "--theme" || flag.startsWith("--theme=") || flag === "--environment" || flag.startsWith("--environment=") || /^-[a-z]*[te]/.test(flag)
    );
    if (!namesExistingTheme) return { decision: "allow" };
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' syncs to an existing theme (--theme/-t or an --environment/-e), which may be the live one. Run '${cmd.cli} theme dev' without it so it uses a development theme. ${ASK}`
    };
  }
  if (cmd.cli !== "hrv" || HRV_SYNC_ACTIONS[action] !== true) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${cmd.text}' changes a theme on the shop, and a Leader worker may only sync its own bound Haravan theme (hrv theme push [--only <files>] --nodelete / hrv theme dev on a non-live theme) or push scoped files to one unpublished Shopify theme (shopify theme push --theme <id> --store <store> --only <files> --nodelete). ${ASK}`
    };
  }
  if (cmd.flags.some((flag) => flag === "--force" || flag.startsWith("--force=") || isShortBundleWith(flag, "f"))) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_SCOPE,
      reason: `${THEME_PUSH_CODES.PUSH_SCOPE}: '${cmd.text}' uses --force, which overwrites changes made on the shop. ${ASK}`
    };
  }
  if (cmd.dirChanged) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
      reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: '${cmd.text}' may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal, so the theme it targets cannot be verified. Run it alone from a new terminal whose folder is the theme folder.`
    };
  }
  if ((action === "push" || action === "dev") && cmd.chained) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.COMPLEX,
      reason: `${THEME_PUSH_CODES.COMPLEX}: '${cmd.text}' is chained with another command on the same line (;, &&, ||, |, &, line break, or a redirect such as 2>&1). A push must be one plain command alone on its line, so what it runs after and before cannot hide a second push. ${ASK}`
    };
  }
  if (boundThemeId === null) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
      reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: '${cmd.text}' runs in a workspace with no .haravan-cli_local.json, so the target theme cannot be checked. ${ASK}`
    };
  }
  if (cmd.themeId !== null && cmd.themeId !== boundThemeId) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_FOREIGN_THEME,
      reason: `${THEME_PUSH_CODES.PUSH_FOREIGN_THEME}: '${cmd.text}' targets theme ${cmd.themeId}, but this workspace is bound to theme ${boundThemeId} (.haravan-cli_local.json). ${ASK}`
    };
  }
  if (action === "push" && !hasNodeleteFlag(cmd.flags)) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_NODELETE,
      reason: `${THEME_PUSH_CODES.PUSH_NODELETE}: '${cmd.text}' has no --nodelete, so hrv would delete every file on theme ${boundThemeId} that this folder does not hold (snippets and assets other apps installed included). Add --nodelete and run it again: hrv theme push [--only <files>] --nodelete.`
    };
  }
  if (action === "push" && pushSendsSettingsUnnamed(cmd.text)) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_SETTINGS_DATA,
      reason: `${THEME_PUSH_CODES.PUSH_SETTINGS_DATA}: '${cmd.text}' would also push ${SETTINGS_DATA_KEY}, and hrv does not compare that file with the shop (the admin rewrites it whenever the merchant saves), so it would overwrite settings saved there. Add --ignore ${SETTINGS_DATA_KEY} (or -x ${SETTINGS_DATA_KEY}), or name the files you changed with --only. To push that file itself: run hrv theme fetch ${boundThemeId} --only ${SETTINGS_DATA_KEY}, edit the fetched copy, then hrv theme push --only ${SETTINGS_DATA_KEY} --nodelete.`
    };
  }
  return { decision: "verify-draft", themeId: boundThemeId };
}
var SAPO_ALLOWED_TEXT = "sapo whoiam, sapo info [-j], sapo theme list|info [id]|check [-j], sapo diff [-j], sapo backup [-n <name>], sapo theme fetch [<id>] (no --prune), sapo theme push --only <glob> (no --force), sapo select <store>, sapo login --oauth -s <store>";
var SAPO_JSON_FLAGS = { "-j": { name: "json", kind: "bool" }, "--json": { name: "json", kind: "bool" } };
var SAPO_COMMAND_FLAGS = {
  whoiam: {},
  info: SAPO_JSON_FLAGS,
  "theme list": SAPO_JSON_FLAGS,
  "theme info": SAPO_JSON_FLAGS,
  "theme check": SAPO_JSON_FLAGS,
  diff: SAPO_JSON_FLAGS,
  backup: { "-n": { name: "name", kind: "value" }, "--name": { name: "name", kind: "value" } },
  fetch: {},
  push: {
    "-o": { name: "only", kind: "value" },
    "--only": { name: "only", kind: "value" },
    "-i": { name: "ignore", kind: "value" },
    "--ignore": { name: "ignore", kind: "value" },
    "--nodelete": { name: "nodelete", kind: "bool" },
    "-y": { name: "yes", kind: "bool" },
    "--yes": { name: "yes", kind: "bool" }
  },
  select: {},
  login: {
    "--oauth": { name: "oauth", kind: "bool" },
    "-s": { name: "store", kind: "value" },
    "--store": { name: "store", kind: "value" }
  }
};
var SAPO_MAX_POSITIONALS = {
  whoiam: 0,
  info: 0,
  "theme list": 0,
  "theme info": 1,
  "theme check": 0,
  diff: 0,
  backup: 0,
  fetch: 1,
  push: 1,
  select: 1,
  login: 0
};
var SAPO_STORE_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
function sapoCommandOf(tokens) {
  const first = tokens[1]?.toLowerCase();
  if (first === void 0 || first.startsWith("-")) return null;
  if (first === "theme") {
    const sub = tokens[2]?.toLowerCase();
    if (sub === void 0 || sub.startsWith("-")) return null;
    const command2 = sub === "pull" ? "fetch" : sub === "push" || sub === "fetch" ? sub : `theme ${sub}`;
    return { command: command2, args: tokens.slice(3) };
  }
  const command = first === "pull" ? "fetch" : first === "theme-check" ? "theme check" : first;
  return { command, args: tokens.slice(2) };
}
function parseSapoArgs(args, spec) {
  const out = { values: {}, bools: /* @__PURE__ */ new Set(), positionals: [], bad: null };
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (!token.startsWith("-") || token === "-") {
      out.positionals.push(token);
      continue;
    }
    let flag = token;
    let inline = null;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        flag = token.slice(0, eq);
        inline = token.slice(eq + 1);
      }
    } else if (!/^-[a-z]$/i.test(token)) {
      out.bad = `${token}: bundled or attached short flags are not read; write each flag on its own (-o <glob>)`;
      return out;
    }
    const entry = spec[flag];
    if (entry === void 0) {
      out.bad = `${flag} is not a flag a worker may pass here`;
      return out;
    }
    if (entry.kind === "bool") {
      if (inline !== null) {
        out.bad = `${flag} takes no value`;
        return out;
      }
      out.bools.add(entry.name);
      continue;
    }
    let value = inline;
    if (value === null) {
      const next = args[i + 1];
      if (next === void 0 || next.startsWith("-")) {
        out.bad = `${flag} has no value`;
        return out;
      }
      value = next;
      i += 1;
    }
    if (value.length === 0) {
      out.bad = `${flag} has an empty value`;
      return out;
    }
    (out.values[entry.name] ??= []).push(value);
  }
  return out;
}
function planSapoCommand(cmd, boundThemeId) {
  const block = (code, why) => ({
    decision: "block",
    code,
    reason: `${code}: '${cmd.text}' ${why}`
  });
  if (cmd.flags.some((flag) => flag === "--help" || flag === "-h")) return { decision: "allow" };
  const tokens = cmd.text.split(/\s+/).filter(Boolean);
  const named = sapoCommandOf(tokens);
  if (named === null) {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `has an option or no command right after 'sapo'. Write 'sapo <command> [options]' with the command first. Allowed: ${SAPO_ALLOWED_TEXT}.`
    );
  }
  const { command, args } = named;
  if (command === "dev" || command === "theme dev") {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `starts the Sapo watcher, which force-pushes every saved file to the bound theme (the live one included) with no check. Push the files you changed instead: sapo theme push --only <glob>. ${ASK}`
    );
  }
  const spec = SAPO_COMMAND_FLAGS[command];
  if (spec === void 0) {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `is not a Sapo command a Leader worker may run (publish, delete, rename, restore, logout, open, doctor, export and the rest stay the user's). Allowed: ${SAPO_ALLOWED_TEXT}. ${ASK}`
    );
  }
  if (cmd.chained) {
    return block(
      THEME_PUSH_CODES.COMPLEX,
      `is chained with another command on the same line (;, &&, ||, |, &, line break, or a redirect such as 2>&1). Run it alone as one plain line. ${ASK}`
    );
  }
  if (args.some((token) => token === "--force" || token.startsWith("--force=") || /^-[a-z]+$/i.test(token) && token.toLowerCase().includes("f") && command !== "login")) {
    return block(
      THEME_PUSH_CODES.PUSH_SCOPE,
      `uses --force, which skips the conflict check and the LIVE-theme warning and overwrites what the shop holds. Remove --force; on a conflict run 'sapo diff' and 'sapo theme fetch', merge, and push again. ${ASK}`
    );
  }
  if (args.some((token) => token === "--prune" || token.startsWith("--prune=") || /^-[a-z]+$/i.test(token) && token.toLowerCase().includes("p") && command === "fetch")) {
    return block(
      THEME_PUSH_CODES.PUSH_SCOPE,
      `uses --prune, which deletes local files that are not on the remote theme. Remove --prune: sapo theme fetch <id>. ${ASK}`
    );
  }
  if (command === "login" && args.some((token) => token === "-t" || token === "--token" || token.startsWith("--token="))) {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `puts an access token on the command line, where it lands in logs and history. Use sapo login --oauth -s <store> (one line).`
    );
  }
  const parsed = parseSapoArgs(args, spec);
  if (parsed.bad !== null) {
    const toTheme = /^(?:-t|--theme|--theme-id)\b/.test(parsed.bad);
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      `${parsed.bad}. Allowed for '${command}': ${Object.keys(spec).join(" ") || "no options"}${toTheme ? "; the theme is the one bound in .sapo-cli_local.json (sapo select <store>)" : ""}.`
    );
  }
  const maxPositionals = SAPO_MAX_POSITIONALS[command] ?? 0;
  if (parsed.positionals.length > maxPositionals) {
    return block(
      command === "push" ? THEME_PUSH_CODES.PUSH_SCOPE : THEME_PUSH_CODES.REMOTE_OP,
      `has an argument '${parsed.positionals[maxPositionals] ?? ""}' that '${command}' does not take here${command === "push" ? " (a file goes behind --only: sapo theme push --only <glob>)" : ""}.`
    );
  }
  const positional = parsed.positionals[0];
  if (command === "select") {
    if (positional === void 0 || !SAPO_STORE_RE.test(positional)) {
      return block(THEME_PUSH_CODES.REMOTE_OP, "needs the store prefix as one plain word: sapo select <store>.");
    }
    return { decision: "allow" };
  }
  if (command === "login") {
    const store = parsed.values.store ?? [];
    if (!parsed.bools.has("oauth") || store.length !== 1 || !SAPO_STORE_RE.test(store[0] ?? "")) {
      return block(THEME_PUSH_CODES.REMOTE_OP, "must be exactly: sapo login --oauth -s <store> (one store prefix).");
    }
    return { decision: "allow" };
  }
  if (command === "fetch" || command === "push" || command === "theme info") {
    if (positional !== void 0 && !/^[1-9]\d{0,19}$/.test(positional)) {
      return command === "push" ? block(THEME_PUSH_CODES.PUSH_SCOPE, `has the file argument '${positional}'. Name files with --only: sapo theme push --only ${positional}.`) : block(THEME_PUSH_CODES.REMOTE_OP, `takes a numeric theme id, not '${positional}'.`);
    }
  }
  if (command === "fetch" || command === "push") {
    if (cmd.dirChanged) {
      return block(
        THEME_PUSH_CODES.PUSH_UNVERIFIED,
        "may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal, so the theme it targets cannot be verified. Run it alone from a new terminal whose folder is the theme folder."
      );
    }
    if (positional !== void 0 && boundThemeId !== null && positional !== boundThemeId) {
      return block(
        THEME_PUSH_CODES.PUSH_FOREIGN_THEME,
        `targets theme ${positional}, but this workspace is bound to theme ${boundThemeId} (.sapo-cli_local.json). Drop the id to use the bound theme, or fetch ${positional} into a new empty folder. ${ASK}`
      );
    }
  }
  if (command === "fetch") {
    if (positional === void 0 && boundThemeId === null) {
      return block(
        THEME_PUSH_CODES.PUSH_UNVERIFIED,
        "has no theme id and this folder has no .sapo-cli_local.json, so Sapo would open an interactive picker. Give the id: sapo theme fetch <id>."
      );
    }
    return { decision: "allow" };
  }
  if (command === "push") {
    const only = parsed.values.only ?? [];
    if (only.length !== 1) {
      return block(
        THEME_PUSH_CODES.PUSH_SCOPE,
        only.length === 0 ? "pushes the whole theme. Push only the files you changed: sapo theme push --only <glob> (one glob per command; run it once per file)." : "has more than one --only, and Sapo keeps only the last one. Run one push per glob."
      );
    }
    if ((parsed.values.ignore ?? []).length > 1) {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, "has more than one --ignore, and Sapo keeps only the last one.");
    }
    if (pushSendsSettingsUnnamed(cmd.text)) {
      return block(
        THEME_PUSH_CODES.PUSH_SETTINGS_DATA,
        `would also push ${SETTINGS_DATA_KEY}, which the admin rewrites whenever the merchant saves, so it would overwrite settings saved there. Name the files you changed with --only <exact path>, or add --ignore ${SETTINGS_DATA_KEY}. To push that file itself: sapo theme fetch ${boundThemeId ?? "<id>"}, edit the fetched copy, then sapo theme push --only ${SETTINGS_DATA_KEY}.`
      );
    }
    if (boundThemeId === null) {
      return block(
        THEME_PUSH_CODES.PUSH_UNVERIFIED,
        "runs in a workspace with no .sapo-cli_local.json, so the target theme cannot be checked. Run 'sapo select <store>' (one line) in the theme folder, then push again."
      );
    }
    return { decision: "verify-sapo-bound", themeId: boundThemeId };
  }
  return { decision: "allow" };
}
var SHOPIFY_PUSH_VALUE_FLAGS = {
  "--theme": "theme",
  "-t": "theme",
  "--store": "store",
  "-s": "store",
  "--only": "only",
  "-o": "only",
  "--ignore": "ignore",
  "-x": "ignore",
  "--path": "path"
};
var SHOPIFY_PUSH_BOOLEAN_FLAGS = {
  "--nodelete": "nodelete",
  "-n": "nodelete",
  "--json": "other",
  "-j": "other",
  "--no-color": "other",
  "--verbose": "other"
};
var SHOPIFY_PUSH_LIVE_FLAGS = { "--live": true, "-l": true, "--allow-live": true, "-a": true };
var SHOPIFY_STORE_RE = /^[a-z0-9][a-z0-9-]*(?:\.myshopify\.com)?$/i;
var SHOPIFY_THEME_ID_RE = /^[1-9]\d{0,19}$/;
function planShopifyPush(cmd) {
  const block = (code, why) => ({
    decision: "block",
    code,
    reason: `${code}: '${cmd.text}' ${why} ${ASK}`
  });
  const tokens = cmd.text.split(/\s+/).filter(Boolean);
  const themeAt = tokens.indexOf("theme", 1);
  if (themeAt === -1 || tokens[themeAt + 1] !== "push") {
    return block(
      THEME_PUSH_CODES.REMOTE_OP,
      "does not read as 'shopify theme push <flags>' (a flag or word sits between 'theme' and 'push')."
    );
  }
  const values = {
    theme: [],
    store: [],
    only: [],
    ignore: [],
    path: []
  };
  let nodelete = false;
  const args = tokens.slice(themeAt + 2);
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (!token.startsWith("-") || token === "-" || token === "--") {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, `has the argument '${token}', which is not a flag value (theme push takes none).`);
    }
    let name;
    let inline = null;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      name = eq === -1 ? token : token.slice(0, eq);
      inline = eq === -1 ? null : token.slice(eq + 1);
    } else {
      name = token.slice(0, 2);
      const rest = token.slice(2);
      if (rest.length > 0) inline = rest.startsWith("=") ? rest.slice(1) : rest;
    }
    if (SHOPIFY_PUSH_LIVE_FLAGS[name] === true) {
      return block(THEME_PUSH_CODES.PUSH_LIVE, `uses ${name}, which targets or allows the shop's LIVE theme.`);
    }
    if (name === "--force" || name === "-f") {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, `uses ${name}, which skips the confirmation of a folder that is not a theme.`);
    }
    const booleanKind = SHOPIFY_PUSH_BOOLEAN_FLAGS[name];
    if (booleanKind !== void 0) {
      if (inline !== null) return block(THEME_PUSH_CODES.REMOTE_OP, `writes ${token}: flags that take no value cannot be bundled or given one.`);
      if (booleanKind === "nodelete") nodelete = true;
      continue;
    }
    const valueKind = SHOPIFY_PUSH_VALUE_FLAGS[name];
    if (valueKind === void 0) {
      return block(
        THEME_PUSH_CODES.REMOTE_OP,
        `uses ${name}, which a worker may not pass to shopify theme push (allowed: --theme/-t <id>, --store/-s, --only/-o, --nodelete/-n, --ignore/-x, --json/-j, --path, --no-color, --verbose).`
      );
    }
    const multiple = valueKind === "only" || valueKind === "ignore";
    const taken = [];
    if (inline !== null) {
      taken.push(inline);
    } else {
      while (i + 1 < args.length && !(args[i + 1] ?? "-").startsWith("-")) {
        i += 1;
        taken.push(args[i] ?? "");
        if (!multiple) break;
      }
    }
    if (taken.length === 0 || taken.some((value) => value.length === 0)) {
      return block(THEME_PUSH_CODES.PUSH_SCOPE, `has ${name} without a value.`);
    }
    values[valueKind].push(...taken);
  }
  if (values.only.length === 0) {
    return block(
      THEME_PUSH_CODES.PUSH_SCOPE,
      "pushes the whole theme. Push only the files you changed: shopify theme push --theme <id> --store <store> --only <file> [<file> ...] --nodelete."
    );
  }
  if (!nodelete) {
    return block(THEME_PUSH_CODES.PUSH_SCOPE, "has no --nodelete, so it would delete remote files that are not in this folder.");
  }
  if (values.theme.length !== 1 || !SHOPIFY_THEME_ID_RE.test(values.theme[0] ?? "")) {
    return block(
      THEME_PUSH_CODES.PUSH_UNVERIFIED,
      "must name exactly one existing theme by its numeric id (--theme 123456789); a name or a missing --theme cannot be checked."
    );
  }
  if (values.store.length !== 1 || !SHOPIFY_STORE_RE.test(values.store[0] ?? "")) {
    return block(
      THEME_PUSH_CODES.PUSH_UNVERIFIED,
      "must name exactly one store (--store <prefix> or --store <prefix>.myshopify.com) so the theme's role can be checked."
    );
  }
  if (values.path.length > 1) {
    return block(THEME_PUSH_CODES.PUSH_SCOPE, "has more than one --path.");
  }
  if (cmd.dirChanged) {
    return block(
      THEME_PUSH_CODES.PUSH_UNVERIFIED,
      "may not run in the folder that was checked: a cd, pushd, Set-Location or script ran before it in this line or earlier in this terminal. Run it alone from a new terminal whose folder is the theme folder."
    );
  }
  const [themeId] = values.theme;
  const [store] = values.store;
  if (themeId === void 0 || store === void 0) return block(THEME_PUSH_CODES.PUSH_UNVERIFIED, "has no theme or store.");
  return { decision: "verify-shopify-draft", themeId, store };
}
function isShortBundleWith(flag, letter) {
  return /^-[a-z]+$/.test(flag) && flag.includes(letter);
}
function hasNodeleteFlag(flags) {
  return flags.some((flag) => {
    if (flag === "--nodelete") return true;
    if (flag.startsWith("--") || !flag.startsWith("-")) return false;
    for (const letter of flag.slice(1)) {
      if (letter === "n") return true;
      if (letter !== "j" && letter !== "b") return false;
    }
    return false;
  });
}
var SETTINGS_DATA_KEY = "config/settings_data.json";
function globMatch(pattern, key) {
  if (/[{}[\]!()]/.test(pattern)) return null;
  const body = pattern.split("**").map(
    (part) => part.split("*").map((piece) => piece.replace(/[.+^$|\\]/g, "\\$&").replace(/\?/g, "[^/]")).join("[^/]*")
  ).join(".*");
  return new RegExp(`^${body}$`).test(key);
}
function pushSendsSettingsUnnamed(text) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const named = [];
  const ignore = [];
  const clean = (value) => value.replace(/^["']+|["']+$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
  let into = null;
  for (const token of tokens.slice(tokens.findIndex((word) => word.toLowerCase() === "push") + 1)) {
    if (!token.startsWith("-") || token === "-") {
      if (into !== null) into.push(clean(token));
      else for (const file of token.split(",")) if (file.length > 0 && !/^\d+$/.test(file)) named.push(clean(file));
      continue;
    }
    into = null;
    const long = /^--(only|ignore)(?:=(.*))?$/i.exec(token);
    if (long !== null) {
      into = long[1]?.toLowerCase() === "only" ? named : ignore;
      if (long[2] !== void 0 && long[2].length > 0) into.push(clean(long[2]));
      continue;
    }
    if (token.startsWith("--")) continue;
    for (let i = 1; i < token.length; i += 1) {
      const letter = token[i]?.toLowerCase();
      if (letter !== "o" && letter !== "x") continue;
      into = letter === "o" ? named : ignore;
      const rest = token.slice(i + 1).replace(/^=/, "");
      if (rest.length > 0) into.push(clean(rest));
      break;
    }
  }
  if (ignore.some((pattern) => pattern === SETTINGS_DATA_KEY || globMatch(pattern, SETTINGS_DATA_KEY) === true)) return false;
  return named.length === 0 || named.some((pattern) => pattern !== SETTINGS_DATA_KEY && globMatch(pattern, SETTINGS_DATA_KEY) !== false);
}
var CLI_WORD = String.raw`(?:hrv|haravan-cli|haravan|shopify|sapo|bizweb)(?:\.(?:cmd|exe|ps1|bat|js|mjs|cjs))?`;
var CLI_END = String.raw`(?![a-z0-9_-]|\.[a-z0-9]|/|\\(?![nrt](?![a-z0-9_])))`;
var CLI_START = String.raw`(?:^|[^a-z0-9_.-])`;
var THEME_WORD_RE = /(?:^|[^a-z0-9_\\/.-])theme(?![a-z0-9_-]|\.[a-z0-9]|[\\/])/gi;
var CLI_OCCURRENCE_RE = new RegExp(String.raw`${CLI_START}(${CLI_WORD})${CLI_END}`, "gi");
var CLI_NAME_HINT_RE = /(?:^|[^a-z0-9_])(?:hrv|haravan|shopify|sapo|bizweb)(?![a-z0-9_])/i;
function snippetOf(text, from, to) {
  return text.slice(from, to).replace(/\s+/g, " ").trim().slice(0, 120);
}
function themeMentionSnippet(text) {
  const themeAt = [];
  for (const match of text.matchAll(THEME_WORD_RE)) themeAt.push((match.index ?? 0) + match[0].length - "theme".length);
  if (themeAt.length === 0) return null;
  for (const match of text.matchAll(CLI_OCCURRENCE_RE)) {
    const word = match[1] ?? "";
    const end = (match.index ?? 0) + match[0].length;
    const before = match[0].length > word.length ? match[0].charAt(0) : "";
    const next = themeAt.find((at) => at >= end);
    if (next === void 0) continue;
    const pathQualified = before === "/" || before === "\\";
    if (pathQualified && /[;&|\r\n]/.test(text.slice(end, next))) continue;
    return snippetOf(text, end - word.length, next + "theme".length);
  }
  return null;
}
var REMOTE_WRITE_RE = new RegExp(
  String.raw`${CLI_START}${CLI_WORD}${CLI_END}(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:api(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:put|post|delete|patch)(?![a-z0-9_-])|rollback-last-push(?![a-z0-9_-]))`,
  "i"
);
var ALIAS_KEYWORD_RE = /(?:^|[\s;&|(])(set-alias|new-alias|sal|alias|doskey|new-variable|set-variable|function|iex|invoke-expression|eval)(?![a-z0-9_-])/gi;
var ALIAS_TARGET_RE = new RegExp(String.raw`(?:^|[\s"'=\\/])${CLI_WORD}${CLI_END}`, "i");
var CLI_ASSIGN_RE = new RegExp(
  String.raw`(?:^|[;&|(]\s*|\bset\s+)(?:(?:const|let|var|export)\s+)?[$%]?[\w:.-]+%?\s*=\s*(?:[rbfu]{1,2}(?=["']))?["']?((?:[^\s;&|"']*[\\/])?)(${CLI_WORD})["']?(?=[\s;&|)]|$)`,
  "gim"
);
function isFolderName(name, before) {
  return (before === "/" || before === "\\") && /^[A-Z]/.test(name) && !/^hrv$/i.test(name) && !/\.(?:cmd|exe|ps1|bat|js|mjs|cjs)$/i.test(name);
}
function insideQuotes(text, index) {
  let quote = null;
  for (let i = text.lastIndexOf("\n", index - 1) + 1; i < index; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    }
  }
  return quote !== null;
}
function aliasSnippet(text) {
  for (const keyword of text.matchAll(ALIAS_KEYWORD_RE)) {
    const start = (keyword.index ?? 0) + keyword[0].length - (keyword[1] ?? "").length;
    if (insideQuotes(text, start)) continue;
    const tail = text.slice(start).split(/[\r\n;&|]/, 1)[0] ?? "";
    if (ALIAS_TARGET_RE.test(tail)) return snippetOf(text, start, start + tail.length);
  }
  return null;
}
function assignSnippet(text) {
  for (const match of text.matchAll(CLI_ASSIGN_RE)) {
    const prefix = match[1] ?? "";
    if (prefix.length > 0 && (isFolderName(match[2] ?? "", prefix.charAt(prefix.length - 1)) || !isCliCommandToken(`${prefix}${match[2] ?? ""}`))) continue;
    return snippetOf(match[0], 0, match[0].length);
  }
  return null;
}
function hasIndirectCliArgument(text) {
  for (const segment of topLevelSegments(text)) {
    const tokens = segment.trim().split(/\s+/);
    if (cliOf(tokens[0] ?? "") !== null) {
      const next = tokens.slice(1).find((token) => !token.startsWith("-"));
      if (next !== void 0 && /^[$%@`{(]/.test(next)) return true;
      continue;
    }
    const [command, ...args] = tokens.filter((token, index) => index > 0 || !/^(?:&|call|\.)$/i.test(token));
    if (command === void 0 || !/^["']?[$%]\{?[\w:.-]+\}?%?["']?$/.test(command)) continue;
    if (args.some((token) => /^["']?theme["']?$/i.test(token))) return true;
  }
  return false;
}
function unquoted(text) {
  return text.replace(/["'`^]/g, "");
}
function remoteWriteSnippet(text) {
  const match = REMOTE_WRITE_RE.exec(text) ?? REMOTE_WRITE_RE.exec(unquoted(text));
  return match === null ? null : match[0].replace(/\s+/g, " ").trim().slice(0, 120);
}
function indirectionSnippet(text) {
  const plain = aliasSnippet(text) ?? assignSnippet(text);
  if (plain !== null) return plain;
  const bare = unquoted(text);
  const stripped = aliasSnippet(bare) ?? assignSnippet(bare);
  if (stripped !== null) return stripped;
  return hasIndirectCliArgument(text) || hasIndirectCliArgument(bare) ? "the CLI followed by a variable, call or expansion" : null;
}
var SAPO_TOP_WORDS = "login|logout|select|whoiam|info|open|push|fetch|pull|dev|doctor|diff|backup|restore|theme-check";
var SAPO_TOP_RE = new RegExp(
  String.raw`${CLI_START}sapo(?:\.(?:cmd|exe|ps1|bat|js|mjs|cjs))?${CLI_END}(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:${SAPO_TOP_WORDS})(?![a-z0-9_.-])`,
  "i"
);
var SAPO_TOP_SET = Object.fromEntries(SAPO_TOP_WORDS.split("|").map((word) => [word, true]));
function sapoTopSnippet(text) {
  const match = SAPO_TOP_RE.exec(text);
  return match === null ? null : match[0].replace(/\s+/g, " ").trim().slice(0, 120);
}
var HRV_CLI_WORD = String.raw`(?:hrv|haravan-cli|haravan)(?:\.(?:cmd|exe|ps1|bat|js|mjs|cjs))?`;
var HRV_AUTH_RE = new RegExp(
  String.raw`(${CLI_START})(${HRV_CLI_WORD})${CLI_END}(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:${HRV_AUTH_WORDS})(?![a-z0-9_.-])`,
  "gi"
);
function hrvAuthSnippet(text) {
  for (const match of text.matchAll(HRV_AUTH_RE)) {
    if (isFolderName(match[2] ?? "", match[1] ?? "")) continue;
    return match[0].replace(/\s+/g, " ").trim().slice(0, 120);
  }
  return null;
}
function rawThemeCliEvidence(text, opts) {
  return themeMentionSnippet(text) ?? themeMentionSnippet(unquoted(text)) ?? remoteWriteSnippet(text) ?? sapoTopSnippet(text) ?? sapoTopSnippet(unquoted(text)) ?? (opts.auth === false ? null : hrvAuthSnippet(text) ?? hrvAuthSnippet(unquoted(text))) ?? indirectionSnippet(text);
}
var ANSI_C_SIMPLE = {
  n: "\n",
  t: "	",
  r: "\r",
  a: "\x07",
  b: "\b",
  e: "\x1B",
  E: "\x1B",
  f: "\f",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?"
};
function ansiCDecode(body) {
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (ch !== "\\" || i === body.length - 1) {
      out += ch;
      continue;
    }
    const next = body.charAt(i + 1);
    const tail = body.slice(i + 2);
    const numeric = next === "x" ? /^[0-9a-fA-F]{1,2}/.exec(tail) : next === "u" ? /^[0-9a-fA-F]{1,4}/.exec(tail) : next === "U" ? /^[0-9a-fA-F]{1,8}/.exec(tail) : /^[0-7]{0,2}/.exec(tail);
    if (/[xuU0-7]/.test(next) && numeric !== null && (next >= "0" && next <= "7" ? true : numeric[0].length > 0)) {
      const digits = (next >= "0" && next <= "7" ? next : "") + numeric[0];
      const code = parseInt(digits, next >= "0" && next <= "7" ? 8 : 16);
      out += code <= 1114111 ? String.fromCodePoint(code) : "";
      i += 1 + numeric[0].length;
    } else if (ANSI_C_SIMPLE[next] !== void 0) {
      out += ANSI_C_SIMPLE[next];
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}
var STATIC_EXPANSION_RE = /^(?:(\$\{IFS\}|\$IFS(?![A-Za-z0-9_]))|\$\(\s*(?::|true)\s*\)|`\s*(?::|true)\s*`|\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-)?\}|\$[1-9@*]|\$\{[1-9@*]\})/;
function staticExpansion(here) {
  const match = here.charAt(0) === "$" || here.charAt(0) === "`" ? STATIC_EXPANSION_RE.exec(here) : null;
  return match === null ? null : { length: match[0].length, value: match[1] === void 0 ? "" : " " };
}
function foldOnce(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text.charAt(i);
    const rest = text.slice(i);
    if (ch === "\\") {
      const next = text.charAt(i + 1);
      if (next === "\r" && text.charAt(i + 2) === "\n") i += 3;
      else if (next === "\n") i += 2;
      else if (next === "") {
        out += ch;
        i += 1;
      } else {
        out += next;
        i += 2;
      }
    } else if (ch === "'" || ch === "$" && text.charAt(i + 1) === "'") {
      const ansi = ch === "$";
      const start = i + (ansi ? 2 : 1);
      let end = start;
      while (end < n && text.charAt(end) !== "'") end += ansi && text.charAt(end) === "\\" ? 2 : 1;
      if (end >= n) {
        out += rest;
        break;
      }
      const body = text.slice(start, end);
      out += ansi ? ansiCDecode(body) : body;
      i = end + 1;
    } else if (ch === '"' || ch === "$" && text.charAt(i + 1) === '"') {
      const start = i + (ch === "$" ? 2 : 1);
      let end = start;
      while (end < n && text.charAt(end) !== '"') end += text.charAt(end) === "\\" ? 2 : 1;
      if (end >= n) {
        out += rest;
        break;
      }
      let inner = "";
      for (let k = start; k < end; ) {
        const here = text.slice(k, end);
        const known = staticExpansion(here);
        if (known !== null) {
          inner += known.value;
          k += known.length;
        } else if (here.charAt(0) === "\\" && /^\\[\\"$`\n]/.test(here)) {
          inner += here.charAt(1);
          k += 2;
        } else {
          inner += here.charAt(0);
          k += 1;
        }
      }
      out += inner;
      i = end + 1;
    } else {
      const known = staticExpansion(rest);
      if (known !== null) {
        out += known.value;
        i += known.length;
      } else {
        out += ch;
        i += 1;
      }
    }
  }
  return out;
}
var FOLD_TRIGGER_RE = /[\\'"$`{]/;
function expandBraces(text) {
  return text.replace(/\S+/g, (word) => {
    let words = [word];
    for (let round = 0; round < 4; round += 1) {
      let changed = false;
      const next = [];
      for (const candidate of words) {
        const match = /^([\s\S]*?)\{([^{}]*,[^{}]*)\}([\s\S]*)$/.exec(candidate);
        if (match === null || (match[1] ?? "").endsWith("$")) {
          next.push(candidate);
          continue;
        }
        changed = true;
        for (const alternative of (match[2] ?? "").split(",")) next.push(`${match[1]}${alternative}${match[3]}`);
      }
      words = next.slice(0, 64);
      if (!changed) break;
    }
    return words.join(" ");
  });
}
function foldViews(text) {
  if (!FOLD_TRIGGER_RE.test(text)) return [];
  const once = foldOnce(text);
  const twice = foldOnce(once);
  const views = [];
  const bareEscapes = text.replace(/\\\r?\n/g, "").replace(/\\([^\r\n])/g, "$1");
  for (const view of [once, twice, bareEscapes, expandBraces(text), expandBraces(once), expandBraces(twice)]) {
    if (view !== text && !views.includes(view)) views.push(view);
  }
  return views;
}
function commandKeys(text, opts) {
  const keys = /* @__PURE__ */ new Set();
  for (const cmd of parseThemeCommands(text, opts)) {
    const flagNames = cmd.flags.map((flag) => flag.split("=", 1)[0]).join(" ");
    keys.add(`${cmd.cli}|${cmd.action}|${cmd.themeId ?? ""}|${flagNames}`);
  }
  const write = remoteWriteSnippet(text);
  if (write !== null) keys.add(`write|${write.toLowerCase()}`);
  return keys;
}
function escapeHidesCommand(text, opts) {
  const views = foldViews(text);
  if (views.length === 0) return false;
  const shown = commandKeys(text, opts);
  for (const view of views) for (const key of commandKeys(view, opts)) if (!shown.has(key)) return true;
  return false;
}
function shellSegments(text) {
  const segments = [];
  let current = "";
  let quote = null;
  let afterPipe = false;
  let pipeNext = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        current += ch + text.charAt(i + 1);
        i += 1;
      } else {
        if (ch === quote) quote = null;
        current += ch;
      }
    } else if (ch === "\\") {
      current += ch + text.charAt(i + 1);
      i += 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "\r" || ch === "\n") {
      if (current.trim().length > 0) segments.push({ text: current, afterPipe });
      current = "";
      afterPipe = pipeNext || ch === "|" && text.charAt(i - 1) !== "|" && text.charAt(i + 1) !== "|";
      pipeNext = false;
      if (ch !== "|" && ch !== "\r" && ch !== "\n") afterPipe = false;
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) segments.push({ text: current, afterPipe });
  return segments;
}
var CMD_ACTIVE_RE = /[$`'"{}*?[\]^%!]/;
var ARG_ACTIVE_RE = /[$`'"{}()@*?[\]~^%!\\]/;
var WHOLE_QUOTED_RE = /^(["'])[A-Za-z0-9_.\-/:@=,+]*\1$/;
var OBSCURED_ACTION_SET = Object.fromEntries(
  "login logout select whoiam refresh-all theme api rollback-last-push push publish restore backup".split(" ").map((word) => [word, true])
);
var WRAPPER_SET = Object.fromEntries(
  "xargs parallel env command exec nohup time sudo builtin nice timeout watch stdbuf setsid start start-process saps call cmd powershell pwsh bash sh zsh dash npx node bun deno".split(" ").map((word) => [word, true])
);
function foldAll(token) {
  return foldOnce(foldOnce(token));
}
function isCliToken(token) {
  if (cliOf(token) === null) return false;
  if (!/[\\/]/.test(token)) return true;
  return !isFolderName(path3.win32.basename(path3.posix.basename(token)), "/");
}
function foldedWord(token) {
  return foldAll(token).trim().toLowerCase();
}
function obscuredCliSnippet(text) {
  const cliHinted = [text, unquoted(text), foldAll(text)].some((view) => CLI_NAME_HINT_RE.test(view));
  for (const segment of shellSegments(text)) {
    const tokens = segment.text.trim().split(/\s+/).filter(Boolean);
    while (tokens.length > 0 && /^[A-Za-z_]\w*=/.test(tokens[0] ?? "")) {
      let word = tokens.shift() ?? "";
      const quote = /^[A-Za-z_]\w*=(["'])/.exec(word)?.[1];
      let open = quote !== void 0 && word.indexOf(quote, word.indexOf(quote) + 1) < 0;
      while (quote !== void 0 && open && tokens.length > 0) {
        word = tokens.shift() ?? "";
        open = !word.includes(quote);
      }
    }
    const cmd = tokens[0];
    if (cmd === void 0) continue;
    const rest = tokens.slice(1);
    const hit = () => snippetOf(segment.text, 0, segment.text.length);
    const foldedCmd = foldAll(cmd).trim().split(/\s+/)[0] ?? "";
    if (/^(?:rg|ripgrep)(?:\.exe)?$/i.test(foldedCmd) && rest.some((word) => /^--(?:pre|hostname-bin)(?:=|$)/.test(foldAll(word))) && rest.some((word) => isCliToken(foldAll(word.replace(/^--[a-z-]+=/, "")).trim()))) {
      return hit();
    }
    if (isCliToken(cmd) || isCliToken(foldedCmd)) {
      if (CMD_ACTIVE_RE.test(cmd)) return hit();
      let positional = 0;
      for (const word of rest) {
        if (/[$`]/.test(word)) return hit();
        if (word.length > 1 && word.startsWith("-")) {
          if (ARG_ACTIVE_RE.test(word.split("=", 1)[0] ?? "")) return hit();
        } else if (positional < 2) {
          positional += 1;
          if (ARG_ACTIVE_RE.test(word) && !WHOLE_QUOTED_RE.test(word)) return hit();
        }
      }
      if (segment.afterPipe && rest.length === 0) return hit();
      continue;
    }
    if (cmd !== "[" && cmd !== "[[" && /[$`*?[{]/.test(cmd)) {
      const words = rest.filter((word) => !(word.length > 1 && word.startsWith("-")));
      if (rest.some((word) => OBSCURED_ACTION_SET[foldedWord(word)] === true)) return hit();
      if (words.length > 0 && /[$`]/.test(words[0] ?? "") && cliHinted) return hit();
      continue;
    }
    const base = path3.win32.basename(path3.posix.basename(foldedCmd)).toLowerCase().replace(/\.(?:cmd|exe|ps1|bat)$/, "");
    if (WRAPPER_SET[base] !== true) continue;
    for (let i = 0; i < rest.length; i += 1) {
      if (!isCliToken(foldAll(rest[i] ?? ""))) continue;
      const next = rest[i + 1];
      if (next === void 0 || next.startsWith("-") || OBSCURED_ACTION_SET[foldedWord(next)] === true) return hit();
    }
  }
  return null;
}
function themeCliEvidence(source, opts = {}) {
  if (typeof source !== "string" || source.length === 0) return null;
  const text = maskDataOnlyArguments(maskInertText(source));
  const raw = rawThemeCliEvidence(text, opts);
  if (raw !== null) return raw;
  for (const view of foldViews(text)) {
    const seen = rawThemeCliEvidence(view, opts);
    if (seen !== null) return seen;
  }
  return obscuredCliSnippet(text);
}
function mentionsThemeCli(text, opts = {}) {
  return themeCliEvidence(text, opts) !== null;
}
var SUBPROCESS_RE = /subprocess|os\.(?:system|popen|exec|spawn)|child_process|Bun\.(?:\$|spawn)|Deno\.(?:run|Command)|shelljs|\$`|\bspawn\w*\s*\(|(?<![.\w$])exec\w*\s*\(|\.exec(?:Sync|File|FileSync|a)\s*\(|(?<![\w.$])sh\s*(?:\(|`)|\.bash\s*\(|\[\s*["']bash["']\s*\]\s*\(|(?:^|\n)\s*[!%]/;
var COMPLEX_SHAPE_RE = /[({`]|\\[\r\n]/;
var BINDING_FILE_RE = /\.(?:haravan|sapo)-cli_local\.json/i;
var READ_ONLY_HEADS = Object.fromEntries(
  "cat type head tail rg grep jq wc ls dir stat file get-content gc sha1sum sha256sum md5sum diff cmp echo printf test".split(" ").map((name) => [name, true])
);
function writesBindingFile(text) {
  for (const span of topLevelSpans(text)) {
    const segment = text.slice(span.start, span.end);
    if (!BINDING_FILE_RE.test(segment)) continue;
    const tokens = quotedTokens(segment);
    if (tokens === null) return true;
    let first = 0;
    while (first < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[first]?.text ?? "")) first += 1;
    const head = path3.win32.basename(path3.posix.basename(tokens[first]?.text ?? "")).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
    if (READ_ONLY_HEADS[head] !== true) return true;
    const operands = tokens.slice(first + 1).filter((token) => DATA_REDIRECTS[token.text] !== true);
    for (let i = 0; i < operands.length; i += 1) {
      const word = operands[i]?.text ?? "";
      if (!/^\d*(?:>>?|<\()/.test(word) && !/^&?>/.test(word)) continue;
      const target = word.replace(/^\d*(?:>>?|<\()&?/, "") || (operands[i + 1]?.text ?? "");
      if (BINDING_FILE_RE.test(target)) return true;
    }
  }
  return false;
}
function topLevelSegments(text) {
  const segments = [];
  let current = "";
  let quote = null;
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      current += ch;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "\r" || ch === "\n") {
      segments.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  segments.push(current);
  return segments.filter((segment) => segment.trim().length > 0);
}
var SEARCH_LONG = [
  "ignore-case",
  "smart-case",
  "case-sensitive",
  "fixed-strings",
  "line-number",
  "no-line-number",
  "count",
  "files-with-matches",
  "files-without-match",
  "no-messages",
  "no-heading",
  "heading",
  "no-filename",
  "with-filename",
  "hidden",
  "max-count",
  "glob",
  "type",
  "type-not",
  "regexp",
  "word-regexp",
  "line-regexp",
  "invert-match",
  "only-matching",
  "no-ignore",
  "unrestricted",
  "multiline",
  "context",
  "after-context",
  "before-context",
  "max-depth",
  "files",
  "color",
  "column",
  "text",
  "json",
  "recursive",
  "include",
  "exclude",
  "exclude-dir",
  "extended-regexp",
  "perl-regexp"
];
var DATA_PROGRAMS = {
  rg: { short: "nilcoFEwvSsuUABCgtTemxHIaqL", long: SEARCH_LONG },
  grep: { short: "nilcoFEPwvsSHhrRxqaIeABCmL", long: SEARCH_LONG },
  ls: { short: "aAFhlrRSt1dpGgoUvXcuLik", long: ["all", "almost-all", "classify", "human-readable", "recursive", "reverse", "size", "color", "directory", "group-directories-first", "full-time"] },
  dir: { short: "aAFhlrRSt1dpGgoUvXcuLik", long: ["all", "almost-all", "classify", "human-readable", "recursive", "reverse", "size", "color", "directory", "group-directories-first", "full-time"] },
  head: { short: "ncqv", long: ["lines", "bytes", "quiet", "silent", "verbose"] },
  tail: { short: "ncqvfFs", long: ["lines", "bytes", "quiet", "silent", "verbose", "follow"] },
  wc: { short: "lwcmL", long: ["lines", "words", "bytes", "chars", "max-line-length"] },
  sort: { short: "nrufhVbdgiMRsktcCz", long: ["numeric-sort", "reverse", "unique", "ignore-case", "human-numeric-sort", "version-sort", "key", "field-separator", "stable"] },
  uniq: { short: "cdiufsw", long: ["count", "repeated", "unique", "ignore-case", "skip-fields", "skip-chars", "check-chars"] },
  cut: { short: "dfcbs", long: ["delimiter", "fields", "characters", "bytes", "only-delimited", "complement"] }
};
var GH_SUBCOMMANDS = {
  issue: ["create", "comment", "edit", "view", "list", "close"],
  pr: ["create", "comment", "edit", "view", "list"]
};
var GH_FLAGS = ["repo", "title", "body", "body-file", "label", "assignee", "milestone", "json", "limit", "state", "search"];
var DATA_ENV_WORD_RE = /^(?:NO_COLOR|FORCE_COLOR|LC_ALL|LANG|TZ|CI)=/;
var DATA_REDIRECTS = { "2>/dev/null": true, "2>&1": true, ">/dev/null": true };
function opensExpansion(text, anyDollar) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote === "'") {
      if (ch === "'") quote = null;
      else if (anyDollar && ch === "$") return true;
      continue;
    }
    if (ch === "\\") i += 1;
    else if (ch === "`") return true;
    else if (ch === "$" && (anyDollar || "{('\"`".includes(text.charAt(i + 1)))) return true;
    else if (ch === '"') quote = quote === '"' ? null : '"';
    else if (ch === "'" && quote === null) quote = "'";
  }
  return false;
}
function hasProgram(table, name) {
  return Object.prototype.hasOwnProperty.call(table, name);
}
function topLevelSpans(text) {
  const spans = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== null) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === "\\") {
      i += 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === ";" || ch === "|" || ch === "\r" || ch === "\n" || ch === "&" && text.charAt(i - 1) !== ">") {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  spans.push({ start, end: text.length });
  return spans;
}
function quotedTokens(segment) {
  const tokens = [];
  let text = "";
  let bare = "";
  let start = -1;
  let quote = null;
  const flush = () => {
    if (start >= 0) tokens.push({ text, start, bare });
    text = "";
    bare = "";
    start = -1;
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment.charAt(i);
    if (quote === null && /\s/.test(ch)) {
      flush();
      continue;
    }
    if (start < 0) start = i;
    text += ch;
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        text += segment.charAt(i + 1);
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === "\\") {
      text += segment.charAt(i + 1);
      i += 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else {
      bare += ch;
    }
  }
  if (quote !== null) return null;
  flush();
  return tokens;
}
function dataProgramArgsOk(program, args) {
  let flagsOver = false;
  for (const token of args) {
    const word = token.text;
    if (flagsOver || !word.startsWith("-")) continue;
    if (word === "--") {
      flagsOver = true;
    } else if (word.startsWith("--")) {
      if (!program.long.includes(word.slice(2).split("=", 1)[0] ?? "")) return false;
    } else {
      for (const letter of word.slice(1)) if (!/\d/.test(letter) && !program.short.includes(letter)) return false;
    }
  }
  return true;
}
function ghArgsOk(args) {
  const subcommands = GH_SUBCOMMANDS[args[0]?.text ?? ""];
  if (subcommands === void 0 || !hasProgram(GH_SUBCOMMANDS, args[0]?.text ?? "") || !subcommands.includes(args[1]?.text ?? "")) return false;
  for (const token of args.slice(2)) {
    const word = token.text;
    if (!word.startsWith("-")) continue;
    if (!word.startsWith("--") || !GH_FLAGS.includes(word.slice(2).split("=", 1)[0] ?? "")) return false;
  }
  return true;
}
function dataOnlyArgsStart(segment) {
  if (opensExpansion(segment, true) || /\\\r?\n/.test(segment)) return null;
  const tokens = quotedTokens(segment);
  if (tokens === null) return null;
  for (const token of tokens) {
    if (DATA_REDIRECTS[token.text] === true) continue;
    if (/[(){}<>#]/.test(token.bare)) return null;
  }
  let first = 0;
  while (first < tokens.length && DATA_ENV_WORD_RE.test(tokens[first]?.text ?? "")) first += 1;
  const head = tokens[first];
  if (head === void 0) return null;
  const named = /^([A-Za-z]+)(?:\.exe)?$/i.exec(head.text);
  const name = named?.[1]?.toLowerCase() ?? "";
  const args = tokens.slice(first + 1).filter((token) => DATA_REDIRECTS[token.text] !== true);
  if (name === "gh") return ghArgsOk(args) ? head.start + head.text.length : null;
  if (!hasProgram(DATA_PROGRAMS, name)) return null;
  return dataProgramArgsOk(DATA_PROGRAMS[name], args) ? head.start + head.text.length : null;
}
function maskDataOnlyArguments(text) {
  if (opensExpansion(text, false)) return text;
  let out = "";
  let last = 0;
  for (const span of topLevelSpans(text)) {
    const from = dataOnlyArgsStart(text.slice(span.start, span.end));
    if (from === null) continue;
    out += text.slice(last, span.start + from) + " ".repeat(span.end - span.start - from);
    last = span.end;
  }
  return last === 0 ? text : out + text.slice(last);
}
var HEREDOC_DATA_CONSUMERS = Object.fromEntries(
  "cat tee sd jq wc sort uniq tr cut head tail base64 rg grep clip python python3 py".split(" ").map((name) => [name, true])
);
var PYTHON_CONSUMERS = { python: true, python3: true, py: true };
var PYTHON_SAFE_MODULES = new Set("re json sys io pathlib collections datetime urllib.parse textwrap itertools csv hashlib base64 string math typing functools time".split(" "));
var PYTHON_DANGER_RE = /__|\bgetattr\b|\bsetattr\b|\bglobals\b|\blocals\b|\bvars\b|\bcompile\b|\bbreakpoint\b|\bimportlib\b|(?<![.\w])exec\s*\(|\beval\s*\(|\bsystem\s*\(|\bpopen\s*\(|\bspawn\w*\s*\(/;
var HEREDOC_STICKY_RE = /<<(-?)[ \t]*(?:(["'])([A-Za-z_][\w.-]*)\2|(\\?)([A-Za-z_][\w.-]*))/y;
var OPAQUE_FLOW_RE = /\|&|[<>]\(/;
var SHELLISH_HEADS = Object.fromEntries(
  "bash sh zsh dash ksh source . eval exec cmd powershell pwsh start-process saps call xargs".split(" ").map((name) => [name, true])
);
var SCRIPT_OPERAND_RE = /\.(?:mjs|cjs|js|py|ts)$/i;
var SCRIPT_FILE_RE = /[\w-]\.(?:mjs|cjs|js|ts|py|sh|ps1|bat|cmd)(?![\w])/i;
var SCRIPT_RUNNERS = { node: true, python: true, python3: true, py: true, bun: true, deno: true };
var JS_CONSUMERS = { node: true, bun: true, deno: true };
var JS_SAFE_MODULES = new Set("fs path os url util events crypto zlib stream buffer string_decoder readline assert querystring timers".split(" "));
var JS_DYNAMIC_RE = /\beval\s*\(|\bFunction\s*\(|\bimport\b|\bconstructor\b|\bbinding\b|\bmainModule\b|\bdlopen\b|\bglobalThis\b/;
var CODE_FLAG_RE = /^-(?:c|e|p|-eval|-print)$/;
var LEADER_SCRIPT_RE = /(?:^|[\\/])scripts[\\/]leader[\\/][\w.-]+\.mjs$/i;
function blankOut(text, from, to) {
  return text.slice(0, from) + text.slice(from, to).replace(/[^\r\n]/g, " ") + text.slice(to);
}
function codeCanRun(source) {
  return SUBPROCESS_RE.test(source) || PYTHON_DANGER_RE.test(source);
}
function pythonSourceIsInert(source) {
  if (codeCanRun(source)) return false;
  for (const match of source.matchAll(/\bimport\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)/g)) {
    for (const part of (match[1] ?? "").split(",")) if (!PYTHON_SAFE_MODULES.has(part.trim().split(/\s+/)[0] ?? "")) return false;
  }
  for (const match of source.matchAll(/\bfrom\s+([\w.]+)\s+import\b/g)) if (!PYTHON_SAFE_MODULES.has(match[1] ?? "")) return false;
  return true;
}
function jsSourceIsInert(source) {
  if (codeCanRun(source) || JS_DYNAMIC_RE.test(source)) return false;
  const calls = source.match(/\brequire\s*\(/g)?.length ?? 0;
  const literal = [...source.matchAll(/\brequire\s*\(\s*(["'])([^"'\\]*)\1\s*\)/g)];
  if (literal.length !== calls) return false;
  return literal.every((match) => JS_SAFE_MODULES.has((match[2] ?? "").replace(/^node:/, "").split("/")[0] ?? ""));
}
function inlineCodeText(token) {
  const open = token.charAt(0);
  if (open !== '"' && open !== "'" || token.length < 2 || token.charAt(token.length - 1) !== open) return null;
  const body = token.slice(1, -1);
  if (open === "'") return body;
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (ch === "\\") {
      const next = body.charAt(i + 1);
      if (next === "\r" && body.charAt(i + 2) === "\n") {
        i += 2;
      } else if (next === "\n") {
        i += 1;
      } else if (next === '"' || next === "\\" || next === "`" || next === "$") {
        out += next;
        i += 1;
      } else {
        out += ch;
      }
    } else if (ch === "$" || ch === "`") {
      return null;
    } else {
      out += ch;
    }
  }
  return out;
}
function heredocConsumer(beforeOperator) {
  const last = beforeOperator.split(/&&|\|\||[;|&]/).pop() ?? "";
  const tokens = last.trim().split(/\s+/).filter(Boolean);
  while (tokens.length > 0 && /^[A-Za-z_]\w*=/.test(tokens[0] ?? "")) tokens.shift();
  const head = tokens[0] ?? "";
  return /^[A-Za-z][\w-]*$/.test(head) ? head.toLowerCase() : "";
}
function redefinesCommand(text, name) {
  return new RegExp(String.raw`(?:^|[\s;&|(])(?:function\s+)?${name}\s*\(\s*\)|\b(?:alias|function|set-alias|new-alias)\s+${name}\b|(?:^|[\s;&|(])${name}=`, "i").test(text);
}
function runsShellOrFile(text) {
  for (const span of topLevelSpans(text)) {
    const tokens = quotedTokens(text.slice(span.start, span.end));
    if (tokens === null) continue;
    let first = 0;
    while (first < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[first]?.text ?? "")) first += 1;
    const head = tokens[first]?.text ?? "";
    if (head.length === 0) continue;
    const base = path3.win32.basename(path3.posix.basename(head)).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
    if (SHELLISH_HEADS[base] === true || /^\.{1,2}[\\/]/.test(head) || /\.(?:sh|ps1|bat|cmd)$/i.test(head)) return true;
    if (SCRIPT_RUNNERS[base] === true) {
      const rest = tokens.slice(first + 1).map((token) => token.text);
      if (rest.some((word) => CODE_FLAG_RE.test(word))) continue;
      if (base === "node" && rest.some((word) => word === "--test")) continue;
      const script = rest.find((word) => SCRIPT_OPERAND_RE.test(word.replace(/^["']|["']$/g, "")));
      if (script !== void 0 && !LEADER_SCRIPT_RE.test(script.replace(/^["']|["']$/g, ""))) return true;
    }
  }
  return false;
}
function maskHeredocBodies(text) {
  if (!text.includes("<<") || OPAQUE_FLOW_RE.test(text)) return text;
  let out = text;
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (quote !== "") {
      if (ch === "\\" && quote !== "'") i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      i += 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /[\s;&|(]/.test(text.charAt(i - 1)))) {
      const newline = text.indexOf("\n", i);
      if (newline < 0) break;
      i = newline;
    } else if (ch === "<" && text.charAt(i + 1) === "<") {
      if (text.charAt(i + 2) === "<") {
        i += 2;
        continue;
      }
      HEREDOC_STICKY_RE.lastIndex = i;
      const match = HEREDOC_STICKY_RE.exec(text);
      if (match === null) {
        i += 1;
        continue;
      }
      const tag = match[3] ?? match[5] ?? "";
      const quoted = match[2] !== void 0 || (match[4] ?? "") === "\\";
      const lineStart = text.lastIndexOf("\n", i - 1) + 1;
      const openEnd = i + match[0].length;
      const lineEndAt = text.indexOf("\n", openEnd);
      const lineEnd = lineEndAt < 0 ? text.length : lineEndAt;
      const bodyStart = Math.min(text.length, lineEnd + 1);
      let bodyEnd = -1;
      for (let cursor = bodyStart; cursor < text.length; ) {
        const next = text.indexOf("\n", cursor);
        const rawLine = text.slice(cursor, next < 0 ? text.length : next).replace(/\r$/, "");
        if ((match[1] === "-" ? rawLine.replace(/^\t+/, "") : rawLine) === tag) {
          bodyEnd = cursor;
          break;
        }
        if (next < 0) break;
        cursor = next + 1;
      }
      const body = bodyEnd < 0 ? "" : text.slice(bodyStart, bodyEnd);
      const consumer = heredocConsumer(text.slice(lineStart, i));
      const openingTail = text.slice(openEnd, lineEnd).replace(/\d?>>?&?\s*(?:\/dev\/null|[^\s<>|;&`$\\]+)/g, "");
      const masks = bodyEnd >= 0 && HEREDOC_DATA_CONSUMERS[consumer] === true && !text.slice(lineStart, i).includes("<<") && !redefinesCommand(text, consumer) && !/[|;&`<>$\\]/.test(openingTail) && (quoted || !/\$\(|`/.test(body)) && (PYTHON_CONSUMERS[consumer] !== true || pythonSourceIsInert(body) && !BINDING_FILE_RE.test(body));
      if (masks) {
        out = blankOut(out, bodyStart, bodyEnd);
        i = bodyEnd - 1;
      } else {
        i = openEnd - 1;
      }
    }
  }
  return out !== text && runsShellOrFile(out) ? text : out;
}
var QUOTED_DATA_HEADS = { echo: true, printf: true, sd: true, git: true };
var MCP_INERT_TOOL_RE = /^(?:anti_browser_(?:tabs_(?:list|get|create|activate)|wait|get_viewport|dump_dom|rebind_target)|anti_inspect_\w+|anti_screenshot_\w+|anti_artifact_(?:read|stat)|anti_sheet_(?:extract|find_rows)|anti_qa_\w+|anti_verification_list|anti_perf_\w+|anti_reference_capture|anti_layout_compare_candidates|anti_media_freeze|anti_spec_validate_gate|anti_telemetry_record_fallback|anti_theme_(?:cockpit_(?:list|findings|report|scan)|qa_validate|debug_bundle|resolve_product|resolve_element|settings_check|assert_cart|package_check|await_cdn_sync)|browser_(?:wait|get_viewport|list_device_presets)|theme_(?:qa_validate|debug_bundle|resolve_product|settings_check|assert_cart|package_check|cockpit_(?:list|findings|report))|core_\w+|device_(?:list|status|screenshot)|terminal_(?:list|wait))$/i;
function blankQuoted(token, keep) {
  const open = token.charAt(0);
  if (open !== '"' && open !== "'" || token.length < 2 || token.charAt(token.length - 1) !== open) return token;
  const content = token.slice(1, -1);
  if (keep(content) || open === '"' && /\$\(|`/.test(content)) return token;
  return open + content.replace(/[^\r\n]/g, " ") + open;
}
function inertVariableHeads(text) {
  const heads = {};
  for (const match of text.matchAll(/(?:^|[;&|\n]|\s)([A-Za-z_]\w*)=["']?(git|echo|printf)(?=[\s"';]|$)/g)) heads[match[1] ?? ""] = match[2] ?? "";
  return heads;
}
var GIT_SAFE_CONFIG_RE = /^(?:user\.(?:name|email|signingkey)|commit\.gpgsign|core\.(?:autocrlf|safecrlf|quotepath|longpaths|filemode)|safe\.directory|color\.ui)=/i;
function gitMayRunConfiguredCommand(words) {
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (/alias/i.test(word) || /^--(?:config|exec-path|upload-pack|receive-pack|ext-cmd)/.test(word)) return true;
    if (/^-c.?/.test(word) && !word.startsWith("--")) {
      const value = (word.length > 2 ? word.slice(2) : words[i + 1] ?? "").replace(/^["']|["']$/g, "");
      if (!GIT_SAFE_CONFIG_RE.test(value)) return true;
      if (word.length === 2) i += 1;
    }
  }
  return false;
}
var GIT_INERT_SUBCOMMANDS = new Set("commit tag log show diff status branch rev-parse".split(" "));
function gitSubcommandIsInert(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i] ?? "";
    if (word === "-C" || word === "-c" || word === "--namespace" || word === "--git-dir" || word === "--work-tree") i += 2;
    else if (/^--(?:git-dir|work-tree|namespace)=/.test(word) || word === "--no-pager" || word === "-P" || /^-c[^-]/.test(word)) i += 1;
    else break;
  }
  const sub = (words[i] ?? "").replace(/^["']|["']$/g, "");
  if (!GIT_INERT_SUBCOMMANDS.has(sub)) return false;
  return !words.slice(i + 1).some((word) => /^-(?:x|e|O)|^--(?:exec|edit|output|ext-diff|extcmd|template|open-files-in-pager)/.test(word.replace(/^["']/, "")));
}
function maskInertSegment(segment, variableHeads) {
  const tokens = quotedTokens(segment);
  if (tokens === null) return segment;
  let first = 0;
  while (first < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[first]?.text ?? "")) first += 1;
  const headToken = tokens[first];
  if (headToken === void 0) return segment;
  const variable = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(headToken.text);
  const named = variable === null ? /^([A-Za-z0-9]+)(?:\.exe)?$/i.exec(headToken.text) : null;
  const mcpTool = variable === null && named === null ? /^mcp__antifan_browser_([a-z0-9_]+)$/i.exec(headToken.text) : null;
  const name = variable === null ? named?.[1]?.toLowerCase() ?? "" : variableHeads[variable[1] ?? ""] ?? "";
  const rest = tokens.slice(first + 1);
  let from = -1;
  let keep = () => false;
  if (mcpTool !== null) {
    if (!MCP_INERT_TOOL_RE.test(mcpTool[1] ?? "")) return segment;
    from = headToken.start + headToken.text.length;
  } else if (QUOTED_DATA_HEADS[name] === true) {
    if (name === "git" && (gitMayRunConfiguredCommand(rest.map((token) => token.text)) || !gitSubcommandIsInert(rest.map((token) => token.text)))) return segment;
    from = headToken.start + headToken.text.length;
  } else if (SCRIPT_RUNNERS[name] === true) {
    const codeAt = rest.findIndex((token) => CODE_FLAG_RE.test(token.text));
    if (codeAt >= 0) {
      if (PYTHON_CONSUMERS[name] === true) {
        from = headToken.start + headToken.text.length;
        keep = (content) => !pythonSourceIsInert(content);
      } else if (JS_CONSUMERS[name] === true) {
        const inline = rest[codeAt + 1];
        const code = inline === void 0 ? null : inlineCodeText(inline.text);
        if (inline === void 0 || code === null || !jsSourceIsInert(code) || SCRIPT_FILE_RE.test(code)) return segment;
        return blankOut(segment, inline.start, inline.start + inline.text.length);
      } else {
        return segment;
      }
    } else {
      const script = rest.find((token) => !token.text.startsWith("-"));
      if (script !== void 0 && LEADER_SCRIPT_RE.test(script.text.replace(/^["']|["']$/g, ""))) {
        from = script.start + script.text.length;
      } else if (name === "node" && rest.some((token) => token.text === "--test")) {
        from = headToken.start + headToken.text.length;
      }
    }
  }
  if (from < 0) return segment;
  let out = segment.slice(0, from);
  for (const token of tokens) {
    if (token.start < from) continue;
    out += " ".repeat(Math.max(0, token.start - out.length));
    out += token.text.includes('"') || token.text.includes("'") ? maskTokenQuotes(token.text, keep) : token.text;
  }
  return out + segment.slice(out.length);
}
function maskTokenQuotes(word, keep) {
  let out = "";
  for (let i = 0; i < word.length; i += 1) {
    const ch = word.charAt(i);
    if (ch === "\\") {
      out += word.slice(i, i + 2);
      i += 1;
    } else if (ch === '"' || ch === "'") {
      let end = i + 1;
      while (end < word.length && word.charAt(end) !== ch) end += ch === '"' && word.charAt(end) === "\\" ? 2 : 1;
      if (end >= word.length) return out + word.slice(i);
      out += blankQuoted(word.slice(i, end + 1), keep);
      i = end;
    } else {
      out += ch;
    }
  }
  return out;
}
var PIPE_DATA_TARGETS = Object.fromEntries("head tail wc sort uniq cut tee rg grep jq cat tr base64 clip".split(" ").map((name) => [name, true]));
function maskInertText(text) {
  if (OPAQUE_FLOW_RE.test(text)) return text;
  const heredocFree = maskHeredocBodies(text);
  const heads = inertVariableHeads(heredocFree);
  const spans = topLevelSpans(heredocFree);
  if (runsShellOrFile(heredocFree)) return text;
  const pipesIntoProgram = (index) => {
    for (let at = index; at < spans.length && heredocFree.charAt(spans[at]?.end ?? -1) === "|"; at += 1) {
      const next = spans[at + 1];
      if (next === void 0) continue;
      const stage = heredocFree.slice(next.start, next.end);
      const word = stage.trim().split(/\s+/)[0] ?? "";
      if (word.length === 0) continue;
      const name = word.toLowerCase();
      if (PIPE_DATA_TARGETS[name] !== true) return true;
      if ((name === "rg" || name === "grep" || name === "sort") && dataOnlyArgsStart(stage) === null) return true;
    }
    return false;
  };
  let out = "";
  let last = 0;
  for (const [index, span] of spans.entries()) {
    const segment = heredocFree.slice(span.start, span.end);
    if (pipesIntoProgram(index)) continue;
    const masked = maskInertSegment(segment, heads);
    if (masked === segment) continue;
    out += heredocFree.slice(last, span.start) + masked;
    last = span.end;
  }
  return last === 0 ? heredocFree : out + heredocFree.slice(last);
}
function classifyThemeLine(source, opts = {}) {
  const authOpts = { auth: opts.auth };
  if (typeof source !== "string" || !mentionsThemeCli(source, authOpts)) return { decision: "none" };
  const text = maskHeredocBodies(source);
  const readable = maskInertText(source);
  const command = source.trim().slice(0, 200);
  const complex = (why) => ({
    decision: "block",
    code: THEME_PUSH_CODES.COMPLEX,
    command,
    reason: `${THEME_PUSH_CODES.COMPLEX}: '${command}' names the theme CLI in a shape the push rules cannot read (${why}). Instead: run each theme command alone as one plain bash command - hrv theme <action> ... - with the bash tool's cwd set to the theme folder (no wrapper such as bash -c / cmd /c / powershell -c / npx, no ( ), $( ), { }, backtick, backslash-newline, quoted CLI word or global option before 'theme'); put prose that merely mentions the CLI in a quoted here-document (cat > file <<'EOF') or the write tool. ${ASK}`
  });
  if (remoteWriteSnippet(text) !== null) {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.REMOTE_OP,
      command,
      reason: `${THEME_PUSH_CODES.REMOTE_OP}: '${command}' writes to the shop outside the draft-theme sync (hrv api put/post/delete/patch sends the request as given, hrv rollback-last-push restores remote files without a draft check). A Leader worker may only sync its own bound draft Haravan theme (hrv theme push --only <files> / hrv theme dev). ${ASK}`
    };
  }
  if (indirectionSnippet(text) !== null) {
    return complex("an alias, variable, eval or expansion hides which command runs");
  }
  if (COMPLEX_SHAPE_RE.test(text)) {
    return complex("subshell, grouping, backtick or line continuation");
  }
  if (writesBindingFile(maskHeredocBodies(source))) {
    return complex("the line may change .haravan-cli_local.json / .sapo-cli_local.json, which re-points the workspace at another theme");
  }
  if (escapeHidesCommand(text, authOpts)) {
    return complex("an escape, quote or empty expansion changes which command or flag the shell runs");
  }
  if (obscuredCliSnippet(text) !== null) {
    return complex("a quote, expansion, glob or escape in the CLI word, its command word or a flag hides what the shell runs");
  }
  let mentioningSegments = 0;
  for (const segment of topLevelSegments(readable)) {
    if (!mentionsThemeCli(segment, authOpts)) continue;
    mentioningSegments += 1;
    const first = segment.trim().split(/\s+/)[0] ?? "";
    if (cliOf(first) === null) return complex("the segment does not start with the CLI");
    if (parseThemeCommands(segment, authOpts).length === 0) return complex("no 'theme <action>' directly after the CLI word");
  }
  if (mentioningSegments === 0) return complex("the CLI word and 'theme' are not in the same command");
  const commands = parseThemeCommands(readable, authOpts).map((cmd) => ({
    ...cmd,
    dirChanged: cmd.dirChanged || opts.assumeDirChanged === true
  }));
  if (commands.length === 0) return complex("no theme command could be read");
  return { decision: "commands", commands };
}
function isCliCommandToken(token) {
  if (cliOf(token) === null) return false;
  if (!/[\\/]/.test(token)) return true;
  const base = path3.win32.basename(path3.posix.basename(token));
  return /\.(?:cmd|exe|ps1|bat|js|mjs|cjs)$/i.test(base) || /^(?:hrv|haravan-cli)$/i.test(base) || /(?:^|[\\/])(?:bin|npm|node_modules)[\\/]/i.test(token);
}
var SSH_VALUE_FLAGS = Object.fromEntries("-o -i -p -l -F -J -L -R -D -b -c -m -E -S -w -W -B -O -Q -I -e".split(" ").map((flag) => [flag, true]));
var COMMAND_STRING_SHELLS = Object.fromEntries("bash sh zsh dash ksh cmd powershell pwsh".split(" ").map((name) => [name, true]));
function parseThemeInfo(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(output.slice(start, end + 1));
    if (parsed.theme_id == null || typeof parsed.role !== "string") return null;
    return { themeId: String(parsed.theme_id).trim(), role: parsed.role.trim().toLowerCase() };
  } catch {
    return null;
  }
}
function parseShopifyThemeList(output) {
  const trimmed = output.trim();
  const end = trimmed.lastIndexOf("]");
  if (end === -1) return null;
  const starts = [...trimmed.matchAll(/^\[/gm)].map((match) => match.index ?? 0);
  for (const start of starts) {
    if (start > end) break;
    let parsed;
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const themes = [];
    for (const item of parsed) {
      if (item === null || typeof item !== "object" || !("id" in item) || !("role" in item)) return null;
      const { id, role } = item;
      if (typeof id !== "number" && typeof id !== "string" || typeof role !== "string") return null;
      themes.push({ id: String(id).trim(), role: role.trim().toLowerCase() });
    }
    return themes;
  }
  return null;
}
function shopifyDraftVerdict(cmd, plan, themes, detail) {
  const unverified = (seen) => ({
    decision: "block",
    code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
    reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: could not prove theme ${plan.themeId} of ${plan.store} is an unpublished theme before '${cmd.text}' (shopify theme list --id ${plan.themeId} --store ${plan.store} --json: ${seen}). ${ASK}`
  });
  if (themes === null) return unverified(detail);
  const matches = themes.filter((theme) => theme.id === plan.themeId);
  if (matches.length !== 1) return unverified(`it reported ${matches.length} themes with that id`);
  const role = matches[0]?.role ?? "";
  if (role === "live" || role === "main") {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_LIVE,
      reason: `${THEME_PUSH_CODES.PUSH_LIVE}: theme ${plan.themeId} is the shop's LIVE theme (role ${role}), and '${cmd.text}' would change what customers see. ${ASK}`
    };
  }
  if (role === "unpublished" || role === "development") return { decision: "allow" };
  return unverified(`its role is '${role}'`);
}
function draftVerdict(cmd, boundThemeId, info, detail) {
  if (info === null || info.themeId !== boundThemeId) {
    const seen = info === null ? detail : `it reported theme ${info.themeId}`;
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
      reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: could not prove this workspace is logged in to its bound theme ${boundThemeId} before '${cmd.text}' (hrv theme info -j: ${seen}). ${ASK}`
    };
  }
  if (info.role === "main" && cmd.action === "dev") {
    return {
      decision: "block",
      code: THEME_PUSH_CODES.PUSH_LIVE,
      reason: `${THEME_PUSH_CODES.PUSH_LIVE}: theme ${boundThemeId} is the shop's LIVE theme (role main), and '${cmd.text}' keeps writing local edits to it as they happen. Push the files you changed instead. ${ASK}`
    };
  }
  return { decision: "allow" };
}
function parseSapoThemeInfo(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(output.slice(start, end + 1));
    if (parsed === null || typeof parsed !== "object" || !("id" in parsed) || parsed.id == null) return null;
    const role = "role" in parsed && typeof parsed.role === "string" ? parsed.role.trim().toLowerCase() : "";
    return { themeId: String(parsed.id).trim(), role };
  } catch {
    return null;
  }
}
function sapoBoundVerdict(cmd, boundThemeId, info, detail) {
  if (info !== null && info.themeId === boundThemeId) {
    if (info.role === "main" && !cmd.flags.some((flag) => flag === "--yes" || flag === "-y")) {
      return {
        decision: "block",
        code: THEME_PUSH_CODES.PUSH_LIVE,
        reason: `${THEME_PUSH_CODES.PUSH_LIVE}: bound theme ${boundThemeId} is the shop's LIVE theme (role main), and without --yes sapo theme push stops at an interactive confirmation that a worker cannot answer. Add --yes (it skips only that question; the conflict check still runs and stops on a conflict): sapo theme push --only <glob> --yes. --force is not allowed.`
      };
    }
    return { decision: "allow" };
  }
  const seen = info === null ? detail : `it reported theme ${info.themeId}`;
  return {
    decision: "block",
    code: THEME_PUSH_CODES.PUSH_UNVERIFIED,
    reason: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: could not prove the shop holds the bound theme ${boundThemeId} before '${cmd.text}' (sapo theme info --json: ${seen}). Run 'sapo theme info --json' alone in the theme folder and read its answer: if the login expired, run 'sapo login --oauth -s <store>' (one line), then 'sapo select <store>' if the theme is not the bound one, and retry.`
  };
}

// packages/orca-theme-guard/src/worker.ts
var WORKSPACE_CACHE_TTL_MS = 1e4;
var PROBE_CACHE_TTL_MS = 5 * 6e4;
var SETTINGS_DATA_KEY2 = "config/settings_data.json";
var SETTINGS_DATA_RE = /(^|[/\\])config[/\\]settings_data\.json$/i;
var SHOPIFY_PUSH_ENV_OVERRIDES = [
  "SHOPIFY_FLAG_LIVE",
  "SHOPIFY_FLAG_ALLOW_LIVE",
  "SHOPIFY_FLAG_PUBLISH",
  "SHOPIFY_FLAG_UNPUBLISHED",
  "SHOPIFY_FLAG_DEVELOPMENT",
  "SHOPIFY_FLAG_FORCE",
  "SHOPIFY_FLAG_STABLE",
  "SHOPIFY_FLAG_ENVIRONMENT",
  "SHOPIFY_CLI_THEME_TOKEN"
];
var EMPTY_SHAPE = {
  cwd: "",
  workspaceRoot: "",
  annotationRoot: null,
  themeRoot: null,
  editableRoots: [],
  rootFileDirs: [],
  allowExtraPaths: [],
  configError: null
};
var workspaceCache = null;
var settingsFetchState = /* @__PURE__ */ new Map();
var hrvInfoCache = /* @__PURE__ */ new Map();
var sapoInfoCache = /* @__PURE__ */ new Map();
var shopifyListCache = /* @__PURE__ */ new Map();
function clearState() {
  workspaceCache = null;
  settingsFetchState.clear();
  hrvInfoCache.clear();
  sapoInfoCache.clear();
  shopifyListCache.clear();
}
function isClaudeCodeAgent(agent) {
  if (typeof agent !== "string") return false;
  const normalized = agent.trim().toLowerCase();
  return normalized === "claude" || normalized === "claude-code";
}
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function mapToolName(tool) {
  const normalized = typeof tool === "string" ? tool.trim().toLowerCase() : "";
  if (normalized === "multiedit") return "multi_edit";
  return normalized;
}
function normalizePathKeys(record) {
  if (typeof record.file_path === "string" && record.file_path.trim().length > 0 && record.filePath === void 0) {
    return { ...record, filePath: record.file_path };
  }
  return record;
}
function extractAllTargets(input) {
  const targets = [...extractTargetPaths(normalizePathKeys(input))];
  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      targets.push(...extractTargetPaths(normalizePathKeys(item)));
    }
  }
  return Array.from(new Set(targets));
}
function stripLineSelector(rawPath) {
  return rawPath.replace(/:(?:raw(?::[\d,+\-]+)?|[\d,+\-]+(?::raw)?)$/i, "");
}
function isSettingsDataPath(rawPath, cwd) {
  if (DEVICE_PATH_RE.test(rawPath)) return false;
  const cleaned = stripLineSelector(rawPath);
  if (SETTINGS_DATA_RE.test(cleaned)) return true;
  if (cwd === null) return false;
  return SETTINGS_DATA_RE.test(path4.resolve(cwd, cleaned));
}
function normalizeFsKey(targetPath) {
  const resolved = path4.resolve(targetPath).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function scopeKeyOf(event) {
  const terminal = typeof event.terminalId === "string" ? event.terminalId.trim() : "";
  if (terminal.length > 0) return terminal;
  const workspace = typeof event.workspaceId === "string" ? event.workspaceId.trim() : "";
  if (workspace.length > 0) return workspace;
  return "default";
}
function getFresh(cache, key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > PROBE_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry;
}
function isLocalWorkspace(entry) {
  return entry.hostId === null || entry.hostId === "local";
}
async function resolveCwd(orca, event, input) {
  if (typeof input.cwd === "string" && input.cwd.trim().length > 0) {
    return input.cwd.trim();
  }
  const workspaceId = typeof event.workspaceId === "string" ? event.workspaceId.trim() : "";
  if (workspaceId.length === 0) return null;
  const now = Date.now();
  if (workspaceCache !== null && now - workspaceCache.at <= WORKSPACE_CACHE_TTL_MS) {
    const cached = workspaceCache.byId.get(workspaceId);
    if (cached) {
      return isLocalWorkspace(cached) ? cached.path : null;
    }
  }
  if (!orca.host.has("workspace.list")) return null;
  try {
    const result = await orca.host.call("workspace.list");
    const byId = /* @__PURE__ */ new Map();
    for (const item of result.workspaces ?? []) {
      byId.set(item.id, item);
    }
    workspaceCache = { byId, at: Date.now() };
    const found = byId.get(workspaceId);
    if (!found || !isLocalWorkspace(found)) return null;
    return found.path;
  } catch {
    return null;
  }
}
function extractOutputText(output, depth = 0) {
  if (depth > 4 || output == null) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output.map((item) => extractOutputText(item, depth + 1)).filter((part) => part.length > 0).join("\n");
  }
  if (typeof output === "object") {
    const rec = output;
    const parts = [];
    for (const key of ["stdout", "output", "text", "stderr", "content"]) {
      const value = extractOutputText(rec[key], depth + 1);
      if (value.length > 0) parts.push(value);
    }
    if (parts.length > 0) return parts.join("\n");
    try {
      return JSON.stringify(output);
    } catch {
      return "";
    }
  }
  return String(output);
}
function parseFlagValues(text, longNames, shortNames) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const values = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (!token.startsWith("-")) continue;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const flag = (eq === -1 ? token : token.slice(0, eq)).toLowerCase();
      if (!longNames.includes(flag)) continue;
      if (eq !== -1) {
        const val = token.slice(eq + 1);
        if (val.length > 0) values.push(val);
      } else {
        while (i + 1 < tokens.length && !(tokens[i + 1] ?? "-").startsWith("-")) {
          i += 1;
          const next = tokens[i] ?? "";
          if (next.length > 0) values.push(next);
        }
      }
      continue;
    }
    const shortFlag = token.slice(0, 2).toLowerCase();
    if (!shortNames.includes(shortFlag)) continue;
    const inline = token.slice(2).replace(/^=/, "");
    if (inline.length > 0) {
      values.push(inline);
    } else {
      while (i + 1 < tokens.length && !(tokens[i + 1] ?? "-").startsWith("-")) {
        i += 1;
        const next = tokens[i] ?? "";
        if (next.length > 0) values.push(next);
      }
    }
  }
  return values;
}
function fetchCoversSettingsData(commandText) {
  const onlyValues = parseFlagValues(commandText, ["--only"], ["-o"]);
  if (onlyValues.length === 0) return true;
  return onlyValues.some((raw) => {
    const cleaned = raw.replace(/^["']+|["']+$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (cleaned === SETTINGS_DATA_KEY2) return true;
    if (cleaned.includes("*")) {
      const regexBody = cleaned.split("**").map((part) => part.split("*").map((piece) => piece.replace(/[.+^$|\\]/g, "\\$&")).join("[^/]*")).join(".*");
      return new RegExp(`^${regexBody}$`).test(SETTINGS_DATA_KEY2);
    }
    return false;
  });
}
function markSettingsReadIfMatched(scopeKey, targets, cwd) {
  for (const rawTarget of targets) {
    if (!isSettingsDataPath(rawTarget, cwd)) continue;
    const cleaned = stripLineSelector(rawTarget);
    if (!path4.isAbsolute(cleaned) && cwd === null) continue;
    const absTarget = path4.isAbsolute(cleaned) ? path4.resolve(cleaned) : path4.resolve(cwd, cleaned);
    const key = `${scopeKey}::${normalizeFsKey(absTarget)}`;
    const existing = settingsFetchState.get(key);
    if (existing) {
      settingsFetchState.set(key, { ...existing, rereadRequired: false });
    }
  }
}
async function handleBashBefore(orca, event, input) {
  const command = typeof input.command === "string" ? input.command : "";
  if (!mentionsThemeCli(command)) return void 0;
  const line = classifyThemeLine(command);
  if (line.decision === "none") return void 0;
  if (line.decision === "block") return { deny: line.reason };
  const cwd = await resolveCwd(orca, event, input);
  const localCwdExists = cwd !== null && fs2.existsSync(cwd);
  const bindingRoot = localCwdExists ? findBindingRoot(cwd) : null;
  const identity = bindingRoot !== null ? resolveShopIdentity(bindingRoot) : null;
  const haravanIdentity = identity && identity.source !== "sapo_cli_local" ? identity : null;
  const boundThemeId = haravanIdentity?.themeId ?? null;
  const boundOrgId = haravanIdentity?.source === "cli_local" ? haravanIdentity.orgId : null;
  const sapoRoot = localCwdExists ? findSapoBindingRoot(cwd) : null;
  const sapoBoundThemeId = sapoRoot !== null ? readSapoBoundThemeId(sapoRoot) : null;
  const scopeKey = scopeKeyOf(event);
  for (const cmd of line.commands) {
    const plan = planWorkerThemeCommand(
      cmd,
      cmd.cli === "sapo" ? sapoBoundThemeId : boundThemeId,
      boundOrgId
    );
    if (plan.decision === "block") {
      return { deny: plan.reason };
    }
    if (plan.decision === "verify-draft") {
      if (bindingRoot === null || boundThemeId === null || !/^\d+$/.test(boundThemeId)) {
        const verdict2 = draftVerdict(
          cmd,
          plan.themeId,
          null,
          "no bound workspace (.haravan-cli_local.json)"
        );
        if (verdict2.decision === "block") return { deny: verdict2.reason };
        continue;
      }
      const cached = getFresh(hrvInfoCache, `${scopeKey}::${normalizeFsKey(bindingRoot)}`);
      if (cmd.action === "push") {
        if (cached !== null) {
          const verdict2 = draftVerdict(cmd, plan.themeId, cached.info, "cached hrv theme info -j");
          if (verdict2.decision === "block") return { deny: verdict2.reason };
        }
        continue;
      }
      const verdict = draftVerdict(
        cmd,
        plan.themeId,
        cached?.info ?? null,
        "no cached hrv theme info -j in Orca session; run 'hrv theme info -j' first"
      );
      if (verdict.decision === "block") return { deny: verdict.reason };
      continue;
    }
    if (plan.decision === "verify-shopify-draft") {
      const override = SHOPIFY_PUSH_ENV_OVERRIDES.find(
        (name) => (process.env[name] ?? "").trim().length > 0
      );
      if (override !== void 0) {
        return {
          deny: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: ${override} is set in the environment, and the Shopify CLI would apply it to '${cmd.text}' in place of a flag the push rules check. Stop and report STATUS: NEEDS_INPUT to the Leader with the exact command; only the user can approve it.`
        };
      }
      const cached = getFresh(
        shopifyListCache,
        `${scopeKey}::${plan.store.toLowerCase()}::${plan.themeId}`
      );
      const verdict = shopifyDraftVerdict(
        cmd,
        plan,
        cached?.themes ?? null,
        `no live shopify theme list verification in Orca hook; run 'shopify theme list --id ${plan.themeId} --store ${plan.store} --json' first`
      );
      if (verdict.decision === "block") return { deny: verdict.reason };
      continue;
    }
    if (plan.decision === "verify-sapo-bound") {
      const cached = sapoRoot !== null ? getFresh(sapoInfoCache, `${scopeKey}::${normalizeFsKey(sapoRoot)}`) : null;
      const verdict = sapoBoundVerdict(
        cmd,
        plan.themeId,
        cached?.info ?? null,
        "no live sapo theme info verification in Orca hook; run 'sapo theme info --json' first"
      );
      if (verdict.decision === "block") return { deny: verdict.reason };
    }
  }
  return void 0;
}
async function handleFileToolBefore(orca, event, mappedTool, input) {
  const normalizedInput = normalizePathKeys(input);
  const rawTargets = extractAllTargets(input);
  const scopeKey = scopeKeyOf(event);
  if (READ_TOOLS[mappedTool] === true) {
    if (!rawTargets.some((target) => isSettingsDataPath(target, null))) return void 0;
    const cwd2 = await resolveCwd(orca, event, input);
    markSettingsReadIfMatched(scopeKey, rawTargets, cwd2);
    return void 0;
  }
  if (WRITE_TOOLS[mappedTool] !== true) return void 0;
  const mode = readEditModeEnv(process.env) ?? "unset";
  const needsCwd = mode === "fast" || rawTargets.length === 0 || rawTargets.some((target) => isSettingsDataPath(target, null));
  const cwd = needsCwd ? await resolveCwd(orca, event, input) : null;
  let shape = EMPTY_SHAPE;
  if (mode === "fast") {
    if (cwd !== null) {
      shape = resolveWorkspaceShape(cwd, process.env);
    } else {
      const fileTargets = rawTargets.filter((target) => !DEVICE_PATH_RE.test(target));
      if (fileTargets.length > 0 && fileTargets.every((target) => path4.isAbsolute(stripLineSelector(target)))) {
        const firstAbs = stripLineSelector(fileTargets[0] ?? "");
        shape = resolveWorkspaceShape(path4.dirname(firstAbs), process.env);
      }
    }
  }
  const plan = planToolCall({
    mode,
    tool: mappedTool,
    input: normalizedInput,
    shape
  });
  if (plan.decision === "block") {
    return { deny: plan.reason };
  }
  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entryInput = normalizePathKeys(item);
      if (extractTargetPaths(entryInput).length === 0) continue;
      const entryPlan = planToolCall({
        mode,
        tool: mappedTool,
        input: entryInput,
        shape
      });
      if (entryPlan.decision === "block") {
        return { deny: entryPlan.reason };
      }
    }
  }
  for (const rawTarget of rawTargets) {
    if (!isSettingsDataPath(rawTarget, cwd)) continue;
    const cleaned = stripLineSelector(rawTarget);
    if (!path4.isAbsolute(cleaned) && cwd === null) {
      return {
        deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: workspace path is unavailable for '${rawTarget}', so bound theme and fetch state cannot be verified. Run 'hrv theme fetch <themeId> --only config/settings_data.json', re-read config/settings_data.json, then retry the write.`
      };
    }
    const absTarget = path4.isAbsolute(cleaned) ? path4.resolve(cleaned) : path4.resolve(cwd, cleaned);
    const rootDir = path4.dirname(path4.dirname(absTarget));
    if (!fs2.existsSync(rootDir)) {
      return {
        deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: theme root '${rootDir}' is not accessible locally, so bound theme and fetch state for config/settings_data.json cannot be verified. Run 'hrv theme fetch <themeId> --only config/settings_data.json', re-read config/settings_data.json, then retry the write.`
      };
    }
    const bindingRoot = findBindingRoot(rootDir);
    const resolvedShop = bindingRoot !== null ? resolveShopIdentity(bindingRoot) : null;
    const shop = resolvedShop && resolvedShop.source !== "sapo_cli_local" ? resolvedShop : null;
    const sapoRoot = findSapoBindingRoot(rootDir);
    const sapoThemeId = sapoRoot !== null ? readSapoBoundThemeId(sapoRoot) : null;
    const fetchEntry = settingsFetchState.get(`${scopeKey}::${normalizeFsKey(absTarget)}`);
    if (shop !== null) {
      if (!fetchEntry) {
        return {
          deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: config/settings_data.json has not been fetched in this session for bound theme ${shop.themeId} (${bindingRoot}). Run 'hrv theme fetch ${shop.themeId} --only config/settings_data.json', re-read config/settings_data.json, then retry the write.`
        };
      }
      if (fetchEntry.rereadRequired) {
        return {
          deny: `${REFUSAL_CODES.SETTINGS_DATA_CHANGED_ON_SHOP}: config/settings_data.json was fetched for org=${shop.orgId} theme=${shop.themeId} and has not been re-read. Re-read config/settings_data.json to incorporate the merchant's changes, then retry the write.`
        };
      }
    } else if (sapoThemeId !== null) {
      if (!fetchEntry) {
        return {
          deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: config/settings_data.json has not been fetched in this session for bound Sapo theme ${sapoThemeId} (${sapoRoot}). Run 'sapo theme fetch ${sapoThemeId}', re-read config/settings_data.json, then retry the write.`
        };
      }
      if (fetchEntry.rereadRequired) {
        return {
          deny: `${REFUSAL_CODES.SETTINGS_DATA_CHANGED_ON_SHOP}: config/settings_data.json was fetched for Sapo theme=${sapoThemeId} and has not been re-read. Re-read config/settings_data.json to incorporate remote changes, then retry the write.`
        };
      }
    }
  }
  return void 0;
}
async function handleToolAfter(orca, event) {
  if (!isClaudeCodeAgent(event.agent)) return;
  const mappedTool = mapToolName(event.tool);
  const input = asRecord(event.input);
  const scopeKey = scopeKeyOf(event);
  if (READ_TOOLS[mappedTool] === true) {
    const rawTargets = extractAllTargets(input);
    if (!rawTargets.some((target) => isSettingsDataPath(target, null))) return;
    const cwd2 = await resolveCwd(orca, event, input);
    markSettingsReadIfMatched(scopeKey, rawTargets, cwd2);
    return;
  }
  if (mappedTool !== "bash") return;
  const command = typeof input.command === "string" ? input.command : "";
  if (!mentionsThemeCli(command)) return;
  const outputText = extractOutputText(event.output);
  if (outputText.length === 0) return;
  const cwd = await resolveCwd(orca, event, input);
  const commands = parseThemeCommands(command);
  for (const cmd of commands) {
    if (cmd.cli === "hrv" && cmd.action === "fetch" && cwd !== null && fetchCoversSettingsData(cmd.text)) {
      if (/Tải về thành công/.test(outputText)) {
        const root = findBindingRoot(cwd) ?? cwd;
        const absSettings = path4.join(root, "config", "settings_data.json");
        settingsFetchState.set(`${scopeKey}::${normalizeFsKey(absSettings)}`, {
          fetchedAt: Date.now(),
          rereadRequired: true
        });
      }
      continue;
    }
    if (cmd.cli === "sapo" && (cmd.action === "fetch" || cmd.action === "pull") && cwd !== null && fetchCoversSettingsData(cmd.text)) {
      if (!/\b(?:error|failed)\b|thất bại|lỗi/i.test(outputText)) {
        const root = findSapoBindingRoot(cwd) ?? cwd;
        const absSettings = path4.join(root, "config", "settings_data.json");
        settingsFetchState.set(`${scopeKey}::${normalizeFsKey(absSettings)}`, {
          fetchedAt: Date.now(),
          rereadRequired: true
        });
      }
      continue;
    }
    if (cmd.cli === "hrv" && cmd.action === "info" && cwd !== null) {
      const info = parseThemeInfo(outputText);
      if (info !== null) {
        const root = findBindingRoot(cwd) ?? cwd;
        hrvInfoCache.set(`${scopeKey}::${normalizeFsKey(root)}`, { info, at: Date.now() });
      }
      continue;
    }
    if (cmd.cli === "sapo" && cmd.action === "info" && cwd !== null) {
      const info = parseSapoThemeInfo(outputText);
      if (info !== null) {
        const root = findSapoBindingRoot(cwd) ?? cwd;
        sapoInfoCache.set(`${scopeKey}::${normalizeFsKey(root)}`, { info, at: Date.now() });
      }
      continue;
    }
    if (cmd.cli === "shopify" && cmd.action === "list") {
      const themes = parseShopifyThemeList(outputText);
      if (themes !== null) {
        const stores = parseFlagValues(cmd.text, ["--store"], ["-s"]);
        const store = stores[0]?.trim().toLowerCase();
        if (store) {
          for (const theme of themes) {
            shopifyListCache.set(`${scopeKey}::${store}::${theme.id}`, {
              themes: [theme],
              at: Date.now()
            });
          }
        }
      }
    }
  }
}
function activate(orca) {
  clearState();
  orca.hooks.on("agent.tool.before", async (event) => {
    try {
      if (!isClaudeCodeAgent(event.agent)) return void 0;
      const mappedTool = mapToolName(event.tool);
      const input = asRecord(event.input);
      if (mappedTool === "bash") {
        return await handleBashBefore(orca, event, input);
      }
      if (READ_TOOLS[mappedTool] === true || WRITE_TOOLS[mappedTool] === true) {
        return await handleFileToolBefore(orca, event, mappedTool, input);
      }
      return void 0;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      try {
        orca.log(`agent.tool.before error: ${detail}`);
      } catch {
        return { deny: `${REFUSAL_CODES.GUARD_ERROR}: guard failed while checking tool call (${detail}).` };
      }
      return { deny: `${REFUSAL_CODES.GUARD_ERROR}: guard failed while checking tool call (${detail}).` };
    }
  });
  orca.hooks.on("agent.tool.after", async (event) => {
    try {
      await handleToolAfter(orca, event);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      try {
        orca.log(`agent.tool.after error: ${detail}`);
      } catch {
        return void 0;
      }
    }
    return void 0;
  });
}
function deactivate() {
  clearState();
}
export {
  deactivate,
  activate as default
};
