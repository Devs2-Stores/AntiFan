// round-assess.mjs - what the next round of a Leader job should run on: cli, tier (model), effort, brief, and whether a
// new pane beats typing into the old one.
//
// The Leader decides prompt, model and effort per round from the work itself (owner Tài, 13/12/2026: "Leader phải là
// người quyết định đưa Promt, Model, Effort tùy biến, linh động theo đánh giá công việc"). This module reads the
// evidence - the round's task text, the job's rounds and verdicts, the pane the round would land in, the Gemini quota -
// and recommends, with every reason on record. Speed facts behind it (agy turn latency p50/p90 over 9 Leader rounds,
// 13/12/2026): hydrogen-high 4/8 s, hydrogen-medium 5/17 s, neon-high 11/34 s, carbon-high 17/57 s; every family slows
// as the conversation grows (hydrogen 7 s at 40-80K tokens, 19 s past 320K). Pure apart from readAgyQuota.

import { spawnSync } from "node:child_process";
import { AGY_DEFAULT_CATALOG, DEFAULT_CATALOG, agyFailSuggestion, agyFamilyOf, agyVariant, effortRank, raiseEffort, tierForAgyModel, tierOfModel, TIER_ORDER } from "./worker-catalog.mjs";

const BRIEF_FOR_TIER = { mechanical: "fast", standard: "standard", deep: "deep" };
/** Rounds typed into one pane before a new pane is cheaper than the grown conversation. */
export const PANE_ROUNDS_BEFORE_FRESH = 3;
/** Gemini quota (percent left) under which assess warns. */
export const LOW_QUOTA_PCT = 10;
/** Owner rule 06/12/2026 (E:/Work/AGENTS.md §19): AGY first, except Shopify work, which runs on OMP Opus 5.5 high. */
export const SHOPIFY_OMP = Object.freeze({ model: "anthropic/claude-opus-5-5", effort: "high" });

/** Lowercase, no Vietnamese diacritics, đ as d: keywords match "điều tra" and "dieu tra" alike. */
export function fold(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

// Phrases (folded) that say what kind of thinking a task needs. A phrase counts once however often it appears; one right
// after "." or a path separator is a file name or folder (assets/theme.css, assets/css/), and one a negation word closely
// precedes in its clause is a guard ("không điều tra shop khác", "do not touch INP #311"), not the work.
const DEEP_SIGNALS = [
  "root cause", "nguyen nhan goc", "khong ro nguyen nhan", "chua ro nguyen nhan", "chua biet nguyen nhan", "khong biet tai sao",
  "dieu tra", "chan doan", "kaizen", "kien truc", "architecture", "redesign", "thiet ke lai", "rebuild", "dung lai tu dau",
  "refactor", "race", "flaky", "chap chon", "luc duoc luc khong", "intermittent", "khong tai hien", "memory leak", "ro ri",
  "deadlock", "crash", "hieu nang", "performance", "pagespeed", "core web vitals", "lcp", "inp", "toan bo", "nhieu module",
  "security", "bao mat",
];
const MECHANICAL_SIGNALS = [
  "push --only", "screenshot", "chup anh", "chup man hinh", "chay lai", "rerun", "re-run", "doi ten", "rename", "xoa file",
  "upload", "tai anh len", "demo data", "du lieu demo", "nhap du lieu", "chay gate", "qa_validate", "chay test", "run test",
  "sao chep", "di chuyen file", "move file", "thay link", "doi link", "thay anh", "doi anh", "doi chu", "chinh ta", "typo",
];
const STANDARD_SIGNALS = [
  "css", "padding", "margin", "font", "mau sac", "color", "settings", "setting", "locale", "ban dich", "translation",
  "responsive", "mobile", "hien thi", "an hien", "da biet nguyen nhan", "known cause", "sua loi", "fix", "bug",
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const phraseRe = new Map();
// Folded, so ambiguous words stay out: "dung" is both đừng and dùng, "cam" both cấm and cảm.
const NEGATIONS = new Set(["khong", "not", "never", "no", "dont", "don't"]);
const NEGATION_WORDS_BEFORE = 3;
/** Whether one of the few words before `at`, in the same clause, is a negation. */
function negated(folded, at) {
  const clause = folded.slice(0, at).split(/[\n,.;:!?()[\]]/).at(-1);
  return clause.split(/\s+/).filter(Boolean).slice(-NEGATION_WORDS_BEFORE).some((w) => NEGATIONS.has(w));
}
function hits(folded, phrases) {
  return phrases.filter((p) => {
    if (!phraseRe.has(p)) phraseRe.set(p, new RegExp(`(?<![a-z0-9_./\\\\])${escapeRe(p)}(?![a-z0-9_])`, "g"));
    for (const m of folded.matchAll(phraseRe.get(p))) if (!negated(folded, m.index)) return true;
    return false;
  });
}

/**
 * The task part of a round prompt: what follows its last "# Việc" heading (the worker header before it is the same for
 * every round), without the blocks dispatch adds (brief, report contract, earlier-round context and carry-over, Agy
 * progress protocol, action caps). A hand-written followup has no such heading and is all task.
 */
export function taskTextOf(prompt) {
  // Templates check out with CRLF (core.autocrlf) and Windows editors may rewrite the file: read lines alike.
  let text = String(prompt ?? "").replace(/\r\n/g, "\n");
  const start = text.indexOf("<!-- leader-brief:start -->");
  const end = start >= 0 ? text.indexOf("<!-- leader-brief:end -->", start) : -1;
  if (end >= 0) text = text.slice(0, start) + text.slice(end + "<!-- leader-brief:end -->".length);
  const at = text.lastIndexOf("\n# Việc\n");
  if (at >= 0) text = text.slice(at + "\n# Việc\n".length);
  for (const cut of ["\n# Report (bắt buộc)", "\n# Bối cảnh vòng trước", "\n# Điền sẵn từ vòng trước", "\n# Nhật ký tiến độ", "\n# GIỚI HẠN HÀNH ĐỘNG"]) {
    const i = text.indexOf(cut);
    if (i >= 0) text = text.slice(0, i);
  }
  return text.trim();
}

/**
 * `agy usage` lines are "<family>\t<Weekly|Five Hour> Limit Remaining\t<N%|disabled>\t<ISO reset>". Returns
 * { gemini: { weekly, fiveHour, weeklyResetAt, fiveHourResetAt }, claudeGpt: {...} } with percents as numbers (null
 * for disabled/unknown), or null when nothing parses.
 */
export function parseAgyUsage(text) {
  const out = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const family = /^gemini/i.test(cols[0]) ? "gemini" : /claude|gpt/i.test(cols[0]) ? "claudeGpt" : null;
    const window = /weekly/i.test(cols[1]) ? "weekly" : /five hour/i.test(cols[1]) ? "fiveHour" : null;
    if (!family || !window) continue;
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(cols[2]);
    const disabled = /^disabled$/i.test(cols[2]);
    const num = pct ? Number(pct[1]) : null;
    if (!disabled && (num === null || !Number.isFinite(num) || num < 0 || num > 100)) continue;
    out[family] ??= { weekly: null, fiveHour: null, weeklyResetAt: null, fiveHourResetAt: null };
    out[family][window] = disabled ? null : num;
    out[family][`${window}ResetAt`] = cols[3] || null;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Run `<bin> usage` (15 s cap; agy.exe needs no shell, an npm .cmd/.bat shim does). { ok: true, quota } or
 * { ok: false, error }; never throws.
 */
export function readAgyQuota({ run = spawnSync, bin = "agy" } = {}) {
  try {
    const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const r = run(shim ? `"${bin}"` : bin, ["usage"], { encoding: "utf8", timeout: 15000, windowsHide: true, shell: shim });
    if (r.error) return { ok: false, error: r.error.message };
    const quota = parseAgyUsage(r.stdout);
    if (!quota) return { ok: false, error: `agy usage printed nothing parseable (exit ${r.status ?? "?"})` };
    if (r.signal) return { ok: false, error: `agy usage terminated by signal ${r.signal}` };
    if (r.status !== 0) return { ok: false, error: `agy usage exited with status ${r.status ?? "?"}` };
    return { ok: true, quota };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * The pane a followup would be typed into: the latest live (not dead) round on `worker`, how many rounds that pane has
 * taken since it was launched (its last fresh round), and its model. Null when the worker has no such round.
 */
export function paneOf(job, worker) {
  if (!worker) return null;
  const onWorker = (job.rounds ?? []).filter((r) => r.worker?.terminal === worker && !r.deadAt);
  const last = onWorker.at(-1);
  if (!last) return null;
  const launchIdx = onWorker.map((r) => r.mode).lastIndexOf("fresh");
  return {
    round: last.n,
    cli: last.worker?.cli === "agy" ? "agy" : "omp",
    model: last.worker?.model ?? null,
    tier: last.worker?.tier ?? null,
    rounds: launchIdx >= 0 ? onWorker.length - launchIdx : onWorker.length,
  };
}

/**
 * Where the job shows it is Shopify work: its shop host, its title, the worker's folder (`cwd`, else the job's stored
 * one), an earlier round dispatched for that reason, the task text. Empty when nowhere.
 */
export function shopifyEvidence(job, task = "", cwd = null) {
  const where = [];
  const shop = String(job?.subject?.shop ?? "");
  if (/\.myshopify\.com$/i.test(shop)) where.push(`shop ${shop}`);
  if (/shopify/i.test(String(job?.subject?.title ?? ""))) where.push("job title");
  const folder = cwd ?? job?.cwd ?? null;
  if (folder && /shopify/i.test(String(folder))) where.push(`folder ${folder}`);
  if ((job?.rounds ?? []).some((r) => /shopify/i.test(String(r.worker?.reason ?? "")))) where.push("an earlier round's reason");
  if (/shopify/i.test(task)) where.push("task text");
  return where;
}

const rank = (tier) => TIER_ORDER.indexOf(tier);

/**
 * Recommend cli, tier, model, effort, brief and pane mode for the next round.
 *  job        the job.json object
 *  kind       work | followup | close | review
 *  worker     the terminal the round would go to (null: a new one)
 *  prompt     the round prompt text ("" when it is not written yet)
 *  paneAlive  "alive" | "gone" | "unknown" for `worker`'s pane
 *  quota      parseAgyUsage output, or null when not read
 *  agyMissing why the agy CLI cannot run here (checkAgyAvailability), or null when it can
 *  cwd        the worker's folder the dispatch will pass (null: the job's stored one), read for Shopify work
 * Returns { recommend: { cli, cliReason, tier, model, effort, afterFail, brief, mode, resume }, signals, reasons,
 * warnings }. cliReason (why omp, for dispatch --reason) is null on agy. On omp, model is null (dispatch takes the omp
 * catalog's tier model) and effort is what the task asks beyond the tier's own (null: the tier's), never set on a
 * followup typed into a live pane, which keeps its own; afterFail says the tier climbed after a FAIL, where an omp
 * dispatch applies its own FAIL suggestion. Shopify work (shopifyEvidence) runs on omp with SHOPIFY_OMP named outright
 * on a new pane, whatever the tier the task reads as (the tier still sets the brief): a followup goes into the pane only
 * when that pane runs the Shopify model and its round did not FAIL; after a FAIL the effort goes one level above the
 * higher of SHOPIFY_OMP's and the failed round's.
 */
export function assessRound({ job, kind, worker = null, prompt = "", paneAlive = "unknown", quota = null, agyMissing = null, cwd = null }) {
  const reasons = [];
  const warnings = [];
  const work = kind === "work" || kind === "followup";
  const task = taskTextOf(prompt);
  const folded = fold(task);
  const signals = {
    taskChars: task.length,
    deep: hits(folded, DEEP_SIGNALS),
    mechanical: hits(folded, MECHANICAL_SIGNALS),
    standard: hits(folded, STANDARD_SIGNALS),
  };
  let tier;
  let effort;
  let model = null;
  const fail = work ? agyFailSuggestion(job) : null;
  if (fail) signals.afterFail = { fromRound: fail.fromRound, failed: fail.failed, ran: fail.ran };
  const shopify = shopifyEvidence(job, task, cwd);
  // Shopify work keeps its model; after a FAIL only the effort climbs, one level above the higher of the rule's and the
  // failed round's own when that round ran the Shopify model.
  const shopifyEffort = !fail
    ? SHOPIFY_OMP.effort
    : raiseEffort(fail.ran.model === SHOPIFY_OMP.model && effortRank(fail.ran.effort) > effortRank(SHOPIFY_OMP.effort) ? fail.ran.effort : SHOPIFY_OMP.effort);
  if (kind === "close") {
    tier = "mechanical";
    reasons.push("a close round follows its template (re-check the guard, post the approved note and Stage): tier mechanical, no brief");
  } else if (kind === "review") {
    // A review exists to catch what the author missed (diff against the issue, measurements redone): it needs the
    // judgment of hydrogen-high, which turns no slower than hydrogen-medium (p50 4 s vs 5 s).
    tier = "standard";
    reasons.push("a review round judges another worker's diff and measurements against the issue: tier standard, no brief");
  } else if (fail?.tier) {
    ({ tier, model, effort } = fail);
    if (!shopify.length) reasons.push(`round ${fail.fromRound} FAILed (${fail.failed.join(", ")}) on ${fail.ran.model ?? "an unknown model"}: one tier and one effort up (${model})`);
  } else {
    if (fail && !shopify.length) warnings.push(`round ${fail.fromRound} FAILed on ${fail.ran.model ?? "an unknown model"}, which no tier serves: assessed from the task alone`);
    if (!task) warnings.push("no task text to read (the round prompt is missing or empty): standard is a guess, write the prompt first");
    if (signals.deep.length) {
      tier = "deep";
      reasons.push(`the task needs deep reasoning: ${signals.deep.slice(0, 5).join(", ")}`);
      if (signals.deep.length >= 3) {
        effort = "xhigh";
        reasons.push(`${signals.deep.length} deep signals: effort xhigh`);
      }
    } else if (signals.mechanical.length && !signals.standard.length && task.length < 1500) {
      tier = "mechanical";
      reasons.push(`a mechanical task (${signals.mechanical.slice(0, 5).join(", ")}) of ${task.length} chars`);
      if (task.length < 400) {
        effort = "low";
        reasons.push("short and fully spelled out: effort low");
      }
    } else {
      tier = "standard";
      reasons.push(
        signals.standard.length
          ? `a targeted change (${signals.standard.slice(0, 5).join(", ")}) with no sign of an unknown cause`
          : "no deep or mechanical signal: the standard tier fits a task with a known shape",
      );
    }
  }
  // What the task itself asks of the effort (null: the tier's own), before any model is picked: an omp round's --effort.
  const taskEffort = fail?.tier ? null : (effort ?? null);
  const t = AGY_DEFAULT_CATALOG.tiers[tier];
  if (!model) {
    const family = agyFamilyOf(t.model)?.family;
    model = (effort && family && agyVariant(family, effort)) || t.model;
    effort = agyFamilyOf(model)?.effort ?? t.effort;
  }
  const brief = work ? BRIEF_FOR_TIER[tier] : "none";

  let cli = "agy";
  let cliReason = null;
  const gemini = quota?.gemini ?? null;
  if (shopify.length) {
    signals.shopify = shopify;
    cli = "omp";
    cliReason = `Shopify work (${shopify.join(", ")}): owner rule 06/12/2026 runs it on omp ${SHOPIFY_OMP.model} (E:/Work/AGENTS.md §19)`;
    reasons.push(`${cliReason}; ${fail?.tier ? `tier ${tier}, one above the failed round's,` : `the task reads as tier ${tier}, which`} sets the brief`);
    if (fail) reasons.push(`round ${fail.fromRound} FAILed (${fail.failed.join(", ")}) on ${fail.ran.model ?? "an unknown model"}${fail.ran.effort ? ` effort ${fail.ran.effort}` : ""}: ${SHOPIFY_OMP.model} at effort ${shopifyEffort}`);
  } else if (agyMissing) {
    cli = "omp";
    cliReason = `agy unavailable: ${agyMissing}`;
    reasons.push(`${cliReason}: the round runs on omp at the same tier`);
  } else if (gemini) {
    signals.quota = gemini;
    const empty = [gemini.weekly === 0 ? `weekly 0% until ${gemini.weeklyResetAt ?? "?"}` : null, gemini.fiveHour === 0 ? `5-hour 0% until ${gemini.fiveHourResetAt ?? "?"}` : null].filter(Boolean);
    if (empty.length) {
      cli = "omp";
      cliReason = `agy Gemini quota spent (${empty.join(", ")})`;
      reasons.push(`${cliReason}: the round runs on omp at the same tier`);
    } else {
      const low = [gemini.weekly, gemini.fiveHour].filter((p) => typeof p === "number" && p < LOW_QUOTA_PCT);
      if (low.length) warnings.push(`agy Gemini quota is low (weekly ${gemini.weekly ?? "?"}%, 5-hour ${gemini.fiveHour ?? "?"}%; weekly resets ${gemini.weeklyResetAt ?? "?"}): keep rounds small, and move to --cli omp when it runs out`);
    }
  }

  // Where the round goes. A followup typed into the pane skips the re-read of the job; a new pane is faster per turn once
  // the conversation is long, and the only way to another model or effort (a live pane keeps what it was launched with).
  const ompShopify = cli === "omp" && shopify.length > 0;
  let mode = "fresh";
  let resume = false;
  const pane = kind === "followup" ? paneOf(job, worker) : null;
  if (pane) {
    signals.pane = { ...pane, alive: paneAlive };
    const sameCli = pane.cli === cli;
    const recorded = TIER_ORDER.includes(pane.tier) ? pane.tier : null;
    const byModel = pane.cli === "agy" ? tierForAgyModel(pane.model) : tierOfModel(DEFAULT_CATALOG, pane.model);
    const paneTier = pane.cli === "agy" ? (byModel ?? recorded) : ([recorded, byModel].filter(Boolean).sort((a, b) => rank(b) - rank(a))[0] ?? null);
    const newModel = cli === "agy" ? model : `the omp ${tier} tier`;
    if (paneAlive === "gone") {
      resume = sameCli;
      reasons.push(`the pane of ${worker} is closed: a new pane${resume ? " resumes its conversation (--resume)" : ""}`);
    } else if (!sameCli) {
      reasons.push(`${worker} runs ${pane.cli}, the round runs ${cli}: a new pane`);
    } else if (pane.rounds >= PANE_ROUNDS_BEFORE_FRESH) {
      reasons.push(`${worker} has taken ${pane.rounds} rounds since it started: its long conversation slows every turn, so a new clean pane (the prompt lists the round-1 prompt and the reports)`);
    } else if (ompShopify) {
      // Shopify work keeps one model whatever the tier: the pane on it takes the followup, unless its round FAILed there
      // (a live pane keeps the effort it was launched with, and the round needs it raised).
      if (pane.model === SHOPIFY_OMP.model && !fail) {
        mode = "followup";
        reasons.push(`${worker} (${pane.model}, round ${pane.round}) already holds the job on the Shopify model: type the followup into it`);
      } else {
        resume = true;
        reasons.push(
          pane.model === SHOPIFY_OMP.model
            ? `round ${fail.fromRound} FAILed on ${worker}: a new pane on ${SHOPIFY_OMP.model} at effort ${shopifyEffort} resumes the conversation (--resume); a live pane keeps its effort`
            : `${worker} runs ${pane.model ?? "an unknown model"}, Shopify work runs on ${SHOPIFY_OMP.model}: a new pane that resumes the conversation (--resume)`,
        );
      }
    } else if (paneTier && rank(paneTier) >= rank(tier) && (!fail?.tier || (cli === "agy" && pane.model === model))) {
      mode = "followup";
      model = pane.model;
      effort = (cli === "agy" ? agyFamilyOf(pane.model)?.effort : null) ?? effort;
      reasons.push(`${worker} (${pane.model}, round ${pane.round}) already holds the job and serves tier ${tier}: type the followup into it`);
    } else {
      resume = true;
      reasons.push(
        fail?.tier && paneTier && rank(paneTier) >= rank(tier)
          ? `round ${fail.fromRound} FAILed on ${worker}: a new pane on ${newModel} with the effort raised resumes the conversation (--resume); a live pane keeps its effort`
          : `${worker} runs ${pane.model ?? "an unknown model"}${paneTier ? ` (tier ${paneTier})` : ""}, below what the round needs: a new pane on ${newModel} that resumes the conversation (--resume)`,
      );
    }
  }
  const shopifyModel = ompShopify && mode !== "followup";
  const recommend = {
    cli,
    cliReason,
    tier,
    model: cli === "agy" ? model : shopifyModel ? SHOPIFY_OMP.model : null,
    effort: cli === "agy" ? effort : mode === "followup" ? null : shopifyModel ? shopifyEffort : taskEffort,
    afterFail: Boolean(fail?.tier),
    brief,
    mode,
    resume,
  };
  return { recommend, signals, reasons, warnings };
}
