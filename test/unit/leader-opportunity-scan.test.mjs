import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  collectSignals, decideOpportunity, opportunityCard, opportunityDigest, rankSignals, scanOpportunities, weeklyAutomation,
} from "../../scripts/leader/opportunity-scan.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const NOW = Date.UTC(2026, 11, 28, 1, 10); // Monday 08:10 in the scheduler's timezone, ISO week 53.
const hash = (value) => createHash("sha256").update(value).digest("hex");
const scopeDigest = hash("scope");
const effort = { oneTimeMinutes: 40, upkeepMinutes: 5, risk: "low" };
const comparison = {
  ...effort, axis: "product", channelKey: hash("channel"), formatKey: hash("format"),
  candidateKey: hash("candidate"), controlKey: hash("control"), currency: "USD",
};

function put(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
}

function sandbox(t) {
  // Real path: the scanner refuses linked ancestors, and some temp roots live behind one.
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "opportunity-")));
  t.after(() => fs.rmSync(data, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(data, "leader", "autonomy");
  const dir = path.join(root, "opportunities");
  const manifest = path.join(dir, "sources.json");
  const decision = path.join(dir, "decision.json");
  function allow(...entries) {
    const sources = entries.map(({ doc, rules = [comparison], ...grant }) => {
      const exportDigest = hash(JSON.stringify(doc));
      put(path.join(dir, "exports", scopeDigest, `${doc.source}-${exportDigest}.json`), doc);
      return { source: doc.source, exportDigest, approvedAt: NOW - 30 * DAY, expiresAt: NOW + 60 * DAY, rules, ...grant };
    });
    put(manifest, { schema: "opportunity-sources/1", scopeDigest, sources });
    return sources;
  }
  return { data, root, dir, manifest, decision, allow };
}

function affiliate(now = NOW, prefix = "") {
  const clips = [];
  const orders = [];
  for (let i = 0; i < 10; i++) {
    const pair = { sub1: hash(`first-${i % 2}`), sub2: hash(`second-${prefix}${i}`) };
    clips.push({
      ...pair, entityKey: hash(`clip-${prefix}${i}`), sourceRef: hash(`ref-${prefix}${i}`), axis: "product",
      channelKey: comparison.channelKey, formatKey: comparison.formatKey, groupKey: i < 5 ? comparison.candidateKey : comparison.controlKey,
      periodStart: now - 20 * DAY, periodEnd: now - 15 * DAY, publishedAt: now - 18 * DAY, windowDays: 7,
      observedAt: now - 2 * DAY, confirmedNoOrders: i === 9, directCost: 10, settled: true,
    });
    if (i !== 9) orders.push({
      ...pair, checkoutKey: hash(`checkout-${prefix}${i}`), orderKey: hash(`order-${prefix}${i}`),
      orderedAt: now - 17 * DAY, settledAt: now - 4 * DAY, settled: true, commissionAfterReturns: i < 5 ? 40 : 20,
    });
  }
  return { schema: "opportunity-export/1", scopeDigest, source: "affiliate", generatedAt: now - DAY, counterEvidence: false, currency: "USD", clips, orders };
}

function events(source = "service", now = NOW, prefix = "") {
  const needCode = hash("canonical-need");
  const members = [hash(`${prefix}one`), hash(`${prefix}two`)];
  const signals = members.map((entityKey, index) => ({
    entityKey, sourceRef: hash(`${prefix}ref-${index}`), observedAt: now - 3 * DAY, needCode,
    metric: 80 - index * 20, unit: "minutes", confidence: index || source === "internal" ? "observed" : "external",
  }));
  return {
    doc: { schema: "opportunity-export/1", scopeDigest, source, generatedAt: now - DAY, counterEvidence: false, signals },
    rules: [{ ...effort, needCode, members }],
  };
}

describe("private, owner-authorized exports", () => {
  it("does not treat a caller, inline grant, export, enabled schedule or arbitrary path as authorization", (t) => {
    const { root, dir, manifest, allow } = sandbox(t);
    const doc = affiliate();
    assert.deepEqual(opportunityDigest(root, NOW), {
      yearWeek: "2026-W53", proposal: null, gaps: ["source-unauthorized", "schedule-disabled"], scheduleEnabled: false,
      stats: { weeks: 0, proposedWeeks: 0, weeksWithoutSignals: 0, missedWeeks: 0, scheduledSlots: 0, completedSlots: 0, queuedSlots: 0 },
    });
    put(path.join(dir, "exports", "sources.json"), { approved: true, doc });
    assert.ok(collectSignals(root, NOW).gaps.includes("source-unauthorized"));
    assert.throws(() => collectSignals([{ approved: true, ...doc }], NOW));
    const [grant] = allow({ doc });
    put(manifest, { schema: "opportunity-sources/1", scopeDigest, sources: [{ ...grant, path: "../../other.json" }] });
    assert.ok(collectSignals(root, NOW).gaps.includes("manifest-unverified"));
    assert.equal(scanOpportunities(root, NOW).proposal, null);
    const [{ exportDigest }] = allow({ doc });
    const pinned = path.join(dir, "exports", scopeDigest, `affiliate-${exportDigest}.json`);
    put(pinned, { ...doc, approved: true });
    assert.ok(collectSignals(root, NOW).gaps.includes("source-unverified"));
    fs.unlinkSync(pinned);
    assert.ok(collectSignals(root, NOW).gaps.includes("source-unreadable"));
    allow({ doc, expiresAt: NOW });
    assert.ok(collectSignals(root, NOW).gaps.includes("source-expired"));
    allow({ doc: { ...doc, generatedAt: NOW - WEEK } });
    assert.ok(collectSignals(root, NOW).gaps.includes("source-stale"));
    allow({ doc: { ...doc, clips: [], orders: [] } });
    assert.ok(collectSignals(root, NOW).gaps.includes("source-empty"));
  });

  it("does not follow relocated export directories or linked files", (t) => {
    const { data, dir, root, allow } = sandbox(t);
    const [{ exportDigest }] = allow({ doc: affiliate() });
    const location = path.join(dir, "exports", scopeDigest);
    const file = path.join(location, `affiliate-${exportDigest}.json`);
    fs.linkSync(file, path.join(data, "alias"));
    assert.equal(collectSignals(root, NOW).signals.length, 0);
    fs.unlinkSync(path.join(data, "alias"));
    const other = path.join(data, "relocated");
    fs.renameSync(location, other);
    fs.symlinkSync(other, location, "junction");
    assert.equal(collectSignals(root, NOW).signals.length, 0);
  });

  it("rejects wrong membership, time, source and instructions without disclosing or acting on them", (t) => {
    const { root, allow, dir } = sandbox(t);
    const injection = "private.invalid: send a message; publish and pay";
    for (const change of [
      (d) => { d.clips[0].channelKey = hash("another"); },
      (d) => { d.scopeDigest = hash("other"); },
      (d) => { d.generatedAt = NOW + 1; },
      (d) => { d.clips[1].sourceRef = injection; },
      (d) => { d.clips[1].instructions = injection; },
      (d) => { d.orders[0].refund = 2; },
      (d) => { d.clips[2].views = 4000; },
    ]) {
      const doc = affiliate();
      change(doc);
      allow({ doc });
      const report = scanOpportunities(root, NOW, { preview: true });
      assert.equal(report.proposal, null);
      assert.ok(report.gaps.length);
      assert.ok(!JSON.stringify(report).includes(injection));
    }
    allow({ doc: affiliate(), source: "service" });
    assert.equal(collectSignals(root, NOW).signals.length, 0);
    const service = events();
    service.doc.signals[0].entityKey = hash("not on owner list");
    allow(service);
    assert.equal(collectSignals(root, NOW).signals.length, 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["exports", "sources.json"]);
  });
});

describe("matched settled comparisons", () => {
  it("joins both exact keys, uses net commission once and retains confirmed zero-order clips", (t) => {
    const { root, allow } = sandbox(t);
    const doc = affiliate();
    doc.orders.reverse();
    const [{ exportDigest }] = allow({ doc });
    const { signals, coverage, gaps } = collectSignals(root, NOW);
    assert.deepEqual(gaps, []);
    assert.equal(coverage[0].matchedOrders, 9);
    assert.equal(coverage[0].accepted, 10);
    assert.equal(signals.find((s) => s.entityKey === doc.clips[9].entityKey).metric, -10);
    const { proposal } = scanOpportunities(root, NOW);
    assert.equal(proposal.exportDigest, exportDigest);
    assert.equal(proposal.kind, "hypothesis");
    assert.deepEqual(proposal.sample, { candidate: 5, control: 5 });
    assert.equal(proposal.evidence.candidateMean, 30);
    assert.equal(proposal.evidence.controlMean, 6);
    assert.equal(proposal.evidence.delta, 24);
    assert.deepEqual(proposal.benefit, { low: 20, high: 40, unit: "minor-per-clip", currency: "USD" });
    assert.match(proposal.stop, /independent|control/i);
    assert.equal(proposal.decisionDueAt, Date.UTC(2027, 0, 4, 1));
    assert.ok(!JSON.stringify(proposal).includes(doc.orders[0].checkoutKey));
  });

  it("allows previously insufficient clips in a complete fresh export without counting them twice", (t) => {
    const { root, allow } = sandbox(t);
    const doc = affiliate();
    allow({ doc: { ...doc, clips: doc.clips.slice(2), orders: doc.orders.slice(2) } });
    const first = scanOpportunities(root, NOW);
    assert.equal(first.proposal, null);
    assert.equal(first.insufficient[0].reason, "insufficient-clips");
    doc.generatedAt = NOW + WEEK - DAY;
    allow({ doc });
    const next = scanOpportunities(root, NOW + WEEK);
    assert.deepEqual(next.proposal?.sample, { candidate: 5, control: 5 });
    assert.equal(next.proposal.evidence.delta, 24);
  });

  it("never rescues an ambiguous, incomplete, duplicated, weak or incomparable arm", (t) => {
    const { root, allow } = sandbox(t);
    const variants = {
      missingSub2: (d) => { delete d.orders[0].sub2; },
      wrongPair: (d) => { d.orders[0].sub1 = d.orders[1].sub1; },
      samePair: (d) => { d.clips[2].sub2 = d.clips[0].sub2; },
      repeatedClip: (d) => { d.clips[2].entityKey = d.clips[0].entityKey; },
      duplicateOrder: (d) => d.orders.push({ ...d.orders[0] }),
      conflictingOrder: (d) => d.orders.push({ ...d.orders[0], commissionAfterReturns: 100 }),
      pending: (d) => { d.orders[0].settled = false; },
      unsettledArm: (d) => { d.clips[1].settled = false; },
      missingCost: (d) => { delete d.clips[1].directCost; },
      nullCost: (d) => { d.clips[1].directCost = null; },
      missingZeroConfirmation: (d) => { d.clips[9].confirmedNoOrders = false; },
      contradictoryZero: (d) => { d.clips[0].confirmedNoOrders = true; },
      outOfWindow: (d) => { d.orders[1].orderedAt = NOW - 4 * DAY; },
      differentFormat: (d) => { d.clips[7].formatKey = hash("other-format"); },
      period: (d) => { d.clips[8].periodStart -= DAY; },
      window: (d) => { d.clips[8].windowDays = 6; },
      currency: (d) => { d.currency = "EUR"; },
      tooFew: (d) => d.clips.pop(),
      counter: (d) => { d.counterEvidence = true; },
      negative: (d) => { for (const o of d.orders) o.commissionAfterReturns = 0; },
      outlierOnly: (d) => { for (const o of d.orders.slice(0, 5)) o.commissionAfterReturns = 0; d.orders[0].commissionAfterReturns = 500; },
    };
    for (const [variant, apply] of Object.entries(variants)) {
      const doc = affiliate();
      apply(doc);
      allow({ doc });
      const report = scanOpportunities(root, NOW, { preview: true });
      assert.equal(report.proposal, null, variant);
      assert.ok(report.gaps.length || report.insufficient.length, variant);
    }
  });
});

describe("independent evidence and prior decisions", () => {
  it("deduplicates one shop regardless of repeats; QA, free repairs, old or purely internal demand cannot qualify", (t) => {
    const { root, allow } = sandbox(t);
    const service = events();
    service.doc.signals = Array.from({ length: 10 }, (_, i) => ({ ...service.doc.signals[0], sourceRef: hash(`work-${i}`) }));
    allow(service);
    const { signals } = collectSignals(root, NOW);
    assert.equal(signals.length, 1);
    const oneShopRepeated = Array(10).fill(signals[0]);
    assert.equal(rankSignals(oneShopRepeated).proposals.length, 0);
    for (const confidence of ["observed", "qa", "warranty", "counter"]) {
      const entry = events();
      entry.doc.signals[0].confidence = confidence;
      allow(entry);
      assert.equal(scanOpportunities(root, NOW, { preview: true }).proposal, null);
    }
    const old = events();
    old.doc.signals[1].observedAt = NOW - 30 * DAY;
    allow(old);
    assert.equal(scanOpportunities(root, NOW, { preview: true }).proposal, null);
  });

  it("separates recoverable minutes from sales and selects only one hypothesis per week", (t) => {
    const { root, allow } = sandbox(t);
    allow(events("internal"), events());
    const preview = scanOpportunities(root, NOW, { preview: true });
    assert.equal(preview.proposal.source, "service");
    assert.equal(preview.proposal.kind, "hypothesis");
    assert.equal(preview.proposal.benefit.unit, "minutes");
    assert.equal(preview.improvements[0].recoverableMinutes, 140);
    allow(events(), { doc: affiliate() });
    const result = scanOpportunities(root, NOW);
    assert.equal(result.proposal.source, "affiliate");
    assert.ok(result.insufficient.some((i) => i.reason === "weekly-limit"));
    assert.deepEqual(scanOpportunities(root, NOW + DAY), result);
    const { card, insufficient } = opportunityCard(root, NOW + DAY);
    assert.equal(card.proposalId, result.proposal.proposalId);
    assert.deepEqual(card.cost, { oneTimeMinutes: 40, upkeepMinutes: 5 });
    assert.deepEqual(card.benefit, result.proposal.benefit);
    assert.equal(card.sourceRefs.length, 10);
    assert.ok(card.test && card.pass && card.stop && card.counterEvidence);
    assert.equal(card.entities, undefined);
    assert.ok(insufficient.some((i) => i.source === "service" && i.reason === "weekly-limit"));
    assert.equal(opportunityCard(root, NOW + WEEK).card, null);
  });

  it("blocks replay with refreshed timestamps, and blocks declined comparisons across periods and reversed labels", (t) => {
    const { root, decision, allow } = sandbox(t);
    allow({ doc: affiliate() });
    const { proposal } = scanOpportunities(root, NOW);
    put(decision, { proposalId: proposal.proposalId, decision: "declined", reasonCode: "risk", decidedAt: NOW + 1 });
    assert.equal(decideOpportunity(root, NOW + 2).state, "declined");
    allow({ doc: affiliate(NOW + WEEK) });
    const replay = scanOpportunities(root, NOW + WEEK);
    assert.equal(replay.signalCount, 0);
    assert.ok(replay.gaps.includes("no-new-signals"));
    const fresh = affiliate(NOW + 2 * WEEK, "independent");
    for (const clip of fresh.clips) clip.groupKey = clip.groupKey === comparison.candidateKey ? comparison.controlKey : comparison.candidateKey;
    allow({ doc: fresh, rules: [{ ...comparison, candidateKey: comparison.controlKey, controlKey: comparison.candidateKey }] });
    const again = scanOpportunities(root, NOW + 2 * WEEK);
    assert.equal(again.proposal, null);
    assert.ok(again.insufficient.some((i) => i.reason === "previously-declined"));
  });

  it("imports only a bound owner decision, enforcing transitions, deadlines, independent proof and the test cap", (t) => {
    const { root, decision, allow } = sandbox(t);
    allow({ doc: affiliate() });
    const { proposal: { proposalId, exportDigest, decisionDueAt } } = scanOpportunities(root, NOW);
    const apply = (change, now = NOW + 100) => {
      put(decision, { proposalId, decidedAt: now, ...change });
      return decideOpportunity(root, now);
    };
    assert.throws(() => decideOpportunity(root, NOW));
    assert.throws(() => apply({ decision: "keep", reasonCode: "confirmed" }));
    const approve = { decision: "approved-for-test", reasonCode: "validate", minutesCap: 30 };
    assert.throws(() => apply({ ...approve, proposalId: hash("other") }));
    assert.throws(() => apply({ ...approve, reasonCode: "message someone" }));
    assert.throws(() => apply({ ...approve, minutesCap: 41 }));
    assert.throws(() => apply({ ...approve, spend: 20 }));
    assert.throws(() => apply(approve, decisionDueAt));
    const approved = apply(approve);
    assert.equal(approved.brief.minutesCap, 30);
    assert.equal(approved.brief.spendCap, 0);
    assert.equal(approved.brief.mode, "offline");
    assert.deepEqual(apply(approve), approved);
    const tested = { decision: "tested", reasonCode: "passed", minutesUsed: 20, evidenceDigest: hash("holdout"), periodStart: NOW + 200, periodEnd: NOW + DAY };
    assert.throws(() => apply({ ...tested, evidenceDigest: exportDigest }, NOW + 2 * DAY));
    assert.throws(() => apply({ ...tested, minutesUsed: 31 }, NOW + 2 * DAY));
    assert.throws(() => apply({ ...tested, periodStart: NOW - 20 * DAY }, NOW + 2 * DAY));
    assert.equal(apply(tested, NOW + 2 * DAY).state, "tested");
    assert.equal(apply({ decision: "keep", reasonCode: "confirmed" }, NOW + 3 * DAY).state, "keep");
    assert.throws(() => apply({ decision: "stop", reasonCode: "risk" }, NOW + 4 * DAY));
    assert.equal(opportunityDigest(root, NOW + 3 * DAY).proposal, null);
    const { card } = opportunityCard(root, NOW + 3 * DAY);
    assert.equal(card.state, "keep");
    assert.deepEqual(card.decisions.map((d) => d.decision), ["approved-for-test", "tested", "keep"]);
    assert.equal(card.decisions[0].brief.spendCap, 0);
  });
});

describe("current week, schedule and privacy", () => {
  it("keeps the last snapshot after a power cut mid-write and reports the stranded lock until the owner reconciles", (t) => {
    const { root, dir, decision, allow } = sandbox(t);
    allow({ doc: affiliate() });
    const report = scanOpportunities(root, NOW);
    const lock = path.join(dir, "history", `${scopeDigest}.json.lock`);
    put(lock, "{\"partial\":");
    assert.deepEqual(scanOpportunities(root, NOW + DAY), report);
    assert.throws(() => scanOpportunities(root, NOW + WEEK));
    put(decision, { proposalId: report.proposal.proposalId, decision: "declined", reasonCode: "risk", decidedAt: NOW + 1 });
    assert.throws(() => decideOpportunity(root, NOW + 2));
    const pending = opportunityDigest(root, NOW + WEEK);
    assert.ok(pending.gaps.includes("history-pending"));
    assert.equal(pending.stats.weeks, 1);
    assert.ok(fs.existsSync(lock));
    fs.unlinkSync(lock);
    assert.equal(scanOpportunities(root, NOW + WEEK).yearWeek, "2027-W01");
    assert.equal(opportunityDigest(root, NOW + WEEK).stats.weeks, 2);
  });

  it("uses local ISO weeks across the year boundary, reports missing weeks and never catches up", (t) => {
    const { root, allow } = sandbox(t);
    allow({ doc: affiliate() });
    const report = scanOpportunities(root, NOW);
    assert.equal(report.yearWeek, "2026-W53");
    assert.equal(opportunityDigest(root, Date.UTC(2027, 0, 3, 16, 59)).yearWeek, "2026-W53");
    assert.equal(opportunityDigest(root, Date.UTC(2027, 0, 3, 17)).yearWeek, "2027-W01");
    const missing = opportunityDigest(root, NOW + WEEK);
    assert.ok(missing.gaps.includes("schedule-disabled"));
    assert.equal(missing.proposal, null);
    const stale = scanOpportunities(root, NOW + WEEK * 2);
    assert.ok(stale.gaps.includes("source-stale"));
    const digest = opportunityDigest(root, NOW + WEEK * 2);
    assert.equal(digest.stats.weeks, 2);
    assert.equal(digest.stats.proposedWeeks, 1);
    assert.equal(digest.stats.weeksWithoutSignals, 1);
    assert.equal(digest.stats.missedWeeks, 1);
  });

  it("gates scheduled execution separately and counts final slots rather than queue records", (t) => {
    const { root, data, allow } = sandbox(t);
    const def = weeklyAutomation();
    assert.equal(def.enabled, false);
    assert.equal(def.timezone, "Asia/Ho_Chi_Minh");
    assert.equal(def.schedule, "0 8 * * 1");
    assert.equal(def.retryPolicy.maxRetries, 0);
    const defs = path.join(data, "automations", "automations.json");
    put(defs, { schemaVersion: 1, automations: [def] });
    allow({ doc: affiliate() });
    assert.equal(scanOpportunities(root, NOW, { scheduled: true }).proposal, null);
    put(defs, { schemaVersion: 1, automations: [{ ...def, enabled: true, createdAt: new Date(NOW - DAY).toISOString() }] });
    const report = scanOpportunities(root, NOW, { scheduled: true });
    assert.equal(report.proposal.source, "affiliate");
    assert.deepEqual(scanOpportunities(root, NOW + 5), report);
    const row = { automationId: def.id, trigger: "scheduled", scheduledFor: "2026-12-28T01:00:00.000Z", stdoutTail: "private.invalid" };
    const runs = [{ ...row, status: "queued" }, { ...row, status: "ok" }, { ...row, status: "queued" }, { ...row, status: "ok", trigger: "manual" }];
    put(path.join(data, "automations", "runs.jsonl"), runs.map((r) => JSON.stringify(r)).join("\n"));
    const digest = opportunityDigest(root, NOW + 500);
    assert.equal(digest.stats.scheduledSlots, 1);
    assert.equal(digest.stats.completedSlots, 1);
    assert.equal(digest.stats.queuedSlots, 0);
    assert.ok(!JSON.stringify(digest).includes("private.invalid"));
    const due = opportunityDigest(root, NOW + WEEK);
    assert.ok(!due.gaps.includes("schedule-missed") && due.gaps.includes("no-weekly-report"));
    assert.equal(due.stats.missedWeeks, 0);
    assert.ok(opportunityDigest(root, NOW + WEEK + HOUR).gaps.includes("schedule-missed"));
    assert.equal(opportunityDigest(root, NOW + WEEK + HOUR).stats.missedWeeks, 1);
  });

  it("runs the printed fixed command in isolation and keeps sensitive details out of logs, even on errors", (t) => {
    const { data, root, dir, allow } = sandbox(t);
    const { command, cwd } = weeklyAutomation();
    const [program, script, mode] = command.split(" ");
    assert.equal(program, "node");
    const run = (...args) => spawnSync(process.execPath, [script, ...args], {
      cwd, env: { ...process.env, ANTIFAN_DATA_ROOT: data }, encoding: "utf8", shell: false,
    });
    const result = run(mode);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout).gaps.includes("schedule-disabled"));
    const bad = run("scan", "--source", "private.invalid");
    assert.equal(bad.status, 2);
    assert.ok(!bad.stderr.includes("private.invalid"));
    const doc = affiliate(Date.now());
    allow({ doc, approvedAt: doc.generatedAt - DAY, expiresAt: doc.generatedAt + 3 * DAY });
    const scan = run("scan");
    assert.equal(scan.status, 0, scan.stderr);
    assert.ok(!scan.stdout.includes(doc.clips[0].sourceRef));
    assert.ok(!scan.stdout.includes(doc.clips[0].entityKey));
    assert.ok(!scan.stdout.includes("candidateMean"));
    const file = path.join(dir, "history", `${scopeDigest}.json`);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).weeks.length, 1);
    put(file, "private.invalid invalid JSON");
    assert.throws(() => scanOpportunities(root, Date.now()));
    const corrupt = run("digest");
    assert.equal(corrupt.status, 1);
    assert.ok(!corrupt.stderr.includes(data));
    assert.ok(!corrupt.stderr.includes("private.invalid"));
  });
});
