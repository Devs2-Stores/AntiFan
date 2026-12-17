// Only local, fixed locations. The owner provisions sources.json and decision.json;
// the scanner never creates or changes a grant, an export or an automation.
import fs from "node:fs";
import path from "node:path";
import { sha256Buffer } from "../lib/atomic-record.mjs";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;
export const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const timestamp = (value) => Number.isSafeInteger(value) && value > 0 && value < 8.64e15 - 2 * WEEK;
export const fields = (row, keys) => row && typeof row === "object" && !Array.isArray(row) &&
  Object.keys(row).length === keys.length && keys.every((key) => Object.hasOwn(row, key));
export const hash = (value) => sha256Buffer(JSON.stringify(value));

export function check(ok, code = "invalid-input") {
  if (!ok) throw new Error(code);
}

// Monday at 08:00 Asia/Ho_Chi_Minh (UTC+7, no DST). ISO year belongs to Thursday.
export function weekAt(now) {
  check(timestamp(now));
  const local = new Date(now + 7 * HOUR);
  const monday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - (local.getUTCDay() + 6) % 7);
  const thursday = monday + 3 * DAY;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / WEEK) + 1;
  return { yearWeek: `${year}-W${String(week).padStart(2, "0")}`, slot: monday + HOUR };
}

export function privateDir(root) {
  check(typeof root === "string" && path.isAbsolute(root) && !/^[\\/]{2}/.test(root) && !root.includes("\0"), "invalid-root");
  if (process.platform === "win32") check(/^[a-z]:[\\/]/i.test(root) && !root.slice(2).includes(":"), "invalid-root");
  return path.join(root, "opportunities");
}

function directory(dir, create = false) {
  const base = path.parse(dir).root;
  let cursor = base;
  for (const part of dir.slice(base.length).split(path.sep)) {
    cursor = path.join(cursor, part);
    if (create && !fs.existsSync(cursor)) fs.mkdirSync(cursor, { mode: 0o700 });
    const stat = fs.lstatSync(cursor);
    check(stat.isDirectory() && !stat.isSymbolicLink(), "unsafe-directory");
  }
}

// Never follow a junction or alias, or reopen a path after hashing its contents.
export function readBytes(file, maxBytes = 8 * 1024 * 1024) {
  directory(path.dirname(file));
  const before = fs.lstatSync(file);
  check(before.isFile() && before.nlink === 1 && before.size <= maxBytes, "unsafe-file");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    check(opened.dev === before.dev && opened.ino === before.ino && opened.nlink === 1 && opened.size === before.size, "changed-file");
    const bytes = fs.readFileSync(fd);
    check(bytes.length === opened.size, "changed-file");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

const historyFile = (dir, scope) => path.join(dir, "history", `${scope}.json`);
const MAX_HISTORY = 16 * 1024 * 1024;

export function readHistory(dir, scope) {
  check(digest(scope));
  let row;
  try {
    row = JSON.parse(readBytes(historyFile(dir, scope), MAX_HISTORY));
  } catch (err) {
    if (err.code === "ENOENT") return { schema: "opportunity-history/1", scopeDigest: scope, weeks: [], decisions: [] };
    throw new Error("history-unreadable");
  }
  const { checksum, ...history } = row;
  check(history.schema === "opportunity-history/1" && history.scopeDigest === scope &&
    Array.isArray(history.weeks) && Array.isArray(history.decisions) && checksum === hash(history), "history-invalid");
  return history;
}

// One exclusive, write-through staging file is both the lock and the transaction.
// A power cut preserves the previous snapshot. A stranded lock requires owner
// reconciliation, never an unattended stale-lock steal or historical replay.
export function updateHistory(dir, scope, change) {
  check(digest(scope));
  const file = historyFile(dir, scope);
  const staging = `${file}.lock`;
  directory(path.dirname(file), true);
  const fd = fs.openSync(staging, "wx", 0o600);
  let saved = false;
  try {
    let result;
    try {
      const history = readHistory(dir, scope);
      result = change(history);
      const bytes = Buffer.from(JSON.stringify({ ...history, checksum: hash(history) }));
      check(bytes.length <= MAX_HISTORY, "history-full");
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staging, file);
    saved = true;
    return result;
  } finally {
    if (!saved) fs.unlinkSync(staging);
  }
}

export function weeklyAutomation() {
  return {
    id: "leader-opportunity-scan", name: "Weekly opportunity scan", enabled: false,
    schedule: "0 8 * * 1", timezone: "Asia/Ho_Chi_Minh", retryPolicy: { maxRetries: 0 },
    actionKind: "shell", command: "node scripts/leader/opportunity-scan.mjs scheduled",
    cwd: path.resolve(import.meta.dirname, "..", ".."), timeout: 60,
  };
}

// Windows paths compare case-insensitively; anything else must match exactly.
const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

export function automationStatus(root, now, includeHistory = false) {
  const stats = { scheduledSlots: 0, completedSlots: 0, queuedSlots: 0 };
  const gaps = [];
  const status = { enabled: false, stats, gaps };
  const recipe = weeklyAutomation();
  if (path.basename(root) !== "autonomy" || path.basename(path.dirname(root)) !== "leader") return status;
  const dir = path.resolve(root, "..", "..", "automations");
  try {
    const store = JSON.parse(readBytes(path.join(dir, "automations.json")));
    check(store.schemaVersion === 1 && Array.isArray(store.automations));
    const def = store.automations.find((item) => item.id === recipe.id);
    if (def?.enabled === true) {
      // An omitted actionKind or retryPolicy is the store's shell/no-retry default.
      check(def.command === recipe.command && (def.actionKind ?? "shell") === "shell" && def.schedule === recipe.schedule &&
        def.timezone === recipe.timezone && typeof def.cwd === "string" && samePath(path.resolve(def.cwd), recipe.cwd) &&
        (def.retryPolicy?.maxRetries ?? 0) === 0);
      if (def.notAfter && !(Date.parse(def.notAfter) > now)) gaps.push("schedule-expired");
      else status.enabled = true;
    }
  } catch (err) {
    if (err.code !== "ENOENT") gaps.push("schedule-unverified");
  }
  if (!includeHistory) return status;
  const slots = new Map();
  try {
    for (const line of readBytes(path.join(dir, "runs.jsonl")).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const run = JSON.parse(line);
      if (run.automationId !== recipe.id || run.trigger !== "scheduled") continue;
      const slot = Date.parse(run.scheduledFor);
      if (!timestamp(slot) || slot > now || weekAt(slot).slot !== slot) continue;
      if (run.status !== "queued" || !slots.has(slot)) slots.set(slot, run.status);
    }
    stats.scheduledSlots = slots.size;
    for (const outcome of slots.values()) {
      if (outcome === "ok") stats.completedSlots++;
      if (outcome === "queued") stats.queuedSlots++;
    }
    status.currentSlot = slots.get(weekAt(now).slot);
  } catch (err) {
    if (err.code !== "ENOENT") gaps.push("schedule-history-unreadable");
  }
  return status;
}
