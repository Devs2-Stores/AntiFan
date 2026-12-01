// The worker model catalog: which models a Leader may start a worker on, what each costs, and how a dispatch turns
// --tier / --model / --effort / --reason (and a FAILed round before it) into the model and effort a pane launches with.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";

import { AGY_DEFAULT_CATALOG, escalateTier, failSuggestion, loadCatalog, paneChoice, resolveAgyChoice, resolveChoice } from "../../scripts/leader/worker-catalog.mjs";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "worker-catalog-"));
after(() => fs.rmSync(TEMP, { recursive: true, force: true }));
let n = 0;

/** A catalog file in a temp folder holding `content` (an object is written as JSON). */
function catalogAt(content) {
  const file = path.join(TEMP, `catalog-${++n}.json`);
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

const DEFAULTS = loadCatalog(path.join(TEMP, "absent.json"));
const HAIKU = "anthropic/claude-haiku-5-5";
const SONNET = "anthropic/claude-sonnet-5-5";
const OPUS = "anthropic/claude-opus-5-5";
const QWEN = "aibox/qwen3.8-flash";

/** resolveChoice for a work round on the default catalog, flags absent unless given. */
const work = (flags = {}, suggestion = null) => resolveChoice({ catalog: DEFAULTS, kind: "work", suggestion, ...flags });

/** A job whose rounds ran with the given workers and verification results. */
const jobOf = (...rounds) => ({ rounds: rounds.map((r, i) => ({ n: i + 1, kind: "work", ...r })) });

describe("loadCatalog", () => {
  test("without a machine file the built-in catalog is in force: Anthropic included, the AIBox model paid", () => {
    assert.equal(DEFAULTS.override, false);
    const cost = Object.fromEntries(DEFAULTS.models.map((m) => [m.id, m.cost]));
    assert.deepEqual(cost, { [HAIKU]: "included", [SONNET]: "included", [OPUS]: "included", [QWEN]: "paid" });
    assert.deepEqual(
      Object.fromEntries(Object.entries(DEFAULTS.tiers).map(([k, v]) => [k, `${v.model} ${v.effort}`])),
      { mechanical: `${HAIKU} low`, standard: `${SONNET} medium`, deep: `${OPUS} high` },
    );
  });

  test("the machine file merges models by id and tiers by name, leaving the rest as built in", () => {
    const file = catalogAt({
      models: [
        { id: "opencode-go/deepseek-v4.1-flash", cost: "paid", efforts: ["low", "high"] },
        { id: SONNET, strengths: "this machine's note" },
      ],
      tiers: { mechanical: { model: SONNET, effort: "low" } },
    });
    const c = loadCatalog(file);
    assert.equal(c.override, true);
    assert.equal(c.models.find((m) => m.id === "opencode-go/deepseek-v4.1-flash").provider, "opencode-go");
    const sonnet = c.models.find((m) => m.id === SONNET);
    assert.equal(sonnet.strengths, "this machine's note");
    assert.equal(sonnet.cost, "included", "fields the file does not name stay as built in");
    assert.equal(c.tiers.mechanical.model, SONNET);
    assert.equal(c.tiers.mechanical.examples, DEFAULTS.tiers.mechanical.examples);
    assert.equal(c.tiers.deep.model, OPUS);
  });

  test("a machine file that cannot be used stops loading, naming the file and the problem", () => {
    const cases = [
      ["{ not json", /is not JSON/],
      [{ models: [{ id: "x/new-model" }] }, /gives x\/new-model no cost/],
      [{ models: [{ id: SONNET, cost: "free" }] }, /cost must be included or paid/],
      [{ models: [{ id: "bad id with spaces", cost: "paid" }] }, /plain model id/],
      [{ tiers: { mechanical: { model: "x/not-listed", effort: "low" } } }, /recommends x\/not-listed, which is not in its models/],
      [{ tiers: { standard: { model: QWEN, effort: "max" } } }, /suggests effort max, which aibox\/qwen3\.8-flash does not take/],
      [{ tiers: { genius: { model: OPUS, effort: "max" } } }, /tiers\.genius is not a tier/],
    ];
    for (const [content, pattern] of cases) {
      const file = catalogAt(content);
      assert.throws(() => loadCatalog(file), (e) => pattern.test(e.message) && e.message.includes(file), `${JSON.stringify(content)} -> ${pattern}`);
    }
  });
});

describe("resolveChoice", () => {
  test("a work round names its model: nothing falls back to the session default", () => {
    const r = work();
    assert.equal(r.ok, false);
    assert.equal(r.code, "USAGE");
    assert.match(r.message, /--tier mechanical\|standard\|deep/);
    assert.match(r.message, /paid per use \(needs --reason\): aibox\/qwen3\.8-flash/);
    assert.equal(r.extra.tiers.length, 3);
  });

  test("--tier takes the tier's model and suggested effort; --effort overrides the effort", () => {
    assert.deepEqual(work({ tier: "standard" }).choice, {
      tier: "standard",
      tierSource: "flag",
      model: SONNET,
      modelSource: "tier",
      effort: "medium",
      effortSource: "tier",
      cost: "included",
    });
    const deep = work({ tier: "deep", effort: "MAX" }).choice;
    assert.equal(deep.model, OPUS);
    assert.equal(deep.effort, "max");
    assert.equal(deep.effortSource, "flag");
  });

  test("--model needs an effort: --effort, a :level suffix, or --tier for its suggestion", () => {
    const bare = work({ model: SONNET });
    assert.equal(bare.ok, false);
    assert.match(bare.message, /needs --effort/);
    const suffixed = work({ model: `${SONNET}:high` }).choice;
    assert.equal(suffixed.model, SONNET, "the suffix is not part of the model id");
    assert.equal(suffixed.effort, "high");
    assert.equal(suffixed.effortSource, "model-suffix");
    const withTier = work({ model: OPUS, tier: "standard" }).choice;
    assert.equal(withTier.model, OPUS);
    assert.equal(withTier.modelSource, "flag");
    assert.equal(withTier.effort, "medium");
  });

  test("a paid model, or one outside the catalog, needs a reason that the round keeps", () => {
    const paid = work({ model: QWEN, effort: "high" });
    assert.equal(paid.ok, false);
    assert.match(paid.message, /paid per use/);
    const reasoned = work({ model: QWEN, effort: "high", reason: "  Anthropic blocked\nuntil 21:00 " }).choice;
    assert.equal(reasoned.cost, "paid");
    assert.equal(reasoned.reason, "Anthropic blocked until 21:00");
    const unknown = work({ model: "opencode-go/deepseek-v4.1-flash", effort: "low" });
    assert.equal(unknown.ok, false);
    assert.match(unknown.message, /not in the model catalog .*cost is unknown/);
    assert.equal(work({ model: "opencode-go/deepseek-v4.1-flash", effort: "low", reason: "trial" }).choice.cost, "unknown");
    assert.equal(work({ tier: "standard", reason: "why not" }).choice.reason, "why not", "a reason is kept for any choice");
  });

  test("an effort the model does not take is refused; off and auto always pass", () => {
    assert.match(work({ tier: "standard", effort: "turbo" }).message, /not a thinking level omp accepts/);
    assert.match(work({ model: QWEN, effort: "xhigh", reason: "r" }).message, /takes thinking levels minimal, low, medium, high/);
    assert.equal(work({ model: QWEN, effort: "off", reason: "r" }).choice.effort, "off");
    assert.equal(work({ model: QWEN, effort: "auto", reason: "r" }).choice.effort, "auto");
  });

  test("--model must be a plain model id and --tier a known tier", () => {
    assert.match(work({ model: "aibox/qwen3.8-flash --thinking high", effort: "low" }).message, /not a plain model id/);
    assert.match(work({ model: "--thinking", effort: "low" }).message, /not a plain model id/);
    assert.match(work({ tier: "genius" }).message, /--tier must be mechanical, standard, deep/);
  });

  test("close and review rounds default to the mechanical tier", () => {
    for (const kind of ["close", "review"]) {
      const c = resolveChoice({ catalog: DEFAULTS, kind }).choice;
      assert.deepEqual([c.tier, c.tierSource, c.model, c.effort], ["mechanical", "kind-default", HAIKU, "low"], kind);
    }
  });
});

describe("after a FAILed round", () => {
  const failedOn = (worker, extra = {}) => jobOf({ worker, verification: { storefront: { status: "FAIL" }, sheet: { status: "PASS" } }, ...extra });

  test("the next work round is suggested one tier up and one effort level up, and applies without flags", () => {
    const s = failSuggestion(DEFAULTS, failedOn({ tier: "mechanical", model: HAIKU, effort: "low" }));
    assert.deepEqual([s.fromRound, s.failed, s.tier, s.model, s.effort], [1, ["storefront"], "standard", SONNET, "medium"]);
    const c = work({}, s).choice;
    assert.deepEqual([c.tier, c.tierSource, c.model, c.effort, c.effortSource], ["standard", "after-fail", SONNET, "medium", "after-fail"]);
    const higher = failSuggestion(DEFAULTS, failedOn({ tier: "standard", model: SONNET, effort: "high" }));
    assert.deepEqual([higher.tier, higher.effort], ["deep", "xhigh"], "the raised effort wins over the tier's suggestion");
  });

  test("the climb starts from the stronger of the recorded tier and the tier the model belongs to", () => {
    const s = failSuggestion(DEFAULTS, failedOn({ tier: "mechanical", model: OPUS, effort: "max" }));
    assert.deepEqual([s.tier, s.model, s.effort], ["deep", OPUS, "max"], "the top tier and max effort stay where they are");
  });

  test("explicit flags win over the suggestion, which is still returned for the warning", () => {
    const s = failSuggestion(DEFAULTS, failedOn({ tier: "mechanical", model: HAIKU, effort: "low" }));
    const c = work({ tier: "mechanical" }, s).choice;
    assert.deepEqual([c.tier, c.tierSource, c.effort], ["mechanical", "flag", "low"]);
  });

  test("only the latest work round that ran counts: dead and review rounds are skipped, a later PASS clears it", () => {
    const failed = { worker: { tier: "mechanical", model: HAIKU, effort: "low" }, verification: { adhoc: { status: "FAIL" } } };
    const job = jobOf(failed, { kind: "review", verification: {} }, { deadAt: "2026-11-30T10:00:00Z", worker: { tier: "deep", model: OPUS } });
    assert.equal(failSuggestion(DEFAULTS, job).fromRound, 1);
    assert.equal(failSuggestion(DEFAULTS, jobOf(failed, { worker: { tier: "standard" }, verification: { adhoc: { status: "PASS" } } })), null);
    assert.equal(failSuggestion(DEFAULTS, jobOf({ worker: {}, verification: { sheet: { status: "WARN" } } })), null);
  });

  test("a FAIL on a model no tier recommends gives no tier to climb to, so the round must name one", () => {
    const s = failSuggestion(DEFAULTS, failedOn({ tier: null, model: QWEN, effort: "high" }));
    assert.equal(s.tier, null);
    const r = work({}, s);
    assert.equal(r.ok, false);
    assert.match(r.message, /Round 1 FAILed on aibox\/qwen3\.8-flash, which no tier recommends/);
  });
});

describe("escalateTier", () => {
  const blocked = (...models) => (m) => (models.includes(m) ? `${m} is blocked` : null);

  test("a tier-picked model that cannot serve moves up to the next usable tier, recording what it skipped", () => {
    const c = escalateTier(DEFAULTS, work({ tier: "mechanical" }).choice, blocked(HAIKU));
    assert.deepEqual([c.tier, c.model, c.effort, c.tierSource], ["standard", SONNET, "medium", "flag"]);
    assert.deepEqual(c.escalatedFrom, [{ tier: "mechanical", model: HAIKU, reason: `${HAIKU} is blocked` }]);
    assert.equal(escalateTier(DEFAULTS, work({ tier: "mechanical" }).choice, blocked()).model, HAIKU, "a usable model stays");
  });

  test("a model the Leader named is never swapped, and nothing climbs into a paid model", () => {
    const named = work({ model: HAIKU, effort: "low" }).choice;
    assert.equal(escalateTier(DEFAULTS, named, blocked(HAIKU)), named);
    const paidStandard = loadCatalog(catalogAt({ tiers: { standard: { model: QWEN, effort: "medium" } } }));
    const c = escalateTier(paidStandard, resolveChoice({ catalog: paidStandard, kind: "work", tier: "mechanical" }).choice, blocked(HAIKU));
    assert.equal(c.model, OPUS);
    assert.deepEqual(
      c.escalatedFrom.map((x) => x.tier),
      ["mechanical", "standard"],
    );
    assert.match(c.escalatedFrom[1].reason, /never spends money/);
  });

  test("when no tier above can serve, the choice stays and lists every model it tried", () => {
    const c = escalateTier(DEFAULTS, work({ tier: "standard" }).choice, blocked(SONNET, OPUS));
    assert.equal(c.model, SONNET);
    assert.deepEqual(c.unavailable.map((x) => x.model), [SONNET, OPUS]);
  });
});

describe("paneChoice: a round typed into a pane that already runs OMP", () => {
  const pane = (model, effort = null, source = "transcript") => ({ model, effort, source });
  const onPane = (p, flags = {}, suggestion = null, kind = "followup") =>
    paneChoice({ catalog: DEFAULTS, kind, suggestion, pane: p, worker: "terminal-9", ...flags });

  test("the pane keeps its model and effort; --tier records what the round needs and the fit is only warned about", () => {
    const fits = onPane(pane(OPUS, "high"), { tier: "deep" }).choice;
    assert.deepEqual(fits, { tier: "deep", tierSource: "flag", model: OPUS, modelSource: "transcript", effort: "high", effortSource: "transcript", cost: "included" });
    const below = onPane(pane(HAIKU, "low"), { tier: "deep" }).choice;
    assert.equal(below.model, HAIKU, "a pane is never switched");
    assert.match(below.warnings.join("\n"), /TIER_MODEL_MISMATCH: terminal-9 runs anthropic\/claude-haiku-5-5 \(tier mechanical\) while tier deep recommends anthropic\/claude-opus-5-5/);
  });

  test("without --tier a work round is refused with both ways out; a close round takes the mechanical default", () => {
    const r = onPane(pane(SONNET, "medium"));
    assert.equal(r.ok, false);
    assert.match(r.message, /terminal-9 already runs anthropic\/claude-sonnet-5-5 at effort medium \(from its OMP transcript\)/);
    assert.match(r.message, /dispatch a fresh one with --tier.*or pass --tier mechanical\|standard\|deep to keep this pane/);
    const close = onPane(pane(QWEN, "high"), {}, null, "close").choice;
    assert.deepEqual([close.tier, close.tierSource, close.cost, close.warnings], ["mechanical", "kind-default", "paid", undefined]);
  });

  test("a FAIL suggestion stands in for --tier only when the pane already sits on the suggested tier", () => {
    const s = { fromRound: 2, failed: ["adhoc"], ran: { tier: "standard", model: SONNET, effort: "medium" }, tier: "deep", model: OPUS, effort: "high" };
    const met = onPane(pane(OPUS, "medium"), {}, s).choice;
    assert.deepEqual([met.tier, met.tierSource], ["deep", "after-fail"]);
    assert.match(met.warnings.join("\n"), /EFFORT_BELOW_SUGGESTION: round 2 FAILed .* raises the effort to high, but terminal-9 keeps effort medium/);
    const short = onPane(pane(SONNET, "medium"), {}, s);
    assert.equal(short.ok, false);
    assert.match(short.message, /round 2 FAILed \(adhoc\), so the next round is suggested on tier deep \(anthropic\/claude-opus-5-5, effort high\)/);
    assert.equal(onPane(pane(SONNET, "medium"), { tier: "standard" }, s).choice.tierSource, "flag", "--tier keeps the pane");
  });

  test("a paid pane, or one nothing names, warns without --reason and keeps the reason when given", () => {
    const paid = onPane(pane(QWEN, "high"), { tier: "standard" }).choice;
    assert.match(paid.warnings.join("\n"), /COST_NO_REASON: aibox\/qwen3\.8-flash is paid per use/);
    assert.match(paid.warnings.join("\n"), /which no tier recommends/);
    const reasoned = onPane(pane(QWEN, "high"), { tier: "standard", reason: "Anthropic blocked" }).choice;
    assert.equal(reasoned.reason, "Anthropic blocked");
    assert.doesNotMatch(reasoned.warnings.join("\n"), /COST_NO_REASON/);
    const unknown = onPane(pane(null, null, null), { tier: "mechanical" }).choice;
    assert.deepEqual([unknown.model, unknown.modelSource, unknown.effort, unknown.cost], [null, null, null, "unknown"]);
    assert.match(unknown.warnings.join("\n"), /runs a model nothing names/);
  });
});

describe("AGY_DEFAULT_CATALOG and resolveAgyChoice", () => {
  test("lists only ids agy resolves, orchestrators and neon-xhigh included, all included Google models", () => {
    const ids = AGY_DEFAULT_CATALOG.models.map((m) => m.id);
    for (const expected of [
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-high",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-argon",
    ]) {
      const entry = AGY_DEFAULT_CATALOG.models.find((m) => m.id === expected);
      assert.ok(entry, `missing ${expected} in AGY_DEFAULT_CATALOG`);
      assert.equal(entry.provider, "google");
      assert.equal(entry.cost, "included");
    }
    assert.equal(ids.length, 10);
    // gemini-3.8-flash-* is unknown to agy: `agy -i` silently ran it as "Orchestrator (Neon)".
    for (const t of Object.values(AGY_DEFAULT_CATALOG.tiers)) assert.ok(ids.includes(t.model), `tier model ${t.model} not in the list`);
    assert.ok(!ids.some((id) => id.startsWith("gemini-3.8-flash")));
  });

  test("resolves effort from entry.effort for orchestrator models and xhigh for gemini-4-neon-xhigh", () => {
    const orch = resolveAgyChoice({ kind: "work", model: "gemini-pro-orchestrator-neon" });
    assert.equal(orch.ok, true);
    assert.deepEqual(orch.choice, {
      tier: null,
      tierSource: null,
      model: "gemini-pro-orchestrator-neon",
      modelSource: "flag",
      effort: "high",
      effortSource: "catalog",
      cost: "included",
    });

    const xhigh = resolveAgyChoice({ kind: "work", model: "gemini-4-neon-xhigh" });
    assert.equal(xhigh.ok, true);
    assert.equal(xhigh.choice.effort, "xhigh");
    assert.equal(xhigh.choice.effortSource, "model-name");
    assert.equal(xhigh.choice.cost, "included");

    const customFlag = resolveAgyChoice({ kind: "work", model: "gemini-pro-orchestrator-argon", effort: "xhigh" });
    assert.equal(customFlag.ok, true);
    assert.equal(customFlag.choice.effort, "xhigh");
    assert.equal(customFlag.choice.effortSource, "flag");

    const unknownNoReason = resolveAgyChoice({ kind: "work", model: "gemini-experimental-custom" });
    assert.equal(unknownNoReason.ok, false);
    const unknownReasoned = resolveAgyChoice({ kind: "work", model: "gemini-experimental-custom", reason: "test" });
    assert.equal(unknownReasoned.ok, true);
    assert.equal(unknownReasoned.choice.cost, "unknown");
  });
});
