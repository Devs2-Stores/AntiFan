#!/usr/bin/env node
// tsc-slot.mjs - run a build behind a machine-wide concurrency slot.
//
// Why: a fresh `wt/<slug>` worktree gets no incremental gain, so every `tsc -p ./` there costs
// ~1-1.3 GB private and several CPU-seconds; five at once were measured paging this box on
// 02/12/2026 (node 8.2 GB, 22,948 hard faults/s). Two concurrent builds keep the workers moving
// without the page storm.
//
// Usage:
//   node scripts/leader/tsc-slot.mjs --status                 # who holds a slot right now
//   node scripts/leader/tsc-slot.mjs --slots 2 -- <command...> # wait for a free slot, then run it
// Flags:
//   --slots N       concurrent slots (default 2)
//   --timeout S     give up waiting after S seconds (default 900; exit 3 without running)
//   --dir DIR       lock directory (default %TEMP%/antifan-tsc-slots)
//   --timeout-ms N  same as --timeout but in milliseconds
// Exit: the wrapped command's exit code; 3 when no slot became free; 2 on bad usage.
//
// A lock is a file holding {pid, startedAt, command}; a lock whose pid is gone, or that is older
// than 15 minutes, is stale and reclaimed. Slots are taken with O_EXCL, so two processes racing for
// the last slot cannot both win.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const STALE_MS = 15 * 60_000;
const POLL_MS = 2_000;

function fail(code, message) {
  process.stderr.write(`tsc-slot: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { slots: 2, timeoutMs: 900_000, dir: path.join(os.tmpdir(), "antifan-tsc-slots"), status: false, command: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      opts.command = argv.slice(i + 1);
      break;
    }
    if (arg === "--status") { opts.status = true; continue; }
    if (arg === "--slots") { opts.slots = Number(argv[++i]); continue; }
    if (arg === "--timeout") { opts.timeoutMs = Number(argv[++i]) * 1000; continue; }
    if (arg === "--timeout-ms") { opts.timeoutMs = Number(argv[++i]); continue; }
    if (arg === "--dir") { opts.dir = argv[++i]; continue; }
    fail(2, `unknown argument ${arg}`);
  }
  if (!Number.isInteger(opts.slots) || opts.slots < 1 || opts.slots > 16) fail(2, "--slots must be 1-16");
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 0) fail(2, "--timeout must be >= 0");
  if (opts.status) return opts;
  if (opts.command.length === 0) fail(2, "no command: pass it after --");
  return opts;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function readLock(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function reclaimIfStale(file) {
  const rec = readLock(file);
  if (rec === null) return true; // unreadable: either mid-write or garbage; the owner reclaims it
  const startedAt = Number(rec.startedAt) || 0;
  if (!pidAlive(Number(rec.pid)) || Date.now() - startedAt > STALE_MS) {
    try { fs.rmSync(file, { force: true }); } catch {}
    return true;
  }
  return false;
}

function tryAcquire(dir, slots) {
  for (let slot = 1; slot <= slots; slot += 1) {
    const file = path.join(dir, `slot-${slot}.lock`);
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      fs.closeSync(fd);
      return file;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        if (reclaimIfStale(file)) return tryAcquireOne(file);
        continue;
      }
      throw err;
    }
  }
  return null;
}

function tryAcquireOne(file) {
  try {
    const fd = fs.openSync(file, "wx");
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    fs.closeSync(fd);
    return file;
  } catch {
    return null;
  }
}

function status(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".lock")); } catch {}
  if (names.length === 0) { process.stdout.write("tsc-slot: no holders\n"); return; }
  for (const name of names) {
    const rec = readLock(path.join(dir, name));
    const alive = rec && pidAlive(Number(rec.pid));
    process.stdout.write(`tsc-slot: ${name} pid=${rec?.pid ?? "?"} ${alive ? "live" : "stale"}\n`);
  }
}

const opts = parseArgs(process.argv.slice(2));
fs.mkdirSync(opts.dir, { recursive: true });

if (opts.status) {
  status(opts.dir);
  process.exit(0);
}

const deadline = Date.now() + opts.timeoutMs;
let warnedAt = 0;
let lockFile = null;
while (true) {
  lockFile = tryAcquire(opts.dir, opts.slots);
  if (lockFile) break;
  if (Date.now() >= deadline) fail(3, `no free slot within ${Math.round(opts.timeoutMs / 1000)}s`);
  if (Date.now() - warnedAt > 15_000) {
    warnedAt = Date.now();
    process.stderr.write(`tsc-slot: waiting for one of ${opts.slots} slots (${opts.dir})\n`);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
}

const release = () => {
  try { if (lockFile) fs.rmSync(lockFile, { force: true }); } catch {}
  lockFile = null;
};
process.on("exit", release);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => { release(); process.exit(signal === "SIGINT" ? 130 : 143); });
}

const [cmd, ...args] = opts.command;
const result = spawnSync(cmd, args, { stdio: "inherit", shell: false, windowsHide: true });
release();
process.exit(result.status === null ? 1 : result.status);
