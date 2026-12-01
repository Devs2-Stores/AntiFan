// worker-mcp-diet.mjs - per-session OMP MCP filtering via `--config` overlay without editing ~/.omp/agent/**.
//
// OMP loads `~/.omp/agent/mcp.json` and project MCP files (including `playwright` via `cmd /c npx @playwright/mcp@latest`,
// ~180 MB RAM per OMP process) unless `mcp:<server>` appears in the active session's `disabledExtensions`.
// Because `disabledExtensions` is a non-merged list in OMP (an overlay array replaces global/project arrays), the
// per-round overlay preserves the effective base `disabledExtensions` before appending `mcp:<server>` entries.

import * as fs from "node:fs";
import * as path from "node:path";

/** Worker MCP servers allowed to stay enabled in a Leader-dispatched OMP session. */
export function isAllowedWorkerMcp(name) {
  return typeof name === "string" && /^antifan(?:[-_].+)?$/i.test(name.trim());
}

/** Candidate user-level MCP config paths paired with `configFile` (`OMP_MCP_FILE` overrides in tests). */
export function defaultUserMcpFiles(configFile) {
  const override = process.env.OMP_MCP_FILE?.trim();
  if (override) return [override];
  const dir = path.dirname(configFile);
  return [path.join(dir, "mcp.json"), path.join(dir, ".mcp.json")];
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Strip an inline `# comment` only when outside single/double quotes. */
function stripInlineComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"') {
      if (ch === "\\" && i + 1 < raw.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === "'") quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteYamlScalar(raw) {
  const s = stripInlineComment(raw);
  if (!s) return "";
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseInlineYamlArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const out = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i <= inner.length; i++) {
    const ch = i < inner.length ? inner[i] : ",";
    if (quote === '"') {
      if (ch === "\\" && i + 1 < inner.length) i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") i++;
      else if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      const item = unquoteYamlScalar(inner.slice(start, i));
      if (item) out.push(item);
      start = i + 1;
    }
  }
  return out;
}

/**
 * Read the top-level `disabledExtensions` list from a YAML config file (`config.yml` / `config.yaml`).
 * Returns `null` when the file is absent/unreadable or omits the `disabledExtensions` key.
 */
export function readDisabledExtensions(filePath) {
  let text;
  try {
    text = stripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  let inList = false;
  let items = null;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const isTopLevel = raw.length === raw.trimStart().length && !trimmed.startsWith("-");
    if (!inList) {
      if (!isTopLevel) continue;
      const m = /^disabledExtensions\s*:(.*)$/.exec(trimmed);
      if (!m) continue;
      const rest = stripInlineComment(m[1]);
      if (rest.startsWith("[") && rest.endsWith("]")) return parseInlineYamlArray(rest);
      inList = true;
      items = [];
      continue;
    }
    if (isTopLevel) break;
    const itemMatch = /^-\s+(.*)$/.exec(trimmed);
    if (itemMatch) {
      const val = unquoteYamlScalar(itemMatch[1]);
      if (val) items.push(val);
      continue;
    }
    if (trimmed === "-") continue;
    break;
  }
  return items;
}

function readFirstDisabledExtensions(candidates) {
  for (const file of candidates) {
    const list = readDisabledExtensions(file);
    if (list !== null) return list;
  }
  return null;
}

/**
 * Effective `disabledExtensions` OMP resolves from project `.omp/config.{yml,yaml}` (if it sets the key,
 * replacing global) else from `configFile` (and sibling `.yaml` if `configFile` ends in `.yml`).
 */
export function effectiveDisabledExtensions(configFile, cwd = null) {
  if (typeof cwd === "string" && cwd.trim()) {
    const projectOmpDir = path.join(path.resolve(cwd), ".omp");
    const fromProject = readFirstDisabledExtensions([
      path.join(projectOmpDir, "config.yml"),
      path.join(projectOmpDir, "config.yaml"),
    ]);
    if (fromProject !== null) return fromProject;
  }
  const userCandidates = [configFile];
  if (configFile.endsWith(".yml")) userCandidates.push(`${configFile.slice(0, -4)}.yaml`);
  return readFirstDisabledExtensions(userCandidates) ?? [];
}

function readJsonObject(filePath) {
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(filePath, "utf8")));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function serverNameList(value) {
  return new Set(Array.isArray(value) ? value.filter((x) => typeof x === "string") : []);
}

/**
 * Collect enabled non-AntiFan MCP server names that OMP would load for `cwd` + `configFile`.
 * Respects `disabledServers`, `enabledServers`, per-entry `enabled: false`, and project-before-user precedence.
 */
export function collectExtraMcpServers({ configFile, cwd = null }) {
  let userDoc = null;
  for (const file of defaultUserMcpFiles(configFile)) {
    userDoc = readJsonObject(file);
    if (userDoc) break;
  }
  const userDisabled = serverNameList(userDoc?.disabledServers);
  const userEnabled = serverNameList(userDoc?.enabledServers);

  const docs = [];
  if (typeof cwd === "string" && cwd.trim()) {
    const root = path.resolve(cwd);
    const projectFiles = [
      path.join(root, ".omp", "mcp.json"),
      path.join(root, ".omp", ".mcp.json"),
      path.join(root, ".claude", ".mcp.json"),
      path.join(root, ".claude", "mcp.json"),
      path.join(root, "mcp.json"),
      path.join(root, ".mcp.json"),
    ];
    for (const file of projectFiles) {
      const doc = readJsonObject(file);
      if (doc) docs.push(doc);
    }
  }
  if (userDoc) docs.push(userDoc);

  const seen = new Set();
  const extra = [];
  for (const doc of docs) {
    const servers = doc.mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) continue;
    for (const [name, entry] of Object.entries(servers)) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (!entry || typeof entry !== "object") continue;
      const active = !userDisabled.has(name) && (entry.enabled !== false || userEnabled.has(name));
      if (active && !isAllowedWorkerMcp(name)) extra.push(name);
    }
  }
  return extra.sort();
}

/** Format an OMP `--config` YAML overlay preserving `disabledExtensions` entries safely. */
export function formatOverlayYaml(disabledExtensions) {
  const header = "# Per-session OMP overlay: keep existing disabledExtensions and skip non-AntiFan MCP servers.";
  if (!disabledExtensions.length) return `${header}\ndisabledExtensions: []\n`;
  const lines = [header, "disabledExtensions:"];
  for (const item of disabledExtensions) lines.push(`  - ${JSON.stringify(String(item))}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Write `<dir>/omp-mcp-r<round>.yml` when any non-AntiFan MCP server is active; otherwise return `null`
 * so rounds without extra MCP servers keep the default OMP launch command unchanged.
 */
export function prepareWorkerMcpOverlay({ dir, round, configFile, cwd = null }) {
  const extra = collectExtraMcpServers({ configFile, cwd });
  if (extra.length === 0) return null;
  const base = effectiveDisabledExtensions(configFile, cwd);
  const merged = [];
  const seen = new Set();
  for (const entry of [...base, ...extra.map((name) => `mcp:${name}`)]) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  const filePath = path.join(dir, `omp-mcp-r${round}.yml`);
  fs.writeFileSync(filePath, formatOverlayYaml(merged), "utf8");
  return {
    configPath: filePath.replace(/\\/g, "/"),
    disabledMcpServers: extra,
    disabledExtensions: merged,
  };
}

/** Build the single-line `omp` launch command sent to a fresh worker terminal pane. */
export function buildOmpLaunchCommand({ model, effort, promptPath, configPath = null }) {
  const configFlag = configPath ? ` --config "${configPath}"` : "";
  return `omp --model ${model} --thinking ${effort}${configFlag} "@${promptPath}"\r`;
}
