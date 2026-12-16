// The coordinator authenticates live actors and supplies complete Main/job observations.
// No network, worker, registry or shell access here. A dead writer's lock is never stolen.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ACTIVE = "active";
const MAX_BYTES = 1024 * 1024;
// Main samples each Leader pane once a minute while observing; 90 s leaves one late tick before evidence is stale.
const FRESH_MS = 90_000;
const held = new Map();
const hash = (text) => createHash("sha256").update(text).digest("hex");
export const isDigest = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export const isId = (s) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(s);
export const isTime = (t) => Number.isSafeInteger(t) && t >= 0;
export const isReadAction = (a) => a === "inspect" || a === "compare" || a === "verify";
export const validActor = (a) => isId(a?.terminal) && isId(a.ompSessionId) && isId(a.projectId);
export const sameActor = (a, b) => validActor(a) && a.terminal === b?.terminal &&
  a.ompSessionId === b.ompSessionId && a.projectId === b.projectId;
export const actorRef = ({ terminal, ompSessionId, projectId }) => ({ terminal, ompSessionId, projectId });
const refs = (v) => Array.isArray(v) && v.every(isId);
const unresolved = (s) => s.status !== "confirmed";
const sameEffect = (a, b) => a.action === b.action && a.targetDigest === b.targetDigest && a.inputDigest === b.inputDigest;
const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

// Windows reports a scanner/reader handle or a delete-pending name as EPERM/EBUSY/EACCES.
function retryIo(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (attempt >= 8 || !RETRY_CODES.has(err?.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

function requireState(ok, code) {
  if (!ok) throw new Error(`AUTONOMY_${code}`);
}

// File names are fixed or hex. Never follow a case junction, symlink or hard-linked state file.
function directory(root, child, create = false) {
  requireState(path.isAbsolute(root), "ABSOLUTE_ROOT_REQUIRED");
  const base = path.resolve(root);
  const dir = path.join(base, child);
  for (const p of [base, dir]) {
    if (create) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(p);
    requireState(info.isDirectory() && !info.isSymbolicLink(), "UNSAFE_DIRECTORY");
  }
  return dir;
}

function caseDir(root, key, create) {
  requireState(isDigest(key), "INVALID_CASE_KEY");
  return directory(root, key, create);
}

function shiftPath(root, id, create = false) {
  requireState(isId(id), "INVALID_SHIFT_ID");
  return path.join(directory(root, "shifts", create), `${hash(id)}.json`);
}

function readFile(file) {
  // A writer may replace the name between the two checks: read the newer record, never a mixed one.
  for (let attempt = 0; ; attempt++) {
    const info = fs.lstatSync(file);
    requireState(info.isFile() && info.nlink === 1 && info.size <= MAX_BYTES, "UNSAFE_STATE_FILE");
    const fd = retryIo(() => fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)));
    try {
      const actual = fs.fstatSync(fd);
      if (info.ino === actual.ino && info.dev === actual.dev && actual.size <= MAX_BYTES) return fs.readFileSync(fd, "utf8");
      requireState(attempt < 2, "STATE_CHANGED");
    } finally {
      fs.closeSync(fd);
    }
  }
}

// Checksum detects torn/damaged records; it is not authorization. Coordinator verifies approval separately.
function load(file, schema) {
  const record = JSON.parse(readFile(file));
  requireState(record?.schema === schema && record.data && record.digest === hash(JSON.stringify(record.data)), "CORRUPT_STATE");
  return record.data;
}

function exclusiveWrite(file, data) {
  const fd = retryIo(() => fs.openSync(file, "wx", 0o600));
  let written = false;
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    written = true;
  } finally {
    fs.closeSync(fd);
    if (!written) fs.rmSync(file, { force: true });
  }
}

function persist(file, schema, data, create = false) {
  const json = JSON.stringify({ schema, data, digest: hash(JSON.stringify(data)) });
  requireState(Buffer.byteLength(json) <= MAX_BYTES, "STATE_TOO_LARGE");
  const temp = `${file}.${randomUUID()}.tmp`;
  exclusiveWrite(temp, json);
  try {
    retryIo(() => (create ? fs.linkSync(temp, file) : fs.renameSync(temp, file)));
  } finally {
    if (fs.lstatSync(temp, { throwIfNoEntry: false })) retryIo(() => fs.unlinkSync(temp));
  }
  if (process.platform !== "win32") {
    const fd = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

function syncCall(fn, ...args) {
  requireState(typeof fn === "function" && fn.constructor.name !== "AsyncFunction", "SYNC_CALLBACK_REQUIRED");
  const result = fn(...args);
  requireState(typeof result?.then !== "function", "SYNC_CALLBACK_REQUIRED");
  return result;
}

function checkLock(file) {
  const lock = held.get(file);
  requireState(lock && readFile(file) === lock.token, "LOCK_REQUIRED_OR_CHANGED");
  return lock;
}

function withLock(file, fn) {
  const token = randomUUID();
  try { exclusiveWrite(file, token); } catch (err) {
    if (err.code === "EEXIST") throw new Error("AUTONOMY_LOCK_BUSY");
    throw err;
  }
  held.set(file, { token });
  try {
    return syncCall(fn);
  } finally {
    try { checkLock(file); } finally { held.delete(file); }
    retryIo(() => fs.unlinkSync(file));
  }
}

const caseLock = (root, key) => checkLock(path.join(caseDir(root, key), "owner.lock"));
export function withCaseLock(root, key, fn) {
  return withLock(path.join(caseDir(root, key, true), "owner.lock"), fn);
}

function withCases(root, keys, fn) {
  const sorted = [...new Set(keys)].sort();
  const take = (i) => i === sorted.length ? fn() : withCaseLock(root, sorted[i], () => take(i + 1));
  return take(0);
}

// Every hold is its own marker beside the record: a stop never waits for a lock, and a resume lifts
// only the holds its approval saw, never one that lands while it runs.
function readHolds(root, shiftId) {
  const record = shiftPath(root, shiftId);
  const dir = path.dirname(record);
  const prefix = `${path.basename(record, ".json")}.`;
  const holds = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith(".hold")) continue;
    const file = path.join(dir, name);
    let hold;
    try {
      hold = load(file, "autonomy-hold/1");
    } catch (err) {
      if (err.code === "ENOENT") continue; // lifted by a resume after the listing
      throw err;
    }
    requireState(hold.shiftId === shiftId && isTime(hold.heldAt) && validActor(hold.actor), "CORRUPT_HOLD");
    holds.push({ file, heldAt: hold.heldAt });
  }
  return holds;
}

function loadShift(root, shiftId, holds) {
  const shift = load(shiftPath(root, shiftId), "autonomy-shift/1");
  requireState(shift.shiftId === shiftId && isId(shift.projectId) && validActor(shift.owner) &&
    (shift.fallback === null || validActor(shift.fallback)) && isTime(shift.startedAt) && isTime(shift.expiresAt) &&
    isTime(shift.dueAt) && shift.heldAt === undefined && shift.maxExtraCostVnd === 0 && [1, 2].includes(shift.maxRounds) &&
    Array.isArray(shift.actions) && Array.isArray(shift.caseKeys) && shift.caseKeys.every(isDigest) &&
    Array.isArray(shift.targets) && refs(shift.decisionRefs) && shift.decisionRefs.at(-1) === shift.ownerDecisionRef &&
    Array.isArray(shift.alertIds) && shift.alertIds.every(isDigest), "CORRUPT_SHIFT");
  const times = holds.map((hold) => hold.heldAt);
  return { ...shift, heldAt: times.length ? Math.min(...times) : null, lastHeldAt: times.length ? Math.max(...times) : null };
}

/** heldAt is the first live hold; a resume approval must postdate lastHeldAt, the newest one. */
export function readShift(root, shiftId) {
  return loadShift(root, shiftId, readHolds(root, shiftId));
}

/** Lock-free; each call adds a durable marker. It never cancels a step already past its final check. */
export function holdShift(root, shiftId, actor, now, signedDecisionRef) {
  const shift = readShift(root, shiftId);
  const signed = signedDecisionRef !== undefined;
  requireState(isTime(now) && now >= shift.startedAt && (signed ? signedDecisionRef === shift.ownerDecisionRef
    : sameActor(actor, shift.owner) || sameActor(actor, shift.fallback)), "HOLD_DENIED");
  const marker = shiftPath(root, shiftId).replace(/\.json$/, `.${randomUUID()}.hold`);
  persist(marker, "autonomy-hold/1", { shiftId, heldAt: now, actor: actorRef(signed ? shift.owner : actor),
    ...(signed ? { signedDecisionRef } : {}) });
  // A present lock means one admitted step may still deliver, or its writer died: reconcile before resume.
  const draining = shift.caseKeys.filter((key) => fs.lstatSync(path.join(caseDir(root, key), "owner.lock"), { throwIfNoEntry: false }));
  return { shift: readShift(root, shiftId), draining };
}

const ownerPath = (root, key) => path.join(caseDir(root, key), "owner.json");
function writeCase(root, key, data, create = false) {
  caseLock(root, key);
  persist(ownerPath(root, key), "autonomy-owner/1", data, create);
}

// Publish the shift last: an interrupted start never yields a runnable partial set.
export function createShiftRecord(root, shift, dueDates) {
  const file = shiftPath(root, shift.shiftId, true);
  return withLock(`${file}.lock`, () => withCases(root, shift.caseKeys, () => {
    requireState(!fs.lstatSync(file, { throwIfNoEntry: false }), "SHIFT_EXISTS");
    for (const key of shift.caseKeys) {
      requireState(!fs.lstatSync(ownerPath(root, key), { throwIfNoEntry: false }), "CASE_ALREADY_ASSIGNED");
    }
    for (const caseKey of shift.caseKeys) {
      const { scopeDigest } = shift.targets.find((target) => target.caseKey === caseKey);
      const owner = { caseKey, scopeDigest, shiftId: shift.shiftId, dueAt: dueDates.get(caseKey), actor: shift.owner,
        epoch: 1, readOnly: false, status: ACTIVE, handoff: null };
      writeCase(root, caseKey, { owner, steps: [] }, true);
    }
    persist(file, "autonomy-shift/1", shift, true);
    return readShift(root, shift.shiftId);
  }));
}

// All shift mutations serialize against the relevant final action/claim locks, not just the initial check.
export function updateShiftRecord(root, shiftId, caseKeys, change, clearHold = false) {
  const file = shiftPath(root, shiftId);
  return withLock(`${file}.lock`, () => {
    const holds = readHolds(root, shiftId);
    const shift = loadShift(root, shiftId, holds);
    const keys = caseKeys ?? shift.caseKeys;
    requireState(keys.every((key) => shift.caseKeys.includes(key)), "CASE_OUTSIDE_SHIFT");
    return withCases(root, keys, () => {
      syncCall(change, shift);
      checkLock(`${file}.lock`);
      for (const key of keys) caseLock(root, key);
      const { heldAt: _first, lastHeldAt: _last, ...record } = shift;
      persist(file, "autonomy-shift/1", record);
      // Lift only the holds this decision saw, once it is durable: a crash in between leaves the shift held.
      if (clearHold) for (const hold of holds) retryIo(() => fs.unlinkSync(hold.file));
      return readShift(root, shiftId);
    });
  });
}

export function matchesOwner(shift, owner) {
  return owner?.status === ACTIVE && owner.shiftId === shift.shiftId &&
    ((owner.epoch === 1 && owner.readOnly === false && sameActor(owner.actor, shift.owner)) ||
     (owner.epoch === 2 && owner.readOnly === true && sameActor(owner.actor, shift.fallback)));
}

function readCaseState(root, key) {
  const record = load(ownerPath(root, key), "autonomy-owner/1");
  const { owner, steps } = record;
  requireState(owner?.caseKey === key && isDigest(owner.scopeDigest) && validActor(owner.actor) && isId(owner.shiftId) &&
    [ACTIVE, "transferring"].includes(owner.status) && isTime(owner.dueAt) &&
    ((owner.epoch === 1 && !owner.readOnly && owner.handoff === null) ||
     (owner.epoch === 2 && owner.readOnly === true && owner.handoff?.caseKey === key)) &&
    Array.isArray(steps) && steps.length <= 3 && steps.every((s) => isId(s?.stepId) && isDigest(s.targetDigest) &&
      isDigest(s.inputDigest) && ["work", "review"].includes(s.kind) && ["intent", "uncertain", "confirmed"].includes(s.status) &&
      (s.status !== "confirmed" || isDigest(s.receiptDigest))), "CORRUPT_OWNER");
  return record;
}

export function readOwner(root, key) { return readCaseState(root, key).owner; }
export function readSteps(root, key) { return readCaseState(root, key).steps; }

function guarded(root, key, actor, expectedEpoch) {
  const lock = caseLock(root, key);
  const state = readCaseState(root, key);
  const { owner } = state;
  const shift = readShift(root, owner.shiftId);
  requireState(owner.epoch === expectedEpoch && sameActor(actor, owner.actor) && matchesOwner(shift, owner) &&
    shift.caseKeys.includes(key) && shift.targets.some((t) => t.caseKey === key && t.scopeDigest === owner.scopeDigest), "OWNER_FENCED");
  return { state, shift, lock };
}

export function assertOwner(root, key, actor, expectedEpoch) {
  return guarded(root, key, actor, expectedEpoch).state.owner;
}

function checkTime(shift, now) {
  requireState(isTime(now) && shift.heldAt === null && shift.startedAt <= now && now < shift.expiresAt, "SHIFT_INACTIVE");
}

/** Call inside the same lock as final authority/admission checks, delivery and finishStep. */
export function beginStep(root, key, actor, epoch, spec, now) {
  const { state, shift, lock } = guarded(root, key, actor, epoch);
  checkTime(shift, now);
  const { stepId, kind, action = "inspect", targetDigest, inputDigest } = spec;
  const { owner, steps } = state;
  const target = shift.targets.find((t) => t.caseKey === key && t.action === action && t.targetDigest === targetDigest && t.inputDigest === inputDigest);
  requireState(target && isId(stepId) && ["work", "review"].includes(kind) && shift.actions.includes(action) &&
    (isReadAction(action) || (action === "stage" && !owner.readOnly && kind === "work" && isDigest(target.outputDigest))) &&
    ["scopeDigest", "revision", "resourceId", "outputDigest"].every((k) => spec[k] === undefined || spec[k] === target[k]) &&
    (spec.costVnd === undefined || spec.costVnd === 0), "STEP_NOT_APPROVED");
  requireState(!steps.some((s) => unresolved(s) || s.stepId === stepId || sameEffect(s, target)), "STEP_UNRESOLVED_OR_REPLAYED");
  requireState(steps.filter((s) => s.kind === kind).length < (kind === "review" ? 1 : shift.maxRounds), "ROUND_LIMIT");
  const step = { ...target, stepId, kind, epoch, costVnd: 0, status: "intent", startedAt: now, finishedAt: null, receiptDigest: null };
  steps.push(step);
  writeCase(root, key, state);
  lock.intent = { stepId, actor: actorRef(actor), epoch };
  return step;
}

export function finishStep(root, key, stepId, status, receiptDigest, now) {
  const lock = caseLock(root, key);
  requireState(lock.intent && lock.intent.stepId === stepId, "NO_CURRENT_INTENT");
  const { state } = guarded(root, key, lock.intent.actor, lock.intent.epoch);
  const step = state.steps.at(-1);
  requireState(step?.stepId === stepId && step.status === "intent" && isTime(now) && now >= step.startedAt &&
    ((status === "confirmed" && isDigest(receiptDigest)) || (status === "uncertain" && (receiptDigest == null || isDigest(receiptDigest)))),
  "INVALID_RECEIPT");
  Object.assign(step, { status, finishedAt: now, receiptDigest: receiptDigest ?? null });
  writeCase(root, key, state);
  delete lock.intent;
  return step;
}

/** Snapshot is a verified projection, not a job payload. Unknown data can never vote for a takeover. */
export function classifyRecovery(snapshot, now) {
  const { owner, fallback, observations, jobs, proofRefs, lastVerified, pendingQuestionRefs, unresolvedEffects,
    nextStep, dueAt, pendingWake = [] } = snapshot ?? {};
  const answer = (action, reasonCode) => ({ action, reasonCode, proofRefs: refs(proofRefs) ? proofRefs : [] });
  if (!isTime(now) || snapshot?.complete !== true || !isDigest(owner?.caseKey) || !isDigest(owner.scopeDigest) ||
      !validActor(owner.actor) || owner.status !== ACTIVE || owner.epoch !== 1 || owner.readOnly !== false ||
      !isId(owner.shiftId) || !refs(proofRefs) || !proofRefs.length || !isTime(dueAt) ||
      !(lastVerified === null || isId(lastVerified)) || !refs(pendingQuestionRefs) || !refs(unresolvedEffects) ||
      !Array.isArray(jobs) || !jobs.length || !Array.isArray(pendingWake)) return answer("hold", "INCOMPLETE_SNAPSHOT");
  if (unresolvedEffects.length) return answer("hold", "UNCERTAIN_EFFECT");
  if (pendingQuestionRefs.length) return answer("hold", "DECISION_PENDING");
  const open = new Set();
  let busy = false, late = false;
  for (const j of jobs) {
    if (!isId(j?.job) || open.has(j.job) || !isTime(j.round) || j.state !== "open" ||
        !["absent", "live"].includes(j.worker) || typeof j.ticket !== "boolean" || typeof j.writing !== "boolean" ||
        !["none", "verified", "superseded", "late"].includes(j.report)) return answer("hold", "JOB_NOT_RECOVERABLE");
    open.add(j.job);
    busy ||= j.worker === "live" || j.ticket || j.writing;
    late ||= j.report === "late";
  }
  if (busy) return answer("wait", "JOB_BUSY");
  if (late) return answer("verify", "LATE_REPORT");
  if (!validActor(fallback) || fallback.projectId !== owner.actor.projectId || fallback.terminal === owner.actor.terminal ||
      fallback.ompSessionId === owner.actor.ompSessionId || !isReadAction(nextStep)) return answer("hold", "NO_SAFE_SUCCESSOR");
  if (!Array.isArray(observations) || observations.length < 2) return answer("wait", "MORE_OBSERVATIONS");
  let last = -1;
  for (const obs of observations) {
    if (obs?.terminal !== owner.actor.terminal || obs.ompSessionId !== owner.actor.ompSessionId ||
        !isTime(obs.observedAt) || obs.observedAt <= last || obs.observedAt > now || obs.state !== "absent") {
      return answer("hold", "OWNER_NOT_ABSENT");
    }
    last = obs.observedAt;
  }
  if (now - last > FRESH_MS || last - observations[0].observedAt < 120_000) return answer("wait", "MORE_OBSERVATIONS");
  // Wake backlog is advisory. An event for an old session or an unrelated job never supplies evidence.
  const current = pendingWake.filter((event) => open.has(event?.job) && event.ompSessionId === owner.actor.ompSessionId &&
    isTime(event.observedAt) && event.observedAt <= now && now - event.observedAt <= FRESH_MS).length;
  return { ...answer("claim", "CONFIRMED_ABSENT"), currentWake: current, backlog: pendingWake.length - current };
}

function handoffOf(owner, snapshot) {
  const { jobs, observations, proofRefs, lastVerified, pendingQuestionRefs, unresolvedEffects, nextStep, dueAt } = snapshot;
  const refs = jobs.map(({ job, round }) => ({ job, round }));
  return {
    caseKey: owner.caseKey, ...refs[0], jobs: refs, ownerTerminal: owner.actor.terminal, ownerSession: owner.actor.ompSessionId,
    epoch: owner.epoch, observedAt: observations.at(-1).observedAt, scopeDigest: owner.scopeDigest,
    proofRefs, lastVerified, unresolvedEffects, pendingQuestionRefs, nextStep, dueAt,
  };
}

export function claimCase(root, key, actor, expectedEpoch, { snapshot, transfer, now }) {
  return withCaseLock(root, key, () => {
    const current = readOwner(root, key);
    const { shift, state } = guarded(root, key, current.actor, expectedEpoch);
    requireState(!current.readOnly && sameActor(actor, shift.fallback) && !state.steps.some(unresolved), "CLAIM_FENCED");
    const evidence = syncCall(snapshot);
    const at = syncCall(now);
    checkTime(shift, at);
    const verdict = classifyRecovery(evidence, at);
    requireState(verdict.action === "claim", verdict.reasonCode);
    const observed = evidence.owner;
    requireState(observed.caseKey === key && observed.shiftId === current.shiftId && observed.scopeDigest === current.scopeDigest &&
      observed.epoch === expectedEpoch && sameActor(observed.actor, current.actor) && sameActor(evidence.fallback, actor) &&
      evidence.observations[0].observedAt >= shift.startedAt && shift.actions.includes(evidence.nextStep) &&
      shift.targets.some((t) => t.caseKey === key && t.action === evidence.nextStep), "CLAIM_MISMATCH");
    const successor = { ...current, actor: actorRef(actor), epoch: expectedEpoch + 1, readOnly: true, handoff: handoffOf(current, evidence) };
    state.owner = { ...successor, status: "transferring" };
    writeCase(root, key, state);
    // Recovery from a failed transfer always needs reconciliation. Neither actor can resume old writes.
    requireState(syncCall(transfer, current, structuredClone(successor)) === true, "TRANSFER_FAILED");
    state.owner = successor;
    writeCase(root, key, state);
    return { claimed: true, owner: successor };
  });
}

/** Finish the same interrupted transfer after the coordinator reconciled every job reference. Never a new claim. */
export function completeTransfer(root, key, actor, epoch, { transfer }) {
  return withCaseLock(root, key, () => {
    const state = readCaseState(root, key);
    const { owner } = state;
    const shift = readShift(root, owner.shiftId);
    requireState(owner.status === "transferring" && owner.epoch === epoch && sameActor(actor, owner.actor) &&
      sameActor(actor, shift.fallback) && !state.steps.some(unresolved), "NO_TRANSFER_PENDING");
    const { handoff } = owner;
    const previous = { ...owner, status: ACTIVE, epoch: handoff.epoch, readOnly: false, handoff: null,
      actor: { terminal: handoff.ownerTerminal, ompSessionId: handoff.ownerSession, projectId: owner.actor.projectId } };
    const successor = { ...owner, status: ACTIVE };
    requireState(syncCall(transfer, previous, structuredClone(successor)) === true, "TRANSFER_FAILED");
    state.owner = successor;
    writeCase(root, key, state);
    return { claimed: true, owner: successor };
  });
}
