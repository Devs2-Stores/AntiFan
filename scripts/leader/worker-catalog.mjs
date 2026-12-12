// worker-catalog.mjs - the models a Leader may start a worker on, what each costs, and the tier guidance.
//
// The Leader picks the model AND the reasoning effort of every work round itself (owner Tài, 30/11/2026): the tiers
// below only recommend a model and suggest an effort for a kind of work, they never bind. What the tool enforces is
// that the choice is explicit and on record: a work/followup dispatch names --tier or --model, the effort is resolved,
// and a model that costs money (or whose cost nobody knows) carries a --reason. Anthropic models are in the plan
// ("included"); aibox/qwen3.8-flash is pay-per-use ("paid").
//
// One source of truth: DEFAULT_CATALOG below, merged with the optional machine file catalogFile() (the AntiFan config
// folder that also holds leader-terminals.json). That file has the same shape; its models are merged by id and its
// tiers by name, so it can add a model or move a tier without restating the rest. Pure apart from reading that file.

import * as fs from "node:fs";
import * as path from "node:path";
import { stripThinkingLevel, thinkingLevelOf } from "./worker-model.mjs";

/** The thinking levels omp accepts (`omp --help`, omp 19.3.0: `--thinking=<value>`). */
export const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];
/** The ordered levels; `auto` lets OMP decide and has no rank. */
const EFFORT_RANK = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const TIER_ORDER = ["mechanical", "standard", "deep"];
export const COST_CLASSES = ["included", "paid"];
export const WORKER_CLIS = ["omp", "agy"];
export const DEFAULT_WORKER_CLI = "agy";
const MODEL_ID = /^[A-Za-z0-9._/:~-]+$/;
const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";

const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/**
 * Models `agy --model <id>` resolves directly (`agy models`, 13/12/2026: 14 Gemini ids). The effort is part of the id
 * (gemini-4-<family>-<effort>), so no --effort/--thinking flag reaches agy: dispatch --effort picks the variant of the
 * family instead. An id agy does not know makes `agy -i` fall back to "Orchestrator (Neon)" (a two-phase Neon XHigh
 * planner + executor), which cost ~9 min per small round. Hydrogen is the fast family, Carbon the middle one, Neon the
 * deepest. Turn latency p50/p90 over 9 Leader rounds (13/12/2026): hydrogen-high 4/8 s, hydrogen-medium 5/17 s,
 * neon-high 11/34 s, neon-medium 13/30 s, neon-xhigh 13/39 s, carbon-medium 13/38 s, carbon-high 17/57 s,
 * orchestrator-neon 13/45 s: carbon is no faster than neon, so the standard tier runs hydrogen. Every family slows as
 * the conversation grows (hydrogen 7 s at 40-80K tokens, 19 s past 320K).
 */
const agyModel = (id, effort, strengths) => ({ id, provider: "google", cost: "included", effort, strengths });
export const AGY_DEFAULT_CATALOG = Object.freeze({
  models: [
    agyModel("gemini-4-hydrogen-low", "low", "fastest, least thinking: reruns, file moves, one-line edits the task spells out"),
    agyModel("gemini-4-hydrogen-medium", "medium", "fast: mechanical edits, gates, screenshots, close/review rounds (turn p50 5 s)"),
    agyModel("gemini-4-hydrogen-high", "high", "fast and careful: known-cause fixes, scripted checks, CSS/settings/script changes (turn p50 4 s)"),
    agyModel("gemini-4-hydrogen-xhigh", "xhigh", "fast family at its most careful: standard work that FAILed once"),
    agyModel("gemini-4-carbon-low", "low", "middle family, light thinking (no faster per turn than neon)"),
    agyModel("gemini-4-carbon-medium", "medium", "middle family: small known-cause fixes (turn p50 13 s)"),
    agyModel("gemini-4-carbon-high", "high", "middle family: targeted fixes (turn p50 17 s, slower than neon-high)"),
    agyModel("gemini-4-neon-low", "low", "deep family, light thinking: wide reading with simple edits"),
    agyModel("gemini-4-neon-medium", "medium", "deep family: multi-file implementation (turn p50 13 s)"),
    agyModel("gemini-4-neon-high", "high", "deep: root-cause-unknown bugs, architecture, Kaizen work (turn p50 11 s)"),
    agyModel("gemini-4-neon-xhigh", "xhigh", "deepest: hardest root-cause bugs and architecture, deep work that FAILed (turn p50 13 s)"),
    agyModel("gemini-pro-orchestrator-neon", "high", "Orchestrator Neon: two-phase plan+execute, slowest per round; only for long multi-step work"),
    agyModel("gemini-pro-orchestrator", "high", "Orchestrator Carbon: multi-step plan+execute work"),
    agyModel("gemini-pro-orchestrator-argon", "high", "Orchestrator Argon: multi-step plan+execute work"),
  ],
  tiers: {
    mechanical: { model: "gemini-4-hydrogen-medium", effort: "medium", examples: "fast edits, gates, screenshots, close/review rounds" },
    standard: { model: "gemini-4-hydrogen-high", effort: "high", examples: "known-cause fixes, targeted script/CSS/settings changes" },
    deep: { model: "gemini-4-neon-high", effort: "high", examples: "deep diagnosis, multi-module Kaizen, root-cause-unknown bugs" },
  },
});

/** Thinking levels per model as `omp models find` lists them on this machine (30/11/2026). */
export const DEFAULT_CATALOG = Object.freeze({
  models: [
    {
      id: "anthropic/claude-haiku-5-5",
      provider: "anthropic",
      cost: "included",
      efforts: ANTHROPIC_EFFORTS,
      strengths: "fast: push --only, screenshots, running existing gates or e2e scripts, demo data entry, close rounds",
    },
    {
      id: "anthropic/claude-sonnet-5-5",
      provider: "anthropic",
      cost: "included",
      efforts: ANTHROPIC_EFFORTS,
      strengths: "a fix whose cause is known, small CSS, settings or locale work that follows an existing pattern",
    },
    {
      id: "anthropic/claude-opus-5-5",
      provider: "anthropic",
      cost: "included",
      efforts: ANTHROPIC_EFFORTS,
      strengths: "redesign and design QA, bugs whose root cause is unknown, AntiFan/Core/hook code",
    },
    {
      id: "aibox/qwen3.8-flash",
      provider: "aibox",
      cost: "paid",
      efforts: ["minimal", "low", "medium", "high"],
      strengths: "narrow, fully specified tasks (did a stores data task well on 29/11/2026, drifted on an open-ended e2e rerun); pay-per-use, e.g. while Anthropic is blocked",
    },
  ],
  tiers: {
    mechanical: { model: "anthropic/claude-haiku-5-5", effort: "low", examples: "push --only, screenshots, run existing gates/e2e scripts, demo data entry, close rounds" },
    standard: { model: "anthropic/claude-sonnet-5-5", effort: "medium", examples: "fix with a known cause, small CSS, settings/locale following an existing pattern" },
    deep: { model: "anthropic/claude-opus-5-5", effort: "high", examples: "redesign or design QA surfaces, root-cause-unknown bugs, AntiFan/Core/hook code" },
  },
});

/** `<ANTIFAN_CONFIG_DIR | ANTIFAN_DATA_ROOT/config>/leader-worker-models.json`: this machine's additions to the catalog. */
export function catalogFile(env = process.env) {
  const configDir = env.ANTIFAN_CONFIG_DIR || path.join(env.ANTIFAN_DATA_ROOT || DEFAULT_DATA_ROOT, "config");
  return path.join(configDir, "leader-worker-models.json");
}

const providerOfId = (id) => (id.includes("/") ? id.slice(0, id.indexOf("/")).toLowerCase() : null);

function checkModel(entry, where) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${where} must be an object`);
  if (typeof entry.id !== "string" || !MODEL_ID.test(entry.id)) throw new Error(`${where}.id must be a plain model id like anthropic/claude-sonnet-5-5`);
  if (entry.cost !== undefined && !COST_CLASSES.includes(entry.cost)) throw new Error(`${where}.cost must be ${COST_CLASSES.join(" or ")}`);
  if (entry.efforts !== undefined && (!Array.isArray(entry.efforts) || !entry.efforts.length || entry.efforts.some((e) => !EFFORT_LEVELS.includes(e)))) {
    throw new Error(`${where}.efforts must list thinking levels omp accepts (${EFFORT_LEVELS.join(", ")})`);
  }
}

/**
 * The catalog in force: DEFAULT_CATALOG with the machine file merged over it. A file that exists but cannot be used
 * throws: a broken catalog must stop the dispatch rather than quietly start workers on models nobody chose.
 */
export function loadCatalog(file = catalogFile()) {
  const models = DEFAULT_CATALOG.models.map((m) => ({ ...m, efforts: [...m.efforts] }));
  const tiers = Object.fromEntries(Object.entries(DEFAULT_CATALOG.tiers).map(([k, v]) => [k, { ...v }]));
  let override = false;
  let text = null;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw new Error(`cannot read the model catalog ${file}: ${e.message}`);
  }
  if (text !== null) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw new Error(`the model catalog ${file} is not JSON: ${e.message}`);
    }
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the file must hold an object with models and/or tiers");
      if (raw.models !== undefined && !Array.isArray(raw.models)) throw new Error("models must be an array");
      for (const [i, entry] of (raw.models ?? []).entries()) {
        checkModel(entry, `models[${i}]`);
        const at = models.findIndex((m) => m.id === entry.id);
        if (at >= 0) models[at] = { ...models[at], ...entry };
        else models.push({ ...entry });
      }
      if (raw.tiers !== undefined && (!raw.tiers || typeof raw.tiers !== "object" || Array.isArray(raw.tiers))) throw new Error("tiers must be an object keyed by tier");
      for (const [name, value] of Object.entries(raw.tiers ?? {})) {
        if (!TIER_ORDER.includes(name)) throw new Error(`tiers.${name} is not a tier (${TIER_ORDER.join(", ")})`);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`tiers.${name} must be an object`);
        tiers[name] = { ...tiers[name], ...value };
      }
    } catch (e) {
      throw new Error(`the model catalog ${file} is unusable: ${e.message}`);
    }
    override = true;
  }
  for (const m of models) {
    if (!m.cost) throw new Error(`the model catalog ${file} gives ${m.id} no cost (${COST_CLASSES.join(" or ")})`);
    if (!m.provider) m.provider = providerOfId(m.id);
  }
  for (const name of TIER_ORDER) {
    const t = tiers[name];
    const entry = models.find((m) => m.id === t.model);
    if (!entry) throw new Error(`the model catalog ${file}: tier ${name} recommends ${t.model}, which is not in its models`);
    if (!EFFORT_LEVELS.includes(t.effort) || effortProblem(entry, t.effort)) throw new Error(`the model catalog ${file}: tier ${name} suggests effort ${t.effort}, which ${t.model} does not take`);
  }
  return { file, override, models, tiers };
}

/** The catalog entry of `model` (exact id), or null for a model outside the catalog. */
export function catalogEntry(catalog, model) {
  return catalog.models.find((m) => m.id === model) ?? null;
}

/** The highest tier that recommends `model`, or null when no tier does. */
export function tierOfModel(catalog, model) {
  return [...TIER_ORDER].reverse().find((t) => catalog.tiers[t]?.model === model) ?? null;
}

const tierRank = (tier) => TIER_ORDER.indexOf(tier);
export const effortRank = (level) => EFFORT_RANK.indexOf(level);

/** The tier above `tier`; the top tier stays where it is. */
export function nextTier(tier) {
  const i = tierRank(tier);
  return i < 0 ? null : TIER_ORDER[Math.min(i + 1, TIER_ORDER.length - 1)];
}

/** One thinking level above `level` (max stays max); null for auto or an unknown level. */
export function raiseEffort(level) {
  const i = effortRank(level);
  return i < 0 ? null : EFFORT_RANK[Math.min(i + 1, EFFORT_RANK.length - 1)];
}

/** Why `entry` cannot run at `effort`, or null. off and auto are always accepted; a model outside the catalog is never judged. */
export function effortProblem(entry, effort) {
  if (!EFFORT_LEVELS.includes(effort)) return `${effort} is not a thinking level omp accepts (${EFFORT_LEVELS.join(", ")})`;
  if (!entry?.efforts?.length || effort === "off" || effort === "auto" || entry.efforts.includes(effort)) return null;
  return `${entry.id} takes thinking levels ${entry.efforts.join(", ")} (omp models find), not ${effort}`;
}

/** `effort` moved to the nearest level `entry` takes: the highest one not above it, else its lowest. */
function clampEffort(entry, effort) {
  if (!effortProblem(entry, effort)) return effort;
  const ranked = entry.efforts.filter((e) => effortRank(e) >= 0).sort((a, b) => effortRank(a) - effortRank(b));
  return [...ranked].reverse().find((e) => effortRank(e) <= effortRank(effort)) ?? ranked[0];
}

const higherEffort = (a, b) => (effortRank(b) > effortRank(a) ? b : a);

/**
 * What the next work round should run after a FAIL: the latest work/followup round that ran (dead rounds never ran),
 * when any recorded verification of it is FAIL, suggests the tier above the one it ran on (its recorded tier, or the
 * tier its model is recommended for when that is higher) and an effort above the one it ran with. Null when the latest
 * round did not fail. `tier` is null when the failed round ran a model no tier recommends: there is nothing to climb.
 */
export function failSuggestion(catalog, job) {
  const last = [...(job.rounds ?? [])].reverse().find((r) => (r.kind === "work" || r.kind === "followup") && !r.deadAt);
  if (!last) return null;
  const failed = Object.entries(last.verification ?? {}).filter(([, v]) => v?.status === "FAIL").map(([k]) => k);
  if (!failed.length) return null;
  const ran = { tier: last.worker?.tier ?? null, model: last.worker?.model ?? null, effort: last.worker?.effort ?? null };
  const recorded = TIER_ORDER.includes(ran.tier) ? ran.tier : null;
  const byModel = tierOfModel(catalog, ran.model);
  const from = [recorded, byModel].filter(Boolean).sort((a, b) => tierRank(b) - tierRank(a))[0] ?? null;
  const base = { fromRound: last.n, failed, ran };
  if (!from) return { ...base, tier: null, model: null, effort: null };
  const tier = nextTier(from);
  const model = catalog.tiers[tier].model;
  const raised = raiseEffort(ran.effort);
  const effort = clampEffort(catalogEntry(catalog, model), raised ? higherEffort(catalog.tiers[tier].effort, raised) : catalog.tiers[tier].effort);
  return { ...base, tier, model, effort };
}

/** The tiers, one line each, for a refusal or a listing. */
export function tierLines(catalog) {
  return TIER_ORDER.map((t) => {
    const x = catalog.tiers[t];
    return `${t}: ${x.model} (${catalogEntry(catalog, x.model)?.cost ?? "?"}), effort ${x.effort} suggested - ${x.examples ?? ""}`.trim();
  });
}

const fail = (code, message, extra = {}) => ({ ok: false, code, message, extra });
/** What a refusal lists so the Leader can choose without opening the catalog. */
const listingOf = (catalog) => ({ tiers: tierLines(catalog), models: catalog.models.map((m) => `${m.id} (${m.cost})`), catalog: catalog.file });
/** --reason on one line; "" when absent or blank. */
const oneLine = (reason) => (typeof reason === "string" ? reason.replace(/\s+/g, " ").trim() : "");

/**
 * The model and effort a round starts with, and where each came from. Inputs are the raw flags (undefined when absent),
 * the round kind and the FAIL suggestion of the job. A work/followup round needs --tier or --model, or a FAIL suggestion
 * to apply; close and review rounds default to the mechanical tier. The effort comes from --effort, else a `:level`
 * suffix on --model, else the tier suggestion. A paid model, or one outside the catalog, needs a reason.
 * Returns { ok: true, choice } or { ok: false, code: "USAGE", message, extra }.
 */
export function resolveChoice({ catalog, kind, tier, model, effort, reason, suggestion = null }) {
  const work = kind === "work" || kind === "followup";
  const listing = listingOf(catalog);
  if (tier !== undefined && !TIER_ORDER.includes(String(tier))) return fail("USAGE", `--tier must be ${TIER_ORDER.join(", ")}`, listing);
  const level = effort === undefined ? undefined : String(effort).toLowerCase();
  if (level !== undefined && !EFFORT_LEVELS.includes(level)) return fail("USAGE", `--effort ${String(effort)} is not a thinking level omp accepts: ${EFFORT_LEVELS.join(", ")}`, listing);
  const raw = model === undefined ? null : String(model);
  const modelId = raw === null ? null : stripThinkingLevel(raw);
  if (raw !== null && (!modelId || modelId.startsWith("-") || !MODEL_ID.test(modelId))) {
    return fail("USAGE", `--model "${raw}" is not a plain model id: pass one like aibox/qwen3.8-flash (no spaces, quotes or flags around it)`, listing);
  }
  const suffixLevel = raw === null ? null : thinkingLevelOf(raw);
  const suffixEffort = EFFORT_LEVELS.includes(suffixLevel) ? suffixLevel : null;
  let picked = null;
  if (tier !== undefined) picked = { tier: String(tier), tierSource: "flag" };
  else if (model === undefined && work && suggestion?.tier) picked = { tier: suggestion.tier, tierSource: "after-fail" };
  else if (!work) picked = { tier: "mechanical", tierSource: "kind-default" };
  if (!picked && model === undefined) {
    const failed = suggestion ? ` Round ${suggestion.fromRound} FAILed on ${suggestion.ran.model ?? "an unknown model"}, which no tier recommends, so there is no tier to climb to.` : "";
    const byCost = (cost) => catalog.models.filter((m) => m.cost === cost).map((m) => m.id).join(", ");
    return fail(
      "USAGE",
      `pick the worker's model: pass --tier ${TIER_ORDER.join("|")} (its recommended model and suggested effort) or --model <id> --effort <level>; nothing falls back to the session default.${failed} Tiers are guidance: ${tierLines(catalog).join("; ")}. Included in the plan: ${byCost("included")}; paid per use (needs --reason): ${byCost("paid") || "none"}`,
      listing,
    );
  }
  const choice = { tier: picked?.tier ?? null, tierSource: picked?.tierSource ?? null };
  if (model !== undefined) Object.assign(choice, { model: modelId, modelSource: "flag" });
  else Object.assign(choice, { model: catalog.tiers[choice.tier].model, modelSource: "tier" });
  if (level !== undefined) Object.assign(choice, { effort: level, effortSource: "flag" });
  else if (suffixEffort) Object.assign(choice, { effort: suffixEffort, effortSource: "model-suffix" });
  else if (choice.tierSource === "after-fail") Object.assign(choice, { effort: suggestion.effort, effortSource: "after-fail" });
  else if (choice.tier) Object.assign(choice, { effort: catalog.tiers[choice.tier].effort, effortSource: "tier" });
  else return fail("USAGE", `--model ${choice.model} needs --effort <level> (${EFFORT_LEVELS.join(", ")}), a :level suffix, or --tier for its suggested effort: the effort is chosen per task, never left to the session default`, listing);
  const entry = catalogEntry(catalog, choice.model);
  // A suggested effort (tier or after-fail) fits itself to the model; an effort the Leader typed is judged as typed.
  if (choice.effortSource === "tier" || choice.effortSource === "after-fail") choice.effort = clampEffort(entry, choice.effort);
  const problem = effortProblem(entry, choice.effort);
  if (problem) return fail("USAGE", `--effort: ${problem}`, listing);
  choice.cost = entry?.cost ?? "unknown";
  const why = oneLine(reason);
  if (choice.cost !== "included" && !why) {
    return fail(
      "USAGE",
      choice.cost === "paid"
        ? `${choice.model} is paid per use while the Anthropic models are included in the plan: pick an included one, or pass --reason "<why this round needs the paid model>" (stored on the round)`
        : `${choice.model} is not in the model catalog (${catalog.file}), so its cost is unknown: pass --reason "<why this model>" (stored on the round), or add it to the catalog with its cost`,
      listing,
    );
  }
  if (why) choice.reason = why;
  return { ok: true, choice };
}

const AGY_VARIANT_ID = /^gemini-4-(hydrogen|carbon|neon)(?:-(low|medium|high|xhigh))?$/;
const AGY_NAME_EFFORT = /(?:^|-)(minimal|low|medium|high|xhigh|max)$/;
const agyEntry = (id) => AGY_DEFAULT_CATALOG.models.find((m) => m.id === id) ?? null;

/** `{ family, effort }` of a gemini-4 Agy id (effort null for a bare family such as gemini-4-neon); null for any other id. */
export function agyFamilyOf(id) {
  const m = AGY_VARIANT_ID.exec(String(id ?? ""));
  return m ? { family: m[1], effort: m[2] ?? null } : null;
}

/** The efforts agy publishes `family` at, lowest first. */
export function agyEffortsOf(family) {
  return AGY_DEFAULT_CATALOG.models
    .map((m) => agyFamilyOf(m.id))
    .filter((f) => f?.family === family && f.effort)
    .map((f) => f.effort)
    .sort((a, b) => effortRank(a) - effortRank(b));
}

/** The Agy id of `family` at `effort`, or null when agy does not publish that variant. */
export function agyVariant(family, effort) {
  const id = `gemini-4-${family}-${effort}`;
  return agyEntry(id) ? id : null;
}

/** The variant of `family` nearest `effort`: the highest one not above it, else its lowest one. */
function nearestAgyVariant(family, effort) {
  const levels = agyEffortsOf(family);
  if (!levels.length) return null;
  return agyVariant(family, [...levels].reverse().find((e) => effortRank(e) <= effortRank(effort)) ?? levels[0]);
}

/**
 * The tier an Agy model serves: the tier that recommends it, else by family (neon deep, carbon standard, hydrogen
 * standard from effort high up and mechanical below). Null for orchestrators and ids outside the gemini-4 families.
 */
export function tierForAgyModel(id) {
  const exact = [...TIER_ORDER].reverse().find((t) => AGY_DEFAULT_CATALOG.tiers[t].model === id);
  if (exact) return exact;
  const f = agyFamilyOf(id);
  if (!f?.effort) return null;
  if (f.family === "neon") return "deep";
  if (f.family === "carbon") return "standard";
  return effortRank(f.effort) >= effortRank("high") ? "standard" : "mechanical";
}

/**
 * failSuggestion for Agy: after a FAIL on the latest work/followup round, the tier above the one it ran on (its recorded
 * tier, or tierForAgyModel when higher) and an effort above the one it ran with, as the nearest variant of that tier's
 * family (a FAIL on deep gemini-4-neon-high suggests gemini-4-neon-xhigh). Null when that round did not fail; tier null
 * when it ran a model no tier serves.
 */
export function agyFailSuggestion(job) {
  const last = [...(job.rounds ?? [])].reverse().find((r) => (r.kind === "work" || r.kind === "followup") && !r.deadAt);
  if (!last) return null;
  const failed = Object.entries(last.verification ?? {}).filter(([, v]) => v?.status === "FAIL").map(([k]) => k);
  if (!failed.length) return null;
  const ran = { tier: last.worker?.tier ?? null, model: last.worker?.model ?? null, effort: last.worker?.effort ?? null };
  const base = { fromRound: last.n, failed, ran };
  const from = [TIER_ORDER.includes(ran.tier) ? ran.tier : null, tierForAgyModel(ran.model)].filter(Boolean).sort((a, b) => tierRank(b) - tierRank(a))[0] ?? null;
  if (!from) return { ...base, tier: null, model: null, effort: null };
  const tier = nextTier(from);
  const t = AGY_DEFAULT_CATALOG.tiers[tier];
  const raised = raiseEffort(ran.effort);
  const family = agyFamilyOf(t.model)?.family;
  const model = (family && nearestAgyVariant(family, raised ? higherEffort(t.effort, raised) : t.effort)) || t.model;
  return { ...base, tier, model, effort: agyFamilyOf(model)?.effort ?? t.effort };
}

/** What an Agy refusal lists so the Leader can choose without opening the catalog. */
function agyListing() {
  return {
    cli: "agy",
    tiers: TIER_ORDER.map((t) => {
      const x = AGY_DEFAULT_CATALOG.tiers[t];
      return `${t}: ${x.model} (included) - ${x.examples}`;
    }),
    models: AGY_DEFAULT_CATALOG.models.map((m) => `${m.id} (${m.cost})`),
  };
}

const agyVariantList = (family) => agyEffortsOf(family).map((e) => `gemini-4-${family}-${e}`).join(", ");

/**
 * The model and effort of an Agy round and where each came from. Agy takes the effort as part of the id, so --effort
 * (or a :LEVEL suffix) picks a variant: with --tier the variant of the tier's family (--tier deep --effort xhigh runs
 * gemini-4-neon-xhigh), with a bare family (--model gemini-4-hydrogen --effort low) that family's. A full id already
 * names its effort, so a different --effort is refused rather than recorded unapplied; orchestrators and ids outside
 * the list have no variants. A work/followup round names --tier or --model, or takes the FAIL suggestion
 * (agyFailSuggestion): nothing falls back to a default model, the assess command recommends one per round. Close and
 * review rounds default to tier mechanical. A named model records the tier it serves (tierForAgyModel, tierSource
 * "model"). An id outside the list has an unknown cost and needs --reason.
 * Returns { ok: true, choice } or { ok: false, code: "USAGE", message, extra }.
 */
export function resolveAgyChoice({ kind, tier, model, effort, reason, suggestion = null }) {
  const work = kind === "work" || kind === "followup";
  const listing = agyListing();
  if (tier !== undefined && !TIER_ORDER.includes(String(tier))) return fail("USAGE", `--tier must be ${TIER_ORDER.join(", ")}`, listing);
  const level = effort === undefined ? undefined : String(effort).toLowerCase();
  if (level !== undefined && !EFFORT_LEVELS.includes(level)) return fail("USAGE", `--effort ${String(effort)} is not a known effort level (${EFFORT_LEVELS.join(", ")})`, listing);
  const raw = model === undefined ? null : String(model);
  const modelId = raw === null ? null : stripThinkingLevel(raw);
  if (raw !== null && (!modelId || modelId.startsWith("-") || !MODEL_ID.test(modelId))) {
    return fail("USAGE", `--model "${raw}" is not a plain model id: pass one like gemini-4-neon-high (no spaces, quotes or flags around it)`, listing);
  }
  const suffixLevel = raw === null ? null : thinkingLevelOf(raw);
  const wanted = level ?? (EFFORT_LEVELS.includes(suffixLevel) ? suffixLevel : undefined);
  const wantedSource = level !== undefined ? "flag" : "model-suffix";
  let picked = null;
  if (tier !== undefined) picked = { tier: String(tier), tierSource: "flag" };
  else if (!work) picked = { tier: "mechanical", tierSource: "kind-default" };
  else if (model === undefined && suggestion?.tier) picked = { tier: suggestion.tier, tierSource: "after-fail" };
  if (!picked && model === undefined) {
    const failed = suggestion ? ` Round ${suggestion.fromRound} FAILed on ${suggestion.ran.model ?? "an unknown model"}, which no tier serves, so there is no tier to climb to.` : "";
    return fail(
      "USAGE",
      `pick the Agy worker's model for this round: --tier ${TIER_ORDER.join("|")} [--effort ${agyEffortsOf("hydrogen").join("|")}] or --model <id>; nothing falls back to a default model.${failed} The assess command recommends tier, effort and brief from the task, the job's rounds and the Gemini quota. Tiers: ${listing.tiers.join("; ")}`,
      listing,
    );
  }
  const choice = {};
  if (model !== undefined) {
    const f = agyFamilyOf(modelId);
    if (f && !f.effort) {
      if (wanted === undefined) return fail("USAGE", `--model ${modelId} names a family, not a model: add --effort ${agyEffortsOf(f.family).join("|")} (agy runs ${agyVariantList(f.family)})`, listing);
      const id = agyVariant(f.family, wanted);
      if (!id) return fail("USAGE", `agy publishes ${f.family} at ${agyEffortsOf(f.family).join(", ")}, not ${wanted}: pass one of ${agyVariantList(f.family)}`, listing);
      Object.assign(choice, { model: id, modelSource: "flag", effort: wanted, effortSource: wantedSource });
    } else if (f) {
      if (wanted !== undefined && wanted !== f.effort) {
        const id = agyVariant(f.family, wanted);
        return fail("USAGE", `--model ${modelId} already runs at effort ${f.effort} (agy takes the effort in the id), so ${wanted} would not apply: pass ${id ? `--model ${id}` : `one of ${agyVariantList(f.family)}`}`, listing);
      }
      Object.assign(choice, { model: modelId, modelSource: "flag", effort: f.effort, effortSource: wanted !== undefined ? wantedSource : "model-name" });
    } else {
      const entry = agyEntry(modelId);
      const fixed = entry?.effort ?? AGY_NAME_EFFORT.exec(modelId)?.[1] ?? null;
      if (wanted !== undefined && wanted !== fixed) {
        return fail("USAGE", `${modelId} has no effort variants in agy (${fixed ? `it runs at ${fixed}` : "its effort is unknown"}), so --effort ${wanted} would not apply: drop --effort, or pick a gemini-4 model whose id names the effort (${agyVariantList("neon")})`, listing);
      }
      Object.assign(choice, { model: modelId, modelSource: "flag", effort: fixed, effortSource: fixed ? (entry?.effort ? "catalog" : "model-name") : null });
    }
  } else if (picked.tierSource === "after-fail" && wanted === undefined) {
    Object.assign(choice, { model: suggestion.model, modelSource: "tier", effort: suggestion.effort, effortSource: "after-fail" });
  } else {
    const t = AGY_DEFAULT_CATALOG.tiers[picked.tier];
    const family = agyFamilyOf(t.model)?.family ?? null;
    if (wanted === undefined) {
      Object.assign(choice, { model: t.model, modelSource: "tier", effort: t.effort, effortSource: "tier" });
    } else {
      const id = family ? agyVariant(family, wanted) : null;
      if (!id) return fail("USAGE", `tier ${picked.tier} runs ${family ? `the ${family} family, which agy publishes at ${agyEffortsOf(family).join(", ")}` : `${t.model}, which has no effort variants`}, not ${wanted}: pick one of those, another tier, or --model`, listing);
      Object.assign(choice, { model: id, modelSource: "tier", effort: wanted, effortSource: wantedSource });
    }
  }
  const byModel = picked ? null : tierForAgyModel(choice.model);
  const out = { tier: picked?.tier ?? byModel, tierSource: picked?.tierSource ?? (byModel ? "model" : null), ...choice, cost: agyEntry(choice.model)?.cost ?? "unknown" };
  const why = oneLine(reason);
  if (out.cost !== "included" && !why) {
    return fail(
      "USAGE",
      `${out.model} is not in the built-in agy model list (${AGY_DEFAULT_CATALOG.models.map((m) => m.id).join(", ")}), so its cost is unknown: pass --reason "<why this model>" (stored on the round)`,
      listing,
    );
  }
  if (why) out.reason = why;
  return { ok: true, choice: out };
}

/**
 * The choice of a round typed into a live Agy pane, which keeps the model it was launched with (the effort is part of
 * that id). --model/--effort that resolve to the pane's model are accepted; another model is refused with the way to it:
 * a new pane, where --resume keeps the conversation. --tier labels the round and warns when the pane sits below it
 * (TIER_MODEL_MISMATCH). After a FAIL whose suggestion the pane does not reach, a work/followup round without --tier is
 * refused; otherwise the round keeps the pane's tier. `pane` is the worker record of the pane's latest live round.
 * Returns { ok: true, choice } (choice.warnings when any) or { ok: false, code: "USAGE", message, extra }.
 */
export function agyPaneChoice({ kind, tier, model, effort, reason, suggestion = null, pane, worker = "the worker" }) {
  const work = kind === "work" || kind === "followup";
  const listing = agyListing();
  if (tier !== undefined && !TIER_ORDER.includes(String(tier))) return fail("USAGE", `--tier must be ${TIER_ORDER.join(", ")}`, listing);
  const newPane = (extra) => `dispatch --kind followup --resume --worker <NEW TERMINAL> --cli agy${extra ? ` ${extra}` : ""}`;
  if (model !== undefined || effort !== undefined) {
    const family = agyFamilyOf(pane.model)?.family;
    const want = resolveAgyChoice({ kind, model: model ?? (family ? `gemini-4-${family}` : pane.model), effort, reason });
    if (!want.ok) return want;
    if (want.choice.model !== pane.model) {
      return fail(
        "USAGE",
        `${worker} runs ${pane.model} and a live Agy pane keeps the model it was launched with (the effort is part of the id), so ${want.choice.model} would not apply here. Drop --model/--effort to keep this pane, or move the conversation to a new pane on ${want.choice.model}: ${newPane(`--model ${want.choice.model}`)} (--mode fresh instead of --resume starts it clean)`,
        listing,
      );
    }
  }
  const paneTier = tierForAgyModel(pane.model) ?? (TIER_ORDER.includes(pane.tier) ? pane.tier : null);
  const paneEffort = pane.effort ?? agyFamilyOf(pane.model)?.effort ?? null;
  let picked;
  if (tier !== undefined) picked = { tier: String(tier), tierSource: "flag" };
  else if (!work) picked = { tier: "mechanical", tierSource: "kind-default" };
  else if (suggestion?.tier && !(paneTier && tierRank(paneTier) >= tierRank(suggestion.tier) && effortRank(paneEffort) >= effortRank(suggestion.effort))) {
    return fail(
      "USAGE",
      `round ${suggestion.fromRound} FAILed (${suggestion.failed.join(", ")}), so the next round is suggested on ${suggestion.model} (tier ${suggestion.tier}), but ${worker} runs ${pane.model} and a live Agy pane keeps its model: a new pane takes the suggestion and keeps the conversation (${newPane("")}); pass --tier ${paneTier ?? TIER_ORDER.join("|")} to stay on this pane`,
      listing,
    );
  } else if (suggestion?.tier) picked = { tier: suggestion.tier, tierSource: "after-fail" };
  else {
    const label = TIER_ORDER.includes(pane.tier) ? pane.tier : paneTier;
    picked = { tier: label, tierSource: label ? "pane" : null };
  }
  const out = { tier: picked.tier ?? null, tierSource: picked.tierSource ?? null, model: pane.model, modelSource: "pane", effort: paneEffort, effortSource: paneEffort ? "pane" : null, cost: pane.cost ?? agyEntry(pane.model)?.cost ?? "unknown" };
  const why = oneLine(reason) || oneLine(pane.reason);
  if (why) out.reason = why;
  if (work && out.tier && (!paneTier || tierRank(paneTier) < tierRank(out.tier))) {
    out.warnings = [
      `TIER_MODEL_MISMATCH: ${worker} runs ${pane.model}${paneTier ? ` (tier ${paneTier})` : ", which no tier serves"} while tier ${out.tier} recommends ${AGY_DEFAULT_CATALOG.tiers[out.tier].model}: a new pane runs it (${newPane(`--tier ${out.tier}`)})`,
    ];
  }
  return { ok: true, choice: out };
}

/**
 * The choice of a round typed into a pane that already runs OMP. The pane keeps the model and effort it runs (`pane` is
 * resolveWorkerModel's answer: its transcript, else the configured default), so what the Leader still owes is the tier
 * the task needs: --tier names it; without one, a FAIL suggestion stands in when the pane's model already sits on the
 * suggested tier or above, and anything else is refused with the two ways out. How well the pane fits is only warned
 * about: a model below the tier or one no tier recommends, an effort under the FAIL suggestion, a paid model (or one of
 * unknown cost) without --reason. Its spend was justified when the pane was started; the warning keeps it on the round.
 * Close and review rounds take the mechanical default and are not judged.
 * Returns { ok: true, choice } (choice.warnings when any) or { ok: false, code: "USAGE", message, extra }.
 */
export function paneChoice({ catalog, kind, tier, reason, suggestion = null, pane, worker = "the worker" }) {
  const work = kind === "work" || kind === "followup";
  const listing = listingOf(catalog);
  if (tier !== undefined && !TIER_ORDER.includes(String(tier))) return fail("USAGE", `--tier must be ${TIER_ORDER.join(", ")}`, listing);
  const runs = pane.model
    ? `${pane.model}${pane.effort ? ` at effort ${pane.effort}` : ""} (from its ${pane.source === "transcript" ? "OMP transcript" : "configured modelRoles.default"})`
    : "a model nothing names (no OMP transcript, no modelRoles.default)";
  const paneTier = tierOfModel(catalog, pane.model);
  let picked = null;
  if (tier !== undefined) picked = { tier: String(tier), tierSource: "flag" };
  else if (!work) picked = { tier: "mechanical", tierSource: "kind-default" };
  else if (suggestion?.tier && paneTier && tierRank(paneTier) >= tierRank(suggestion.tier)) picked = { tier: suggestion.tier, tierSource: "after-fail" };
  if (!picked) {
    const why = suggestion?.tier
      ? `round ${suggestion.fromRound} FAILed (${suggestion.failed.join(", ")}), so the next round is suggested on tier ${suggestion.tier} (${suggestion.model}, effort ${suggestion.effort}), but ${worker} runs ${runs} and a pane keeps its model`
      : suggestion
        ? `round ${suggestion.fromRound} FAILed on ${suggestion.ran.model ?? "an unknown model"}, which no tier recommends, so there is no tier to climb to; ${worker} runs ${runs}`
        : `${worker} already runs ${runs} and a pane keeps its model and effort`;
    return fail(
      "USAGE",
      `name the tier this round needs: ${why}. Close the pane and dispatch a fresh one with --tier, or --model with --effort; or pass --tier ${TIER_ORDER.join("|")} to keep this pane (dispatch warns when it falls short). Tiers are guidance: ${tierLines(catalog).join("; ")}`,
      listing,
    );
  }
  const choice = { ...picked, model: pane.model ?? null, modelSource: pane.source ?? null, effort: pane.effort ?? null, effortSource: pane.effort ? pane.source : null };
  choice.cost = catalogEntry(catalog, choice.model)?.cost ?? "unknown";
  const why = oneLine(reason);
  if (why) choice.reason = why;
  const warnings = [];
  if (work) {
    if (!paneTier || tierRank(paneTier) < tierRank(choice.tier)) {
      const has = choice.model ? `${choice.model}${paneTier ? ` (tier ${paneTier})` : ", which no tier recommends"}` : "a model nothing names";
      warnings.push(`TIER_MODEL_MISMATCH: ${worker} runs ${has} while tier ${choice.tier} recommends ${catalog.tiers[choice.tier].model}: close the pane and dispatch a fresh one with --tier ${choice.tier} to run that model`);
    }
    if (choice.tierSource === "after-fail" && effortRank(choice.effort) >= 0 && effortRank(choice.effort) < effortRank(suggestion.effort)) {
      warnings.push(`EFFORT_BELOW_SUGGESTION: round ${suggestion.fromRound} FAILed and the suggestion raises the effort to ${suggestion.effort}, but ${worker} keeps effort ${choice.effort}: a fresh pane starts at ${suggestion.effort}`);
    }
    if (choice.cost !== "included" && !why) {
      warnings.push(`COST_NO_REASON: ${choice.model ?? "the pane's model"} ${choice.cost === "paid" ? "is paid per use" : "has an unknown cost"} and this round gives no --reason: pass --reason "<why>" so the spend stays justified on the round, or move the work to a pane on an included model`);
    }
  }
  if (warnings.length) choice.warnings = warnings;
  return { ok: true, choice };
}

/**
 * A tier-picked model that cannot serve the round moves up a tier: `unavailable(model)` names why (a 9router/cc route,
 * a provider credential block) or returns null. A paid model is never reached this way (the spend needs a reason).
 * Returns the choice moved to the first usable tier with `escalatedFrom` [{tier, model, reason}], the choice unchanged
 * when its own model is usable, or the choice with `unavailable` (the same rows) when no tier above helps.
 */
export function escalateTier(catalog, choice, unavailable) {
  if (choice.modelSource !== "tier") return choice;
  const skipped = [];
  for (const tier of TIER_ORDER.slice(tierRank(choice.tier))) {
    const model = catalog.tiers[tier].model;
    const entry = catalogEntry(catalog, model);
    const why = tier !== choice.tier && entry?.cost !== "included" ? `${entry?.cost ?? "unknown"} model: escalation never spends money on its own` : unavailable(model);
    if (!why) {
      if (tier === choice.tier) return choice;
      let effort = choice.effort;
      if (choice.effortSource === "tier") effort = catalog.tiers[tier].effort;
      else if (choice.effortSource === "after-fail") effort = higherEffort(catalog.tiers[tier].effort, choice.effort);
      return { ...choice, tier, model, effort: clampEffort(entry, effort), cost: entry.cost, escalatedFrom: skipped };
    }
    skipped.push({ tier, model, reason: why });
  }
  return { ...choice, unavailable: skipped };
}
