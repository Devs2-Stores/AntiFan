// round-snapshot.mjs - pre-round file backup for Leader dispatches (works without git).
//
// When `leader-job.mjs dispatch` (work/followup) receives `--files`, matching files are copied into
// `<job>/snapshots/r<N>/files/` alongside `<job>/snapshots/r<N>/manifest.json` before the round is recorded:
//   { round, takenAt, cwd, files: [{ path, existed, sha256, copy }] }
// Missing literal paths are recorded with `existed: false, sha256: null, copy: null`. `node_modules` and `.git`
// are always skipped, and a size ceiling (default 200 MB) refuses oversized snapshots before copying.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_SNAPSHOT_MAX_MB = 200;
export const IGNORED_DIRS = new Set(["node_modules", ".git"]);

const CHUNK_BYTES = 1024 * 1024;
const fwd = (p) => String(p).replace(/\\/g, "/");
const isGlob = (p) => /[*?[\]]/.test(String(p));
const pathKey = (p) => (process.platform === "win32" ? fwd(p).toLowerCase() : fwd(p));

/** Return the directory path `<job>/snapshots/r<N>` for a job round. */
export function snapshotDirFor(jobDir, round) {
  return path.join(path.resolve(String(jobDir)), "snapshots", `r${round}`);
}

/**
 * Parse `--snapshot-max-mb` flag value into `{ ok, maxMb }` or `{ ok: false, message }`.
 * Undefined falls back to `DEFAULT_SNAPSHOT_MAX_MB`.
 */
export function parseSnapshotMaxMb(raw) {
  if (raw === undefined) return { ok: true, maxMb: DEFAULT_SNAPSHOT_MAX_MB };
  if (typeof raw === "boolean" || String(raw).trim() === "") {
    return { ok: false, message: "--snapshot-max-mb must be a positive number of MB (for example 200)" };
  }
  const maxMb = Number(raw);
  if (!Number.isFinite(maxMb) || maxMb <= 0) {
    return { ok: false, message: "--snapshot-max-mb must be a positive number of MB (for example 200)" };
  }
  return { ok: true, maxMb };
}

/** Expand a single non-nested `{a,b}` brace group inside a pattern, leaving malformed/nested braces untouched. */
function expandSingleBrace(pattern) {
  const firstOpen = pattern.indexOf("{");
  if (firstOpen < 0) return [pattern];
  const firstClose = pattern.indexOf("}", firstOpen + 1);
  if (firstClose < 0) return [pattern];
  const extraOpen = pattern.indexOf("{", firstOpen + 1);
  const extraClose = pattern.indexOf("}", firstClose + 1);
  if (extraOpen >= 0 || extraClose >= 0) return [pattern];
  const prefix = pattern.slice(0, firstOpen);
  const body = pattern.slice(firstOpen + 1, firstClose);
  const suffix = pattern.slice(firstClose + 1);
  return body.split(",").map((alt) => `${prefix}${alt.trim()}${suffix}`);
}

/**
 * Split `--files` string or array of strings on top-level commas (outside `{...}`),
 * trim whitespace, drop empty entries, and expand single-level `{a,b}` brace globs.
 */
export function splitFilePatterns(filesInput) {
  const inputs = Array.isArray(filesInput) ? filesInput : filesInput == null ? [] : [filesInput];
  const out = [];
  for (const item of inputs) {
    const src = String(item);
    let depth = 0;
    let start = 0;
    const rawParts = [];
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === "{") depth += 1;
      else if (c === "}" && depth > 0) depth -= 1;
      else if (c === "," && depth === 0) {
        rawParts.push(src.slice(start, i));
        start = i + 1;
      }
    }
    rawParts.push(src.slice(start));
    for (const part of rawParts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      for (const expanded of expandSingleBrace(trimmed)) {
        const clean = expanded.trim();
        if (clean) out.push(clean);
      }
    }
  }
  return out;
}

/** Compile a forward-slash glob pattern into a RegExp (`**`, `*`, `?`, `[...]`). */
function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const next = glob[i + 2];
        i += next === "/" ? 2 : 1;
        re += next === "/" ? "(?:.*/)?" : ".*";
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      const j = glob.indexOf("]", i + 1);
      if (j < 0) {
        re += "\\[";
        continue;
      }
      let cls = glob.slice(i + 1, j);
      if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
      re += `[${cls}]`;
      i = j;
    } else {
      re += c.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`, process.platform === "win32" ? "i" : "");
}

function hasIgnoredSegment(absPath, baseDir) {
  const absFwd = fwd(path.resolve(absPath));
  let toCheck = absFwd;
  if (baseDir) {
    const baseFwd = fwd(path.resolve(baseDir)).replace(/\/+$/, "");
    const absKey = pathKey(absFwd);
    const baseKey = pathKey(baseFwd);
    if (absKey === baseKey) return false;
    if (absKey.startsWith(`${baseKey}/`)) toCheck = absFwd.slice(baseFwd.length + 1);
  }
  return toCheck.split("/").some((seg) => seg && IGNORED_DIRS.has(seg.toLowerCase()));
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 8 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

/** Stream-copy `src` to `dest` while computing SHA-256 and enforcing `maxAdditionalBytes`. */
function copyAndHashFile(src, dest, maxAdditionalBytes) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let inFd = null;
  let outFd = null;
  const hash = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let totalRead = 0;
  try {
    inFd = fs.openSync(src, "r");
    outFd = fs.openSync(dest, "w");
    for (;;) {
      const bytesRead = fs.readSync(inFd, buf, 0, CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxAdditionalBytes) {
        const err = new Error("snapshot size limit exceeded while copying");
        err.code = "SNAPSHOT_LIMIT_EXCEEDED";
        throw err;
      }
      let offset = 0;
      while (offset < bytesRead) {
        offset += fs.writeSync(outFd, buf, offset, bytesRead - offset);
      }
      hash.update(buf.subarray(0, bytesRead));
    }
    return { sha256: hash.digest("hex"), bytes: totalRead };
  } finally {
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch {}
    }
    if (inFd !== null) {
      try {
        fs.closeSync(inFd);
      } catch {}
    }
  }
}

function buildCopyRel(absPath, baseDir, usedKeys) {
  const absFwd = fwd(absPath);
  let candidate;
  if (baseDir) {
    const baseKey = pathKey(baseDir).replace(/\/+$/, "");
    if (pathKey(absFwd).startsWith(`${baseKey}/`)) {
      const rel = fwd(path.relative(baseDir, absFwd));
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        candidate = `files/${rel}`;
      }
    }
  }
  if (!candidate) {
    const safeAbs = absFwd
      .replace(/^([A-Za-z]):\//, "$1/")
      .replace(/^\/+/, "")
      .replace(/:/g, "_");
    candidate = `files/__outside__/${safeAbs}`;
  }
  let chosen = candidate;
  if (usedKeys.has(pathKey(chosen))) {
    const tag = crypto.createHash("sha256").update(absFwd).digest("hex").slice(0, 6);
    const ext = path.posix.extname(chosen);
    const stem = ext ? chosen.slice(0, -ext.length) : chosen;
    chosen = `${stem}-${tag}${ext}`;
  }
  usedKeys.add(pathKey(chosen));
  return chosen;
}

/**
 * Snapshot matching files from `--files` into `<jobDir>/snapshots/r<round>/files/` + `manifest.json`.
 * Returns `{ ok: true, round, dir, manifestPath, manifest, files, copied, missing, bytes }`
 * or `{ ok: false, code: "USAGE"|"REFUSED", message, extra? }`.
 */
export function takeSnapshot({ jobDir, round, cwd = null, files, maxMb = DEFAULT_SNAPSHOT_MAX_MB, maxBytes, now = Date.now() }) {
  if (typeof jobDir !== "string" || !jobDir.trim()) {
    return { ok: false, code: "USAGE", message: "snapshot requires a valid jobDir" };
  }
  if (!Number.isInteger(round) || round < 1) {
    return { ok: false, code: "USAGE", message: `snapshot round must be a positive integer, got ${JSON.stringify(round)}` };
  }

  let limitBytes;
  let limitMbLabel;
  if (maxBytes !== undefined) {
    if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) {
      return { ok: false, code: "USAGE", message: "--snapshot maxBytes must be a positive finite number" };
    }
    limitBytes = maxBytes;
    limitMbLabel = Number((maxBytes / (1024 * 1024)).toFixed(4));
  } else {
    if (typeof maxMb !== "number" || !Number.isFinite(maxMb) || maxMb <= 0) {
      return { ok: false, code: "USAGE", message: "--snapshot-max-mb must be a positive number of MB (for example 200)" };
    }
    limitBytes = maxMb * 1024 * 1024;
    limitMbLabel = maxMb;
  }

  const patterns = splitFilePatterns(files);
  if (!patterns.length) {
    return { ok: false, code: "USAGE", message: "--files needs at least one file path or glob pattern" };
  }

  const resolvedJobDir = path.resolve(String(jobDir));
  const baseDir = cwd ? path.resolve(String(cwd)) : null;
  const snapshotsRootKey = pathKey(path.join(resolvedJobDir, "snapshots"));
  const collected = new Map();

  const recordEntry = (absPath, existed, size) => {
    const clean = fwd(absPath);
    const k = pathKey(clean);
    const prev = collected.get(k);
    if (!prev || (!prev.existed && existed)) {
      collected.set(k, { path: clean, existed, size });
    }
  };

  const walkDir = (dir, { maxDepth = Infinity, onFile }) => {
    if (pathKey(dir) === snapshotsRootKey) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name.toLowerCase())) continue;
      const full = path.join(dir, ent.name);
      if (pathKey(full) === snapshotsRootKey) continue;
      if (ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          if (st.isFile()) onFile(full, st.size);
        } catch {}
      } else if (ent.isDirectory()) {
        if (maxDepth > 0) walkDir(full, { maxDepth: maxDepth - 1, onFile });
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          onFile(full, st.size);
        } catch {}
      }
    }
  };

  for (const rawPat of patterns) {
    const normPat = rawPat.replace(/\\/g, "/");
    if (normPat.split("/").some((seg) => seg && IGNORED_DIRS.has(seg.toLowerCase()))) continue;
    if (!path.isAbsolute(rawPat) && !baseDir) {
      return {
        ok: false,
        code: "USAGE",
        message: `--files entry ${JSON.stringify(rawPat)} is relative and requires --cwd (or an earlier dispatch --cwd)`,
      };
    }

    const absPat = fwd(baseDir ? path.resolve(baseDir, rawPat) : path.resolve(rawPat));
    if (isGlob(absPat)) {
      const segs = absPat.split("/");
      const firstGlobIdx = segs.findIndex((seg) => isGlob(seg));
      const prefixSegs = firstGlobIdx < 0 ? segs : segs.slice(0, firstGlobIdx);
      let walkRoot;
      if (prefixSegs.length === 1 && /^[A-Za-z]:$/.test(prefixSegs[0])) walkRoot = `${prefixSegs[0]}/`;
      else if (prefixSegs.length === 1 && prefixSegs[0] === "") walkRoot = "/";
      else if (prefixSegs.length === 0) walkRoot = "/";
      else walkRoot = prefixSegs.join("/");

      if (hasIgnoredSegment(walkRoot, baseDir)) continue;
      const re = globToRegExp(absPat);
      const hasDoubleStar = absPat.includes("**");
      const remainSegs = segs.length - prefixSegs.length;
      const maxDepth = hasDoubleStar ? Infinity : Math.max(0, remainSegs - 1);
      walkDir(walkRoot, {
        maxDepth,
        onFile: (full, size) => {
          const f = fwd(full);
          if (!hasIgnoredSegment(f, baseDir) && re.test(f)) recordEntry(f, true, size);
        },
      });
    } else {
      if (hasIgnoredSegment(absPat, baseDir)) continue;
      let st;
      try {
        st = fs.statSync(absPat);
      } catch (e) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
          recordEntry(absPat, false, 0);
          continue;
        }
        return { ok: false, code: "USAGE", message: `cannot stat ${absPat}: ${e.message}` };
      }
      if (st.isFile()) {
        recordEntry(absPat, true, st.size);
      } else if (st.isDirectory()) {
        walkDir(absPat, {
          maxDepth: Infinity,
          onFile: (full, size) => {
            const f = fwd(full);
            if (!hasIgnoredSegment(f, baseDir)) recordEntry(f, true, size);
          },
        });
      }
    }
  }

  const sorted = [...collected.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const plannedBytes = sorted.reduce((sum, entry) => sum + (entry.existed ? entry.size : 0), 0);
  if (plannedBytes > limitBytes) {
    return {
      ok: false,
      code: "REFUSED",
      message: `pre-round snapshot exceeds size cap: ${(plannedBytes / (1024 * 1024)).toFixed(2)} MB > ${limitMbLabel} MB (${sorted.length} file(s)). Narrow --files, raise --snapshot-max-mb, or pass --no-snapshot --reason "<why>"`,
      extra: {
        totalBytes: plannedBytes,
        maxBytes: Math.floor(limitBytes),
        maxMb: limitMbLabel,
        files: sorted.length,
        next: 'narrow --files, pass --snapshot-max-mb <MB>, or skip with --no-snapshot --reason "<why>"',
      },
    };
  }

  const snapDir = snapshotDirFor(resolvedJobDir, round);
  const filesDir = path.join(snapDir, "files");
  const filesDirKey = `${pathKey(filesDir).replace(/\/+$/, "")}/`;
  fs.mkdirSync(filesDir, { recursive: true });

  const usedCopyKeys = new Set();
  const manifestFiles = [];
  let copied = 0;
  let missing = 0;
  let copiedBytes = 0;

  for (const entry of sorted) {
    if (!entry.existed) {
      missing += 1;
      manifestFiles.push({ path: entry.path, existed: false, sha256: null, copy: null });
      continue;
    }

    const copyRel = buildCopyRel(entry.path, baseDir, usedCopyKeys);
    const destAbs = path.resolve(snapDir, copyRel);
    if (!pathKey(destAbs).startsWith(filesDirKey)) {
      try {
        fs.rmSync(snapDir, { recursive: true, force: true });
      } catch {}
      return { ok: false, code: "USAGE", message: `snapshot target leaves files dir: ${copyRel}` };
    }

    let res;
    try {
      res = copyAndHashFile(entry.path, destAbs, limitBytes - copiedBytes);
    } catch (e) {
      if (e?.code === "ENOENT") {
        try {
          fs.rmSync(destAbs, { force: true });
        } catch {}
        missing += 1;
        manifestFiles.push({ path: entry.path, existed: false, sha256: null, copy: null });
        continue;
      }
      try {
        fs.rmSync(snapDir, { recursive: true, force: true });
      } catch {}
      if (e?.code === "SNAPSHOT_LIMIT_EXCEEDED") {
        return {
          ok: false,
          code: "REFUSED",
          message: `pre-round snapshot exceeds size cap while copying (${limitMbLabel} MB). Narrow --files, raise --snapshot-max-mb, or pass --no-snapshot --reason "<why>"`,
          extra: {
            maxBytes: Math.floor(limitBytes),
            maxMb: limitMbLabel,
            next: 'narrow --files, pass --snapshot-max-mb <MB>, or skip with --no-snapshot --reason "<why>"',
          },
        };
      }
      return { ok: false, code: "USAGE", message: `cannot copy ${entry.path} into snapshot: ${e.message}` };
    }

    copied += 1;
    copiedBytes += res.bytes;
    manifestFiles.push({ path: entry.path, existed: true, sha256: res.sha256, copy: copyRel });
  }

  const manifestPath = path.join(snapDir, "manifest.json");
  const manifest = {
    round,
    takenAt: now,
    cwd: baseDir ? fwd(baseDir) : null,
    files: manifestFiles,
  };
  writeJsonAtomic(manifestPath, manifest);

  return {
    ok: true,
    round,
    dir: fwd(snapDir),
    manifestPath: fwd(manifestPath),
    manifest,
    files: manifestFiles.length,
    copied,
    missing,
    bytes: copiedBytes,
  };
}
