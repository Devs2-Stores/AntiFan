import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEVICE_PATH_RE,
  READ_TOOLS,
  REFUSAL_CODES,
  WRITE_TOOLS,
  extractTargetPaths,
  planToolCall,
} from "../../../src/omp-hooks/edit-guard-policy";
import { readEditModeEnv } from "../../../src/omp-hooks/edit-mode";
import {
  findBindingRoot,
  findSapoBindingRoot,
  readSapoBoundThemeId,
  resolveShopIdentity,
  resolveWorkspaceShape,
  type WorkspaceShape,
} from "../../../src/omp-hooks/theme-paths";
import {
  THEME_PUSH_CODES,
  classifyThemeLine,
  draftVerdict,
  mentionsThemeCli,
  parseSapoThemeInfo,
  parseShopifyThemeList,
  parseThemeCommands,
  parseThemeInfo,
  planWorkerThemeCommand,
  sapoBoundVerdict,
  shopifyDraftVerdict,
} from "../../../src/omp-hooks/theme-push-policy";

type AgentToolBeforeEvent = {
  agent: string;
  workspaceId: string | null;
  terminalId?: string;
  tool: string;
  input: unknown;
  callId?: string;
};

type AgentToolAfterEvent = AgentToolBeforeEvent & {
  output?: unknown;
};

type WorkspaceEntry = {
  id: string;
  kind: "worktree" | "folder";
  name: string;
  path: string;
  branch: string | null;
  hostId: string | null;
};

type WorkspaceListResult = {
  workspaces: WorkspaceEntry[];
  truncated: boolean;
};

type HookDecision = { deny: string } | void;

type OrcaWorkerApi = {
  hooks: {
    on(
      hook: "agent.tool.before" | "agent.tool.after",
      handler: (event: any, next: (event?: any) => any) => Promise<HookDecision> | HookDecision,
    ): { dispose(): void };
  };
  host: {
    call(method: "workspace.list"): Promise<WorkspaceListResult>;
    has(method: string): boolean;
  };
  log(message: string): void;
};

type SettingsFetchEntry = {
  fetchedAt: number;
  rereadRequired: boolean;
};

type ThemeInfoCacheEntry = {
  info: { themeId: string; role: string };
  at: number;
};

type ShopifyListCacheEntry = {
  themes: { id: string; role: string }[];
  at: number;
};

const WORKSPACE_CACHE_TTL_MS = 10_000;
const PROBE_CACHE_TTL_MS = 5 * 60_000;
const SETTINGS_DATA_KEY = "config/settings_data.json";
const SETTINGS_DATA_RE = /(^|[/\\])config[/\\]settings_data\.json$/i;
const SHOPIFY_PUSH_ENV_OVERRIDES = [
  "SHOPIFY_FLAG_LIVE",
  "SHOPIFY_FLAG_ALLOW_LIVE",
  "SHOPIFY_FLAG_PUBLISH",
  "SHOPIFY_FLAG_UNPUBLISHED",
  "SHOPIFY_FLAG_DEVELOPMENT",
  "SHOPIFY_FLAG_FORCE",
  "SHOPIFY_FLAG_STABLE",
  "SHOPIFY_FLAG_ENVIRONMENT",
  "SHOPIFY_CLI_THEME_TOKEN",
] as const;

const EMPTY_SHAPE: WorkspaceShape = {
  cwd: "",
  workspaceRoot: "",
  annotationRoot: null,
  themeRoot: null,
  editableRoots: [],
  rootFileDirs: [],
  allowExtraPaths: [],
  configError: null,
};

let workspaceCache: { byId: Map<string, WorkspaceEntry>; at: number } | null = null;
const settingsFetchState = new Map<string, SettingsFetchEntry>();
const hrvInfoCache = new Map<string, ThemeInfoCacheEntry>();
const sapoInfoCache = new Map<string, ThemeInfoCacheEntry>();
const shopifyListCache = new Map<string, ShopifyListCacheEntry>();

function clearState(): void {
  workspaceCache = null;
  settingsFetchState.clear();
  hrvInfoCache.clear();
  sapoInfoCache.clear();
  shopifyListCache.clear();
}

function isClaudeCodeAgent(agent: unknown): boolean {
  if (typeof agent !== "string") return false;
  const normalized = agent.trim().toLowerCase();
  return normalized === "claude" || normalized === "claude-code";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function mapToolName(tool: unknown): string {
  const normalized = typeof tool === "string" ? tool.trim().toLowerCase() : "";
  if (normalized === "multiedit") return "multi_edit";
  return normalized;
}

function normalizePathKeys(record: Record<string, unknown>): Record<string, unknown> {
  if (
    typeof record.file_path === "string" &&
    record.file_path.trim().length > 0 &&
    record.filePath === undefined
  ) {
    return { ...record, filePath: record.file_path };
  }
  return record;
}

function extractAllTargets(input: Record<string, unknown>): string[] {
  const targets = [...extractTargetPaths(normalizePathKeys(input))];
  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      targets.push(...extractTargetPaths(normalizePathKeys(item as Record<string, unknown>)));
    }
  }
  return Array.from(new Set(targets));
}

function stripLineSelector(rawPath: string): string {
  return rawPath.replace(/:(?:raw(?::[\d,+\-]+)?|[\d,+\-]+(?::raw)?)$/i, "");
}

function isSettingsDataPath(rawPath: string, cwd: string | null): boolean {
  if (DEVICE_PATH_RE.test(rawPath)) return false;
  const cleaned = stripLineSelector(rawPath);
  if (SETTINGS_DATA_RE.test(cleaned)) return true;
  if (cwd === null) return false;
  return SETTINGS_DATA_RE.test(path.resolve(cwd, cleaned));
}

function normalizeFsKey(targetPath: string): string {
  const resolved = path.resolve(targetPath).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function scopeKeyOf(event: AgentToolBeforeEvent): string {
  const terminal = typeof event.terminalId === "string" ? event.terminalId.trim() : "";
  if (terminal.length > 0) return terminal;
  const workspace = typeof event.workspaceId === "string" ? event.workspaceId.trim() : "";
  if (workspace.length > 0) return workspace;
  return "default";
}

function getFresh<T extends { at: number }>(cache: Map<string, T>, key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > PROBE_CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry;
}

function isLocalWorkspace(entry: WorkspaceEntry): boolean {
  return entry.hostId === null || entry.hostId === "local";
}

async function resolveCwd(
  orca: OrcaWorkerApi,
  event: AgentToolBeforeEvent,
  input: Record<string, unknown>,
): Promise<string | null> {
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
    const byId = new Map<string, WorkspaceEntry>();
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

function extractOutputText(output: unknown, depth = 0): string {
  if (depth > 4 || output == null) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((item) => extractOutputText(item, depth + 1))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (typeof output === "object") {
    const rec = output as Record<string, unknown>;
    const parts: string[] = [];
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

function parseFlagValues(text: string, longNames: readonly string[], shortNames: readonly string[]): string[] {
  const tokens = text.split(/\s+/).filter(Boolean);
  const values: string[] = [];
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

function fetchCoversSettingsData(commandText: string): boolean {
  const onlyValues = parseFlagValues(commandText, ["--only"], ["-o"]);
  if (onlyValues.length === 0) return true;
  return onlyValues.some((raw) => {
    const cleaned = raw.replace(/^["']+|["']+$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (cleaned === SETTINGS_DATA_KEY) return true;
    if (cleaned.includes("*")) {
      const regexBody = cleaned
        .split("**")
        .map((part) => part.split("*").map((piece) => piece.replace(/[.+^$|\\]/g, "\\$&")).join("[^/]*"))
        .join(".*");
      return new RegExp(`^${regexBody}$`).test(SETTINGS_DATA_KEY);
    }
    return false;
  });
}

function markSettingsReadIfMatched(
  scopeKey: string,
  targets: readonly string[],
  cwd: string | null,
): void {
  for (const rawTarget of targets) {
    if (!isSettingsDataPath(rawTarget, cwd)) continue;
    const cleaned = stripLineSelector(rawTarget);
    if (!path.isAbsolute(cleaned) && cwd === null) continue;
    const absTarget = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(cwd as string, cleaned);
    const key = `${scopeKey}::${normalizeFsKey(absTarget)}`;
    const existing = settingsFetchState.get(key);
    if (existing) {
      settingsFetchState.set(key, { ...existing, rereadRequired: false });
    }
  }
}

async function handleBashBefore(
  orca: OrcaWorkerApi,
  event: AgentToolBeforeEvent,
  input: Record<string, unknown>,
): Promise<HookDecision> {
  const command = typeof input.command === "string" ? input.command : "";
  if (!mentionsThemeCli(command)) return undefined;

  const line = classifyThemeLine(command);
  if (line.decision === "none") return undefined;
  if (line.decision === "block") return { deny: line.reason };

  const cwd = await resolveCwd(orca, event, input);
  const localCwdExists = cwd !== null && fs.existsSync(cwd);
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
      boundOrgId,
    );
    if (plan.decision === "block") {
      return { deny: plan.reason };
    }
    if (plan.decision === "verify-draft") {
      if (bindingRoot === null || boundThemeId === null || !/^\d+$/.test(boundThemeId)) {
        const verdict = draftVerdict(
          cmd,
          plan.themeId,
          null,
          "no bound workspace (.haravan-cli_local.json)",
        );
        if (verdict.decision === "block") return { deny: verdict.reason };
        continue;
      }
      const cached = getFresh(hrvInfoCache, `${scopeKey}::${normalizeFsKey(bindingRoot)}`);
      if (cmd.action === "push") {
        if (cached !== null) {
          const verdict = draftVerdict(cmd, plan.themeId, cached.info, "cached hrv theme info -j");
          if (verdict.decision === "block") return { deny: verdict.reason };
        }
        continue;
      }
      const verdict = draftVerdict(
        cmd,
        plan.themeId,
        cached?.info ?? null,
        "no cached hrv theme info -j in Orca session; run 'hrv theme info -j' first",
      );
      if (verdict.decision === "block") return { deny: verdict.reason };
      continue;
    }
    if (plan.decision === "verify-shopify-draft") {
      const override = SHOPIFY_PUSH_ENV_OVERRIDES.find(
        (name) => (process.env[name] ?? "").trim().length > 0,
      );
      if (override !== undefined) {
        return {
          deny: `${THEME_PUSH_CODES.PUSH_UNVERIFIED}: ${override} is set in the environment, and the Shopify CLI would apply it to '${cmd.text}' in place of a flag the push rules check. Stop and report STATUS: NEEDS_INPUT to the Leader with the exact command; only the user can approve it.`,
        };
      }
      const cached = getFresh(
        shopifyListCache,
        `${scopeKey}::${plan.store.toLowerCase()}::${plan.themeId}`,
      );
      const verdict = shopifyDraftVerdict(
        cmd,
        plan,
        cached?.themes ?? null,
        `no live shopify theme list verification in Orca hook; run 'shopify theme list --id ${plan.themeId} --store ${plan.store} --json' first`,
      );
      if (verdict.decision === "block") return { deny: verdict.reason };
      continue;
    }
    if (plan.decision === "verify-sapo-bound") {
      const cached =
        sapoRoot !== null ? getFresh(sapoInfoCache, `${scopeKey}::${normalizeFsKey(sapoRoot)}`) : null;
      const verdict = sapoBoundVerdict(
        cmd,
        plan.themeId,
        cached?.info ?? null,
        "no live sapo theme info verification in Orca hook; run 'sapo theme info --json' first",
      );
      if (verdict.decision === "block") return { deny: verdict.reason };
    }
  }

  return undefined;
}

async function handleFileToolBefore(
  orca: OrcaWorkerApi,
  event: AgentToolBeforeEvent,
  mappedTool: string,
  input: Record<string, unknown>,
): Promise<HookDecision> {
  const normalizedInput = normalizePathKeys(input);
  const rawTargets = extractAllTargets(input);
  const scopeKey = scopeKeyOf(event);

  if (READ_TOOLS[mappedTool] === true) {
    if (!rawTargets.some((target) => isSettingsDataPath(target, null))) return undefined;
    const cwd = await resolveCwd(orca, event, input);
    markSettingsReadIfMatched(scopeKey, rawTargets, cwd);
    return undefined;
  }

  if (WRITE_TOOLS[mappedTool] !== true) return undefined;

  const mode = readEditModeEnv(process.env) ?? "unset";
  const needsCwd =
    mode === "fast" ||
    rawTargets.length === 0 ||
    rawTargets.some((target) => isSettingsDataPath(target, null));
  const cwd = needsCwd ? await resolveCwd(orca, event, input) : null;

  let shape = EMPTY_SHAPE;
  if (mode === "fast") {
    if (cwd !== null) {
      shape = resolveWorkspaceShape(cwd, process.env);
    } else {
      const fileTargets = rawTargets.filter((target) => !DEVICE_PATH_RE.test(target));
      if (
        fileTargets.length > 0 &&
        fileTargets.every((target) => path.isAbsolute(stripLineSelector(target)))
      ) {
        const firstAbs = stripLineSelector(fileTargets[0] ?? "");
        shape = resolveWorkspaceShape(path.dirname(firstAbs), process.env);
      }
    }
  }

  const plan = planToolCall({
    mode,
    tool: mappedTool,
    input: normalizedInput,
    shape,
  });
  if (plan.decision === "block") {
    return { deny: plan.reason };
  }

  if (Array.isArray(input.edits)) {
    for (const item of input.edits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entryInput = normalizePathKeys(item as Record<string, unknown>);
      if (extractTargetPaths(entryInput).length === 0) continue;
      const entryPlan = planToolCall({
        mode,
        tool: mappedTool,
        input: entryInput,
        shape,
      });
      if (entryPlan.decision === "block") {
        return { deny: entryPlan.reason };
      }
    }
  }

  for (const rawTarget of rawTargets) {
    if (!isSettingsDataPath(rawTarget, cwd)) continue;
    const cleaned = stripLineSelector(rawTarget);
    if (!path.isAbsolute(cleaned) && cwd === null) {
      return {
        deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: workspace path is unavailable for '${rawTarget}', so bound theme and fetch state cannot be verified. Run 'hrv theme fetch <themeId> --only config/settings_data.json', re-read config/settings_data.json, then retry the write.`,
      };
    }
    const absTarget = path.isAbsolute(cleaned)
      ? path.resolve(cleaned)
      : path.resolve(cwd as string, cleaned);
    const rootDir = path.dirname(path.dirname(absTarget));
    if (!fs.existsSync(rootDir)) {
      return {
        deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: theme root '${rootDir}' is not accessible locally, so bound theme and fetch state for config/settings_data.json cannot be verified. Run 'hrv theme fetch <themeId> --only config/settings_data.json', re-read config/settings_data.json, then retry the write.`,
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
          deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: config/settings_data.json has not been fetched in this session for bound theme ${shop.themeId} (${bindingRoot}). Run 'hrv theme fetch ${shop.themeId} --only config/settings_data.json', re-read config/settings_data.json, then retry the write.`,
        };
      }
      if (fetchEntry.rereadRequired) {
        return {
          deny: `${REFUSAL_CODES.SETTINGS_DATA_CHANGED_ON_SHOP}: config/settings_data.json was fetched for org=${shop.orgId} theme=${shop.themeId} and has not been re-read. Re-read config/settings_data.json to incorporate the merchant's changes, then retry the write.`,
        };
      }
    } else if (sapoThemeId !== null) {
      if (!fetchEntry) {
        return {
          deny: `${REFUSAL_CODES.SETTINGS_DATA_FETCH_FAILED}: config/settings_data.json has not been fetched in this session for bound Sapo theme ${sapoThemeId} (${sapoRoot}). Run 'sapo theme fetch ${sapoThemeId}', re-read config/settings_data.json, then retry the write.`,
        };
      }
      if (fetchEntry.rereadRequired) {
        return {
          deny: `${REFUSAL_CODES.SETTINGS_DATA_CHANGED_ON_SHOP}: config/settings_data.json was fetched for Sapo theme=${sapoThemeId} and has not been re-read. Re-read config/settings_data.json to incorporate remote changes, then retry the write.`,
        };
      }
    }
  }

  return undefined;
}

async function handleToolAfter(
  orca: OrcaWorkerApi,
  event: AgentToolAfterEvent,
): Promise<void> {
  if (!isClaudeCodeAgent(event.agent)) return;
  const mappedTool = mapToolName(event.tool);
  const input = asRecord(event.input);
  const scopeKey = scopeKeyOf(event);

  if (READ_TOOLS[mappedTool] === true) {
    const rawTargets = extractAllTargets(input);
    if (!rawTargets.some((target) => isSettingsDataPath(target, null))) return;
    const cwd = await resolveCwd(orca, event, input);
    markSettingsReadIfMatched(scopeKey, rawTargets, cwd);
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
        const absSettings = path.join(root, "config", "settings_data.json");
        settingsFetchState.set(`${scopeKey}::${normalizeFsKey(absSettings)}`, {
          fetchedAt: Date.now(),
          rereadRequired: true,
        });
      }
      continue;
    }

    if (cmd.cli === "sapo" && (cmd.action === "fetch" || cmd.action === "pull") && cwd !== null && fetchCoversSettingsData(cmd.text)) {
      if (!/\b(?:error|failed)\b|thất bại|lỗi/i.test(outputText)) {
        const root = findSapoBindingRoot(cwd) ?? cwd;
        const absSettings = path.join(root, "config", "settings_data.json");
        settingsFetchState.set(`${scopeKey}::${normalizeFsKey(absSettings)}`, {
          fetchedAt: Date.now(),
          rereadRequired: true,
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
              at: Date.now(),
            });
          }
        }
      }
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  clearState();

  orca.hooks.on("agent.tool.before", async (event: AgentToolBeforeEvent) => {
    try {
      if (!isClaudeCodeAgent(event.agent)) return undefined;
      const mappedTool = mapToolName(event.tool);
      const input = asRecord(event.input);
      if (mappedTool === "bash") {
        return await handleBashBefore(orca, event, input);
      }
      if (READ_TOOLS[mappedTool] === true || WRITE_TOOLS[mappedTool] === true) {
        return await handleFileToolBefore(orca, event, mappedTool, input);
      }
      return undefined;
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

  orca.hooks.on("agent.tool.after", async (event: AgentToolAfterEvent) => {
    try {
      await handleToolAfter(orca, event);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      try {
        orca.log(`agent.tool.after error: ${detail}`);
      } catch {
        return undefined;
      }
    }
    return undefined;
  });
}

export function deactivate(): void {
  clearState();
}
