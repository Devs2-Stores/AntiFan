// job-gates.mjs - mid-job approval gates stored in job.json.gates.
// Pure helpers over job objects (no file I/O, no dependency on leader-job.mjs).

import { ownerQuoteProblem } from "./qa-gates.mjs";

export const GATE_BLOCKS = ["dispatch", "close"];
export const GATE_STATES = ["pending", "approved", "rejected"];
export const GATE_TITLE_MAX = 500;

const isPlainObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fwd = (p) => String(p).replace(/\\/g, "/");

/** Valid gate objects stored on `job.gates`, tolerating legacy jobs without the field. */
export function gatesOf(job) {
  if (!Array.isArray(job?.gates)) return [];
  return job.gates.filter((g) => isPlainObj(g) && typeof g.id === "string");
}

/** Pending gates of a job, optionally filtered by `blocks` ("dispatch" or "close"). */
export function pendingGatesOf(job, blocks = null) {
  return gatesOf(job).filter((g) => g.state === "pending" && (blocks === null || blocks === undefined || g.blocks === blocks));
}

/** Next sequential gate id (`g-<n>`) strictly above every existing `g-<n>` id on the job. */
export function nextGateId(job) {
  let max = 0;
  for (const g of gatesOf(job)) {
    const m = /^g-(\d+)$/.exec(g.id);
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n > max) max = n;
  }
  return `g-${max + 1}`;
}

/** Validate `--title` for a gate: single non-empty line, 1-500 characters. */
export function validateGateTitle(raw) {
  if (raw === undefined || raw === null || raw === true) {
    return { ok: false, error: 'missing required --title "<text>"' };
  }
  const title = String(raw).trim();
  if (title.length === 0 || title.length > GATE_TITLE_MAX || /[\x00-\x1f]/.test(title)) {
    return { ok: false, error: `--title must be a non-empty single line (1-${GATE_TITLE_MAX} characters)` };
  }
  return { ok: true, title };
}

/** Validate `--blocks` for a gate: "dispatch" (default) or "close". */
export function validateGateBlocks(raw) {
  if (raw === undefined) return { ok: true, blocks: "dispatch" };
  const blocks = String(raw).trim();
  if (!GATE_BLOCKS.includes(blocks)) {
    return { ok: false, error: `--blocks must be ${GATE_BLOCKS.join(" or ")}, got ${JSON.stringify(raw)}` };
  }
  return { ok: true, blocks };
}

/** Append a new pending gate to `job.gates`. */
export function createGate(job, { title, blocks, now = Date.now() }) {
  const t = validateGateTitle(title);
  if (!t.ok) return { ok: false, code: "USAGE", error: t.error };
  const b = validateGateBlocks(blocks);
  if (!b.ok) return { ok: false, code: "USAGE", error: b.error };
  if (job?.state === "closed") {
    return { ok: false, code: "REFUSED", error: "job is closed: cannot create a gate" };
  }
  const gate = {
    id: nextGateId(job),
    title: t.title,
    blocks: b.blocks,
    state: "pending",
    createdAt: now,
  };
  job.gates = [...gatesOf(job), gate];
  return { ok: true, gate, pendingGates: pendingGatesOf(job).length };
}

/** Resolve a pending gate in-place as approved or rejected with a required owner quote. */
export function resolveGate(job, { id, approve, reject, ownerQuote, now = Date.now() }) {
  if (typeof id !== "string" || !id.trim()) {
    return { ok: false, code: "USAGE", error: "missing required --id g-<n>" };
  }
  const gateId = id.trim();
  const wantApprove = approve === true;
  const wantReject = reject === true;
  if (!wantApprove && !wantReject) {
    return { ok: false, code: "USAGE", error: "gate-resolve requires either --approve or --reject" };
  }
  if (wantApprove && wantReject) {
    return { ok: false, code: "USAGE", error: "gate-resolve takes --approve or --reject, not both" };
  }
  if (ownerQuote === undefined || ownerQuote === null || ownerQuote === true) {
    return { ok: false, code: "USAGE", error: 'missing required --owner-quote "<owner\'s own words>"' };
  }
  const quoteErr = ownerQuoteProblem(ownerQuote);
  if (quoteErr) {
    return { ok: false, code: "USAGE", error: quoteErr };
  }
  if (job?.state === "closed") {
    return { ok: false, code: "REFUSED", error: "job is closed: cannot resolve a gate" };
  }
  const gates = gatesOf(job);
  const gate = gates.find((g) => g.id === gateId);
  if (!gate) {
    return {
      ok: false,
      code: "USAGE",
      error: gates.length
        ? `gate ${gateId} does not exist (have ${gates.map((g) => g.id).join(", ")})`
        : `gate ${gateId} does not exist (job has no gates)`,
    };
  }
  if (gate.state !== "pending") {
    return { ok: false, code: "REFUSED", error: `gate ${gate.id} is already ${gate.state}` };
  }
  gate.state = wantApprove ? "approved" : "rejected";
  gate.resolvedAt = now;
  gate.ownerQuote = String(ownerQuote).trim();
  return { ok: true, gate, pendingGates: pendingGatesOf(job).length };
}

/** Exact `next:` hint pointing the Leader to resolve one pending gate. */
export function gateResolveHint(gate, dir, cliCmd) {
  return `${cliCmd} gate-resolve --job ${fwd(dir)} --id ${gate.id} --approve|--reject --owner-quote "<owner's own words>"`;
}

/** Check whether any pending gate blocks `blocks` ("dispatch" or "close"); returns null when clear. */
export function gateBlockCheck(job, blocks, dir, cliCmd) {
  const pending = pendingGatesOf(job, blocks);
  if (!pending.length) return null;
  return {
    pendingGates: pending,
    error: `${blocks} blocked by ${pending.length} pending gate${pending.length === 1 ? "" : "s"}: ${pending.map((g) => `${g.id} (${JSON.stringify(g.title)})`).join(", ")}. Ask the owner and resolve each gate with --owner-quote first`,
    next: pending.map((g) => gateResolveHint(g, dir, cliCmd)).join(" ; "),
  };
}

/** Short one-line summary of pending gates shown at the front of board/status blocking text. */
export function formatGateSummary(pending) {
  if (!Array.isArray(pending) || !pending.length) return "";
  return `GATE pending: ${pending.map((g) => `${g.id} (blocks ${g.blocks}): ${g.title}`).join("; ")}`;
}

const gateIdNum = (id) => {
  const m = /^g-(\d+)$/.exec(String(id ?? ""));
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
};

/** Flatten gates across `{dir, job}` entries: pending first, then job name asc, then numeric gate id asc. */
export function listGatesForJobs(entries, { includeClosed = false } = {}) {
  const gates = [];
  for (const { dir, job } of Array.isArray(entries) ? entries : []) {
    if (!job || (job.state === "closed" && !includeClosed)) continue;
    for (const g of gatesOf(job)) {
      gates.push({
        job: job.job,
        jobDir: fwd(dir),
        jobState: job.state,
        ...g,
      });
    }
  }
  gates.sort((a, b) => {
    const pa = a.state === "pending" ? 0 : 1;
    const pb = b.state === "pending" ? 0 : 1;
    if (pa !== pb) return pa - pb;
    if (a.job !== b.job) return a.job < b.job ? -1 : 1;
    const na = gateIdNum(a.id);
    const nb = gateIdNum(b.id);
    if (na !== nb) return na - nb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return {
    gates,
    pending: gates.filter((g) => g.state === "pending").length,
    total: gates.length,
  };
}
