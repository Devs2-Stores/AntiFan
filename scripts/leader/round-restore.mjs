// round-restore.mjs - restore files from a round's pre-round snapshot manifest (<job>/snapshots/r<N>/manifest.json).
//
// Contract (orca-kaizen CONTEXT.md):
//   <job>/snapshots/r<N>/manifest.json = { round: N, takenAt, cwd, files: [{ path, existed, sha256|null, copy|null }] }
//   - existed=true  -> verify snapshot copy sha256 against manifest, then copy back to path
//   - existed=false -> delete the file the worker created
//   - before overwriting or deleting, save current target state into <job>/snapshots/r<N>/pre-restore-<ts>/
//     with its own manifest.json so the restore itself can be undone
//   - refuse (exit 4) while the round or job is still dispatched (worker still running)

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const EXIT_CODES = { OK: 0, CHECK_FAILED: 1, USAGE: 2, REFUSED: 4 };
const SHA256_RE = /^[0-9a-f]{64}$/i;
const RETRY_ERR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export class RestoreError extends Error {
  constructor(code, message, extra = null) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

const isPlainObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fwd = (p) => String(p).replace(/\\/g, "/");

/** Comparable absolute path (forward slashes, case-folded on Windows). */
function normPath(p) {
  const resolved = fwd(path.resolve(String(p)));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `target` resolves strictly inside `dir` (never equal to `dir` or outside it). */
function isInsideDir(target, dir) {
  const base = normPath(dir).replace(/\/+$/, "");
  const full = normPath(target);
  return full.startsWith(`${base}/`);
}

/** Binary-safe SHA-256 hex digest of a file on disk. */
export function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retryWinIo(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (e) {
      if (attempt >= 8 || !RETRY_ERR_CODES.has(e.code)) throw e;
      sleepMs(25 * (attempt + 1));
    }
  }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  try {
    retryWinIo(() => fs.renameSync(tmp, file));
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

function copyFileAtomic(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.lj-restore-tmp-${process.pid}-${Date.now()}`;
  try {
    fs.copyFileSync(src, tmp);
    retryWinIo(() => fs.renameSync(tmp, dest));
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

function unlinkWithRetry(file) {
  retryWinIo(() => fs.unlinkSync(file));
}

function formatTimestamp(now) {
  const digits = new Date(now).toISOString().replace(/\D/g, "");
  return `${digits.slice(0, 8)}-${digits.slice(8, 14)}-${digits.slice(14, 17)}`;
}

function allocatePreRestoreDir(snapDir, now) {
  const baseName = `pre-restore-${formatTimestamp(now)}`;
  let candidate = path.join(snapDir, baseName);
  let suffix = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(snapDir, `${baseName}-${suffix++}`);
  }
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}

export function snapshotDirFor(jobDir, roundNum) {
  return path.join(jobDir, "snapshots", `r${roundNum}`);
}

export function manifestPathFor(jobDir, roundNum) {
  return path.join(snapshotDirFor(jobDir, roundNum), "manifest.json");
}

/**
 * Refuse restoring while the target round or any other round of the job is still dispatched
 * (worker still running). Dead, settled, reported, needs_input, verified, approved, closed rounds are allowed.
 */
export function checkRoundRestorable(job, round) {
  if (!round.settledAt && !round.deadAt) {
    return {
      ok: false,
      reason: `round ${round.n} is still dispatched (worker ${round.worker?.terminal ?? "unknown"} is still running): wait for it to settle before restoring`,
    };
  }
  const active = (job.rounds ?? []).find((r) => !r.settledAt && !r.deadAt);
  if (active) {
    return {
      ok: false,
      reason: `round ${active.n} of job ${job.job} is still dispatched (worker ${active.worker?.terminal ?? "unknown"} is still running): wait for it to settle before restoring round ${round.n}`,
    };
  }
  if (job.state === "dispatched") {
    return {
      ok: false,
      reason: `job ${job.job} is still in state dispatched: wait for it to settle before restoring round ${round.n}`,
    };
  }
  return { ok: true };
}

/**
 * Read and validate `<job>/snapshots/r<N>/manifest.json` against the snapshot contract.
 * Missing/unreadable JSON throws EXIT.USAGE; schema mismatches throw EXIT.CHECK_FAILED.
 */
export function loadSnapshotManifest(manifestPath, expectedRound) {
  const absManifest = path.resolve(manifestPath);
  let raw;
  try {
    raw = fs.readFileSync(absManifest, "utf8");
  } catch (e) {
    throw new RestoreError(
      EXIT_CODES.USAGE,
      `snapshot manifest cannot be read (${fwd(absManifest)}): ${e.code === "ENOENT" ? "missing" : e.message}`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (e) {
    throw new RestoreError(EXIT_CODES.USAGE, `snapshot manifest is not valid JSON (${fwd(absManifest)}): ${e.message}`);
  }
  if (!isPlainObj(manifest) || !Array.isArray(manifest.files)) {
    throw new RestoreError(
      EXIT_CODES.CHECK_FAILED,
      `snapshot manifest ${fwd(absManifest)} must be {round, takenAt, cwd, files: [...]}`,
    );
  }
  if (expectedRound !== undefined && expectedRound !== null && manifest.round !== expectedRound) {
    throw new RestoreError(
      EXIT_CODES.CHECK_FAILED,
      `snapshot manifest round is ${JSON.stringify(manifest.round)}, expected ${expectedRound} (${fwd(absManifest)})`,
    );
  }
  if (manifest.cwd !== undefined && manifest.cwd !== null && typeof manifest.cwd !== "string") {
    throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest cwd must be a string or null`);
  }

  const seenPaths = new Set();
  const files = [];
  for (let i = 0; i < manifest.files.length; i++) {
    const entry = manifest.files[i];
    if (!isPlainObj(entry)) {
      throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest entry #${i} must be an object`);
    }
    if (typeof entry.path !== "string" || entry.path.trim() === "" || entry.path.includes("\0") || !path.isAbsolute(entry.path)) {
      throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest entry #${i} path must be a non-empty absolute path`);
    }
    if (typeof entry.existed !== "boolean") {
      throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest entry for ${fwd(entry.path)} must carry boolean existed`);
    }
    const norm = normPath(entry.path);
    if (seenPaths.has(norm)) {
      throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest contains duplicate entry for ${fwd(entry.path)}`);
    }
    seenPaths.add(norm);

    if (entry.existed === true) {
      if (typeof entry.copy !== "string" || entry.copy.trim() === "" || entry.copy.includes("\0")) {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest entry for ${fwd(entry.path)} (existed=true) requires a relative copy path`);
      }
      if (path.isAbsolute(entry.copy) || /^[A-Za-z]:/.test(entry.copy) || /^[\\/]/.test(entry.copy)) {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest entry for ${fwd(entry.path)} copy path must be relative: ${entry.copy}`);
      }
      if (typeof entry.sha256 !== "string" || !SHA256_RE.test(entry.sha256)) {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot manifest entry for ${fwd(entry.path)} (existed=true) requires a 64-hex sha256`);
      }
      files.push({
        path: fwd(path.resolve(entry.path)),
        existed: true,
        sha256: entry.sha256.toLowerCase(),
        copy: entry.copy,
      });
    } else {
      if ((entry.copy !== null && entry.copy !== undefined) || (entry.sha256 !== null && entry.sha256 !== undefined)) {
        throw new RestoreError(
          EXIT_CODES.CHECK_FAILED,
          `snapshot manifest entry for ${fwd(entry.path)} (existed=false) must have null sha256 and copy`,
        );
      }
      files.push({
        path: fwd(path.resolve(entry.path)),
        existed: false,
        sha256: null,
        copy: null,
      });
    }
  }

  return {
    round: manifest.round,
    takenAt: manifest.takenAt ?? null,
    cwd: typeof manifest.cwd === "string" && manifest.cwd.trim() ? fwd(path.resolve(manifest.cwd)) : null,
    files,
  };
}

/**
 * Inspect target files and snapshot copies without modifying anything on disk.
 * Validates sha256 integrity and path boundaries for EVERY selected file up front so
 * a broken copy never leaves partial modifications behind.
 */
export function planRestore({ manifestPath, expectedRound, filterFiles = [], fallbackCwd = null }) {
  const absManifest = path.resolve(manifestPath);
  const snapDir = path.dirname(absManifest);
  const manifest = loadSnapshotManifest(absManifest, expectedRound);
  const baseCwd = manifest.cwd ?? (fallbackCwd ? fwd(path.resolve(fallbackCwd)) : null);

  let selected = manifest.files;
  const resolvedFilterDisplay = [];
  if (filterFiles.length > 0) {
    const byNorm = new Map();
    for (const entry of manifest.files) byNorm.set(normPath(entry.path), entry);
    const wanted = new Set();
    for (const raw of filterFiles) {
      if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\0")) {
        throw new RestoreError(EXIT_CODES.USAGE, `--file requires a non-empty path, got ${JSON.stringify(raw)}`);
      }
      const trimmed = raw.trim();
      const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseCwd ?? process.cwd(), trimmed);
      const matched = byNorm.get(normPath(resolved));
      if (!matched) {
        throw new RestoreError(
          EXIT_CODES.USAGE,
          `file not found in snapshot manifest for round ${manifest.round}: ${fwd(trimmed)}`,
        );
      }
      if (!wanted.has(normPath(matched.path))) {
        wanted.add(normPath(matched.path));
        resolvedFilterDisplay.push(matched.path);
      }
    }
    selected = manifest.files.filter((entry) => wanted.has(normPath(entry.path)));
  }

  const snapReal = fs.realpathSync.native(snapDir);
  const items = [];
  const counts = { total: 0, restore: 0, delete: 0, unchanged: 0, alreadyAbsent: 0 };

  for (const entry of selected) {
    const targetAbs = path.resolve(entry.path);
    let st = null;
    try {
      st = fs.lstatSync(targetAbs);
    } catch (e) {
      if (e.code !== "ENOENT") {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `cannot stat target ${fwd(targetAbs)}: ${e.message}`);
      }
    }
    if (st) {
      if (st.isDirectory()) {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `target path is a directory, refusing to overwrite/delete: ${fwd(targetAbs)}`);
      }
      if (st.isSymbolicLink()) {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `target path is a symbolic link, refusing to overwrite/delete: ${fwd(targetAbs)}`);
      }
      if (!st.isFile()) {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `target path is not a regular file, refusing to overwrite/delete: ${fwd(targetAbs)}`);
      }
    }

    const existedBefore = Boolean(st);
    const previousSha256 = existedBefore ? sha256File(targetAbs) : null;

    if (entry.existed) {
      const copyAbs = path.resolve(snapDir, entry.copy);
      if (!isInsideDir(copyAbs, snapDir)) {
        throw new RestoreError(
          EXIT_CODES.CHECK_FAILED,
          `snapshot copy path escapes snapshot directory for ${fwd(targetAbs)}: ${entry.copy}`,
        );
      }
      let copyStat;
      try {
        copyStat = fs.statSync(copyAbs);
      } catch (e) {
        throw new RestoreError(
          EXIT_CODES.CHECK_FAILED,
          `snapshot copy is missing for ${fwd(targetAbs)}: ${fwd(copyAbs)} (${e.code ?? e.message})`,
        );
      }
      if (!copyStat.isFile()) {
        throw new RestoreError(EXIT_CODES.CHECK_FAILED, `snapshot copy is not a file for ${fwd(targetAbs)}: ${fwd(copyAbs)}`);
      }
      const copyReal = fs.realpathSync.native(copyAbs);
      if (!isInsideDir(copyReal, snapReal)) {
        throw new RestoreError(
          EXIT_CODES.CHECK_FAILED,
          `snapshot copy resolves outside snapshot directory for ${fwd(targetAbs)}: ${fwd(copyReal)}`,
        );
      }
      const actualCopySha = sha256File(copyAbs);
      if (actualCopySha.toLowerCase() !== entry.sha256) {
        throw new RestoreError(
          EXIT_CODES.CHECK_FAILED,
          `snapshot copy sha256 mismatch for ${fwd(targetAbs)}: manifest ${entry.sha256}, actual ${actualCopySha}`,
        );
      }

      const action = existedBefore && previousSha256.toLowerCase() === entry.sha256 ? "unchanged" : "restore";
      counts[action] += 1;
      counts.total += 1;
      items.push({
        path: entry.path,
        targetAbs,
        copyAbs,
        action,
        existedInSnapshot: true,
        existedBefore,
        sha256: entry.sha256,
        previousSha256,
      });
    } else {
      const action = existedBefore ? "delete" : "already-absent";
      if (action === "delete") counts.delete += 1;
      else counts.alreadyAbsent += 1;
      counts.total += 1;
      items.push({
        path: entry.path,
        targetAbs,
        copyAbs: null,
        action,
        existedInSnapshot: false,
        existedBefore,
        sha256: null,
        previousSha256,
      });
    }
  }

  return {
    manifestPath: fwd(absManifest),
    snapDir: fwd(snapDir),
    round: manifest.round,
    cwd: baseCwd,
    filter: resolvedFilterDisplay,
    items,
    counts,
  };
}

function preCopyRelFor(cwd, targetAbs, index, usedCopies) {
  if (cwd) {
    const rel = path.relative(cwd, targetAbs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel)) {
      const candidate = `files/${fwd(rel)}`;
      if (!usedCopies.has(candidate.toLowerCase())) {
        usedCopies.add(candidate.toLowerCase());
        return candidate;
      }
    }
  }
  const safeBase = path.basename(targetAbs).replace(/[^A-Za-z0-9._-]/g, "_") || "file";
  const fallback = `files/_ext/${index}-${safeBase}`;
  usedCopies.add(fallback.toLowerCase());
  return fallback;
}

function summarizeChange(item) {
  return {
    path: item.path,
    action: item.action,
    existedInSnapshot: item.existedInSnapshot,
    existedBefore: item.existedBefore,
    ...(item.sha256 ? { sha256: item.sha256 } : {}),
    ...(item.previousSha256 ? { previousSha256: item.previousSha256 } : {}),
  };
}

/**
 * Execute a planned restore: back up every mutating target into `pre-restore-<ts>/` first
 * (writing a valid snapshot manifest so the restore itself can be undone), then copy/delete targets.
 */
export function executeRestore({ plan, now = Date.now() }) {
  const mutating = plan.items.filter((it) => it.action === "restore" || it.action === "delete");
  let preRestoreDir = null;
  let preRestoreManifest = null;

  if (mutating.length > 0) {
    preRestoreDir = allocatePreRestoreDir(plan.snapDir, now);
    const preManifestFiles = [];
    const usedCopies = new Set();

    // Phase A: save current state of every target about to be overwritten or deleted.
    for (let i = 0; i < mutating.length; i++) {
      const it = mutating[i];
      if (it.existedBefore) {
        const copyRel = preCopyRelFor(plan.cwd, it.targetAbs, i, usedCopies);
        const copyDest = path.resolve(preRestoreDir, copyRel);
        if (!isInsideDir(copyDest, preRestoreDir)) {
          throw new RestoreError(EXIT_CODES.CHECK_FAILED, `pre-restore backup path escapes backup dir: ${copyRel}`);
        }
        fs.mkdirSync(path.dirname(copyDest), { recursive: true });
        fs.copyFileSync(it.targetAbs, copyDest);
        preManifestFiles.push({
          path: it.path,
          existed: true,
          sha256: it.previousSha256,
          copy: copyRel,
        });
      } else {
        preManifestFiles.push({
          path: it.path,
          existed: false,
          sha256: null,
          copy: null,
        });
      }
    }

    preRestoreManifest = path.join(preRestoreDir, "manifest.json");
    writeJsonAtomic(preRestoreManifest, {
      round: plan.round,
      kind: "pre-restore",
      takenAt: now,
      cwd: plan.cwd,
      sourceManifest: plan.manifestPath,
      files: preManifestFiles,
    });

    // Phase B: apply restore/delete only after the pre-restore backup is safely on disk.
    for (const it of mutating) {
      if (it.action === "restore") copyFileAtomic(it.copyAbs, it.targetAbs);
      else if (it.action === "delete") unlinkWithRetry(it.targetAbs);
    }
  }

  const restored = plan.items.filter((i) => i.action === "restore").map((i) => i.path);
  const deleted = plan.items.filter((i) => i.action === "delete").map((i) => i.path);
  const unchanged = plan.items.filter((i) => i.action === "unchanged" || i.action === "already-absent").map((i) => i.path);
  const changes = plan.items.map(summarizeChange);

  const event = {
    at: now,
    preRestoreDir: preRestoreDir ? fwd(preRestoreDir) : null,
    ...(plan.filter.length ? { filter: plan.filter } : {}),
    restored,
    deleted,
    unchanged,
  };

  return {
    preRestoreDir: preRestoreDir ? fwd(preRestoreDir) : null,
    preRestoreManifest: preRestoreManifest ? fwd(preRestoreManifest) : null,
    changes,
    counts: plan.counts,
    restored,
    deleted,
    unchanged,
    event,
  };
}

/**
 * Top-level entry for `leader-job.mjs restore`:
 * enforces dispatched-round policy, plans & verifies snapshot integrity, and runs or previews restore.
 */
export function runRestore({ jobDir, job, round, filterFiles = [], dryRun = false, now = Date.now() }) {
  const restorable = checkRoundRestorable(job, round);
  if (!restorable.ok) {
    throw new RestoreError(EXIT_CODES.REFUSED, restorable.reason);
  }
  const manifestPath = manifestPathFor(jobDir, round.n);
  const plan = planRestore({
    manifestPath,
    expectedRound: round.n,
    filterFiles,
    fallbackCwd: round.cwd ?? job.cwd ?? null,
  });

  if (dryRun) {
    const changes = plan.items.map(summarizeChange);
    return {
      dryRun: true,
      result: {
        dryRun: true,
        job: job.job,
        round: round.n,
        manifestPath: plan.manifestPath,
        preRestoreDir: null,
        preRestoreManifest: null,
        ...(plan.filter.length ? { filter: plan.filter } : {}),
        changes,
        counts: plan.counts,
      },
      event: null,
    };
  }

  const exec = executeRestore({ plan, now });
  return {
    dryRun: false,
    result: {
      dryRun: false,
      job: job.job,
      round: round.n,
      manifestPath: plan.manifestPath,
      preRestoreDir: exec.preRestoreDir,
      preRestoreManifest: exec.preRestoreManifest,
      ...(plan.filter.length ? { filter: plan.filter } : {}),
      changes: exec.changes,
      counts: exec.counts,
      restored: exec.restored,
      deleted: exec.deleted,
      unchanged: exec.unchanged,
    },
    event: exec.event,
  };
}
