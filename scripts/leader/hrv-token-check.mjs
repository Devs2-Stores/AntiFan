#!/usr/bin/env node
// hrv-token-check.mjs - check freshness of every saved Haravan CLI org token without ever printing tokens or personal names.
//
// Lists saved orgs from the Haravan CLI token store (metadata allowlist only) and runs `hrv refresh-all` (never `--force`)
// unless `--no-refresh` is set, classifying each org as `ok`, `expiring`, or `invalid_grant` so bots can notify the owner
// to re-login BEFORE the 30-day refresh_token expires.
//
//   node hrv-token-check.mjs [--org <id[,id2]> ...] [--warn-days <1-29, default 25>] [--access-warn-min <0-1440, default 30>]
//                            [--auth-file <path>] [--no-refresh] [--table] [--help]
//
// Exit: 0 all checked orgs ok (or store empty) | 1 at least one org invalid_grant | 2 usage / store unreadable / refresh binary failed
//       | 3 no invalid_grant, at least one org expiring.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { parseWhoiam } from "./hrv-whoiam-find.mjs";

const MAX_GRANT_DAYS = 30;
const DEFAULT_WARN_DAYS = 25;
const DEFAULT_ACCESS_WARN_MIN = 30;
const MS_PER_DAY = 86_400_000;
const SAFE_BIN = /^[A-Za-z0-9._:\\/ -]+$/;
const SAFE_ARG = /^[A-Za-z0-9._:-]+$/;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const USAGE =
  "usage: node hrv-token-check.mjs [--org <id[,id2]> ...] [--warn-days <1-29, default 25>] [--access-warn-min <0-1440, default 30>] [--auth-file <path>] [--no-refresh] [--table] [--help]";

export function stripAnsi(s) {
  return String(s ?? "").replace(ANSI_RE, "");
}

/** Mask tokens, OTPs, cookies, JWTs and opaque strings while keeping local file paths and URL origins readable. */
export function sanitizeText(value, maxLen = 300) {
  const raw = stripAnsi(value)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/ANTIFAN_SECRET_[A-Z0-9_]*(?:\s*[:=]\s*\S+)?/g, "ANTIFAN_SECRET_[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED_JWT]")
    .replace(
      /\b(otp|access_token|refresh_token|id_token|token|secret|password|cookie|set-cookie|authorization|read[_-]?key|webhook[_-]?key)\s*[:=]\s*["']?([^\s"',;}{\r\n]+)["']?/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~/-]*)?|(?:[A-Za-z]:[\\/]|[.\\/]{1,2})[A-Za-z0-9_.\-\\/]+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)|([A-Za-z0-9_+/=-]{32,})/g,
      (full, safePathOrUrl) => (safePathOrUrl ? full : "[REDACTED]"),
    )
    .replace(/\s+/g, " ")
    .trim();
  return raw.length > maxLen ? `${raw.slice(0, maxLen)}...` : raw;
}

function envWithoutElectronRunAsNode(baseEnv = process.env) {
  const clean = { ...baseEnv };
  delete clean.ELECTRON_RUN_AS_NODE;
  return clean;
}

/** Resolve `hrv` to its JS entry on Windows when installed under %APPDATA%\npm, respecting PATH overrides first so offline stubs win. */
export function resolveHrvEntry(bin = "hrv", env = process.env, exists = fs.existsSync) {
  if (/\.(?:mjs|cjs|js)$/i.test(bin)) return { mode: "node", target: bin };
  if (process.platform === "win32" && /^hrv(?:\.(?:cmd|bat|exe))?$/i.test(bin)) {
    const npmDir = env.APPDATA ? path.win32.join(env.APPDATA, "npm") : "";
    const npmEntry = npmDir
      ? path.win32.join(npmDir, "node_modules", "@local", "haravan-theme-ops-cli", "dist", "index.js")
      : "";
    const pathVar = String(env.PATH ?? env.Path ?? "");
    if (pathVar.trim()) {
      const normDir = (d) => path.win32.normalize(d).replace(/[\\/]+$/, "").toLowerCase();
      const normNpmDir = npmDir ? normDir(npmDir) : "";
      const exts = /\.(?:cmd|bat|exe)$/i.test(bin) ? [""] : [".cmd", ".exe", ".bat"];
      for (const rawDir of pathVar.split(";")) {
        const dir = rawDir.trim().replace(/^"+|"+$/g, "");
        if (!dir) continue;
        for (const ext of exts) {
          const candidate = path.win32.join(dir, `${bin}${ext}`);
          if (!exists(candidate)) continue;
          if (normNpmDir && normDir(dir) === normNpmDir && npmEntry && exists(npmEntry)) {
            return { mode: "node", target: npmEntry };
          }
          return { mode: "shell", target: candidate };
        }
      }
    }
    if (npmEntry && exists(npmEntry)) return { mode: "node", target: npmEntry };
  }
  return { mode: "shell", target: bin };
}

/** Run an `hrv` subcommand synchronously (never accepts unvalidated args when routed via cmd.exe). */
export function runHrvSync(args, { cwd, env = process.env, timeoutMs = 25_000 } = {}) {
  const bin = env.HRV_BIN || "hrv";
  const resolved = resolveHrvEntry(bin, env);
  if (resolved.mode === "node") {
    const childEnv = { ...env, NO_COLOR: "1" };
    delete childEnv.FORCE_COLOR;
    const r = spawnSync(process.execPath, [resolved.target, ...args], {
      cwd,
      env: childEnv,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      shell: false,
    });
    return {
      code: r.status ?? (r.error ? 127 : 1),
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      error: r.error ? String(r.error.code ?? r.error.message) : undefined,
    };
  }
  const childEnv = { ...envWithoutElectronRunAsNode(env), NO_COLOR: "1" };
  delete childEnv.FORCE_COLOR;
  const viaShell = process.platform === "win32";
  if (viaShell && (!SAFE_BIN.test(resolved.target) || !args.every((a) => SAFE_ARG.test(String(a))))) {
    return { code: 2, stdout: "", stderr: "", error: "unsafe hrv executable path or argument" };
  }
  const r = viaShell
    ? spawnSync(`"${resolved.target}" ${args.join(" ")}`, {
        cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: true,
      })
    : spawnSync(resolved.target, args, {
        cwd,
        env: childEnv,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: false,
      });
  return {
    code: r.status ?? (r.error ? 127 : 1),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    error: r.error ? String(r.error.code ?? r.error.message) : undefined,
  };
}

export function parseArgs(argv) {
  const flags = {
    orgs: [],
    warnDays: DEFAULT_WARN_DAYS,
    accessWarnMin: DEFAULT_ACCESS_WARN_MIN,
    authFile: null,
    noRefresh: false,
    table: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--no-refresh") flags.noRefresh = true;
    else if (a === "--table") flags.table = true;
    else if (a === "--org") {
      const raw = argv[++i];
      if (raw === undefined || !raw.trim()) return { error: "--org needs one or more numeric org ids" };
      for (const part of raw.split(",")) {
        const id = part.trim();
        if (!/^\d{1,20}$/.test(id)) return { error: `--org contains invalid org id '${id}'` };
        if (!flags.orgs.includes(id)) flags.orgs.push(id);
      }
    } else if (a === "--warn-days") {
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v) || Number(v) < 1 || Number(v) >= MAX_GRANT_DAYS) {
        return { error: `--warn-days must be an integer from 1 to ${MAX_GRANT_DAYS - 1}` };
      }
      flags.warnDays = Number(v);
    } else if (a === "--access-warn-min") {
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v) || Number(v) < 0 || Number(v) > 1440) {
        return { error: "--access-warn-min must be an integer from 0 to 1440" };
      }
      flags.accessWarnMin = Number(v);
    } else if (a === "--auth-file") {
      const v = argv[++i];
      if (v === undefined || !v.trim()) return { error: "--auth-file needs a path" };
      flags.authFile = v;
    } else {
      return { error: `unknown argument ${a.startsWith("-") ? a : "(positional)"}` };
    }
  }
  return { flags };
}

export function resolveAuthFilePath(explicit = null, env = process.env) {
  if (explicit) return path.resolve(explicit);
  if (env.HRV_TOKEN_STORE && env.HRV_TOKEN_STORE.trim()) return path.resolve(env.HRV_TOKEN_STORE.trim());
  if (env["haravan-cli_config_auth"] && env["haravan-cli_config_auth"].trim()) {
    return path.resolve(env["haravan-cli_config_auth"].trim());
  }
  return path.join(env.USERPROFILE || env.HOME || os.homedir(), ".haravan-cli.json");
}

function posFinite(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Project the Haravan CLI token store onto a strict metadata-only allowlist.
 * Secret fields (access_token, refresh_token, id_token, cookie, user name) are only checked for presence
 * and never copied or returned.
 */
export function readTokenStoreMetadata(authFile) {
  if (!fs.existsSync(authFile)) {
    return { exists: false, authFile, entries: new Map() };
  }
  let rawText;
  try {
    rawText = fs.readFileSync(authFile, "utf8");
  } catch (e) {
    return { exists: true, authFile, error: sanitizeText(`cannot read token store: ${e.code ?? e.message}`), entries: new Map() };
  }
  if (!rawText.trim()) {
    return { exists: true, authFile, entries: new Map() };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { exists: true, authFile, error: "token store contains invalid JSON", entries: new Map() };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { exists: true, authFile, error: "token store must be a JSON object keyed by orgId", entries: new Map() };
  }

  const entries = new Map();
  for (const [key, value] of Object.entries(parsed)) {
    if (!/^\d{1,20}$/.test(key) || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const iatSec = posFinite(value.iat);
    const issuedAt = posFinite(value.refresh_token_issued_at) ?? (iatSec ? iatSec * 1000 : null);
    entries.set(key, {
      orgId: key,
      orgName: typeof value.orgname === "string" && value.orgname.trim() ? sanitizeText(value.orgname, 120) : null,
      fromStore: true,
      hasAccessToken: typeof value.access_token === "string" && value.access_token.length > 0,
      hasRefreshToken: typeof value.refresh_token === "string" && value.refresh_token.length > 0,
      accessTokenExpiresAt: posFinite(value.access_token_expires_at),
      refreshTokenIssuedAt: issuedAt,
      refreshTokenUpdatedAt: posFinite(value.refresh_token_updated_at),
      revokedAt: posFinite(value.revoked_at),
      revokedReason: typeof value.revoked_reason === "string" && value.revoked_reason.trim() ? sanitizeText(value.revoked_reason, 180) : null,
      lastError: typeof value.last_error === "string" && value.last_error.trim() ? sanitizeText(value.last_error, 180) : null,
      lastErrorAt: posFinite(value.last_error_at),
    });
  }
  return { exists: true, authFile, entries };
}

/** Parse per-org status lines printed by `hrv refresh-all` (always sanitized, never carries secrets). */
export function parseRefreshAllOutput(raw) {
  const byOrg = new Map();
  let globalOffline = false;
  let emptyStore = false;
  const clean = stripAnsi(raw);

  const setOrg = (orgId, patch) => {
    const prev = byOrg.get(orgId) ?? { orgId };
    byOrg.set(orgId, { ...prev, ...patch });
  };

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/Không kết nối được Haravan OpenID/i.test(line)) globalOffline = true;
    if (/Chưa đăng nhập shop nào/i.test(line)) emptyStore = true;

    let m = /^-\s*(XOAY|CÒN HẠN|BỎ QUA|REVOKED|LỖI MẠNG|THIẾU RT|OFFLINE|LỖI)\s+(\d{1,20})\s+\(([^)]*)\)(?::\s*(.*))?$/i.exec(line);
    if (m) {
      const tag = m[1].toUpperCase();
      const orgId = m[2];
      const orgName = m[3].trim() || null;
      const detail = (m[4] || "").trim();
      let kind = "unknown";
      if (tag === "XOAY") kind = "refreshed";
      else if (tag === "CÒN HẠN") kind = "fresh";
      else if (tag === "BỎ QUA") kind = /từ chối|revoked/i.test(detail) ? "revoked" : "locked";
      else if (tag === "REVOKED") kind = "revoked";
      else if (tag === "LỖI MẠNG") kind = "network";
      else if (tag === "THIẾU RT") kind = "no_refresh_token";
      else if (tag === "OFFLINE") kind = "offline";
      setOrg(orgId, {
        ...(orgName && orgName !== "?" ? { orgName: sanitizeText(orgName, 120) } : {}),
        kind,
        ...(detail ? { message: sanitizeText(detail, 180) } : {}),
      });
      continue;
    }

    m = /^-\s*Org\s+(\d{1,20}):\s*(.+)$/i.exec(line);
    if (m) {
      const orgId = m[1];
      const msg = m[2].trim();
      const prev = byOrg.get(orgId);
      let kind = prev?.kind ?? null;
      if (/không có token/i.test(msg)) kind = "no_refresh_token";
      else if (/bị từ chối|invalid_grant/i.test(msg)) kind = "revoked";
      setOrg(orgId, {
        ...(kind ? { kind } : {}),
        note: sanitizeText(msg, 180),
      });
    }
  }
  return { byOrg, globalOffline, emptyStore };
}

/** Classify a single org into `ok | expiring | invalid_grant` using store metadata + optional refresh outcome. */
export function classifyOrgToken(
  meta,
  refreshOutcome = null,
  { now = Date.now(), warnDays = DEFAULT_WARN_DAYS, accessWarnMin = DEFAULT_ACCESS_WARN_MIN, refreshed = true, globalOffline = false } = {},
) {
  const orgId = meta.orgId;
  const orgName = meta.orgName ?? refreshOutcome?.orgName ?? null;
  const grantAgeDays = meta.refreshTokenIssuedAt ? Math.max(0, Number(((now - meta.refreshTokenIssuedAt) / MS_PER_DAY).toFixed(1))) : null;
  const grantDaysLeft = grantAgeDays !== null ? Math.max(0, Number((MAX_GRANT_DAYS - grantAgeDays).toFixed(1))) : null;
  const accessExpiresInMin = meta.accessTokenExpiresAt !== null ? Math.round((meta.accessTokenExpiresAt - now) / 60_000) : null;
  const refreshKind = refreshOutcome?.kind ?? null;

  let status = "ok";
  let action = "none";
  let reason = "token fresh";

  if (meta.missingFromStore) {
    status = "invalid_grant";
    action = "login_required";
    reason = "org not found in token store";
  } else if (meta.revokedAt && meta.revokedAt > 0) {
    status = "invalid_grant";
    action = "login_required";
    reason = meta.revokedReason ? `revoked (${meta.revokedReason})` : "refresh_token revoked";
  } else if (refreshKind === "revoked" || refreshKind === "no_refresh_token") {
    status = "invalid_grant";
    action = "login_required";
    reason = refreshOutcome?.message || (refreshKind === "no_refresh_token" ? "missing refresh_token" : "refresh_token rejected (invalid_grant)");
  } else if (meta.fromStore && !meta.hasRefreshToken) {
    status = "invalid_grant";
    action = "login_required";
    reason = "missing refresh_token in store";
  } else if (
    grantAgeDays !== null &&
    grantAgeDays >= MAX_GRANT_DAYS &&
    refreshKind !== "refreshed" &&
    refreshKind !== "fresh" &&
    (accessExpiresInMin === null || accessExpiresInMin <= 0)
  ) {
    status = "invalid_grant";
    action = "login_required";
    reason = `grant age ${grantAgeDays}d exceeded ${MAX_GRANT_DAYS}d limit`;
  } else if (grantAgeDays !== null && grantAgeDays >= warnDays) {
    status = "expiring";
    action = "login_soon";
    reason = `grant age ${grantAgeDays}d / ${MAX_GRANT_DAYS}d (${grantDaysLeft}d left)`;
  } else if (refreshKind === "network" || refreshKind === "offline" || refreshKind === "locked" || refreshKind === "unknown") {
    status = "expiring";
    action = "login_soon";
    reason = refreshOutcome?.message || `refresh ${refreshKind}`;
  } else if (globalOffline && refreshKind !== "refreshed" && refreshKind !== "fresh") {
    status = "expiring";
    action = "login_soon";
    reason = "OpenID endpoint unreachable during refresh";
  } else if (!refreshed && meta.fromStore && (accessExpiresInMin === null || accessExpiresInMin <= accessWarnMin)) {
    status = "expiring";
    action = "login_soon";
    reason = accessExpiresInMin === null ? "access_token expiry unknown (run refresh)" : `access_token expires in ${accessExpiresInMin}m`;
  } else if (!meta.fromStore && !refreshOutcome) {
    status = "expiring";
    action = "login_soon";
    reason = "token metadata unavailable";
  } else if (refreshKind === "refreshed") {
    reason = "access_token rotated";
  } else if (refreshKind === "fresh") {
    reason = accessExpiresInMin !== null ? `access_token valid (${accessExpiresInMin}m left)` : "access_token fresh";
  } else if (accessExpiresInMin !== null) {
    reason = `access_token valid (${accessExpiresInMin}m left)`;
  }

  return {
    orgId,
    orgName,
    status,
    action,
    grantAgeDays,
    grantDaysLeft,
    accessExpiresInMin,
    refreshResult: refreshKind,
    reason: sanitizeText(reason, 200),
  };
}

export function formatTable(report) {
  const cols = [
    ["ORG_ID", 14],
    ["STATUS", 15],
    ["GRANT_DAYS", 12],
    ["DAYS_LEFT", 11],
    ["ORG_NAME", 26],
    ["REASON", 42],
  ];
  const pad = (val, width) => {
    const s = String(val ?? "-");
    return s.length > width ? `${s.slice(0, Math.max(1, width - 3))}...` : s.padEnd(width);
  };
  const header = cols.map(([label, w]) => pad(label, w)).join("  ");
  const sep = cols.map(([, w]) => "-".repeat(w)).join("  ");
  const rows = report.orgs.map((o) =>
    [
      pad(o.orgId, 14),
      pad(o.status, 15),
      pad(o.grantAgeDays === null ? "-" : `${o.grantAgeDays}d`, 12),
      pad(o.grantDaysLeft === null ? "-" : `${o.grantDaysLeft}d`, 11),
      pad(o.orgName ?? "-", 26),
      pad(o.reason, 42),
    ].join("  "),
  );
  const summary = `Summary: total=${report.summary.total} ok=${report.summary.ok} expiring=${report.summary.expiring} invalid_grant=${report.summary.invalid_grant}`;
  return [header, sep, ...rows, "", summary].join("\n") + "\n";
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stdout.write(`${JSON.stringify({ error: sanitizeText(parsed.error), usage: USAGE })}\n`);
    return 2;
  }
  const { flags } = parsed;
  if (flags.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const authFile = resolveAuthFilePath(flags.authFile, env);
  let storeMeta = readTokenStoreMetadata(authFile);
  if (storeMeta.error) {
    process.stdout.write(`${JSON.stringify({ error: storeMeta.error, authFile })}\n`);
    return 2;
  }

  let refreshParsed = { byOrg: new Map(), globalOffline: false, emptyStore: false };
  const hrvEnv = { ...env, "haravan-cli_config_auth": authFile };

  if (!flags.noRefresh) {
    const r = runHrvSync(["refresh-all"], { env: hrvEnv, timeoutMs: 90_000 });
    const combined = `${r.stdout}\n${r.stderr}`;
    refreshParsed = parseRefreshAllOutput(combined);
    if (r.error || (r.code !== 0 && refreshParsed.byOrg.size === 0 && !refreshParsed.globalOffline && !refreshParsed.emptyStore)) {
      const firstLine = stripAnsi(combined).split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      process.stdout.write(`${JSON.stringify({ error: sanitizeText(r.error || firstLine || `hrv refresh-all failed (${r.code})`) })}\n`);
      return 2;
    }
    const postStore = readTokenStoreMetadata(authFile);
    if (postStore.error) {
      process.stdout.write(`${JSON.stringify({ error: postStore.error, authFile })}\n`);
      return 2;
    }
    storeMeta = postStore;
  }

  // Fallback when token store file is absent (e.g. OS keychain or stubbed CLI without JSON store).
  const whoiamByOrg = new Map();
  if (!storeMeta.exists && refreshParsed.byOrg.size === 0) {
    const w = runHrvSync(["whoiam"], { env: hrvEnv, timeoutMs: 30_000 });
    if (!w.error && w.code === 0) {
      for (const org of parseWhoiam(w.stdout)) {
        whoiamByOrg.set(org.orgId, org.name || null);
      }
    }
  }

  const knownIds = new Set([...storeMeta.entries.keys(), ...refreshParsed.byOrg.keys(), ...whoiamByOrg.keys()]);
  const targetIds = flags.orgs.length > 0 ? flags.orgs : [...knownIds].sort();

  const now = Date.now();
  const orgs = targetIds.map((orgId) => {
    const fromStore = storeMeta.entries.get(orgId);
    const refreshOutcome = refreshParsed.byOrg.get(orgId) ?? null;
    const meta =
      fromStore ??
      (refreshOutcome || whoiamByOrg.has(orgId)
        ? {
            orgId,
            orgName: refreshOutcome?.orgName ?? whoiamByOrg.get(orgId) ?? null,
            fromStore: false,
            hasAccessToken: false,
            hasRefreshToken: false,
            accessTokenExpiresAt: null,
            refreshTokenIssuedAt: null,
            refreshTokenUpdatedAt: null,
            revokedAt: null,
            revokedReason: null,
            lastError: null,
            lastErrorAt: null,
          }
        : {
            orgId,
            orgName: null,
            fromStore: false,
            missingFromStore: true,
            hasAccessToken: false,
            hasRefreshToken: false,
            accessTokenExpiresAt: null,
            refreshTokenIssuedAt: null,
            refreshTokenUpdatedAt: null,
            revokedAt: null,
            revokedReason: null,
            lastError: null,
            lastErrorAt: null,
          });
    return classifyOrgToken(meta, refreshOutcome, {
      now,
      warnDays: flags.warnDays,
      accessWarnMin: flags.accessWarnMin,
      refreshed: !flags.noRefresh,
      globalOffline: refreshParsed.globalOffline,
    });
  });

  const summary = {
    total: orgs.length,
    ok: orgs.filter((o) => o.status === "ok").length,
    expiring: orgs.filter((o) => o.status === "expiring").length,
    invalid_grant: orgs.filter((o) => o.status === "invalid_grant").length,
  };
  const report = {
    checkedAt: now,
    refreshed: !flags.noRefresh,
    warnDays: flags.warnDays,
    maxDays: MAX_GRANT_DAYS,
    summary,
    orgs,
  };

  if (flags.table) {
    process.stdout.write(formatTable(report));
  } else {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }

  if (summary.invalid_grant > 0) return 1;
  if (summary.expiring > 0) return 3;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
