#!/usr/bin/env node
// Offline only. ANTIFAN_DATA_ROOT is the owner's absolute, private data root.
// Usage: node scripts/leader/opportunity-scan.mjs preview|scan|scheduled|digest|card|decide|recipe
// `recipe` prints CreateAutomationInput. It never installs or enables anything.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { authorization, collect, grantGap, rankSignals, signalKey } from "./opportunity-evidence.mjs";
import {
  HOUR, WEEK, automationStatus, check, digest, fields, hash, privateDir, readBytes, readHistory,
  timestamp, updateHistory, weekAt, weeklyAutomation,
} from "./opportunity-storage.mjs";

export { rankSignals, weeklyAutomation };

// All API roots are <data root>/leader/autonomy, not user-selected input files.
export function collectSignals(root, cutoff = Date.now()) {
  check(timestamp(cutoff));
  const dir = privateDir(root);
  const auth = authorization(dir);
  const history = auth.scopeDigest ? readHistory(dir, auth.scopeDigest) : { weeks: [] };
  return collect(dir, auth, history, cutoff);
}

function empty(now, gaps) {
  return { yearWeek: weekAt(now).yearWeek, createdAt: now, proposal: null, signalCount: 0,
    gaps, coverage: [], improvements: [], insufficient: [], observations: [] };
}

function evaluate(dir, auth, history, now) {
  const { yearWeek, slot } = weekAt(now);
  const last = history.weeks.at(-1);
  check(!last || last.createdAt <= now, "clock-regression");
  if (last?.yearWeek === yearWeek) return last;
  const { signals, coverage, gaps } = collect(dir, auth, history, now);
  const { proposals, insufficient, improvements } = rankSignals(signals);
  const [best, ...rest] = proposals;
  for (const { source, needCode } of rest) insufficient.push({ source, needCode, reason: "weekly-limit" });
  const proposal = best ? {
    ...best, proposalId: hash([auth.scopeDigest, yearWeek, best.source, best.needCode, best.exportDigest]),
    state: "proposed", decisionDueAt: Math.min(slot + WEEK, best.expiresAt),
  } : null;
  return { yearWeek, createdAt: now, proposal, signalCount: signals.length, gaps, coverage, improvements, insufficient,
    // Consume only evidence behind the published hypothesis. A later, independently
    // approved export may complete an underpowered arm; never pool two exports.
    observations: signals.filter(s => s.source === best?.source && s.needCode === best.needCode)
      .map(s => [signalKey(s), s.observedAt]) };
}

export function scanOpportunities(root, now = Date.now(), { preview = false, scheduled = false } = {}) {
  const dir = privateDir(root);
  const { yearWeek, slot } = weekAt(now);
  if (scheduled) {
    const schedule = automationStatus(root, now);
    if (!schedule.enabled) return empty(now, ["schedule-disabled", ...schedule.gaps]);
    if (now < slot || now >= slot + HOUR) return empty(now, ["schedule-missed"]);
  }
  const auth = authorization(dir);
  if (!auth.scopeDigest || !auth.sources.length) return empty(now, auth.gaps);
  const history = readHistory(dir, auth.scopeDigest);
  if (preview || history.weeks.at(-1)?.yearWeek === yearWeek) return evaluate(dir, auth, history, now);
  return updateHistory(dir, auth.scopeDigest, (current) => {
    // Re-read under the lock: neither a competing manual scan nor a replaced
    // owner manifest may change the approval behind this week's publication.
    const active = authorization(dir);
    check(active.scopeDigest === auth.scopeDigest && active.sources.length, "grant-changed");
    const result = evaluate(dir, active, current, now);
    if (current.weeks.at(-1)?.yearWeek !== yearWeek) current.weeks.push(result);
    return result;
  });
}

const REASONS = {
  declined: ["risk", "cost", "insufficient", "not-needed", "obligation"],
  "approved-for-test": ["validate"], tested: ["passed", "failed", "inconclusive"],
  keep: ["confirmed"], stop: ["risk", "cost", "failed", "inconclusive", "not-needed"],
};
const NEXT = { proposed: ["declined", "approved-for-test"], "approved-for-test": ["tested"], tested: ["keep", "stop"] };
const DECISION = ["proposalId", "decision", "reasonCode", "decidedAt"];

function transition(input, proposal, previous, createdAt, now) {
  const { decision, reasonCode, decidedAt } = input;
  check(NEXT[proposal.state]?.includes(decision) && REASONS[decision].includes(reasonCode), "invalid-decision");
  check(timestamp(decidedAt) && decidedAt <= now && decidedAt >= (previous?.decidedAt ?? createdAt), "invalid-decision-time");
  if (decision === "approved-for-test") {
    check(fields(input, [...DECISION, "minutesCap"]) && Number.isInteger(input.minutesCap) &&
      input.minutesCap > 0 && input.minutesCap <= proposal.cost.oneTimeMinutes && now < proposal.decisionDueAt, "invalid-cap-or-deadline");
    // A bounded problem statement, never a job dispatch, purchase or grant.
    return { ...input, brief: {
      caseKey: hash([proposal.proposalId, "holdout"]), mode: "offline", minutesCap: input.minutesCap, spendCap: 0,
      dueAt: proposal.decisionDueAt, test: proposal.test, pass: proposal.pass, stop: proposal.stop,
    } };
  }
  if (decision === "tested") {
    const { evidenceDigest, periodStart, periodEnd, minutesUsed } = input;
    const evidence = proposal.evidence;
    check(fields(input, [...DECISION, "evidenceDigest", "periodStart", "periodEnd", "minutesUsed"]) &&
      digest(evidenceDigest) && evidenceDigest !== proposal.exportDigest && timestamp(periodStart) && timestamp(periodEnd) &&
      periodStart < periodEnd && periodEnd <= decidedAt && decidedAt <= previous.brief.dueAt &&
      (!evidence.periodStart || periodEnd <= evidence.periodStart || periodStart >= evidence.periodEnd) &&
      Number.isInteger(minutesUsed) && minutesUsed > 0 && minutesUsed <= previous.brief.minutesCap, "invalid-holdout");
  } else {
    check(fields(input, DECISION) && (decision !== "keep" || previous.reasonCode === "passed"), "invalid-outcome");
  }
  return input;
}

// Decisions come exclusively from a separate owner file. No flags, signal
// fields or automation prompts are interpreted as an approval or a reason.
export function decideOpportunity(root, now = Date.now()) {
  check(timestamp(now));
  const dir = privateDir(root);
  const { scopeDigest } = authorization(dir);
  check(digest(scopeDigest), "source-unauthorized");
  return updateHistory(dir, scopeDigest, (history) => {
    const input = JSON.parse(readBytes(path.join(dir, "decision.json"), 4096));
    check(digest(input?.proposalId), "invalid-decision");
    const week = history.weeks.find((w) => w.proposal?.proposalId === input.proposalId);
    check(week, "unknown-proposal");
    const proposal = week.proposal;
    const previous = history.decisions.findLast((d) => d.proposalId === proposal.proposalId);
    const inputDigest = hash(input);
    if (previous?.inputDigest === inputDigest) return previous;
    if (input.decision === "approved-for-test") {
      const auth = authorization(dir);
      check(auth.scopeDigest === scopeDigest && auth.sources.some((grant) => grant.source === proposal.source &&
        grant.exportDigest === proposal.exportDigest && !grantGap(grant, now)), "source-unauthorized");
    }
    const next = transition(input, proposal, previous, week.createdAt, now);
    proposal.state = next.decision;
    const event = { ...next, state: next.decision, inputDigest };
    history.decisions.push(event);
    return event;
  });
}

function summary(proposal) {
  if (!proposal) return null;
  const { proposalId, source, needCode, state, decisionDueAt, sample } = proposal;
  return { proposalId, source, needCode, state, decisionDueAt, sample };
}

// A read never catches up a missing week. The bounded scheduler ledger is
// counted separately from durable private weeks (including manual runs).
export function opportunityDigest(root, asOf = Date.now()) {
  const dir = privateDir(root);
  const { yearWeek, slot } = weekAt(asOf);
  const auth = authorization(dir);
  const schedule = automationStatus(root, asOf, true);
  const gaps = new Set([...auth.gaps, ...schedule.gaps]);
  if (!schedule.enabled) gaps.add("schedule-disabled");
  for (const grant of auth.sources) {
    const gap = grantGap(grant, asOf);
    if (gap) gaps.add(gap);
  }
  const history = auth.scopeDigest ? readHistory(dir, auth.scopeDigest) : { weeks: [] };
  const weeks = history.weeks.filter((w) => w.createdAt <= asOf);
  const latest = weeks.at(-1);
  const current = latest?.yearWeek === yearWeek ? latest : null;
  if (auth.scopeDigest && fs.existsSync(path.join(dir, "history", `${auth.scopeDigest}.json.lock`))) gaps.add("history-pending");
  if (!current) {
    // A scheduled run is accepted until slot + HOUR; only a closed window is a miss.
    if (schedule.currentSlot === "queued") gaps.add("schedule-queued");
    else if (schedule.enabled && asOf >= slot + HOUR) gaps.add("schedule-missed");
    if (auth.sources.length) gaps.add("no-weekly-report");
  } else {
    for (const gap of current.gaps) gaps.add(gap);
    if (!current.proposal && current.insufficient.length) gaps.add(current.insufficient[0].reason);
  }
  let proposal = null;
  const candidate = current?.proposal;
  if (candidate?.state === "proposed") {
    const grant = auth.sources.find((item) => item.source === candidate.source);
    if (candidate.decisionDueAt <= asOf) gaps.add("decision-expired");
    else if (!grant || grantGap(grant, asOf) || grant.exportDigest !== candidate.exportDigest) gaps.add("source-unverified");
    else proposal = summary(candidate);
  }
  const expected = weeks.length ? (slot - weekAt(weeks[0].createdAt).slot) / WEEK + Number(asOf >= slot + HOUR || !!current) : 0;
  const stats = { weeks: weeks.length, proposedWeeks: weeks.filter((w) => w.proposal).length,
    weeksWithoutSignals: weeks.filter((w) => w.signalCount === 0).length, missedWeeks: Math.max(0, expected - weeks.length), ...schedule.stats };
  return { yearWeek, proposal, gaps: [...gaps], stats, scheduleEnabled: schedule.enabled };
}

// The owner's private card for the current week: need, evidence and counter-evidence,
// coverage, costs, benefit range, risk, test, pass/stop criteria, deadline and decisions.
// A manual owner view only; the scheduled command never prints evidence.
export function opportunityCard(root, asOf = Date.now()) {
  const dir = privateDir(root);
  const { yearWeek } = weekAt(asOf);
  const { scopeDigest } = authorization(dir);
  check(digest(scopeDigest), "source-unauthorized");
  const history = readHistory(dir, scopeDigest);
  const week = history.weeks.findLast((w) => w.createdAt <= asOf);
  if (week?.yearWeek !== yearWeek) {
    return { yearWeek, card: null, gaps: ["no-weekly-report"], insufficient: [], coverage: [], improvements: [] };
  }
  const { proposal, gaps, insufficient, coverage, improvements } = week;
  let card = null;
  if (proposal) {
    // Allowlist: entity keys and grant internals stay in the private history only.
    const { proposalId, source, needCode, kind, state, sample, evidence, counterEvidence, benefit, cost, risk,
      test, pass, stop, decisionDueAt, exportDigest, sourceRefs } = proposal;
    const decisions = history.decisions.filter((d) => d.proposalId === proposalId)
      .map(({ decision, reasonCode, decidedAt, brief }) => ({ decision, reasonCode, decidedAt, ...(brief && { brief }) }));
    card = { proposalId, source, needCode, kind, state, sample, evidence, counterEvidence, benefit, cost, risk,
      test, pass, stop, decisionDueAt, exportDigest, sourceRefs, decisions };
  }
  return { yearWeek, card, gaps, insufficient, coverage, improvements };
}

const COMMANDS = ["preview", "scan", "scheduled", "digest", "card", "decide", "recipe"];
const USAGE = `Usage: node scripts/leader/opportunity-scan.mjs ${COMMANDS.join("|")}`;

export function main(argv) {
  const [command] = argv;
  if (argv.length !== 1 || !COMMANDS.includes(command)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    let result;
    if (command === "recipe") result = weeklyAutomation();
    else {
      const base = process.env.ANTIFAN_DATA_ROOT;
      check(base && path.isAbsolute(base), "invalid-root");
      const root = path.join(base, "leader", "autonomy");
      if (command === "digest") result = opportunityDigest(root);
      else if (command === "card") result = opportunityCard(root);
      else if (command === "decide") {
        const { proposalId, state } = decideOpportunity(root);
        result = { proposalId, state };
      } else {
        const scan = scanOpportunities(root, Date.now(), { scheduled: command === "scheduled", preview: command === "preview" });
        result = { yearWeek: scan.yearWeek, signalCount: scan.signalCount, proposal: summary(scan.proposal), gaps: scan.gaps,
          insufficient: scan.insufficient.map(({ reason }) => reason) };
      }
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch {
    // Automation retains stdout/stderr. Never echo paths, JSON fragments or free text.
    process.stderr.write("Opportunity scan refused. Check the private root, grants, history lock and owner decision.\n");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
