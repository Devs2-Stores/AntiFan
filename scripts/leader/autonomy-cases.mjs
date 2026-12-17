// A request is not a job. Only immutable intake data and owner observations live here.
import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HEX = /^[a-f0-9]{64}$/;
const EVENT_ID = /^[a-f0-9]{32,64}$/;
const CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_BYTES = 64 * 1024;
const DURATIONS = new Set(["brief", "approval", "rescue", "status", "review", "measurement"]);
const POINTS = new Set(["reopen", "attest", "attest-zero", "cost", "safety"]);
const INCIDENTS = new Set(["authority", "replay", "wrong-target", "data-leak", "cost-cap"]);
const EXCLUSIONS = new Set(["drill", "supervised", "dependent", "live", "out-of-scope"]);
const CASE_SCHEMA = "autonomy-case/1";
const EVENT_SCHEMA = "autonomy-event/1";
const exists = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
const time = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 8.64e15;
const mac = (key, value) => createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");

function requireValid(ok, field) {
  if (!ok) throw new Error(`Invalid or incomplete autonomy ${field}`);
}

function code(value, field) {
  requireValid(typeof value === "string" && CODE.test(value) && !["constructor", "prototype"].includes(value), field);
  return value;
}

function digest(value, field) {
  requireValid(typeof value === "string" && HEX.test(value), field);
  return value;
}

function directory(dir) {
  requireValid(exists(dir)?.isDirectory(), "directory (missing or linked)");
}

// Check each component before creating anything below it, including on Windows junctions.
function openRoot(root, create = false) {
  requireValid(typeof root === "string" && path.isAbsolute(root), "absolute root");
  const resolved = path.resolve(root);
  let dir = path.parse(resolved).root;
  requireValid(resolved !== dir, "data root");
  for (const part of resolved.slice(dir.length).split(path.sep)) {
    dir = path.join(dir, part);
    const stat = exists(dir);
    if (!stat) {
      if (!create) return false;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      directory(dir);
    } else requireValid(stat.isDirectory(), "root (linked or not a directory)");
  }
  return true;
}

function readBytes(file) {
  const stat = exists(file);
  requireValid(stat?.isFile() && stat.size <= MAX_BYTES, "record (missing, linked or oversized)");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    requireValid(opened.ino === stat.ino && opened.dev === stat.dev && opened.size === stat.size, "record identity");
    const bytes = Buffer.allocUnsafe(opened.size);
    requireValid(fs.readSync(fd, bytes) === opened.size, "record size");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

// No overwrite and no direct-write fallback: a failed publication is never a partial record.
function publish(file, bytes) {
  const tmp = `${file}.${randomBytes(12).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600, flush: true });
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    fs.unlinkSync(tmp);
  }
}

function secret(root, create = false) {
  const file = path.join(root, ".case-key");
  const marker = `${file}.sha256`;
  // The second existence check allows a concurrent first writer to finish between reads.
  if (!exists(file) && create && !exists(marker) && !fs.readdirSync(root).some((name) => HEX.test(name))) {
    publish(file, randomBytes(32));
  }
  requireValid(exists(file)?.size === 32, "case key");
  const key = readBytes(file);
  const fingerprint = createHash("sha256").update(key).digest();
  if (create && !exists(marker) && !fs.readdirSync(root).some((name) => HEX.test(name))) publish(marker, fingerprint);
  requireValid(exists(marker) && fingerprint.equals(readBytes(marker)), "case key fingerprint");
  return key;
}

function signed(key, body) {
  const bytes = JSON.stringify({ ...body, signature: mac(key, body) });
  requireValid(Buffer.byteLength(bytes) <= MAX_BYTES, "record size");
  return bytes;
}

function stored(file, key, schema, caseKey) {
  const json = readBytes(file).toString("utf8");
  let record;
  try {
    record = JSON.parse(json);
  } catch {
    // A parser diagnostic can include arbitrary text from a damaged file.
    throw new Error("Invalid autonomy record JSON");
  }
  const { signature, ...body } = record;
  requireValid(body.schema === schema && body.caseKey === caseKey && signature === mac(key, body), "record integrity");
  return body;
}

function identityPart(raw, field) {
  const value = typeof raw === "string" ? raw.trim().normalize("NFC") : "";
  requireValid(value.length > 0 && value.length <= 255 && !/[\s/\\@?#]/.test(value), field);
  return value;
}

function identity(source, host, shop, sourceId) {
  requireValid(source === "feedback" || source === "adhoc", "source");
  const id = Number.isSafeInteger(sourceId) && sourceId >= 0 ? String(sourceId) : identityPart(sourceId, "sourceId");
  if (source === "adhoc") {
    requireValid(!host && !shop, "adhoc identity");
    return [source, "", "", id];
  }
  return [source, identityPart(host, "host").toLowerCase(), identityPart(shop, "shop").toLowerCase(), id];
}

function profile(spec, key) {
  const { source, host, shop, sourceId, cohort, mode, receivedAt, dueAt, requiredChecks, exclusionCode } = spec;
  const subject = identity(source, host, shop, sourceId);
  const caseKey = mac(key, [...subject, code(spec.workUnit, "workUnit")]);
  requireValid(spec.caseKey === undefined || spec.caseKey === caseKey, "caseKey");
  requireValid(cohort === (source === "feedback" ? "feedback" : "internal"), "cohort");
  requireValid(mode === "observe" || mode === "pilot", "mode");
  const registeredAt = Date.now();
  requireValid(time(receivedAt) && receivedAt <= registeredAt && time(dueAt) && dueAt > receivedAt, "dates");
  requireValid(Array.isArray(requiredChecks) && requiredChecks.length > 0 && requiredChecks.length <= 64, "requiredChecks");
  const checks = requiredChecks.map(({ checkId, targetDigest }) => ({
    checkId: code(checkId, "checkId"), targetDigest: digest(targetDigest, "targetDigest"),
  }));
  requireValid(new Set(checks.map((check) => check.checkId)).size === checks.length, "duplicate checks");
  const body = {
    schema: CASE_SCHEMA, caseKey, sourceDigest: mac(key, subject), source, projectId: code(spec.projectId, "projectId"),
    mode, cohort, kind: code(spec.kind, "kind"), complexity: code(spec.complexity, "complexity"),
    receivedAt, dueAt, registeredAt, scopeDigest: digest(spec.scopeDigest, "scopeDigest"),
    revision: digest(spec.revision, "revision"), requiredChecks: checks,
  };
  if (spec.pairId !== undefined) body.pairId = code(spec.pairId, "pairId");
  if (spec.policyId !== undefined) body.policyId = code(spec.policyId, "policyId");
  if (exclusionCode !== undefined) {
    requireValid(EXCLUSIONS.has(exclusionCode) && !body.pairId, "exclusionCode");
    body.exclusionCode = exclusionCode;
  }
  requireValid(!body.pairId || body.policyId, "pair policy");
  requireValid(mode !== "pilot" || (body.policyId && (body.pairId || exclusionCode)), "pilot enrollment");
  return body;
}

function loadCase(root, caseKey, key) {
  const dir = path.join(root, digest(caseKey, "caseKey"));
  directory(dir);
  directory(path.join(dir, "events"));
  return stored(path.join(dir, "case.json"), key, CASE_SCHEMA, caseKey);
}

/** Publish the profile and its empty events directory in a single operation. */
export function intake(root, spec) {
  openRoot(root, true);
  const key = secret(root, true);
  const body = profile(spec, key);
  const { caseKey, mode } = body;
  const dir = path.join(root, caseKey);
  if (!exists(dir)) {
    const tmp = fs.mkdtempSync(path.join(root, ".case-pending-"));
    let published = false;
    try {
      fs.mkdirSync(path.join(tmp, "events"), { mode: 0o700 });
      fs.writeFileSync(path.join(tmp, "case.json"), signed(key, body), { flag: "wx", mode: 0o600, flush: true });
      try {
        fs.renameSync(tmp, dir);
        published = true;
        return { caseKey, created: true, mode };
      } catch (error) {
        // A complete, nonempty directory cannot be replaced by a competing rename.
        if (!exists(dir)) throw error;
      }
    } finally {
      if (!published) fs.rmSync(tmp, { recursive: true });
    }
  }
  const existing = loadCase(root, caseKey, key);
  body.registeredAt = existing.registeredAt;
  if (JSON.stringify(body) !== JSON.stringify(existing)) throw new Error("Autonomy case conflict");
  return { caseKey, created: false, mode };
}

export function readCase(root, caseKey) {
  requireValid(openRoot(root), "root");
  return loadCase(root, caseKey, secret(root));
}

export function matchesFeedbackSubject(root, caseKey, { host, shop, issueId }) {
  requireValid(openRoot(root), "root");
  const key = secret(root);
  const spec = loadCase(root, caseKey, key);
  return spec.source === "feedback" && spec.sourceDigest === mac(key, identity("feedback", host, shop, issueId));
}

function observation(spec, event, recordedAt) {
  const { eventId, kind, actor, reasonCode, startedAt, endedAt } = event;
  requireValid(event.caseKey === undefined || event.caseKey === spec.caseKey, "event caseKey");
  requireValid(typeof eventId === "string" && EVENT_ID.test(eventId), "eventId");
  requireValid(actor === "owner", "attesting actor");
  code(reasonCode, "reasonCode");
  requireValid(time(startedAt) && startedAt >= spec.receivedAt && time(endedAt) && time(recordedAt) && endedAt <= recordedAt, "event time");
  requireValid(DURATIONS.has(kind) ? endedAt > startedAt : POINTS.has(kind) && endedAt === startedAt, "event interval");
  const entry = { schema: EVENT_SCHEMA, caseKey: spec.caseKey, eventId, kind, actor, reasonCode, startedAt, endedAt, recordedAt };
  if (kind === "safety") requireValid(INCIDENTS.has(reasonCode), "incident");
  if (kind === "cost") {
    requireValid(Number.isSafeInteger(event.costMicros) && event.costMicros >= 0, "costMicros");
    entry.costMicros = event.costMicros;
  }
  return entry;
}

/** Caller authenticates the owner. Never use a worker-supplied actor as authorization. */
export function touch(root, caseKey, event) {
  requireValid(openRoot(root), "root");
  const key = secret(root);
  const spec = loadCase(root, caseKey, key);
  const entry = observation(spec, event, Date.now());
  const file = path.join(root, caseKey, "events", `${entry.eventId}.json`);
  if (publish(file, signed(key, entry))) return entry;
  const old = stored(file, key, EVENT_SCHEMA, caseKey);
  entry.recordedAt = old.recordedAt;
  if (JSON.stringify(entry) !== JSON.stringify(old)) throw new Error("Autonomy event conflict");
  return old;
}

/** A damaged ledger is not an empty ledger. Never omit a damaged case or event from the denominator. */
export function readLedger(root) {
  const result = { cases: [], events: [] };
  if (!openRoot(root)) return result;
  const names = fs.readdirSync(root).sort();
  requireValid(!names.some((n) => n.startsWith(".case-pending-") || (n.startsWith(".case-key.") && n.endsWith(".tmp"))), "publication");
  const ids = names.filter((n) => HEX.test(n));
  if (!ids.length) return result;
  const key = secret(root);
  for (const caseKey of ids) {
    result.cases.push(loadCase(root, caseKey, key));
    const dir = path.join(root, caseKey, "events");
    for (const name of fs.readdirSync(dir).sort()) {
      requireValid(name.endsWith(".json") && EVENT_ID.test(name.slice(0, -5)), "event file");
      const event = stored(path.join(dir, name), key, EVENT_SCHEMA, caseKey);
      requireValid(`${event.eventId}.json` === name, "event identity");
      result.events.push(event);
    }
  }
  return result;
}

function caseState(spec) {
  return {
    row: {
      ...spec, jobCount: 0, workerCount: 0, dependent: false, trackingError: false,
      ownerMinutes: null, coordinationMinutes: null, reasonMinutes: {}, attestedAt: null,
      rescues: 0, reopenedAt: null, reopenTimes: [], safety: [], costMicros: null,
    },
    workers: new Set(), jobs: new Set(), deps: new Set(), events: new Map(),
    lastEnd: 0, lastRecorded: 0, attestation: null, invalid: false,
    active: new Map(), coordinating: 0, clock: 0, total: 0, coordination: 0,
  };
}

function countJobs(states, jobs, asOf) {
  let untracked = 0;
  for (const job of jobs) {
    if (job.createdAt > asOf) continue;
    const binding = job.autonomy;
    const state = states.get(binding?.caseKey);
    if (!state) {
      untracked++;
      continue;
    }
    const { row } = state;
    if (binding.mode !== row.mode || binding.scopeDigest !== row.scopeDigest || binding.projectId !== row.projectId
        || !Number.isSafeInteger(binding.epoch) || binding.epoch < 1) {
      row.trackingError = true;
      untracked++;
      continue;
    }
    row.jobCount++;
    state.jobs.add(job.job);
    for (const dep of job.deps ?? []) state.deps.add(path.win32.basename(dep));
    for (const round of job.rounds ?? []) {
      if (round.dispatchedAt <= asOf && round.worker?.terminal) state.workers.add(round.worker.terminal);
    }
  }
  return untracked;
}

function addObservation(state, raw, asOf, edges) {
  if (raw.startedAt > asOf || raw.recordedAt > asOf) return;
  const { row } = state;
  let entry;
  try {
    entry = observation(row, raw, raw.recordedAt ?? raw.endedAt);
  } catch {
    state.invalid = true;
    return;
  }
  const { kind, eventId, startedAt, endedAt, recordedAt, reasonCode } = entry;
  const duplicate = state.events.get(eventId);
  if (duplicate) {
    if (JSON.stringify(duplicate) !== JSON.stringify(entry)) state.invalid = true;
    return;
  }
  state.events.set(eventId, entry);
  if (endedAt > asOf) state.invalid = true;
  if (DURATIONS.has(kind)) {
    if (kind === "rescue") row.rescues++;
    state.lastEnd = Math.max(state.lastEnd, endedAt);
    state.lastRecorded = Math.max(state.lastRecorded, recordedAt);
    edges.push({ at: startedAt, delta: 1, state, entry }, { at: Math.min(endedAt, asOf), delta: -1, state, entry });
  } else if (kind === "attest" || kind === "attest-zero") {
    const previous = state.attestation;
    if (!previous || endedAt > previous.endedAt || (endedAt === previous.endedAt && recordedAt > previous.recordedAt)) {
      state.attestation = entry;
    } else if (endedAt === previous.endedAt && recordedAt === previous.recordedAt && previous.kind !== kind) {
      state.invalid = true;
    }
  } else if (kind === "cost") {
    row.costMicros = (row.costMicros ?? 0) + entry.costMicros;
    requireValid(Number.isSafeInteger(row.costMicros), "cost total");
  } else if (kind === "safety") row.safety.push(reasonCode);
  else if (kind === "reopen") row.reopenTimes.push(startedAt);
}

// Each active request gets an equal share of the elapsed segment. A shared virtual clock
// avoids rescanning all active requests at every edge. Reasons divide a request's own share.
function allocateTime(edges) {
  edges.sort((a, b) => a.at - b.at);
  let activeCases = 0;
  let clock = 0;
  let last = 0;
  for (const { at, state, entry, delta } of edges) {
    if (activeCases) clock += (at - last) / activeCases;
    last = at;
    const { active, row } = state;
    if (active.size) {
      const share = clock - state.clock;
      state.total += share;
      if (state.coordinating) state.coordination += share;
      for (const reason of active.keys()) {
        const assigned = Object.hasOwn(row.reasonMinutes, reason) ? row.reasonMinutes[reason] : 0;
        row.reasonMinutes[reason] = assigned + share / active.size / 60_000;
      }
    } else activeCases++;
    state.clock = clock;
    const reason = entry.reasonCode;
    const depth = (active.get(reason) ?? 0) + delta;
    if (depth) active.set(reason, depth);
    else active.delete(reason);
    if (entry.kind !== "measurement") state.coordinating += delta;
    if (!active.size) activeCases--;
  }
}

export function summarizeCases(cases, jobs, events, asOf) {
  requireValid(time(asOf), "asOf");
  const states = new Map();
  for (const spec of cases) {
    if (spec.receivedAt > asOf || spec.registeredAt > asOf) continue;
    const key = digest(spec.caseKey, "caseKey");
    requireValid(!states.has(key), "duplicate case");
    states.set(key, caseState(spec));
  }
  const untracked = countJobs(states, jobs, asOf);
  const edges = [];
  for (const event of events) {
    const state = states.get(event.caseKey);
    if (state) addObservation(state, event, asOf, edges);
  }
  allocateTime(edges);
  const rows = [];
  let unknown = 0;
  for (const state of states.values()) {
    const { row, attestation } = state;
    row.workerCount = state.workers.size;
    row.dependent = [...state.deps].some((name) => !state.jobs.has(name));
    row.reopenTimes.sort((a, b) => a - b);
    row.reopenedAt = row.reopenTimes[0] ?? null;
    if (!state.invalid && attestation && attestation.endedAt >= state.lastEnd && attestation.recordedAt >= state.lastRecorded
        && (attestation.kind === "attest-zero") === (state.total === 0)) {
      row.attestedAt = attestation.endedAt;
      row.ownerMinutes = state.total / 60_000;
      row.coordinationMinutes = state.coordination / 60_000;
    } else {
      row.reasonMinutes = {};
      unknown++;
    }
    rows.push(row);
  }
  return { cases: rows.length, rows, unknown, untracked };
}
