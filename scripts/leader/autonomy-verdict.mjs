// A close is an administrative event. Only a Leader record, corroborated by an
// immutable, scoped measurement of the delivered revision, can qualify a check.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isSupersededRound } from "./round-fence.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hex = (x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const code = (x) => typeof x === "string" && /^[\w-][\w.-]{0,159}$/.test(x);
const count = (x) => Number.isSafeInteger(x) && x >= 0;
const time = (x) => count(x) && x > 0;
const work = (round) => round.kind === "work" || round.kind === "followup";
const recorded = (entry) => entry?.recordedAt ?? entry?.at;
const kinds = ["adhoc", "storefront", "sheet", "dashboard"];
const results = ["PASS", "FAIL", "WARN"];
// NTFS stamps a fresh write from a different clock than Date.now(); measured up to ~2 ms ahead.
const CLOCK_SKEW_MS = 2_000;

function requireProof(condition, reason) {
  if (!condition) throw new Error(`Invalid delivery proof: ${reason}`);
}

function validateSpec(spec) {
  requireProof(hex(spec?.caseKey) && hex(spec.scopeDigest) && hex(spec.revision) && code(spec.projectId), "case identity");
  const checks = spec.requiredChecks;
  requireProof(Array.isArray(checks) && checks.length && checks.every((c) => kinds.includes(c?.checkId) && hex(c.targetDigest)
    && (c.maxAgeMs == null || time(c.maxAgeMs))) && new Set(checks.map((c) => c.checkId)).size === checks.length, "required checks");
}

function bound(spec, job) {
  const a = job?.autonomy;
  return a?.caseKey === spec.caseKey && a.scopeDigest === spec.scopeDigest && a.projectId === spec.projectId
    && a.mode === spec.mode && time(a.epoch) && code(job.job) && Array.isArray(job.rounds)
    && job.subject?.kind === spec.source;
}

function latestWork(job) {
  return job.rounds.findLast((r) => work(r) && !isSupersededRound(job, r));
}

function handedOver(spec, job, round, asOf) {
  return round && time(round.n) && !round.deadAt && !round.undelivered && !isSupersededRound(job, round)
    && round.autonomyEpoch === job.autonomy.epoch && round.autonomyRevision === spec.revision
    && code(round.worker?.terminal) && round.report?.valid === true && round.report.status === "DONE"
    && time(round.dispatchedAt) && round.dispatchedAt >= spec.receivedAt && round.dispatchedAt > (spec.reopenedAt ?? 0)
    && time(round.settledAt) && round.settledAt >= round.dispatchedAt
    && time(round.report.checkedAt) && round.report.checkedAt >= round.settledAt && round.report.checkedAt <= asOf;
}

// The caller authenticates the issuer. A review is advisory, and never substitutes for record.
function independent(spec, job, round, actor, measuredAt) {
  if (!code(actor) || job.rounds.some((r) => work(r) && r.worker?.terminal === actor)) return false;
  return actor === job.leader?.terminal || job.rounds.some((r) => r.kind === "review" && r.worker?.terminal === actor
    && r.reviewIndependence?.authorRound === round.n && !r.reviewIndependence.sameWorker && handedOver(spec, job, r, measuredAt));
}

function localFile(file, maxBytes = 16 * 1024 * 1024) {
  requireProof(typeof file === "string" && path.isAbsolute(file) && !/^[\\/]{2}/.test(file), "local file required");
  const stat = fs.lstatSync(file);
  requireProof(stat.isFile() && stat.size > 0 && stat.size <= maxBytes, "empty, linked or oversized file");
  return stat;
}

function productDigest(base, relative) {
  requireProof(typeof base === "string" && path.isAbsolute(base) && typeof relative === "string" && relative.length > 0
    && !path.isAbsolute(relative) && !relative.includes(":") && !relative.split(/[\\/]/).includes(".."), "product path");
  const root = fs.realpathSync(base);
  const file = path.resolve(root, relative);
  localFile(file);
  requireProof(path.relative(root, fs.realpathSync(file)).split(path.sep)[0] !== "..", "outside product root");
  return digest(fs.readFileSync(file));
}

// Keep only measurements; never persist URLs, customer text, filenames, or the raw tool response.
function measure(job, round, input, m, entry) {
  const { checkId, result, revision } = input;
  const pass = result === "PASS";
  requireProof(m && typeof m === "object" && !Array.isArray(m), "measurement required");
  if (checkId === "adhoc") {
    if (m.actualDigest != null || m.expectedDigest != null || m.productPath != null) {
      const actualDigest = productDigest(round.cwd ?? job.cwd ?? job.projectRoot, m.productPath);
      requireProof(m.expectedDigest === revision && actualDigest === m.actualDigest && (actualDigest === revision) === pass, "product digest");
      return { actualDigest, expectedDigest: revision };
    }
    requireProof(round.worker.cli !== "local", "local runner requires a product digest");
    requireProof(count(m.passed) && count(m.failed) && m.passed + m.failed > 0 && (m.failed > 0) === (result === "FAIL"), "test counts");
    return { passed: m.passed, failed: m.failed };
  }
  if (checkId === "storefront") {
    requireProof((m.shop == null || m.shop === job.subject.shop) && (m.targetDigest == null || m.targetDigest === input.targetDigest), "storefront target");
    const s = m.summary;
    requireProof(s && ["PASS", "FAIL", "INCONCLUSIVE"].includes(s.verdict)
      && ["CERTIFIED", "CERTIFIED_SCOPED", "STRUCTURAL", "STRUCTURAL_QUICK"].includes(s.certification), "theme QA summary");
    const failed = s.verdict === "FAIL" || s.matrixVerdict === "FAIL" || s.criticalCount > 0;
    requireProof(failed === (result === "FAIL"), "theme QA verdict");
    if (pass) requireProof(s.verdict === "PASS" && s.passed === true && s.matrixVerdict === "PASS" && s.certification === "CERTIFIED"
      && s.qaMode !== "quick" && s.certificationScope !== "scoped" && !s.domUnstable
      && !Object.values(s.baselineProvenance ?? {}).includes("caller-asserted"), "certified QA required");
    return { verdict: s.verdict, certification: s.certification, passed: s.passed === true, matrixPassed: s.matrixVerdict === "PASS" };
  }
  if (checkId === "dashboard") {
    requireProof(m.found === true && typeof m.id === "string" && m.id === job.subject.issueId
      && m.shop === job.subject.shop && m.host === job.subject.host && count(m.commentCount)
      && ["comments[]", "getComments", "commentCount"].includes(m.commentsSource), "dashboard identity or probe");
    return { commentsSource: m.commentsSource, commentCount: m.commentCount };
  }
  requireProof(m.cmd === "verify-sheet" && m.job === job.job && m.round === round.n && m.status === result
    && entry.from === "verify-sheet" && count(m.claimed) && m.claimed === entry.claimedCount, "sheet readback");
  for (const key of ["changedCells", "added", "removed", "foreign"]) {
    requireProof(Array.isArray(entry[key]) && entry[key].length === m[key] && (!pass || key === "changedCells" || m[key] === 0), "sheet delta");
  }
  return { claimed: m.claimed, changedCells: m.changedCells, added: m.added, removed: m.removed, foreign: m.foreign };
}

function directory(root, key, leaf, create) {
  requireProof(path.isAbsolute(root) && hex(key), "invalid storage root or case key");
  let dir = root;
  for (const part of ["proofs", key, leaf]) {
    dir = path.join(dir, part);
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(dir)) return null;
    requireProof(fs.lstatSync(dir).isDirectory(), "linked proof directory");
  }
  return dir;
}

function immutable(file, data) {
  try {
    fs.writeFileSync(file, data, { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    localFile(file);
    requireProof(fs.readFileSync(file, "utf8") === data, "snapshot collision");
  }
}

const artifactRef = (key, sha) => `proofs/${key}/artifacts/${sha}.json`;
const proofId = (record) => digest(JSON.stringify(record));

/** Write before saveJob; the caller stores the returned proofId on the matching verification entry. */
export function recordProof(root, spec, job, round, input) {
  validateSpec(spec);
  const now = Date.now();
  requireProof(bound(spec, job) && round === latestWork(job) && handedOver(spec, job, round, now), "stale or unfinished work round");
  const { checkId, revision, targetDigest, actor, result, artifactPath } = input;
  const check = spec.requiredChecks.find((c) => c.checkId === checkId);
  const entry = round.verification?.[checkId];
  const recordedAt = recorded(entry);
  requireProof(check && targetDigest === check.targetDigest && revision === spec.revision && results.includes(result)
    && entry?.status === result && time(recordedAt) && recordedAt <= now, "check, revision, target or record");
  const stat = localFile(artifactPath);
  requireProof(stat.mtimeMs > round.report.checkedAt && stat.mtimeMs <= now + CLOCK_SKEW_MS, "artifact predates handover or is in the future");
  const raw = fs.readFileSync(artifactPath);
  const sourceSha256 = digest(raw);
  requireProof(entry.evidence?.some((e) => e.sha256 === sourceSha256 && e.bytes === raw.length), "artifact not in record");
  const artifact = JSON.parse(raw.toString("utf8"));
  const measuredAt = input.measuredAt ?? artifact?.measuredAt;
  requireProof(time(measuredAt) && measuredAt > round.report.checkedAt && measuredAt <= recordedAt, "measurement time");
  requireProof(independent(spec, job, round, actor, measuredAt), "independent verifier required");
  const identity = { caseKey: spec.caseKey, job: job.job, round: round.n, epoch: job.autonomy.epoch, checkId, revision, targetDigest, actor, result, measuredAt };
  requireProof(Object.entries(identity).every(([k, v]) => artifact?.[k] === v), "artifact identity or outcome");
  const expiresAt = artifact.expiresAt ?? null;
  requireProof(expiresAt === null || (time(expiresAt) && expiresAt > recordedAt), "expired measurement");
  const measurement = measure(job, round, input, artifact.measurement, entry);
  const snapshot = JSON.stringify({ ...identity, measurement });
  const sha256 = digest(snapshot);
  const record = { ...identity, recordedAt, expiresAt, projectId: spec.projectId, scopeDigest: spec.scopeDigest,
    sourceSha256, sha256, bytes: Buffer.byteLength(snapshot), artifactRef: artifactRef(spec.caseKey, sha256) };
  if (artifact.application != null) {
    const { claimId, step, receiptId } = artifact.application;
    requireProof(typeof claimId === "string" && /^claim-cand-[a-f0-9-]{36}$/.test(claimId) && code(step)
      && (receiptId == null || (typeof receiptId === "string" && /^rcpt-[a-f0-9-]{36}$/.test(receiptId))), "application reference");
    record.application = { claimId, step, receiptId: receiptId ?? null };
  }
  const id = proofId(record);
  immutable(path.join(directory(root, spec.caseKey, "artifacts", true), `${sha256}.json`), snapshot);
  immutable(path.join(directory(root, spec.caseKey, "records", true), `${id}.json`), JSON.stringify(record));
  return { ...record, proofId: id };
}

/** Never use a recorded path to open a file. A broken ledger cannot be read as an empty successful one. */
export function readProofs(root, key) {
  const records = directory(root, key, "records", false);
  if (!records) return [];
  const artifacts = directory(root, key, "artifacts", false);
  return fs.readdirSync(records).map((name) => {
    requireProof(artifacts && /^[a-f0-9]{64}\.json$/.test(name), "corrupt proof store");
    const file = path.join(records, name);
    localFile(file, 8192);
    const raw = fs.readFileSync(file, "utf8");
    const id = name.slice(0, -5);
    requireProof(digest(raw) === id, "record hash mismatch");
    const record = JSON.parse(raw);
    requireProof(record.caseKey === key && hex(record.sha256) && record.artifactRef === artifactRef(key, record.sha256), "record scope");
    const snapshot = path.join(artifacts, `${record.sha256}.json`);
    requireProof(fs.existsSync(snapshot) && localFile(snapshot, 8192).size === record.bytes
      && digest(fs.readFileSync(snapshot)) === record.sha256, "corrupt snapshot");
    return { ...record, proofId: id };
  });
}

function matches(spec, job, round, check, proof, asOf) {
  const { proofId: id, ...record } = proof;
  return proof.caseKey === spec.caseKey && proof.scopeDigest === spec.scopeDigest && proof.projectId === spec.projectId
    && proof.job === job.job && proof.epoch === job.autonomy.epoch && proof.round === round.n
    && proof.checkId === check.checkId && proof.targetDigest === check.targetDigest && proof.revision === spec.revision
    && results.includes(proof.result) && time(proof.measuredAt) && proof.measuredAt > round.report.checkedAt
    && time(proof.recordedAt) && proof.measuredAt <= proof.recordedAt && proof.recordedAt <= asOf
    && independent(spec, job, round, proof.actor, proof.measuredAt) && hex(proof.sha256) && time(proof.bytes)
    && proof.artifactRef === artifactRef(spec.caseKey, proof.sha256) && proofId(record) === id;
}

/** Pure projection over the case, current Leader jobs and the verified readProofs result. */
export function evaluateDelivery(spec, jobs, proofs, asOf) {
  validateSpec(spec);
  requireProof(Array.isArray(jobs) && Array.isArray(proofs) && time(asOf), "evaluation inputs");
  const missing = new Set();
  const failed = new Set();
  const warnings = new Set();
  const checks = new Map();
  const unresolved = [];
  const authors = new Set();
  let lastHandover = 0;
  for (const current of jobs) {
    if (current?.autonomy?.caseKey !== spec.caseKey || current.createdAt > asOf) continue;
    // Reconstruct the work visible at the cutoff, including any in-flight work. A later repair
    // must not replace the handover used to score the first reopening.
    const job = current.rounds?.some(r => r.dispatchedAt > asOf)
      ? { ...current, rounds: current.rounds.filter(r => !(r.dispatchedAt > asOf)) } : current;
    if (!bound(spec, job)) { missing.add("scope"); continue; }
    const round = latestWork(job);
    if (job.closeForceOverride || job.closeWorktreeOverride || job.autonomy.forced) warnings.add("override");
    if (job.autonomy.unresolvedIntent || job.deps?.length) missing.add("dependencies");
    for (const r of job.rounds) {
      if (r.autonomyEpoch !== job.autonomy.epoch || isSupersededRound(job, r)) continue;
      if (work(r)) authors.add(r.worker?.terminal);
      if (r.kind === "review" && !r.deadAt && r.n > (round?.n ?? 0)) {
        const verdict = r.report?.review?.verdict;
        if (r.reviewIndependence?.sameWorker || r.worker?.terminal === round?.worker?.terminal) warnings.add("independence");
        if (!handedOver(spec, job, r, asOf) || !verdict) missing.add("review");
        else if (verdict === "FAIL") failed.add("review");
        else if (verdict !== "PASS") warnings.add("review");
      }
      if (r !== round && work(r)) {
        if (handedOver(spec, job, r, asOf)) {
          for (const check of spec.requiredChecks) {
            for (const p of proofs) {
              if (p.result !== "PASS" && matches(spec, job, r, check, p, asOf)) unresolved.push(p);
            }
          }
        }
        continue;
      }
      if (r.xcheck?.contradicted?.length) failed.add("contradiction");
      if (r.xcheck?.uncorroborated?.length) warnings.add("uncorroborated");
      if (r.ignoreDeps || r.forceLoad) warnings.add("override");
      for (const [kind, entry] of Object.entries(r.verification ?? {})) {
        if (entry?.status === "FAIL") failed.add(kind);
        if (entry?.status === "WARN" || entry?.override) warnings.add(kind);
        if (["UNREADABLE", "PENDING"].includes(entry?.status)) missing.add(kind);
      }
    }
    if (!handedOver(spec, job, round, asOf)) { missing.add("handover"); continue; }
    lastHandover = Math.max(lastHandover, round.report.checkedAt);
    for (const check of spec.requiredChecks) {
      const { checkId } = check;
      const entry = round.verification?.[checkId];
      const history = proofs.filter((p) => matches(spec, job, round, check, p, asOf));
      // A retyped PASS on the same delivery cannot supersede an observed problem.
      if (history.some((p) => p.result === "FAIL")) failed.add(checkId);
      if (history.some((p) => p.result === "WARN")) warnings.add(checkId);
      if (history.length > 1) {
        const at = new Map();
        for (const p of history) {
          if (at.has(p.measuredAt) && at.get(p.measuredAt) !== p.sha256) failed.add(checkId);
          at.set(p.measuredAt, p.sha256);
        }
      }
      const p = history.find((row) => row.proofId === entry?.proofId);
      if (!p || p.result !== "PASS" || entry.status !== p.result || p.recordedAt !== recorded(entry)
        || !entry.evidence?.some((e) => e.sha256 === p.sourceSha256)
        || history.some((other) => other.recordedAt > p.recordedAt || other.measuredAt > p.measuredAt)
        || (p.expiresAt != null && p.expiresAt <= asOf) || (check.maxAgeMs && asOf - p.measuredAt >= check.maxAgeMs)) continue;
      if (checks.has(checkId)) warnings.add(checkId);
      checks.set(checkId, p);
    }
  }
  let qualifiedAt = 0;
  const applications = [];
  for (const { checkId } of spec.requiredChecks) {
    const p = checks.get(checkId);
    if (!p || p.measuredAt <= lastHandover) {
      if (!failed.has(checkId) && !warnings.has(checkId)) missing.add(checkId);
      continue;
    }
    if (authors.has(p.actor)) warnings.add("independence");
    if (p.application) applications.push({ ...p.application, proofId: p.proofId, job: p.job, round: p.round, measuredAt: p.measuredAt });
    qualifiedAt = Math.max(qualifiedAt, p.recordedAt);
  }
  for (const old of unresolved) {
    const current = checks.get(old.checkId);
    if (current?.job === old.job && current.round > old.round && current.measuredAt > Math.max(lastHandover, old.measuredAt)) continue;
    (old.result === "FAIL" ? failed : warnings).add(old.checkId);
  }
  const verdict = failed.size ? "failed" : warnings.size ? "needs-review" : missing.size ? "incomplete" : "accepted";
  return { verdict, missing: [...missing], failed: [...failed], warnings: [...warnings], revision: spec.revision,
    caseKey: spec.caseKey, qualifiedAt: verdict === "accepted" ? qualifiedAt : null, applications };
}
