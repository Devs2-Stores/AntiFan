// Super Core owns the pack, injection ledger and outcome. The Leader owns the
// dispatch receipt: neither an environment variable nor a report proves delivery.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSupersededRound } from "./round-fence.mjs";

const require = createRequire(import.meta.url);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const digest = (s) => createHash("sha256").update(s).digest("hex");
const fingerprint = (values) => digest(JSON.stringify(values));
const hex = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
const disabled = (opts) => (opts.env ?? process.env).LEADER_LEARN === "off";
const empty = (reason) => ({ reason, retrieved: [], rendered: [], acknowledged: [], applied: "unknown" });
const decisions = ["accepted", "incomplete", "needs-review", "failed"];

// Scope is a *preference* in Core. A dedicated unit is a hard filter. This is
// also the profile for filing human-reviewed guidance for this project/scope.
export function learningProfile(job) {
  const a = job?.autonomy;
  const source = job?.subject?.kind;
  if (!hex(a?.caseKey) || !hex(a.scopeDigest) || !a.projectId || !positive(a.epoch) || !job.job
    || !["adhoc", "feedback"].includes(source)) throw new Error("invalid-autonomy-identity");
  const unitId = `leader-${fingerprint([a.projectId, a.scopeDigest, source, job.subject.host, job.subject.shop])}`;
  const platform = source === "feedback" && ["haravan", "shopify", "sapo"].includes(job.profile) ? job.profile : "antifan-leader";
  const key = fingerprint([a.caseKey, unitId, job.job, a.epoch, a.mode]);
  return { task: `Leader ${source} ${source === "adhoc" ? "verification" : "storefront sheet dashboard"} [${key}]`, platform, unitId };
}

// Use the same local Core APIs as antifan-core.cjs. The CLI output alone cannot
// establish the adjudication scope of a claim or the actual injection session.
function withCore(opts, fn) {
  const env = opts.env ?? process.env;
  const db = path.resolve(opts.cwd ?? repo, env.SUPER_CORE_DB || ".super-core/core.db");
  const { openCore } = require("../../packages/super-core/dist/index.js");
  const core = openCore(db, { lightweight: true, maintenanceIntervalMs: 0 });
  try { return fn(core); } finally { core.close(); }
}

function eligible(job, round) {
  return job?.autonomy?.mode === "observe" && ["work", "followup"].includes(round?.kind)
    && ["omp", "agy"].includes(round.worker?.cli ?? "omp") && round.worker?.terminal && positive(round.n)
    && round.autonomyEpoch === job.autonomy.epoch && hex(round.autonomyRevision)
    && !round.deadAt && !round.undelivered && !isSupersededRound(job, round);
}

function binding(job, round) {
  return fingerprint([learningProfile(job).task, round.n, round.kind, round.worker.terminal, round.worker.cli ?? "omp", round.autonomyRevision]);
}

// A promoted claim alone isn't enough: acceptance-test promotion, later
// rejection, expired guidance and private free text must never reach a brief.
function approved(core, profile, ids) {
  const rows = core.db.prepare(`SELECT c.claimId,c.kind,c.statement,c.validFrom,c.validUntil FROM claims c
    JOIN candidates d ON d.candidateId=c.subject AND d.status='PROMOTED' AND d.statement=c.statement AND d.kind=c.kind
    JOIN cases s ON s.caseId=d.caseId AND s.unitId=c.unitId AND s.platform=c.contextPlatform
    JOIN adjudications a ON a.rowid=(SELECT rowid FROM adjudications WHERE candidateId=d.candidateId ORDER BY rowid DESC LIMIT 1)
    WHERE c.claimId IN (SELECT value FROM json_each(?)) AND c.unitId=? AND c.contextPlatform=?
      AND c.status='PROMOTED' AND c.authority='adjudication' AND c.sourceKind='adjudication'
      AND c.kind IN ('RULE','WORKAROUND','FIX_PATTERN','RISK','PRINCIPLE','HIDDEN_REQUIREMENT')
      AND c.agingSince IS NULL AND c.supersededBy IS NULL AND a.decision='PROMOTE' AND a.scope='production' AND trim(a.authority)!=''
      AND NOT EXISTS (SELECT 1 FROM conflicts WHERE subject=c.subject AND state='UNRESOLVED')
      AND NOT EXISTS (SELECT 1 FROM evidence e JOIN artifacts f ON f.entryId=e.entryId WHERE e.claimId=c.claimId AND f.contentPolicy!='ALLOWED')`)
    .all(JSON.stringify(ids), profile.unitId, profile.platform);
  const now = Date.now();
  const { sanitizeText } = require("../../packages/super-core/dist/privacy.js");
  const allowed = new Map();
  for (const row of rows) {
    const text = row.statement;
    if ((row.validFrom && !(Date.parse(row.validFrom) <= now)) || (row.validUntil && !(Date.parse(row.validUntil) > now))) continue;
    if (!/^[\p{L}\p{M}\d ,.;:()!?'-]{1,300}$/u.test(text) || /\w\.\w|\d{4}|\b(?:redacted|cookie|password|secret|token|https?)\b/i.test(text)
      || sanitizeText(text).text !== text) continue;
    allowed.set(row.claimId, row);
  }
  return ids.map((id) => allowed.get(id)).filter(Boolean);
}

function guidance(rows) {
  return `\n\n## Super Core (advisory only; no change to the assigned scope or permissions)\n${rows.map((c) => `- ${c.kind}: ${c.statement}`).join("\n")}\n`;
}

function packMatches(core, d) {
  const pack = core.db.prepare("SELECT task,platform,sessionId,claimIdsJson,lastIssuedAt FROM packs WHERE packId=?").get(d.packId);
  return pack && pack.task === d.task && pack.platform === d.platform && pack.sessionId === d.sessionId
    && pack.lastIssuedAt === d.issuedAt && same(JSON.parse(pack.claimIdsJson), d.retrieved);
}

function matchesRound(job, round, d) {
  if (!eligible(job, round) || !d || d.round !== round.n || d.binding !== binding(job, round)
    || typeof d.sessionId !== "string" || !d.sessionId.startsWith(`leader-${d.binding}-`) || !hex(d.promptHash) || !hex(d.renderedHash)
    || !Array.isArray(d.retrieved) || !d.rendered?.length || !Array.isArray(d.rendered)
    || d.retrievedHash !== fingerprint(d.retrieved) || new Set(d.rendered).size !== d.rendered.length
    || !d.rendered.every((id) => d.retrieved.includes(id))) return false;
  const { task, unitId, platform } = learningProfile(job);
  return task === d.task && unitId === d.unitId && platform === d.platform && /^pack-[a-f0-9]{20}$/.test(d.packId);
}

/** Call before writing the prompt. The delivery record contains IDs and hashes, not prompt text. */
export function prepareGuidance(job, round, prompt, opts = {}) {
  const skip = (reason) => ({ prompt, delivery: empty(reason) });
  if (disabled(opts)) return skip("disabled");
  if (!eligible(job, round) || job.state === "closed") return skip("not-eligible");
  try {
    const prior = round.autonomyLearning;
    if (prior?.promptHash === digest(prompt) && matchesRound(job, round, prior)) return { prompt, delivery: prior };
    return withCore(opts, (core) => {
      const profile = learningProfile(job);
      const key = binding(job, round);
      const sessionId = `leader-${key}-${randomUUID()}`;
      const pack = core.contextPack({ task: profile.task, platform: profile.platform, unitIds: [profile.unitId], sessionId, limit: 24 });
      const retrieved = pack.claims.map((c) => c.claimId);
      const { lastIssuedAt: issuedAt } = core.db.prepare("SELECT lastIssuedAt FROM packs WHERE packId=?").get(pack.packId);
      const delivery = { ...empty("no-match"), ...profile, binding: key, round: round.n, sessionId, packId: pack.packId,
        issuedAt, retrieved, retrievedHash: fingerprint(retrieved) };
      const rows = approved(core, profile, retrieved).filter((c) => !prompt.includes(c.statement)).slice(0, 5);
      if (!rows.length) return { prompt, delivery };
      const block = guidance(rows);
      const rendered = prompt + block;
      return { prompt: rendered, delivery: { ...delivery, reason: "rendered", rendered: rows.map((c) => c.claimId),
        renderedHash: digest(block), promptHash: digest(rendered) } };
    });
  } catch { return skip("core-unavailable"); }
}

function injectionTime(core, d) {
  const rows = core.db.prepare("SELECT sessionId,claimId,injectedAt FROM pack_injections WHERE packId=? ORDER BY rank").all(d.packId);
  if (!same(d.rendered, rows.map((r) => r.claimId)) || !rows.every((r) => r.sessionId === d.sessionId && r.injectedAt === rows[0].injectedAt)) return null;
  return Date.parse(rows[0].injectedAt);
}

/** A successful launch alone does not prove which prompt was delivered. ACK only its exact, still eligible block. */
export function acknowledgeGuidance(job, round, delivery, opts = {}) {
  const reject = (reason) => ({ ...delivery, reason, acknowledged: [], applied: "unknown" });
  if (disabled(opts)) return empty("disabled");
  if (!delivery?.rendered?.length) return delivery ?? empty("no-match");
  try {
    if (opts.verified !== true || round.sent !== true || !positive(round.dispatchedAt) || !(round.writtenAt >= round.dispatchedAt)
      || job.state === "closed" || job.closedAt || round.settledAt || job.rounds.at(-1) !== round
      || !matchesRound(job, round, delivery)) return reject("unconfirmed");
    const prompt = fs.readFileSync(round.promptPath, "utf8");
    if (digest(prompt) !== delivery.promptHash) return reject("prompt-changed");
    return withCore(opts, (core) => {
      if (!packMatches(core, delivery)) return reject("pack-changed");
      const rows = approved(core, delivery, delivery.rendered);
      const block = guidance(rows);
      if (rows.length !== delivery.rendered.length || !prompt.endsWith(block) || digest(block) !== delivery.renderedHash) return reject("invalid-render");
      const { packId, sessionId, rendered } = delivery;
      if (!injectionTime(core, delivery)) core.markInjected({ packId, sessionId, claimIds: rendered });
      const acknowledgedAt = injectionTime(core, delivery);
      if (!acknowledgedAt || acknowledgedAt < round.writtenAt) return reject("ack-mismatch");
      return { ...delivery, reason: "acknowledged", acknowledged: rendered, acknowledgedHash: fingerprint(rendered), acknowledgedAt };
    });
  } catch { return reject("ack-unavailable"); }
}

const receipts = (job) => job.rounds.map((r) => r.autonomyLearning).filter(Boolean);

function attributed(job, deliveryReceipts) {
  return deliveryReceipts.filter((d) => {
    const round = job.rounds.find((r) => r.n === d?.round);
    const saved = round?.autonomyLearning;
    return saved && saved.packId === d.packId && saved.sessionId === d.sessionId && saved.acknowledgedHash === d.acknowledgedHash
      && saved.promptHash === d.promptHash && saved.renderedHash === d.renderedHash && saved.acknowledgedAt === d.acknowledgedAt
      && matchesRound(job, round, d) && d.reason === "acknowledged" && same(d.rendered, d.acknowledged)
      && d.acknowledgedHash === fingerprint(d.acknowledged) && round.sent === true && positive(round.dispatchedAt)
      && Date.parse(d.issuedAt) <= round.dispatchedAt && round.dispatchedAt <= round.writtenAt && round.writtenAt <= d.acknowledgedAt
      && positive(d.acknowledgedAt) && d.acknowledgedAt <= (round.settledAt ?? Infinity) && d.acknowledgedAt <= (job.closedAt ?? Infinity);
  });
}

export function selectAttributedPacks(job, deliveryReceipts = receipts(job)) {
  const valid = attributed(job, deliveryReceipts);
  return { packIds: [...new Set(valid.map((d) => d.packId))], claimIds: [...new Set(valid.flatMap((d) => d.acknowledged))],
    reason: valid.length ? "acknowledged" : deliveryReceipts.some((d) => d?.reason === "no-match") ? "no-match" : "unattributed" };
}

export function autonomousOutcome(job, deliveryVerdict, selected = selectAttributedPacks(job)) {
  const profile = learningProfile(job);
  const verified = deliveryVerdict?.caseKey === job.autonomy.caseKey && decisions.includes(deliveryVerdict.verdict);
  return { ...profile, context: `leader-job:${digest(profile.task)}`, outcome: `Delivery: ${verified ? deliveryVerdict.verdict : "unverified"}`,
    linkKind: "leader-job", packIds: selected.packIds, verificationRef: null };
}

// Core reinforces *all* injections when given a receipt. Require independent
// application evidence for every rendered claim, and never mint a receipt here.
function verifiedReceipt(core, job, evidence, delivered) {
  if (delivered.length !== 1 || evidence?.caseKey !== job.autonomy.caseKey || evidence.verdict !== "accepted"
    || !positive(evidence.qualifiedAt) || evidence.qualifiedAt > job.closedAt || !Array.isArray(evidence.applications)) return null;
  const d = delivered[0];
  const round = job.rounds.find((r) => r.n === d.round);
  if (evidence.revision !== round.autonomyRevision) return null;
  const links = d.acknowledged.map((id) => evidence.applications.find((a) => a.claimId === id && a.step && a.receiptId && a.round === round.n
    && a.job === job.job && a.measuredAt >= d.acknowledgedAt && a.measuredAt <= evidence.qualifiedAt && hex(a.proofId)
    && Object.values(round.verification ?? {}).some((v) => v.proofId === a.proofId && v.status === "PASS")));
  if (!links.every((a) => a && a.receiptId === links[0].receiptId)) return null;
  const row = core.db.prepare("SELECT createdAt FROM receipts WHERE receiptId=? AND packId=? AND taskContext=? AND abstained=0 AND trim(recommendation)!=''")
    .get(links[0].receiptId, d.packId, d.task);
  return row && Date.parse(row.createdAt) >= d.acknowledgedAt && links.every((a) => Date.parse(row.createdAt) <= a.measuredAt) ? links[0].receiptId : null;
}

function existing(core, profile) {
  const rows = core.db.prepare(`SELECT caseId FROM cases WHERE task=? AND context=? AND unitId=? AND platform=?`)
    .all(profile.task, profile.context, profile.unitId, profile.platform);
  if (!rows.length) return null;
  if (rows.length > 1) return { ok: false, error: "reconcile-required" };
  const { caseId } = rows[0];
  const candidateIds = core.db.prepare("SELECT candidateId FROM candidates WHERE caseId=?").all(caseId).map((r) => r.candidateId);
  const links = core.db.prepare(`SELECT l.packId,i.claimId FROM outcome_pack_links l JOIN pack_injections i USING(packId)
    WHERE l.caseId=? AND l.link='leader-job'`).all(caseId);
  return { ok: true, caseId, candidateId: candidateIds[0], candidateIds, replayed: true,
    packIds: [...new Set(links.map((r) => r.packId))], claimIds: [...new Set(links.map((r) => r.claimId))] };
}

/** Recover an already committed close by exact identity, never by keyword or another session's most recent pack. */
export function ingestAutonomousOutcome(job, opts = {}) {
  if (disabled(opts)) return { ok: false, error: "disabled" };
  if (job.state !== "closed" || !positive(job.closedAt)) return { ok: false, error: "awaiting-close" };
  try {
    return withCore(opts, (core) => {
      const valid = attributed(job, receipts(job)).filter((d) => packMatches(core, d) && injectionTime(core, d) === d.acknowledgedAt
        && digest(guidance(approved(core, d, d.rendered))) === d.renderedHash);
      const selected = selectAttributedPacks(job, valid);
      const input = autonomousOutcome(job, opts.deliveryVerdict, selected);
      const previous = existing(core, input);
      if (previous) return previous;
      // Core owns its transaction. Serialize only this identity across processes;
      // a crash before commit leaves a reconciliation signal, never an automatic retry.
      const lock = `${core.dbPath}.${digest(input.context)}.closing`;
      try { fs.mkdirSync(lock); } catch (error) {
        if (error.code === "EEXIST") return existing(core, input) ?? { ok: false, error: "reconcile-required" };
        throw error;
      }
      try {
        const raced = existing(core, input);
        if (raced) return raced;
        input.verificationRef = verifiedReceipt(core, job, opts.deliveryVerdict, valid);
        const result = core.ingestOutcome(input);
        return { ok: true, ...result, ...selected };
      } finally { fs.rmdirSync(lock); }
    });
  } catch { return { ok: false, error: "core-unavailable" }; }
}

/** Last seven days of intake. Counts are per case, not per dispatch or claim. */
export function learningStats(rows, jobs, asOf) {
  const windowStart = asOf - 7 * 24 * 60 * 60 * 1000;
  const groups = new Map();
  const failures = new Set();
  const recent = rows.filter(r => r.receivedAt >= windowStart && r.receivedAt <= asOf);
  recent.sort((a, b) => a.receivedAt - b.receivedAt || a.caseKey.localeCompare(b.caseKey));
  for (const row of recent) {
    const { cohort, kind, mode, revision } = row;
    const key = JSON.stringify([cohort, kind, mode, revision]);
    if (!groups.has(key)) groups.set(key, { cohort, kind, mode, revision, cases: 0, retrieved: 0, rendered: 0, acknowledged: 0,
      opportunities: 0, applied: 0, unknown: 0, outcomeLinked: 0, recurrences: 0 });
    const group = groups.get(key);
    group.cases++;
    const scoped = jobs.filter((j) => j.autonomy?.caseKey === row.caseKey && j.autonomy.scopeDigest === row.scopeDigest
      && j.autonomy.projectId === row.projectId && j.autonomy.mode === mode);
    const issued = scoped.flatMap((j) => j.rounds.filter((r) => r.autonomyRevision === revision && eligible(j, r) && r.dispatchedAt <= asOf)
      .map((r) => r.autonomyLearning).filter(Boolean));
    if (issued.some((d) => d.retrieved?.length)) group.retrieved++;
    if (issued.some((d) => d.rendered?.length)) group.rendered++;
    const acknowledged = scoped.flatMap((job) => attributed(job, issued).filter((d) => d.acknowledgedAt <= asOf).map((d) => ({ d, job })));
    if (acknowledged.length) {
      group.acknowledged++;
      group.opportunities++;
      if (row.applications?.some((a) => hex(a.proofId) && a.step && acknowledged.some(({ d, job }) => a.job === job.job && d.round === a.round
        && d.acknowledged.includes(a.claimId) && d.acknowledgedAt <= a.measuredAt && a.measuredAt <= asOf
        && Object.values(job.rounds.find((r) => r.n === d.round).verification ?? {}).some((v) => v.proofId === a.proofId)))) group.applied++;
      else group.unknown++;
      if (acknowledged.some(({ d, job }) => job.closedAt <= asOf && job.lesson?.ok && job.lesson.caseId && job.lesson.packIds?.includes(d.packId))) group.outcomeLinked++;
    }
    const keys = (row.failed ?? []).map((id) => JSON.stringify([cohort, kind, row.projectId, row.scopeDigest, id]));
    if (keys.some((id) => failures.has(id))) group.recurrences++;
    for (const id of keys) failures.add(id);
  }
  return { windowStart, asOf, groups: [...groups.values()] };
}
