// agy-report-handoff.mjs - shared AGY report inspection & strict lint gate.
// Reuses parseReport and validateReportText from ./report.mjs (no duplicate parser).
// Shared by leader-job.mjs (wait, wait-any, reconcileSettled, finishedUnsettled),
// fleet-watch.mjs, board.mjs, and worker-protocol.mjs (atomic draft publish guard).

import fs from "node:fs";
import { parseReport, validateReportText } from "./report.mjs";

export const AGY_REPORT_WRITE_GRACE_MS = 2_000;

/**
 * Build the round validation context from job.json + round metadata with `strictVerify: true`
 * so readers never settle on a draft whose verify[] or schema fails lint-report rules.
 */
export function buildAgyReportCtx(job, round, extraCtx = null) {
  const approval = job?.approval ?? {};
  const base = {
    kind: typeof round?.kind === "string" && round.kind ? round.kind : "work",
    caps: round?.caps,
    closeToken: approval.closeToken,
    tokenUsedAt: approval.tokenUsedAt,
    tokenUsedRound: approval.tokenUsedRound,
    liveTheme: typeof round?.liveTheme === "boolean" ? round.liveTheme : null,
    themeRole: typeof round?.themeRole === "string" ? round.themeRole : null,
    loginOrgId: round?.login?.orgId ?? null,
    strictVerify: true,
  };
  if (extraCtx && typeof extraCtx === "object") {
    return { ...base, ...extraCtx, strictVerify: extraCtx.strictVerify ?? true };
  }
  return base;
}

/** Format the first N report lint errors into a compact single-line summary for dead/escalation/board notices. */
export function formatInvalidReportReason(errors, maxItems = 3) {
  if (!Array.isArray(errors) || errors.length === 0) return "report failed lint-report";
  const shown = errors
    .slice(0, maxItems)
    .map((e) => String(e).replace(/[\r\n]+/g, " ").trim())
    .filter(Boolean);
  const more = errors.length > shown.length ? ` (+${errors.length - shown.length} more)` : "";
  return `${shown.join("; ")}${more}`;
}

/**
 * Inspect an Agy worker's report file:
 * - verifies file existence and freshness (`mtimeMs >= round.dispatchedAt`)
 * - preserves early `STATUS: NEEDS_INPUT` detection on line 1 while worker runs
 * - requires full `validateReportText(..., { strictVerify: true })` pass before `complete: true`
 * - distinguishes half-written files (`parsed.errors.length > 0` within `writeGraceMs`) from
 *   structurally closed but lint-invalid drafts (`writing: false, invalid: true`) so closed panes
 *   fail immediately without hardcoded sleeps.
 */
export function inspectAgyReportFile(job, round, { now = Date.now(), ctx = null, writeGraceMs = AGY_REPORT_WRITE_GRACE_MS } = {}) {
  const empty = {
    exists: false,
    fresh: false,
    mtimeMs: null,
    headStatus: null,
    status: null,
    complete: false,
    valid: false,
    invalid: false,
    writing: false,
    errors: [],
    warnings: [],
    needsInput: null,
    handoff: "missing",
  };
  if (typeof round?.reportPath !== "string" || !round.reportPath) return empty;
  let st;
  let text;
  try {
    st = fs.statSync(round.reportPath);
    if (!st.isFile()) return empty;
    text = fs.readFileSync(round.reportPath, "utf8");
  } catch {
    return empty;
  }
  const fresh = typeof round.dispatchedAt !== "number" || st.mtimeMs >= round.dispatchedAt;
  if (!fresh) return { ...empty, exists: true, mtimeMs: st.mtimeMs, handoff: "stale" };

  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? "";
  const headMatch = /^STATUS:\s*([A-Za-z_]+)/.exec(firstLine);
  const headStatus = headMatch ? headMatch[1].toUpperCase() : null;

  const parsed = parseReport(text);
  // Minimal legacy fixtures without job.subject (e.g. fleet-watch snapshots) default to adhoc guard semantics.
  const jobForValidation =
    job && typeof job === "object"
      ? job.subject && typeof job.subject === "object"
        ? job
        : { ...job, subject: { kind: "adhoc", title: "?" } }
      : { job: "", subject: { kind: "adhoc", title: "?" } };
  const evalCtx = buildAgyReportCtx(jobForValidation, round, ctx);
  const v = validateReportText(text, jobForValidation, round.n, evalCtx);
  const errors = [...v.errors];
  const j = v.json;
  if (
    (jobForValidation.subject?.noSheet || jobForValidation.subject?.kind === "adhoc") &&
    Array.isArray(j?.sheet?.cells) &&
    j.sheet.cells.length > 0
  ) {
    errors.push(
      jobForValidation.subject?.kind === "adhoc"
        ? "report claims sheet cells but this job is ad-hoc (no sheet)"
        : "report claims sheet cells but this job has no sheet (init --no-sheet)",
    );
  }

  const complete =
    errors.length === 0 &&
    v.status !== null &&
    j !== null &&
    typeof j === "object" &&
    !Array.isArray(j) &&
    j.schema === "leader-report/1" &&
    j.job === jobForValidation.job &&
    j.round === round.n &&
    (j.status === undefined || j.status === v.status);

  const earlyNeedsInput = !complete && headStatus === "NEEDS_INPUT";
  const invalid = !complete && !earlyNeedsInput;
  // Only a structurally incomplete file (truncated JSON / missing fence) gets a short write-flush grace window.
  // A closed JSON block that fails lint rules is immediately classified as invalid (no hardcoded sleep).
  const halfWritten = invalid && parsed.errors.length > 0;
  const writing = halfWritten && now - st.mtimeMs < writeGraceMs;
  const handoff = complete
    ? "valid"
    : earlyNeedsInput
      ? "early-needs-input"
      : writing
        ? "writing"
        : "invalid";

  return {
    exists: true,
    fresh: true,
    mtimeMs: st.mtimeMs,
    headStatus,
    status: v.status,
    complete,
    valid: complete,
    invalid,
    writing,
    errors,
    warnings: v.warnings,
    needsInput: v.needsInput,
    handoff,
  };
}
