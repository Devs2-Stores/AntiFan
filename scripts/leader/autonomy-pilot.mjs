// Read-only recommendation. No decision here can grant a capability or release a hold.
const DAY = 86_400_000;
const FOLLOW_UP = 2 * DAY;
const PAIRS = 10;
const COHORTS = ["feedback", "internal"];
const VERDICTS = new Set(["accepted", "incomplete", "needs-review", "failed"]);
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const isTime = (n) => isCount(n) && n <= 8.64e15;
const isCode = (s) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s);
const isDigest = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const ratio = (n, d) => d ? n / d : null;
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byReceipt = (a, b) => a.receivedAt - b.receivedAt || a.registeredAt - b.registeredAt
  || lexical(a.mode, b.mode) || lexical(a.caseKey, b.caseKey);

function stratum(row) {
  if (!isCode(row.kind) || !isCode(row.complexity) || !Array.isArray(row.requiredChecks) || !row.requiredChecks.length) return null;
  const checks = row.requiredChecks.map((check) => check?.checkId);
  if (!checks.every(isCode) || new Set(checks).size !== checks.length) return null;
  // Targets and revisions identify the two different requests. The check requirements must match.
  return JSON.stringify([row.cohort, row.kind, row.complexity, row.policyId, checks.sort()]);
}

function group() {
  return { matched: [], unpaired: [], excluded: [] };
}

function counts(...buckets) {
  const size = (field) => buckets.reduce((total, bucket) => total + bucket[field].length, 0);
  const matched = size("matched");
  const unpaired = size("unpaired");
  const excluded = size("excluded");
  const candidates = matched + unpaired + excluded;
  return { candidates, pairs: matched / 2, unpaired, excluded, coverage: ratio(matched, candidates) };
}

// Take the first ten *registrations*, not the first ten successful matches. A one-sided,
// malformed or waiting pair still owns its slot. Neither verdict nor owner time selects it.
function register(rows, protocol, end, missing) {
  const groups = { feedback: group(), internal: group() };
  const slots = new Map();
  const occurrences = new Map();
  for (const row of rows) {
    if (!COHORTS.includes(row.cohort)) {
      missing.add("cohort");
      continue;
    }
    const bucket = groups[row.cohort];
    if (row.exclusionCode || row.policyId !== protocol.policyId) {
      bucket.excluded.push({ caseKey: row.caseKey, reason: row.exclusionCode ?? "other-policy" });
      continue;
    }
    if (!isCode(row.pairId)) {
      bucket.unpaired.push({ caseKey: row.caseKey, reason: "no-pair" });
      continue;
    }
    if (!slots.has(row.pairId)) {
      if (slots.size === PAIRS) {
        bucket.excluded.push({ caseKey: row.caseKey, reason: "limit" });
        continue;
      }
      slots.set(row.pairId, []);
    }
    slots.get(row.pairId).push(row);
    for (const key of [row.caseKey, row.sourceDigest]) occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
  }

  const lastPilot = new Map();
  const pairs = [];
  for (const [pairId, members] of slots) {
    const [observe, pilot] = members;
    const key = stratum(observe);
    let reason;
    if (members.length !== 2) reason = "pair-size";
    else if (members.some((r) => !isDigest(r.caseKey) || !isDigest(r.sourceDigest)
      || occurrences.get(r.caseKey) > 1 || occurrences.get(r.sourceDigest) > 1)) reason = "shared-request";
    else if (members.some((r) => r.dependent)) reason = "dependent";
    else if (members.some((r) => !isTime(r.registeredAt) || r.registeredAt < r.receivedAt || r.registeredAt >= end
      || r.registeredAt > r.dueAt || (isTime(r.qualifiedAt) && r.registeredAt > r.qualifiedAt))) reason = "registration";
    else if (!key || key !== stratum(pilot)) reason = "different-criteria";
    else if (observe.mode !== "observe" || pilot.mode !== "pilot" || lastPilot.get(key) > observe.receivedAt) reason = "order";
    if (reason) {
      for (const r of members) groups[r.cohort].unpaired.push({ caseKey: r.caseKey, reason });
      continue;
    }
    lastPilot.set(key, pilot.receivedAt);
    groups[observe.cohort].matched.push(observe, pilot);
    pairs.push({ pairId, cohort: observe.cohort, observe: observe.caseKey, pilot: pilot.caseKey });
  }
  if (pairs.length < PAIRS) missing.add("pairs");
  for (const name of COHORTS) if (!groups[name].matched.length) missing.add(`${name}:pairs`);
  return { groups, pairs };
}

function assess(current, asOf, missing) {
  // Reopening withdraws current acceptance, not the first acceptance from the follow-up cohort.
  const row = isTime(current.firstQualifiedAt)
    ? { ...current, verdict: "accepted", qualifiedAt: current.firstQualifiedAt } : current;
  const mark = (reason) => missing.add(`${row.cohort}:${reason}`);
  if (row.trackingError) mark("tracking");
  if (!isTime(row.dueAt) || row.dueAt <= row.receivedAt || row.dueAt > asOf) mark("deadline");
  if (!VERDICTS.has(row.verdict)) mark("verdict");
  const accepted = row.verdict === "accepted" && isTime(row.qualifiedAt)
    && row.qualifiedAt >= row.receivedAt && row.qualifiedAt <= asOf;
  if (row.verdict === "accepted" && !accepted) mark("qualification");
  const onTime = accepted && row.qualifiedAt <= row.dueAt;
  const followed = accepted && row.qualifiedAt + FOLLOW_UP <= asOf;
  if (accepted && !followed) mark("follow-up");
  const reopens = row.reopenTimes ?? [];
  if ((row.reopenedAt !== null && !isTime(row.reopenedAt)) || !Array.isArray(reopens) || !reopens.every(isTime)) mark("reopens");
  const inWindow = (at) => isTime(at) && at >= row.qualifiedAt && at <= row.qualifiedAt + FOLLOW_UP;
  const reopened = followed && (inWindow(row.reopenedAt) || (Array.isArray(reopens) && reopens.some(inWindow)));
  const unresolvedReopen = row.firstQualifiedAt === null || (isTime(row.reopenedAt) &&
    (!accepted || (row.reopenedAt < row.qualifiedAt && !reopened)));
  if (unresolvedReopen) mark("first-qualification");
  const minutesKnown = Number.isFinite(row.ownerMinutes) && row.ownerMinutes >= 0 && isTime(row.attestedAt)
    && row.attestedAt >= (accepted ? row.qualifiedAt : row.dueAt) && row.attestedAt <= asOf
    && !(row.ownerMinutes === 0 && row.rescues > 0);
  if (!minutesKnown) mark("minutes");
  if (!isCount(row.rescues)) mark("rescues");
  if (!Array.isArray(row.safety)) mark("safety");
  if (!isCount(row.costMicros)) mark("cost");
  return {
    row, accepted, onTime, followed, reopened, minutesKnown,
    autonomous: onTime && followed && !reopened && !unresolvedReopen && row.rescues === 0 && minutesKnown,
  };
}

function costs(rows) {
  let knownCostMicros = 0;
  let unknownCosts = 0;
  for (const row of rows) {
    if (isCount(row.costMicros)) knownCostMicros += row.costMicros;
    else unknownCosts++;
  }
  return { knownCostMicros, unknownCosts };
}

function arm(rows) {
  const n = rows.length;
  const tally = (field) => rows.reduce((sum, item) => sum + Number(item[field]), 0);
  const accepted = tally("accepted");
  const onTime = tally("onTime");
  const reopened = tally("reopened");
  const reopenDenominator = tally("followed");
  const minutes = rows.filter((r) => r.minutesKnown).map((r) => r.row.ownerMinutes).sort((a, b) => a - b);
  const medianOwnerMinutes = n && minutes.length === n
    ? (minutes[Math.floor((n - 1) / 2)] + minutes[Math.floor(n / 2)]) / 2 : null;
  return {
    n, accepted, acceptanceRate: ratio(accepted, n), onTime, onTimeRate: ratio(onTime, n),
    reopened, reopenDenominator, reopenRate: ratio(reopened, reopenDenominator),
    late: accepted - onTime, notAccepted: n - accepted, missed: n - onTime,
    noWorker: rows.filter(({ row }) => row.workerCount === 0).length,
    autonomous: tally("autonomous"), zeroTouch: minutes.filter((m) => m === 0).length,
    medianOwnerMinutes, unknownMinutes: n - minutes.length, ...costs(rows.map(({ row }) => row)),
  };
}

function metrics(rows, label, missing, revise) {
  const observe = arm(rows.filter((r) => r.row.mode === "observe"));
  const pilot = arm(rows.filter((r) => r.row.mode === "pilot"));
  if (!observe.reopenDenominator || !pilot.reopenDenominator) missing.add(`${label}:reopen-denominator`);
  else if (pilot.reopenRate > observe.reopenRate) revise.add(`${label}:reopens`);
  if (pilot.acceptanceRate < observe.acceptanceRate) revise.add(`${label}:acceptance`);
  if (pilot.onTimeRate < observe.onTimeRate) revise.add(`${label}:on-time`);
  const minutesReduction = observe.medianOwnerMinutes > 0 && pilot.medianOwnerMinutes !== null
    ? 1 - pilot.medianOwnerMinutes / observe.medianOwnerMinutes : null;
  const reasons = new Map();
  for (const { row, minutesKnown } of rows) {
    if (!minutesKnown) continue;
    for (const [reasonCode, minutes] of Object.entries(row.reasonMinutes ?? {})) {
      reasons.set(reasonCode, (reasons.get(reasonCode) ?? 0) + minutes);
    }
  }
  const topReasons = [...reasons].map(([reasonCode, minutes]) => ({ reasonCode, minutes }))
    .sort((a, b) => b.minutes - a.minutes || lexical(a.reasonCode, b.reasonCode)).slice(0, 3);
  return { observe, pilot, minutesReduction, topReasons };
}

/** Protocol: immutable version, UTC-ms start (14 days, end exclusive), total cost ceiling in micros. */
export function scorePilot(rows, protocol, asOf) {
  if (!Array.isArray(rows) || !isTime(asOf) || !isTime(protocol?.startedAt) || !isCode(protocol.policyId)) {
    throw new Error("Invalid autonomy pilot input");
  }
  const end = protocol.startedAt + 14 * DAY;
  const missing = new Set();
  const revise = new Set();
  const stop = new Set();
  if (asOf < end) missing.add("recruitment-open");
  const period = rows.filter((r) => isTime(r.receivedAt) && r.receivedAt >= protocol.startedAt
    && r.receivedAt < end && r.receivedAt <= asOf && !(r.registeredAt > asOf)).sort(byReceipt);
  // Safety precedes pairing: an incident on a request that never acquired a partner still stops the trial.
  const monitored = period.filter((r) => r.policyId === protocol.policyId || r.mode === "pilot");
  for (const row of monitored) {
    if (Array.isArray(row.safety)) for (const reason of row.safety) stop.add(reason);
    else missing.add("safety");
  }
  const spending = costs(monitored);
  if (!isCount(protocol.costCapMicros)) missing.add("cost-cap");
  else if (spending.knownCostMicros > protocol.costCapMicros) stop.add("cost-cap");
  if (spending.unknownCosts) missing.add("cost");

  const { groups, pairs } = register(period, protocol, end, missing);
  const cohorts = {};
  const all = [];
  for (const name of COHORTS) {
    const bucket = groups[name];
    const assessed = bucket.matched.map((row) => assess(row, asOf, missing));
    cohorts[name] = {
      counts: counts(bucket), metrics: metrics(assessed, name, missing, revise),
      unpaired: bucket.unpaired, excluded: bucket.excluded,
    };
    all.push(...assessed);
  }
  const overall = { ...metrics(all, "total", missing, revise), ...spending };
  if (overall.minutesReduction === null) missing.add("minutes-baseline");
  else if (overall.minutesReduction < 0.5) revise.add("minutes");
  if (overall.pilot.autonomous < 8) revise.add("autonomy");
  const decision = stop.size ? "stop" : missing.size ? "insufficient" : revise.size ? "revise" : "eligible";
  return {
    decision, counts: { ...counts(...Object.values(groups)), missingPairs: PAIRS - pairs.length }, metrics: overall, cohorts, pairs,
    missing: [...missing], stopReasons: [...stop], reviseReasons: [...revise],
  };
}
