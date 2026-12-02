#!/usr/bin/env node
// agy-trust.mjs - concurrency-safe, atomic pre-trust helper for Agy CLI (`settings.json` -> `trustedWorkspaces`).
//
// Agy CLI checks `trustedWorkspaces` in `%USERPROFILE%/.gemini/antigravity-cli/settings.json`
// (`types.(*CliSetting).IsTrustedWorkspace`). Multiple workers launched in parallel used to race on
// unsynchronized PowerShell `WriteAllText` calls (losing entries or corrupting UTF-8 paths on PS 5.1).
// This module serializes updates with a lockfile, reads/writes UTF-8 atomically via temp-file rename,
// adds only the round's cwd (+ realpath) idempotently, and preserves every other setting and entry.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

const fwd = (p) => String(p).replace(/\\/g, "/");

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

export function normWinTrustPath(p) {
  const s = path.win32.resolve(String(p));
  return /^[A-Za-z]:\\$/.test(s) ? s : s.replace(/\\+$/, "");
}

export function trustPathKey(p) {
  return normWinTrustPath(p).toLowerCase();
}

export function defaultAgySettingsPath(env = process.env) {
  return env.AGY_SETTINGS_PATH?.trim()
    ? path.resolve(env.AGY_SETTINGS_PATH.trim())
    : path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function writeJsonAtomicRetry(filePath, data) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmp, payload, "utf8");
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (e) {
        if (attempt < 8 && RETRY_CODES.has(e?.code)) {
          sleepSync(25 + attempt * 15);
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

function readSettingsRetry(settingsPath) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.readFileSync(settingsPath, "utf8");
    } catch (e) {
      if (attempt < 6 && RETRY_CODES.has(e?.code)) {
        sleepSync(20 + attempt * 15);
        continue;
      }
      throw e;
    }
  }
}

function withFileLock(lockPath, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, `${process.pid} ${Date.now()}\n`, "utf8");
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for lock ${fwd(lockPath)}`);
      }
      sleepSync(25 + Math.floor(Math.random() * 25));
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {}
  }
}

/**
 * Ensure `cwd` (and its `realpathSync` target when different) is present in `trustedWorkspaces` of Agy's settings.json
 * so a freshly launched `agy` worker never blocks on "Do you trust the contents of this project?".
 * Supports `AGY_SETTINGS_PATH` for isolated tests; preserves all other fields, serializes concurrent writers via a
 * lockfile, and writes UTF-8 atomically.
 */
export function ensureAgyTrustedWorkspace(cwd, env = process.env, opts = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) return { ok: false, skipped: true };
  const settingsPath = defaultAgySettingsPath(env);

  const candidates = [];
  const pushUnique = (val) => {
    const norm = normWinTrustPath(val);
    const key = norm.toLowerCase();
    if (!candidates.some((c) => c.toLowerCase() === key)) candidates.push(norm);
  };
  pushUnique(cwd);
  try {
    const real = fs.realpathSync.native ? fs.realpathSync.native(cwd) : fs.realpathSync(cwd);
    pushUnique(real);
  } catch {
    // keep resolved cwd only when realpath fails
  }

  const lockPath = `${settingsPath}.lock`;
  try {
    return withFileLock(
      lockPath,
      () => {
        let data = {};
        try {
          const rawText = readSettingsRetry(settingsPath).replace(/^\uFEFF/, "");
          const parsed = JSON.parse(rawText);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { ok: false, error: `trustedWorkspaces: ${fwd(settingsPath)} is not a JSON object` };
          }
          data = parsed;
        } catch (e) {
          if (e?.code !== "ENOENT") {
            return { ok: false, error: `trustedWorkspaces: cannot read ${fwd(settingsPath)}: ${e.message}` };
          }
        }

        const existing = Array.isArray(data.trustedWorkspaces) ? data.trustedWorkspaces : [];
        const normKey = (v) => String(v).replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
        const seen = new Set(existing.map(normKey));
        const added = [];
        const next = [...existing];
        for (const c of candidates) {
          const k = normKey(c);
          if (!seen.has(k)) {
            seen.add(k);
            next.push(c);
            added.push(c);
          }
        }
        if (added.length > 0) {
          fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
          data.trustedWorkspaces = next;
          writeJsonAtomicRetry(settingsPath, data);
        }
        return { ok: true, path: fwd(settingsPath), added, trusted: candidates };
      },
      opts,
    );
  } catch (e) {
    return { ok: false, error: `trustedWorkspaces: ${e.message}` };
  }
}

function parseCliArgs(argv) {
  let cwd = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cwd") cwd = argv[++i];
    else if (!a.startsWith("-") && cwd === null) cwd = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  return { cwd: cwd || process.cwd() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { cwd } = parseCliArgs(process.argv.slice(2));
    const res = ensureAgyTrustedWorkspace(cwd);
    process.stdout.write(`${JSON.stringify(res)}\n`);
    process.exitCode = res.ok ? 0 : 1;
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: e.message })}\n`);
    process.exitCode = 2;
  }
}
