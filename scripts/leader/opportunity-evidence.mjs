import path from "node:path";
import { sha256Buffer } from "../lib/atomic-record.mjs";
import { DAY, WEEK, check, digest, fields, hash, readBytes, timestamp } from "./opportunity-storage.mjs";

const SOURCES = ["affiliate", "service", "internal"];
const RISK = ["low", "medium", "high"];
const EFFORT = ["oneTimeMinutes", "upkeepMinutes", "risk"];
const EXPORT = ["schema", "scopeDigest", "source", "generatedAt", "counterEvidence"];
const PAIR = ["sub1", "sub2"];
const OBSERVATION = ["entityKey", "sourceRef", "observedAt"];
const CLIP = [...OBSERVATION, ...PAIR, "axis", "channelKey", "formatKey", "groupKey", "periodStart", "periodEnd",
  "publishedAt", "windowDays", "settled", "directCost", "confirmedNoOrders"];
const ORDER = [...PAIR, "checkoutKey", "orderKey", "orderedAt", "settledAt", "settled", "commissionAfterReturns"];
const SIGNAL = [...OBSERVATION, "needCode", "metric", "unit", "confidence"];
const minutes = (n) => Number.isInteger(n) && n >= 0 && n <= 10_080;
const money = (n) => Number.isInteger(n) && Math.abs(n) <= 10_000_000_000;
const pair = (row) => `${row.sub1}:${row.sub2}`;
const cohort = (axis, channel, format, group) => `${axis}:${channel}:${format}:${group}`;

// Only the owner-side manifest chooses the comparison, independent membership,
// canonical demand identity, effort and risk. No source-supplied names or paths.
function bindRules(source, rules) {
  check(Array.isArray(rules) && rules.length > 0);
  const index = new Map();
  for (const rule of rules) {
    check(minutes(rule.oneTimeMinutes) && rule.oneTimeMinutes > 0 && minutes(rule.upkeepMinutes) && RISK.includes(rule.risk));
    if (source === "affiliate") {
      check(fields(rule, [...EFFORT, "axis", "channelKey", "formatKey", "candidateKey", "controlKey", "currency"]));
      const { axis, channelKey, formatKey, candidateKey, controlKey, currency } = rule;
      check(["product", "content"].includes(axis) && [channelKey, formatKey, candidateKey, controlKey].every(digest) &&
        candidateKey !== controlKey && typeof currency === "string" && /^[A-Z]{3}$/.test(currency));
      const needCode = hash([source, axis, channelKey, formatKey, ...[candidateKey, controlKey].sort()]);
      for (const group of [candidateKey, controlKey]) {
        const key = cohort(axis, channelKey, formatKey, group);
        check(!index.has(key));
        index.set(key, { rule, needCode, arm: group === candidateKey ? "candidate" : "control" });
      }
    } else {
      check(fields(rule, [...EFFORT, "needCode", "members"]) && digest(rule.needCode) && !index.has(rule.needCode));
      check(Array.isArray(rule.members) && rule.members.length > 0 && rule.members.every(digest));
      const members = new Set(rule.members);
      check(members.size === rule.members.length);
      index.set(rule.needCode, { rule, needCode: rule.needCode, members });
    }
  }
  return index;
}

export function authorization(dir) {
  try {
    const manifest = JSON.parse(readBytes(path.join(dir, "sources.json"), 1024 * 1024));
    check(fields(manifest, ["schema", "scopeDigest", "sources"]) && manifest.schema === "opportunity-sources/1" &&
      digest(manifest.scopeDigest) && Array.isArray(manifest.sources));
    const seen = new Set();
    for (const grant of manifest.sources) {
      check(fields(grant, ["source", "exportDigest", "approvedAt", "expiresAt", "rules"]) && digest(grant.exportDigest) &&
        timestamp(grant.approvedAt) && timestamp(grant.expiresAt) && grant.approvedAt < grant.expiresAt &&
        SOURCES.includes(grant.source) && !seen.has(grant.source));
      seen.add(grant.source);
      grant.index = bindRules(grant.source, grant.rules);
    }
    return { ...manifest, gaps: seen.size ? [] : ["source-unauthorized"] };
  } catch (err) {
    return { sources: [], gaps: [err.code === "ENOENT" ? "source-unauthorized" : "manifest-unverified"] };
  }
}

export function grantGap(grant, now) {
  if (grant.approvedAt > now) return "source-unauthorized";
  if (grant.expiresAt <= now) return "source-expired";
}

function joinAffiliate(doc, grant, coverage) {
  check(fields(doc, [...EXPORT, "currency", "clips", "orders"]) && Array.isArray(doc.clips) && Array.isArray(doc.orders), "source-unverified");
  coverage.total = doc.clips.length;
  coverage.orders = doc.orders.length;
  coverage.matchedOrders = 0;
  const clips = new Map();
  const entities = new Set();
  const refs = new Set();
  const periods = new Map();
  for (const c of doc.clips) {
    check(fields(c, CLIP) && [c.entityKey, c.sourceRef, c.sub1, c.sub2, c.channelKey, c.formatKey, c.groupKey].every(digest), "invalid-row");
    const match = grant.index.get(cohort(c.axis, c.channelKey, c.formatKey, c.groupKey));
    check(match && match.rule.currency === doc.currency, "membership-mismatch");
    check(!clips.has(pair(c)) && !entities.has(c.entityKey) && !refs.has(c.sourceRef), "ambiguous-clip");
    check(c.settled === true && typeof c.confirmedNoOrders === "boolean" && money(c.directCost) && c.directCost >= 0, "incomplete-settlement");
    check([c.periodStart, c.periodEnd, c.publishedAt, c.observedAt].every(timestamp) &&
      Number.isInteger(c.windowDays) && c.windowDays > 0 && c.windowDays <= 365 &&
      c.periodStart <= c.publishedAt && c.publishedAt < c.periodEnd && c.periodEnd <= c.observedAt &&
      c.publishedAt + c.windowDays * DAY <= c.observedAt && c.observedAt <= doc.generatedAt, "incomplete-window");
    const period = `${c.periodStart}:${c.periodEnd}:${c.windowDays}`;
    check(!periods.has(match.needCode) || periods.get(match.needCode) === period, "incomparable-period");
    periods.set(match.needCode, period);
    entities.add(c.entityKey);
    refs.add(c.sourceRef);
    clips.set(pair(c), { clip: c, match, net: -c.directCost, hasOrders: false });
  }
  const orders = new Set();
  for (const order of doc.orders) {
    check(fields(order, ORDER) && [order.sub1, order.sub2, order.checkoutKey, order.orderKey].every(digest), "invalid-row");
    const id = `${order.checkoutKey}:${order.orderKey}`;
    check(!orders.has(id), "duplicate-order");
    orders.add(id);
    const entry = clips.get(pair(order));
    check(entry && !entry.clip.confirmedNoOrders, "unassigned-order");
    const { publishedAt, observedAt, windowDays } = entry.clip;
    check(order.settled === true && money(order.commissionAfterReturns) && timestamp(order.orderedAt) && timestamp(order.settledAt) &&
      publishedAt <= order.orderedAt && order.orderedAt < publishedAt + windowDays * DAY &&
      order.orderedAt <= order.settledAt && order.settledAt <= observedAt, "incomplete-settlement");
    entry.net += order.commissionAfterReturns; // Already net of returns; never subtract a refund again.
    entry.hasOrders = true;
    coverage.matchedOrders++;
  }
  const rows = [];
  for (const { clip, match, net, hasOrders } of clips.values()) {
    check(hasOrders || clip.confirmedNoOrders, "unknown-order-count");
    const { entityKey, sourceRef, observedAt, periodStart, periodEnd, windowDays } = clip;
    rows.push({ match, period: { periodStart, periodEnd, windowDays },
      signal: { entityKey, sourceRef, observedAt, needCode: match.needCode, metric: net, unit: "minor-per-clip", confidence: "settled" } });
  }
  return rows;
}

function serviceOrInternal(doc, grant, coverage) {
  check(fields(doc, [...EXPORT, "signals"]) && Array.isArray(doc.signals), "source-unverified");
  coverage.total = doc.signals.length;
  const refs = new Map();
  const rows = [];
  for (const signal of doc.signals) {
    check(fields(signal, SIGNAL) && digest(signal.entityKey) && digest(signal.sourceRef) && digest(signal.needCode) &&
      timestamp(signal.observedAt) && signal.observedAt <= doc.generatedAt && minutes(signal.metric) && signal.unit === "minutes", "invalid-row");
    const match = grant.index.get(signal.needCode);
    check(match?.members.has(signal.entityKey), "membership-mismatch");
    check(!refs.has(signal.sourceRef) || refs.get(signal.sourceRef) === signal.entityKey, "shared-evidence");
    refs.set(signal.sourceRef, signal.entityKey);
    check(signal.confidence !== "counter", "counter-evidence");
    if (["qa", "warranty"].includes(signal.confidence)) continue;
    check(signal.confidence === "observed" || (grant.source === "service" && signal.confidence === "external"), "invalid-row");
    rows.push({ match, signal });
  }
  return rows;
}

export const signalKey = (s) => hash([s.source, s.entityKey, s.needCode]);
// Keep proof metadata and grants out of the portable signal contract. Ranking
// is only defined on the immutable rows returned by a vetted collection.
const provenance = new WeakMap();

export function collect(dir, auth, history, cutoff) {
  const signals = [];
  const coverage = [];
  const gaps = new Set(auth.gaps);
  const since = cutoff - 30 * DAY;
  const prior = new Set();
  for (const week of history.weeks) {
    if (week.createdAt <= since) continue;
    for (const [key, observedAt] of week.observations) if (observedAt > since) prior.add(key);
  }
  for (const grant of auth.sources) {
    const { source, exportDigest, expiresAt } = grant;
    const stats = { source, total: 0, accepted: 0 };
    coverage.push(stats);
    let issue = grantGap(grant, cutoff);
    if (!issue) {
      try {
        const file = path.join(dir, "exports", auth.scopeDigest, `${source}-${exportDigest}.json`);
        const bytes = readBytes(file);
        check(sha256Buffer(bytes) === exportDigest, "source-unverified");
        const doc = JSON.parse(bytes);
        check(doc.schema === "opportunity-export/1" && doc.source === source && doc.scopeDigest === auth.scopeDigest &&
          timestamp(doc.generatedAt) && doc.generatedAt <= cutoff, "source-unverified");
        check(doc.generatedAt > cutoff - WEEK, "source-stale");
        check(doc.counterEvidence === false, "counter-evidence");
        const rows = source === "affiliate" ? joinAffiliate(doc, grant, stats) : serviceOrInternal(doc, grant, stats);
        const unique = new Map();
        for (const row of rows) {
          if (row.signal.observedAt <= since) continue;
          const signal = { source, scopeDigest: auth.scopeDigest, ...row.signal };
          const key = signalKey(signal);
          if (prior.has(key)) continue;
          const old = unique.get(key);
          if (old && old.observedAt >= signal.observedAt) continue;
          provenance.set(signal, { ...row.match, period: row.period, exportDigest, expiresAt, history });
          unique.set(key, Object.freeze(signal));
        }
        stats.accepted = unique.size;
        for (const signal of unique.values()) signals.push(signal);
        if (!unique.size) issue = stats.total ? "no-new-signals" : "source-empty";
      } catch (err) {
        issue = err.code ? "source-unreadable" : err.constructor === Error && /^[a-z-]+$/.test(err.message) ? err.message : "source-unverified";
      }
    }
    if (issue) {
      stats.gap = issue;
      gaps.add(issue);
    }
  }
  return { signals, coverage, gaps: [...gaps] };
}

function summary(values) {
  values.sort((a, b) => a - b);
  const n = values.length;
  const sum = values.reduce((a, b) => a + b, 0);
  return { mean: sum / n, median: (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2,
    min: values[0], max: values[n - 1], withoutBest: (sum - values[n - 1]) / (n - 1) };
}

function compare(rows, proof) {
  const candidate = [];
  const control = [];
  for (const row of rows) (provenance.get(row).arm === "candidate" ? candidate : control).push(row.metric);
  const sample = { candidate: candidate.length, control: control.length };
  if (candidate.length < 5 || control.length < 5) return { reason: "insufficient-clips", sample };
  const a = summary(candidate);
  const b = summary(control);
  const delta = a.mean - b.mean;
  if (a.mean <= 0 || delta <= 0 || a.median <= b.median || a.withoutBest <= b.mean) return { reason: "counter-evidence", sample };
  const { axis, candidateKey, controlKey, channelKey, formatKey, currency } = proof.rule;
  return {
    sample, evidence: { ...proof.period, axis, candidateKey, controlKey, channelKey, formatKey, candidateMean: a.mean, controlMean: b.mean, delta },
    counterEvidence: { candidateWithoutBest: a.withoutBest, medianDelta: a.median - b.median, limitation: "single-period" },
    benefit: { low: a.min - b.max, high: a.max - b.min, unit: "minor-per-clip", currency },
    test: "Replay an independent period with the same channel, format, window and at least five settled clips per arm.",
    pass: "Positive candidate mean, mean lift, median lift and lift without the strongest candidate.",
    stop: "Stop if the independent control comparison fails, is incomplete or exceeds the time cap.",
  };
}

function service(rows) {
  const sample = { shops: rows.length, external: rows.filter((s) => s.confidence === "external").length };
  if (sample.shops < 2 || !sample.external) return { reason: "no-independent-demand", sample };
  const time = summary(rows.map((s) => s.metric));
  if (time.min <= 0) return { reason: "no-measured-benefit", sample };
  return {
    sample, evidence: { observedMinutes: time.mean }, counterEvidence: { limitation: "payment-not-established" },
    benefit: { low: time.min, high: time.max, unit: "minutes" },
    test: "Check independent historical requests, excluding QA and free repairs.",
    pass: "Two independent shops, an external demand signal and measured time saved.",
    stop: "Stop for free repairs, dependent evidence, absent demand or an exhausted time cap.",
  };
}

function previous(history, source, needCode, entities) {
  for (const week of history.weeks) {
    const p = week.proposal;
    if (p?.source !== source || (p.needCode !== needCode && !(source === "service" && p.entities.some((key) => entities.includes(key))))) continue;
    const state = history.decisions.findLast((d) => d.proposalId === p.proposalId)?.decision;
    if (state === "declined" || state === "stop") return "previously-declined";
    if (state && p.needCode === needCode) return "already-reviewed";
  }
}

export function rankSignals(signals) {
  check(Array.isArray(signals));
  const groups = new Map();
  const insufficient = [];
  const improvements = [];
  const proposals = [];
  for (const signal of signals) {
    const proof = provenance.get(signal);
    if (!proof) {
      insufficient.push({ reason: "unverified-signal" });
      continue;
    }
    const key = `${signal.scopeDigest}:${signal.source}:${signal.needCode}`;
    if (!groups.has(key)) groups.set(key, new Map());
    groups.get(key).set(signal.entityKey, signal);
  }
  for (const group of groups.values()) {
    const rows = [...group.values()];
    const { source, needCode } = rows[0];
    const proof = provenance.get(rows[0]);
    const { rule, exportDigest, expiresAt, history } = proof;
    const id = { source, needCode };
    if (rows.some((s) => provenance.get(s).rule !== rule)) {
      insufficient.push({ ...id, reason: "mixed-exports" });
      continue;
    }
    if (source === "internal") {
      if (rows.length < 2) insufficient.push({ ...id, reason: "not-recurring" });
      else improvements.push({ ...id, sample: rows.length, recoverableMinutes: rows.reduce((sum, row) => sum + row.metric, 0) });
      continue;
    }
    const entities = rows.map((s) => s.entityKey);
    const blocked = previous(history, source, needCode, entities);
    const result = blocked ? { reason: blocked } : source === "affiliate" ? compare(rows, proof) : service(rows);
    if (result.reason) insufficient.push({ ...id, ...result });
    else proposals.push({ ...id, kind: "hypothesis", ...result, entities, sourceRefs: rows.map((s) => s.sourceRef), exportDigest, expiresAt,
      risk: rule.risk, cost: { oneTimeMinutes: rule.oneTimeMinutes, upkeepMinutes: rule.upkeepMinutes } });
  }
  // Never convert minutes to money or compare foreign currencies. Settled data
  // outranks unpriced demand; use comparable observed ranges, not promised ROI.
  proposals.sort((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) || b.entities.length - a.entities.length ||
    (a.benefit.currency === b.benefit.currency ? b.benefit.low - a.benefit.low : 0) || RISK.indexOf(a.risk) - RISK.indexOf(b.risk) ||
    (a.cost.oneTimeMinutes + a.cost.upkeepMinutes) - (b.cost.oneTimeMinutes + b.cost.upkeepMinutes) || a.needCode.localeCompare(b.needCode));
  improvements.sort((a, b) => b.recoverableMinutes - a.recoverableMinutes);
  return { proposals, insufficient, improvements };
}
