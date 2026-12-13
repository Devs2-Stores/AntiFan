// agy-quota-cache.mjs - cross-process file cache for `agy usage` quota readings used by `leader-job.mjs assess`.
//
// Concurrency & freshness rules (lock-free, no daemon):
// - Writes go to a per-process temp file in the same directory and replace the target via renameSync
//   (with brief Windows EBUSY/EPERM/EACCES retries up to 210ms; reads retry up to 100ms), so concurrent readers never observe partial/torn JSON.
// - Pre-write / pre-delete freshness checks (`hasFresherValidOnDisk`) are best-effort (not an atomic CAS):
//   without cross-process locks, a millisecond read->rename/rm race can drop or slightly regress a cache file,
//   bounded by the short TTL (<=60s / <=15s), and never blocks probes or produces corrupt JSON.
// - Live decision vs cacheability are separated: a valid live reading (e.g. Gemini 0% with a bad/past reset)
//   is returned immediately for routing (e.g. move to OMP) while skipping cache write and invalidating stale disk state.
// - Cache reads/writes require usable numeric Gemini quota, strict ISO reset timestamps on every family/window,
//   `fetchedAt <= now` (future entries never block writes), TTL <=60s (<=15s when Gemini <10% incl. 0%), and `now < earliestReset`.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { LOW_QUOTA_PCT, readAgyQuota } from "./round-assess.mjs";
import { defaultAgyDataDir } from "./worker-resume.mjs";

export const QUOTA_CACHE_SCHEMA = "agy-quota-cache/1";
export const QUOTA_CACHE_TTL_MS = 60_000;
export const QUOTA_CACHE_LOW_TTL_MS = 15_000;

const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";
const CACHE_SUBDIR = "agy-quota-cache";
const FAMILIES = ["gemini", "claudeGpt"];
const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

const fwd = (p) => String(p).replace(/\\/g, "/");

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function normalizeScopePath(p) {
  const raw = String(p ?? "").trim();
  if (!raw) return "";
  const looksLikePath = /[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw);
  const resolved = looksLikePath ? path.resolve(raw) : raw;
  const forward = fwd(resolved);
  return process.platform === "win32" ? forward.toLowerCase() : forward;
}

/**
 * Runtime cache directory under the active data root (never inside the repo or a job folder).
 * Honors explicit `cacheDir`, `LEADER_AGY_QUOTA_CACHE_DIR`, sibling of `runsDir` / `LEADER_RUNS_DIR`,
 * or `<dataRoot>/runtime/agy-quota-cache`.
 */
export function defaultQuotaCacheDir({ cacheDir, runsDir, dataRoot, env = process.env } = {}) {
  if (cacheDir) return path.resolve(String(cacheDir));
  if (env?.LEADER_AGY_QUOTA_CACHE_DIR?.trim()) return path.resolve(env.LEADER_AGY_QUOTA_CACHE_DIR.trim());
  if (runsDir) return path.join(path.dirname(path.resolve(String(runsDir))), CACHE_SUBDIR);
  if (dataRoot) return path.join(path.resolve(String(dataRoot)), "runtime", CACHE_SUBDIR);
  if (env?.LEADER_RUNS_DIR?.trim()) return path.join(path.dirname(path.resolve(env.LEADER_RUNS_DIR.trim())), CACHE_SUBDIR);
  return path.join(path.resolve(env?.ANTIFAN_DATA_ROOT?.trim() || DEFAULT_DATA_ROOT), "runtime", CACHE_SUBDIR);
}

/** Isolation key scoped by AGY binary and profile/data-dir env vars (short SHA-256 hash only). */
export function quotaCacheKey({ bin = "agy", env = process.env } = {}) {
  const scope = {
    bin: normalizeScopePath(bin || "agy"),
    agyDataDir: normalizeScopePath(defaultAgyDataDir(env)),
    agySettingsPath: normalizeScopePath(env?.AGY_SETTINGS_PATH ?? ""),
    agyProfile: String(env?.AGY_PROFILE ?? "").trim(),
  };
  const keyHash = crypto.createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 16);
  return { keyHash, scope };
}

const isValidPct = (v) => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);
const isValidResetString = (v) => v === null || (typeof v === "string" && v.trim() !== "");

/** Sanitize a parsed quota object for live decisions (no extra/raw fields; accepts non-ISO reset strings). */
export function sanitizeQuota(quota) {
  if (!quota || typeof quota !== "object" || Array.isArray(quota)) return null;
  const out = {};
  for (const family of FAMILIES) {
    if (!Object.hasOwn(quota, family) || quota[family] === undefined) continue;
    const f = quota[family];
    if (!f || typeof f !== "object" || Array.isArray(f)) return null;
    const weekly = f.weekly ?? null;
    const fiveHour = f.fiveHour ?? null;
    const weeklyResetAt = f.weeklyResetAt ?? null;
    const fiveHourResetAt = f.fiveHourResetAt ?? null;
    if (!isValidPct(weekly) || !isValidPct(fiveHour)) return null;
    if (!isValidResetString(weeklyResetAt) || !isValidResetString(fiveHourResetAt)) return null;
    out[family] = { weekly, fiveHour, weeklyResetAt, fiveHourResetAt };
  }
  return Object.keys(out).length ? out : null;
}

/** True when Gemini has at least one usable numeric percentage window (0..100). */
export function hasUsableGeminiQuota(quota) {
  const g = quota?.gemini;
  return Boolean(g && (typeof g.weekly === "number" || typeof g.fiveHour === "number"));
}

/** Effective TTL: 15s when Gemini weekly or 5-hour remaining is below LOW_QUOTA_PCT (10%, incl. 0%), else 60s. */
export function quotaCacheTtlMs(quota) {
  const g = quota?.gemini;
  if (g && [g.weekly, g.fiveHour].some((p) => typeof p === "number" && p < LOW_QUOTA_PCT)) {
    return QUOTA_CACHE_LOW_TTL_MS;
  }
  return QUOTA_CACHE_TTL_MS;
}

const ISO_RESET_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parse a strict ISO-8601 reset timestamp (`YYYY-MM-DDTHH:mm:ss(.fff...)?(Z|±hh:mm)`) with exact calendar validation.
 * Rejects permissive `Date.parse` forms (comments/suffixes, bare years, date-only, missing TZ, rolled-over dates like Feb 30).
 */
function parseStrictIsoTimestamp(value) {
  if (typeof value !== "string") return null;
  const m = ISO_RESET_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  let offsetMs = 0;
  if (m[8] !== "Z") {
    const tzHour = Number(m[10]);
    const tzMin = Number(m[11]);
    if (tzHour > 23 || tzMin > 59) return null;
    const sign = m[9] === "+" ? 1 : -1;
    offsetMs = sign * (tzHour * 60 + tzMin) * 60_000;
  }
  const msPart = m[7] ? Number(m[7].slice(0, 3).padEnd(3, "0")) : 0;
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }
  check.setUTCHours(hour, minute, second, msPart);
  const utcMs = check.getTime() - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

/**
 * Inspect reset timestamps across ALL families and windows.
 * Returns `{ valid: true, earliestMs }` or `{ valid: false }` if any non-null reset is not a strict ISO timestamp.
 */
function inspectResetWindows(quota) {
  let earliestMs = null;
  for (const family of FAMILIES) {
    const f = quota?.[family];
    if (!f || typeof f !== "object") continue;
    for (const k of ["weeklyResetAt", "fiveHourResetAt"]) {
      const ts = f[k];
      if (ts === null || ts === undefined) continue;
      const ms = parseStrictIsoTimestamp(ts);
      if (ms === null) return { valid: false, earliestMs: null };
      if (earliestMs === null || ms < earliestMs) earliestMs = ms;
    }
  }
  return { valid: true, earliestMs };
}

/** Decide whether a sanitized quota is safe to store/serve from cache at `now`. */
function checkCacheableQuota(quota, now) {
  if (!hasUsableGeminiQuota(quota)) return { ok: false, reason: "no-usable-gemini" };
  const resets = inspectResetWindows(quota);
  if (!resets.valid) return { ok: false, reason: "invalid-reset" };
  if (resets.earliestMs !== null && now >= resets.earliestMs) return { ok: false, reason: "reset-passed" };
  return { ok: true, ttlMs: quotaCacheTtlMs(quota), earliestReset: resets.earliestMs };
}

function readTextRetry(filePath) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch (e) {
      if (attempt < 4 && RETRY_CODES.has(e?.code)) {
        sleepSync(10 + attempt * 10);
        continue;
      }
      throw e;
    }
  }
}

const cacheFilePath = (cacheDir, keyHash) => path.join(cacheDir, `${keyHash}.json`);

/** Read and validate a cached quota entry for `keyHash` at `now`. Never throws. */
export function readCachedAgyQuota({ cacheDir, keyHash, now = Date.now() }) {
  const filePath = cacheFilePath(cacheDir, keyHash);
  let raw;
  try {
    raw = readTextRetry(filePath);
  } catch (e) {
    if (e?.code === "ENOENT") return { hit: false, reason: "missing", path: fwd(filePath) };
    return { hit: false, reason: "read-error", path: fwd(filePath), error: e?.message ?? String(e) };
  }
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return { hit: false, reason: "corrupt", path: fwd(filePath) };
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry.schema !== QUOTA_CACHE_SCHEMA) {
    return { hit: false, reason: "invalid", path: fwd(filePath) };
  }
  if (entry.keyHash !== keyHash) {
    return { hit: false, reason: "key-mismatch", path: fwd(filePath) };
  }
  if (typeof entry.fetchedAt !== "number" || !Number.isFinite(entry.fetchedAt) || entry.fetchedAt <= 0) {
    return { hit: false, reason: "invalid", path: fwd(filePath) };
  }
  if (entry.fetchedAt > now) {
    return { hit: false, reason: "future", path: fwd(filePath) };
  }
  const quota = sanitizeQuota(entry.quota);
  if (!quota) {
    return { hit: false, reason: "invalid", path: fwd(filePath) };
  }
  const cacheable = checkCacheableQuota(quota, now);
  if (!cacheable.ok) {
    return { hit: false, reason: cacheable.reason === "reset-passed" ? "reset-passed" : "invalid", path: fwd(filePath) };
  }
  const ttlExpiresAt = entry.fetchedAt + cacheable.ttlMs;
  if (now >= ttlExpiresAt) {
    return { hit: false, reason: "expired", path: fwd(filePath) };
  }
  const expiresAt = cacheable.earliestReset !== null ? Math.min(ttlExpiresAt, cacheable.earliestReset) : ttlExpiresAt;
  return {
    hit: true,
    quota,
    fetchedAt: entry.fetchedAt,
    ageMs: now - entry.fetchedAt,
    ttlMs: cacheable.ttlMs,
    expiresAt,
    path: fwd(filePath),
  };
}

/** True when a valid, non-future, still-usable cache entry on disk is strictly newer than `minFetchedAt`. */
function hasFresherValidOnDisk({ cacheDir, keyHash, minFetchedAt, now }) {
  const existing = readCachedAgyQuota({ cacheDir, keyHash, now });
  return existing.hit && existing.fetchedAt > minFetchedAt;
}

/** Atomically persist a cacheable quota entry via tmp + renameSync (best-effort freshness check). Never throws. */
export function writeCachedAgyQuota({ cacheDir, keyHash, quota, fetchedAt = Date.now(), now = fetchedAt }) {
  const filePath = cacheFilePath(cacheDir, keyHash);
  const clean = sanitizeQuota(quota);
  if (!clean || typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt <= 0) {
    return { ok: false, written: false, path: fwd(filePath), error: "invalid quota payload" };
  }
  const cacheable = checkCacheableQuota(clean, now);
  if (!cacheable.ok) {
    return { ok: false, written: false, path: fwd(filePath), error: `quota not cacheable (${cacheable.reason})` };
  }
  // Best-effort check: keep a valid non-future entry from a concurrent process only when it is strictly newer.
  // A future-timestamped or invalid entry fails readCachedAgyQuota and is immediately overwritten.
  if (hasFresherValidOnDisk({ cacheDir, keyHash, minFetchedAt: fetchedAt, now })) {
    return { ok: true, written: false, path: fwd(filePath) };
  }

  let tmpPath = null;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    tmpPath = path.join(cacheDir, `.${keyHash}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
    const payload = `${JSON.stringify({ schema: QUOTA_CACHE_SCHEMA, keyHash, fetchedAt, quota: clean })}\n`;
    fs.writeFileSync(tmpPath, payload, "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        tmpPath = null;
        return { ok: true, written: true, path: fwd(filePath) };
      } catch (e) {
        if (attempt < 6 && RETRY_CODES.has(e?.code)) {
          sleepSync(10 + attempt * 10);
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    }
    return { ok: false, written: false, path: fwd(filePath), error: e?.message ?? String(e) };
  }
}

/**
 * Remove a stale, corrupt, or future cache entry unless a valid non-future entry strictly newer than
 * `maxFetchedAt` is currently on disk (best-effort; never throws).
 */
export function invalidateCachedAgyQuota({ cacheDir, keyHash, maxFetchedAt = Infinity, now = Date.now() }) {
  const filePath = cacheFilePath(cacheDir, keyHash);
  if (!fs.existsSync(filePath)) return { ok: true, removed: false, path: fwd(filePath) };
  if (Number.isFinite(maxFetchedAt) && hasFresherValidOnDisk({ cacheDir, keyHash, minFetchedAt: maxFetchedAt, now })) {
    return { ok: true, removed: false, keptNewer: true, path: fwd(filePath) };
  }
  try {
    fs.rmSync(filePath, { force: true });
    return { ok: true, removed: true, path: fwd(filePath) };
  } catch (e) {
    return { ok: false, removed: false, path: fwd(filePath), error: e?.message ?? String(e) };
  }
}

/**
 * Fetch AGY quota with cross-process runtime cache.
 * - `noQuota`: skips reading, writing and probing completely.
 * - `refresh`: bypasses cache read and forces a live probe; failed refresh never reuses stale cache.
 * - Live decision vs cacheability: uncacheable live results (bad reset, past reset, disabled-only) are still
 *   returned for the current decision, never cached, and clear any older cached entry on disk.
 */
export function getAgyQuota({
  bin = "agy",
  env = process.env,
  run,
  cacheDir,
  runsDir,
  dataRoot,
  noQuota = false,
  refresh = false,
  now = () => Date.now(),
  probe,
} = {}) {
  if (noQuota) {
    return {
      ok: true,
      skipped: true,
      quota: null,
      meta: { source: "skipped", cacheHit: false, ageMs: null, ttlMs: null, fetchedAt: null },
    };
  }
  const dir = defaultQuotaCacheDir({ cacheDir, runsDir, dataRoot, env });
  const { keyHash } = quotaCacheKey({ bin, env });
  let cacheMiss = null;

  if (!refresh) {
    const cached = readCachedAgyQuota({ cacheDir: dir, keyHash, now: now() });
    if (cached.hit) {
      return {
        ok: true,
        quota: cached.quota,
        meta: {
          source: "cache",
          cacheHit: true,
          ageMs: cached.ageMs,
          ttlMs: cached.ttlMs,
          fetchedAt: cached.fetchedAt,
          expiresAt: cached.expiresAt,
        },
      };
    }
    cacheMiss = cached.reason;
  }

  const startedAt = now();
  const probeFn = typeof probe === "function" ? probe : readAgyQuota;
  const res = probeFn({ ...(run ? { run } : {}), bin });
  const finishedAt = now();
  if (!res?.ok) {
    invalidateCachedAgyQuota({ cacheDir: dir, keyHash, maxFetchedAt: startedAt, now: finishedAt });
    return {
      ok: false,
      error: res?.error ?? "agy usage probe failed",
      quota: null,
      meta: {
        source: "probe-error",
        cacheHit: false,
        ageMs: null,
        ttlMs: null,
        fetchedAt: null,
        ...(cacheMiss ? { cacheMiss } : {}),
      },
    };
  }

  const liveQuota = sanitizeQuota(res.quota);
  if (!liveQuota) {
    invalidateCachedAgyQuota({ cacheDir: dir, keyHash, maxFetchedAt: startedAt, now: finishedAt });
    return {
      ok: false,
      error: "agy usage returned invalid quota values",
      quota: null,
      meta: {
        source: "probe-error",
        cacheHit: false,
        ageMs: null,
        ttlMs: null,
        fetchedAt: null,
        ...(cacheMiss ? { cacheMiss } : {}),
      },
    };
  }

  const source = refresh ? "refresh" : "probe";
  const cacheable = checkCacheableQuota(liveQuota, finishedAt);
  if (!cacheable.ok) {
    invalidateCachedAgyQuota({ cacheDir: dir, keyHash, maxFetchedAt: startedAt, now: finishedAt });
    return {
      ok: true,
      quota: liveQuota,
      meta: {
        source,
        cacheHit: false,
        cached: false,
        cacheSkipReason: cacheable.reason,
        ageMs: 0,
        ttlMs: null,
        fetchedAt: finishedAt,
        ...(cacheMiss ? { cacheMiss } : {}),
      },
    };
  }

  const expiresAt =
    cacheable.earliestReset !== null
      ? Math.min(finishedAt + cacheable.ttlMs, cacheable.earliestReset)
      : finishedAt + cacheable.ttlMs;
  const writeRes = writeCachedAgyQuota({ cacheDir: dir, keyHash, quota: liveQuota, fetchedAt: finishedAt, now: finishedAt });

  return {
    ok: true,
    quota: liveQuota,
    meta: {
      source,
      cacheHit: false,
      cached: writeRes.ok && writeRes.written,
      ageMs: 0,
      ttlMs: cacheable.ttlMs,
      fetchedAt: finishedAt,
      expiresAt,
      ...(cacheMiss ? { cacheMiss } : {}),
      ...(writeRes.ok ? {} : { cacheWriteError: writeRes.error }),
    },
  };
}
