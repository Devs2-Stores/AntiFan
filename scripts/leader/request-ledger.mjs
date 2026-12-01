// request-ledger.mjs - idempotent request tracking (--request-id) for mutating leader-job commands.
// Plain Node ESM, zero external dependencies, no side effects at load.

import crypto from "node:crypto";
import path from "node:path";

export const IDEMPOTENT_COMMANDS = new Set(["dispatch", "record", "approve", "close", "answer"]);

const REQUEST_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const IGNORED_FLAGS = new Set(["request-id", "job", "runs-dir", "sessions-dir"]);
const PATH_FLAGS = new Set(["prompt", "cwd", "evidence"]);
const REPEATABLE_FLAGS = new Set(["cap", "forbid", "note", "evidence"]);
const ORDER_INSENSITIVE_REPEATABLE = new Set(["cap", "forbid", "evidence"]);

const cmpLex = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function normPath(value) {
  const s = String(value);
  if (s.trim() === "") return "";
  const resolved = path.resolve(s).replace(/\\/g, "/");
  const trimmed = /^(?:[A-Za-z]:)?\/$/.test(resolved) ? resolved : resolved.replace(/\/+$/, "");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function lookupRequest(job, id) {
  if (FORBIDDEN_KEYS.has(id)) return null;
  const map = job?.requests;
  if (!map || typeof map !== "object" || Array.isArray(map) || !Object.hasOwn(map, id)) return null;
  const entry = map[id];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  return entry;
}

/** Validate a --request-id value (1-128 safe chars, no whitespace, no prototype-pollution keys). */
export function validateRequestId(raw) {
  if (typeof raw === "string" && raw.length > 0 && REQUEST_ID_RE.test(raw) && !FORBIDDEN_KEYS.has(raw)) {
    return { ok: true, id: raw };
  }
  return {
    ok: false,
    error: `--request-id must be 1-128 characters of letters, digits or . _ : @ / - (no whitespace), got ${JSON.stringify(raw)}`,
  };
}

/** Read and validate --request-id from parsed CLI flags (Map<string, any[]>). */
export function readRequestId(flags) {
  if (!flags || !flags.has("request-id")) return { present: false, id: null };
  const vals = flags.get("request-id") ?? [];
  if (vals.length > 1) return { present: true, error: "--request-id may only be given once" };
  const v = validateRequestId(vals[0]);
  if (!v.ok) return { present: true, error: v.error };
  return { present: true, id: v.id };
}

/** Compute canonical SHA-256 fingerprint over command and normalized flags for replay conflict detection. */
export function canonicalParamsHash(command, flags) {
  const norm = {};
  const keys = (flags instanceof Map ? [...flags.keys()] : Object.keys(flags ?? {}))
    .filter((k) => !IGNORED_FLAGS.has(k))
    .sort(cmpLex);

  for (const name of keys) {
    const raw = flags instanceof Map ? flags.get(name) : flags[name];
    const vals = Array.isArray(raw) ? raw : [raw];
    if (!vals.length) continue;

    if (vals.every((x) => typeof x === "boolean")) {
      if (vals.at(-1) === true) norm[name] = true;
      continue;
    }

    if (REPEATABLE_FLAGS.has(name)) {
      let arr = vals.map((x) => {
        if (typeof x === "boolean") return x;
        return PATH_FLAGS.has(name) ? normPath(x) : String(x);
      });
      if (ORDER_INSENSITIVE_REPEATABLE.has(name)) {
        arr = [...arr].sort((a, b) => cmpLex(String(a), String(b)));
      }
      norm[name] = arr;
      continue;
    }

    const last = vals.at(-1);
    if (typeof last === "boolean") norm[name] = last;
    else if (PATH_FLAGS.has(name)) norm[name] = normPath(last);
    else norm[name] = String(last);
  }

  return crypto.createHash("sha256").update(JSON.stringify({ command: String(command), flags: norm })).digest("hex");
}

/** Check whether an incoming command with flags should proceed, replay a stored receipt, or fail on conflict/usage. */
export function checkIdempotentRequest(job, command, flags) {
  const parsed = readRequestId(flags);
  if (!parsed.present) return { mode: "none" };
  if (parsed.error) return { mode: "error", code: 2, error: parsed.error };

  const paramsHash = canonicalParamsHash(command, flags);
  const existing = lookupRequest(job, parsed.id);
  if (!existing) return { mode: "record", id: parsed.id, command, paramsHash };

  if (existing.command !== command) {
    return {
      mode: "conflict",
      code: 2,
      id: parsed.id,
      existingCommand: existing.command ?? null,
      error: `--request-id ${JSON.stringify(parsed.id)} was already used for ${existing.command ?? "another command"} (not ${command}); use a new --request-id for a different command`,
    };
  }

  if (typeof existing.paramsHash === "string" && existing.paramsHash !== paramsHash) {
    return {
      mode: "conflict",
      code: 2,
      id: parsed.id,
      existingCommand: existing.command,
      error: `--request-id ${JSON.stringify(parsed.id)} was already used for ${command} with different parameters; retry with identical parameters or use a new --request-id`,
    };
  }

  const base = existing.receipt && typeof existing.receipt === "object" && !Array.isArray(existing.receipt) ? existing.receipt : {};
  return { mode: "replay", id: parsed.id, receipt: { ...base, replayed: true }, entry: existing };
}

/** Store a completed request receipt into job.requests[id] when reqCtx.mode === "record". */
export function recordRequest(job, reqCtx, receipt, at = Date.now()) {
  if (!reqCtx || reqCtx.mode !== "record") return receipt;
  if (!job.requests || typeof job.requests !== "object" || Array.isArray(job.requests)) {
    job.requests = {};
  }
  const storedReceipt = { ...receipt, requestId: reqCtx.id };
  delete storedReceipt.replayed;
  job.requests[reqCtx.id] = {
    command: reqCtx.command,
    at,
    paramsHash: reqCtx.paramsHash,
    receipt: storedReceipt,
  };
  return storedReceipt;
}

/** Inspect whether a request id has already been applied to a job. */
export function showRequest(job, requestId) {
  const v = validateRequestId(requestId);
  if (!v.ok) return { ok: false, error: v.error };
  const entry = lookupRequest(job, v.id);
  if (!entry) {
    return { ok: true, requestId: v.id, applied: false, command: null, at: null, receipt: null };
  }
  return {
    ok: true,
    requestId: v.id,
    applied: true,
    command: entry.command ?? null,
    at: typeof entry.at === "number" ? entry.at : null,
    receipt: entry.receipt ?? null,
  };
}
