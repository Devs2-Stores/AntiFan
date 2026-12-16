// worker-protocol.mjs - worker protocol helpers:
//   - `worker note`: append bounded (<= 500 char) status note to progress log without waking Leader
//   - `worker done`: lint report and append `worker_done` wake event into `<leaderDir>/inbox.jsonl`
//   - `read`: read worker output (Agy transcript tail first, fallback to ANSI-stripped pane buffer; no tool dumps/secrets)
//   - `checkWorkerCloseGuard`: refuse closing live working/waiting_tool panes or panes with recent (<= 5 min) worktree edits

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { classifyAgyActivity, readAgyActivity } from "./agy-activity.mjs";
import {
  findAgyJobForTerminal,
  inferSlug,
  progressLogPathFor,
  readPaneSnapshot,
  resolveAgyTranscriptPath,
  resolveAgyWorktreeDirs,
  scanWorktreeMtime,
  stripAnsi,
} from "./agy-liveness.mjs";
import { appendInboxEvents, defaultDirs, inboxFileOf } from "./fleet-watch.mjs";
import { inspectAgyReportFile } from "./agy-report-handoff.mjs";
import { isOpenRound } from "./round-fence.mjs";
import { effectiveRunState, pidAlive } from "./worker-liveness.mjs";

export const WORKER_NOTE_MAX_CHARS = 500;
export const WORKER_DONE_OUTCOMES = ["succeeded", "failed"];
export const RECENT_WORKTREE_MS = 5 * 60_000;
export const DEFAULT_READ_LIMIT = 40;
export const MAX_READ_LIMIT = 200;

const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_LINE_CHARS = 300;
const DEFAULT_JOBS_ROOT = "E:/Work/scratch/leader";
const DEFAULT_DATA_ROOT = "E:/Work/.antifan-data";

const fwd = (p) => String(p).replace(/\\/g, "/");

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\bANTIFAN_SECRET_[A-Z0-9_]*\s*=\s*\S+/gi,
  /\b(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*["']?[^\s"',;]{6,}["']?/gi,
];

/** Redact secret-looking tokens and collapse control chars before printing worker output tail. */
export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, key) => (key ? `${key}=[REDACTED]` : "[REDACTED]"));
  }
  return out;
}

function sanitizeLine(text, maxChars = MAX_LINE_CHARS) {
  const clean = redactSecrets(String(text ?? ""))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

/**
 * Append a short (<= 500 chars) progress note to `<jobDir>/<slug>.progress.log`.
 * Never writes to `inbox.jsonl` and never wakes the Leader.
 */
export function appendWorkerNote({ jobDir, job, round, text, now = Date.now() }) {
  if (typeof text !== "string") {
    return { ok: false, code: "USAGE", message: "--text is required" };
  }
  const clean = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) {
    return { ok: false, code: "USAGE", message: "--text must be a non-empty note" };
  }
  if (clean.length > WORKER_NOTE_MAX_CHARS) {
    return {
      ok: false,
      code: "USAGE",
      message: `--text is ${clean.length} characters, exceeding the ${WORKER_NOTE_MAX_CHARS}-character limit`,
    };
  }
  const slug = inferSlug(job, round) || job?.slug || "job";
  const logPath = progressLogPathFor(jobDir, slug);
  if (!logPath) {
    return { ok: false, code: "USAGE", message: "cannot resolve progress log path for job" };
  }
  const iso = new Date(now).toISOString();
  const line = `${iso} r${round.n} note ${clean}\n`;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, line, "utf8");
  return {
    ok: true,
    job: job.job,
    round: round.n,
    progressLog: logPath,
    at: iso,
    text: clean,
    wake: false,
  };
}

/**
 * Validate a staged draft report and publish it atomically to `targetPath` (`round.reportPath`):
 * - verifies both `draftPath` and `targetPath` resolve inside `jobDir` (rejects symlinks and traversal)
 * - verifies `draftPath` differs from `targetPath` and is not older than `round.dispatchedAt`
 * - stages an immutable copy beside `targetPath`, runs `lintReportFn(..., { isTemp: true })`
 * - publishes via `linkFn` (no-clobber) when `targetPath` is absent, or atomic `renameFn` only when
 *   `targetPath` is stale, `STATUS: NEEDS_INPUT` (early or full), or an invalid/incomplete draft;
 *   refuses to clobber an already valid final (`DONE`/`FAILED`) report or a symlink.
 */
export function publishReportAtomicFromDraft({
  jobDir,
  job,
  round,
  draftPath,
  targetPath,
  lintReportFn,
  linkFn = fs.linkSync,
  renameFn = fs.renameSync,
}) {
  const resolvedDraft = path.resolve(draftPath);
  const resolvedTarget = path.resolve(targetPath);
  if (path.relative(resolvedDraft, resolvedTarget) === "") {
    return {
      ok: false,
      code: "USAGE",
      message: "--from draft path must differ from --report target path",
      report: fwd(resolvedTarget),
      draft: fwd(resolvedDraft),
    };
  }
  const targetParent = path.dirname(resolvedTarget);
  const draftParent = path.dirname(resolvedDraft);
  if (jobDir) {
    let realJobDir;
    let realTargetParent;
    let realDraftParent;
    try {
      realJobDir = fs.realpathSync(path.resolve(jobDir));
      realTargetParent = fs.realpathSync(targetParent);
      realDraftParent = fs.realpathSync(draftParent);
    } catch (err) {
      return {
        ok: false,
        code: "REFUSED",
        message: `cannot resolve draft/report directory inside jobDir: ${err?.message ?? err}`,
        report: fwd(resolvedTarget),
        draft: fwd(resolvedDraft),
      };
    }
    for (const [label, dirPath] of [
      ["report", realTargetParent],
      ["draft", realDraftParent],
    ]) {
      const rel = path.relative(realJobDir, dirPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return {
          ok: false,
          code: "REFUSED",
          message: `refusing to use ${label} path outside job directory: ${fwd(label === "draft" ? resolvedDraft : resolvedTarget)}`,
          report: fwd(resolvedTarget),
          draft: fwd(resolvedDraft),
        };
      }
    }
  }

  let draftStat;
  try {
    draftStat = fs.lstatSync(resolvedDraft);
  } catch (err) {
    return {
      ok: false,
      code: err?.code === "ENOENT" ? "USAGE" : "REFUSED",
      message: err?.code === "ENOENT" ? `draft report file does not exist: ${fwd(resolvedDraft)}` : `cannot inspect draft report: ${err?.message ?? err}`,
      report: fwd(resolvedTarget),
      draft: fwd(resolvedDraft),
    };
  }
  if (draftStat.isSymbolicLink() || !draftStat.isFile()) {
    return {
      ok: false,
      code: "REFUSED",
      message: `draft report must be a regular file (not a symlink or directory): ${fwd(resolvedDraft)}`,
      report: fwd(resolvedTarget),
      draft: fwd(resolvedDraft),
    };
  }
  if (typeof round?.dispatchedAt === "number" && draftStat.mtimeMs < round.dispatchedAt) {
    return {
      ok: false,
      code: "CHECK_FAILED",
      message: `draft report predates this dispatch: ${fwd(resolvedDraft)}`,
      errors: ["report predates this dispatch"],
      report: fwd(resolvedTarget),
      draft: fwd(resolvedDraft),
    };
  }

  let draftContent;
  try {
    draftContent = fs.readFileSync(resolvedDraft, "utf8");
  } catch (err) {
    return {
      ok: false,
      code: "REFUSED",
      message: `cannot read draft report ${fwd(resolvedDraft)}: ${err?.message ?? err}`,
      report: fwd(resolvedTarget),
      draft: fwd(resolvedDraft),
    };
  }

  const tmpName = `.${path.basename(resolvedTarget)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(targetParent, tmpName);
  try {
    fs.writeFileSync(tmpPath, draftContent, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    return {
      ok: false,
      code: "REFUSED",
      message: `failed to stage temporary report file: ${err?.message ?? err}`,
      report: fwd(resolvedTarget),
      draft: fwd(resolvedDraft),
    };
  }

  let renamed = false;
  try {
    const lint = lintReportFn(tmpPath, { kind: round.kind, job, jobDir, isTemp: true });
    if (!lint.ok) {
      return {
        ok: false,
        code: "CHECK_FAILED",
        message: `draft report failed lint-report (${lint.errors.length} error(s)): ${lint.errors.join("; ")}`,
        errors: lint.errors,
        warnings: lint.warnings ?? [],
        report: fwd(resolvedTarget),
        draft: fwd(resolvedDraft),
      };
    }

    let targetStat = null;
    try {
      targetStat = fs.lstatSync(resolvedTarget);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return {
          ok: false,
          code: "REFUSED",
          message: `cannot inspect target report path ${fwd(resolvedTarget)}: ${err?.message ?? err}`,
          report: fwd(resolvedTarget),
          draft: fwd(resolvedDraft),
        };
      }
    }

    if (targetStat) {
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        return {
          ok: false,
          code: "REFUSED",
          message: `refusing to overwrite non-regular report target (symlink or directory): ${fwd(resolvedTarget)}`,
          report: fwd(resolvedTarget),
          draft: fwd(resolvedDraft),
        };
      }
      const existing = inspectAgyReportFile(job, { ...round, reportPath: resolvedTarget });
      if (existing.complete && existing.status !== "NEEDS_INPUT") {
        return {
          ok: false,
          code: "REFUSED",
          message: `report path already contains a valid final report (${existing.status}); refusing to overwrite: ${fwd(resolvedTarget)}`,
          report: fwd(resolvedTarget),
          draft: fwd(resolvedDraft),
        };
      }
      try {
        renameFn(tmpPath, resolvedTarget);
        renamed = true;
      } catch (err) {
        return {
          ok: false,
          code: "REFUSED",
          message: `failed to replace report atomically (${err?.code ?? "ERR"}): ${err?.message ?? err}`,
          report: fwd(resolvedTarget),
          draft: fwd(resolvedDraft),
        };
      }
      return {
        ok: true,
        status: lint.status ?? null,
        warnings: lint.warnings ?? [],
        report: fwd(resolvedTarget),
        publishedFrom: fwd(resolvedDraft),
        replaced: existing.handoff,
      };
    }

    try {
      linkFn(tmpPath, resolvedTarget);
    } catch (err) {
      if (err?.code === "EEXIST" || lstatExists(resolvedTarget).exists) {
        return {
          ok: false,
          code: "REFUSED",
          message: `report path appeared concurrently while publishing; refusing to overwrite: ${fwd(resolvedTarget)}`,
          report: fwd(resolvedTarget),
          draft: fwd(resolvedDraft),
        };
      }
      if (INLINE_REPORT_UNSUPPORTED_LINK_CODES.has(err?.code)) {
        try {
          renameFn(tmpPath, resolvedTarget);
          renamed = true;
        } catch (rErr) {
          return {
            ok: false,
            code: "REFUSED",
            message: `failed to publish report atomically (${rErr?.code ?? "ERR"}): ${rErr?.message ?? rErr}`,
            report: fwd(resolvedTarget),
            draft: fwd(resolvedDraft),
          };
        }
      } else {
        return {
          ok: false,
          code: "REFUSED",
          message: `failed to publish report atomically (${err?.code ?? "ERR"}): ${err?.message ?? err}`,
          report: fwd(resolvedTarget),
          draft: fwd(resolvedDraft),
        };
      }
    }
    return {
      ok: true,
      status: lint.status ?? null,
      warnings: lint.warnings ?? [],
      report: fwd(resolvedTarget),
      publishedFrom: fwd(resolvedDraft),
      replaced: null,
    };
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }
}

function appendWorkerLintFailLog({ jobDir, job, round, errors, now = Date.now() }) {
  const slug = inferSlug(job, round) || job?.slug || "job";
  const logPath = progressLogPathFor(jobDir, slug);
  if (!logPath) return;
  const errSummary = (Array.isArray(errors) ? errors : [])
    .map((e) => String(e).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 5)
    .join("; ")
    .slice(0, 400);
  const iso = new Date(now).toISOString();
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${iso} r${round?.n ?? "?"} lint-fail ${errSummary || "lint-report failed"}\n`, "utf8");
  } catch {
    // progress log is best-effort
  }
}

/**
 * Validate a worker's report with the same `lint-report` rules and emit a `worker_done` wake event
 * into the Leader's `<leaderDir>/inbox.jsonl`.
 * When `draftPath` is given, lints a staged copy of the draft and publishes atomically to `round.reportPath`
 * before emitting `worker_done` (never exposing an unlinted draft at `round.reportPath`).
 */
export function emitWorkerDone({
  jobDir,
  job,
  round,
  outcome,
  reportPath,
  draftPath = null,
  inboxFile = null,
  leader = null,
  lintReportFn,
  linkFn = fs.linkSync,
  renameFn = fs.renameSync,
  now = Date.now(),
  env = process.env,
}) {
  const normOutcome = typeof outcome === "string" ? outcome.trim().toLowerCase() : "";
  if (!WORKER_DONE_OUTCOMES.includes(normOutcome)) {
    return {
      ok: false,
      code: "USAGE",
      message: `--outcome must be ${WORKER_DONE_OUTCOMES.join(" or ")} (got ${JSON.stringify(outcome)})`,
    };
  }
  const resolvedReport = reportPath ? fwd(path.resolve(reportPath)) : round?.reportPath ? fwd(path.resolve(round.reportPath)) : null;
  if (!resolvedReport) {
    return { ok: false, code: "USAGE", message: "--report <path> is required" };
  }

  let lint;
  let publishedFrom = null;
  if (draftPath) {
    const expectedReport = round?.reportPath ? path.resolve(round.reportPath) : null;
    if (!expectedReport) {
      return { ok: false, code: "REFUSED", message: `round ${round?.n ?? "?"} has no recorded reportPath in ledger` };
    }
    if (path.relative(expectedReport, path.resolve(resolvedReport)) !== "") {
      return {
        ok: false,
        code: "CHECK_FAILED",
        message: `use the reportPath recorded for this round (${fwd(expectedReport)}), got ${resolvedReport}`,
        errors: ["use the reportPath recorded for this round"],
        report: resolvedReport,
      };
    }
    const pub = publishReportAtomicFromDraft({
      jobDir,
      job,
      round,
      draftPath,
      targetPath: expectedReport,
      lintReportFn,
      linkFn,
      renameFn,
    });
    if (!pub.ok) {
      if (pub.code === "CHECK_FAILED") appendWorkerLintFailLog({ jobDir, job, round, errors: pub.errors ?? [pub.message], now });
      return pub;
    }
    lint = { ok: true, status: pub.status, warnings: pub.warnings ?? [] };
    publishedFrom = pub.publishedFrom;
  } else {
    if (!fs.existsSync(resolvedReport)) {
      return { ok: false, code: "USAGE", message: `report file does not exist: ${resolvedReport}` };
    }
    lint = lintReportFn(resolvedReport, { kind: round.kind, job, jobDir });
    if (!lint.ok) {
      appendWorkerLintFailLog({ jobDir, job, round, errors: lint.errors, now });
      return {
        ok: false,
        code: "CHECK_FAILED",
        message: `report failed lint-report (${lint.errors.length} error(s)): ${lint.errors.join("; ")}`,
        errors: lint.errors,
        warnings: lint.warnings ?? [],
        report: resolvedReport,
      };
    }
  }

  const resolvedLeader = leader || job?.leader?.terminal || env.ANTIFAN_TERMINAL_SESSION_ID?.trim() || null;
  const targetInbox = inboxFile
    ? fwd(path.resolve(inboxFile))
    : resolvedLeader
      ? fwd(inboxFileOf(defaultDirs(env), resolvedLeader))
      : null;

  const slug = inferSlug(job, round) || job?.slug || "job";
  const logPath = progressLogPathFor(jobDir, slug);
  const iso = new Date(now).toISOString();
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${iso} r${round.n} done outcome=${normOutcome} status=${lint.status ?? "?"}\n`, "utf8");
    } catch {
      // progress log is best-effort
    }
  }

  let appended = [];
  if (targetInbox) {
    const reopenEpoch = round.answer?.at ? `:a${round.answer.at}` : "";
    appended = appendInboxEvents(
      targetInbox,
      [
        {
          key: `worker_done:${job.job}:r${round.n}:${normOutcome}${reopenEpoch}`,
          kind: "worker_done",
          rawKind: "worker_done",
          wake: true,
          at: now,
          leader: resolvedLeader,
          terminal: round.worker?.terminal ?? null,
          job: job.job,
          jobDir: fwd(jobDir),
          round: round.n,
          outcome: normOutcome,
          ...(round.answer?.at ? { answerAt: round.answer.at } : {}),
          status: lint.status ?? null,
          report: resolvedReport,
          detail: `round ${round.n} ${normOutcome} (STATUS: ${lint.status ?? "?"})`,
        },
      ],
      { leader: resolvedLeader, now },
    );
  }

  return {
    ok: true,
    job: job.job,
    round: round.n,
    outcome: normOutcome,
    status: lint.status ?? null,
    report: resolvedReport,
    ...(publishedFrom ? { publishedFrom } : {}),
    warnings: lint.warnings ?? [],
    inboxFile: targetInbox,
    event: appended[0] ?? null,
    wake: Boolean(targetInbox),
  };
}

const INLINE_REPORT_UNSUPPORTED_LINK_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL", "EPERM"]);

function hasActiveCaps(caps) {
  if (!caps || typeof caps !== "object") return false;
  const limitsCount = caps.limits && typeof caps.limits === "object" ? Object.keys(caps.limits).length : 0;
  const forbidCount = Array.isArray(caps.forbid) ? caps.forbid.length : 0;
  return limitsCount > 0 || forbidCount > 0;
}

/**
 * True only when `hrv-token-probe.mjs` explicitly classified `.haravan-cli_local.json` as having no numeric `theme_id`
 * (structured `noThemeId: true`, non-fatal, no `themeId`, no `role`). Never matches timeouts, helper/parse/API errors, or scoped themes.
 */
export function isNoThemeIdTokenProbe(tokenProbe) {
  if (!tokenProbe || typeof tokenProbe !== "object" || Array.isArray(tokenProbe)) return false;
  if (tokenProbe.noThemeId !== true) return false;
  if (tokenProbe.ok !== false) return false;
  if (tokenProbe.fatal !== false) return false;
  if (tokenProbe.themeId !== null && tokenProbe.themeId !== undefined && String(tokenProbe.themeId).trim() !== "") return false;
  if (typeof tokenProbe.role === "string" && tokenProbe.role.trim() !== "") return false;
  return true;
}

function hasRoundThemeHistory(job) {
  const rounds = Array.isArray(job?.rounds) ? job.rounds : [];
  return rounds.some(
    (r) =>
      r &&
      typeof r === "object" &&
      (typeof r.liveTheme === "boolean" ||
        (typeof r.themeRole === "string" && r.themeRole.trim() !== "") ||
        (typeof r.tokenProbe?.role === "string" && r.tokenProbe.role.trim() !== "") ||
        (r.tokenProbe?.themeId !== null &&
          r.tokenProbe?.themeId !== undefined &&
          String(r.tokenProbe.themeId).trim() !== "")),
  );
}

/**
 * True only for simple read-only-eligible AGY adhoc work/followup rounds with no special guards
 * (not feedback, not OMP, not review/close, no caps/login/live theme/theme context/prior fatal probe).
 * Allows only absent `tokenProbe` or an explicit `noThemeId: true` probe from `hrv-token-probe.mjs`.
 */
export function isAdhocInlineShortcutEligible({
  isAgy = false,
  job = null,
  kind = null,
  caps = null,
  login = null,
  loginBlock = false,
  liveTheme = false,
  themeRole = null,
  tokenProbe = null,
  skipTokenProbe = null,
} = {}) {
  if (!isAgy) return false;
  if (job?.subject?.kind !== "adhoc") return false;
  if (job?.leaderQa === 1 || job?.shipGates === 1) return false;
  if (kind !== "work" && kind !== "followup") return false;
  if (hasActiveCaps(caps)) return false;
  if (login || loginBlock === true) return false;
  if (job?.tokenProbeFatal) return false;
  if (skipTokenProbe?.afterFatalProbe === true) return false;
  if (liveTheme === true) return false;
  if (typeof themeRole === "string" && themeRole.trim() !== "") return false;
  if (hasRoundThemeHistory(job)) return false;
  if (tokenProbe !== null && tokenProbe !== undefined && !isNoThemeIdTokenProbe(tokenProbe)) return false;
  return true;
}

/**
 * Enforce all ledger eligibility gates for the one-call inline `worker done` shortcut.
 * Refuses anything outside an open, active AGY adhoc work/followup round with `--outcome succeeded`.
 */
export function checkInlineReportEligibility({ job, round, outcome }) {
  const normOutcome = typeof outcome === "string" ? outcome.trim().toLowerCase() : "";
  if (!WORKER_DONE_OUTCOMES.includes(normOutcome)) {
    return {
      ok: false,
      code: "USAGE",
      message: `--outcome must be ${WORKER_DONE_OUTCOMES.join(" or ")} (got ${JSON.stringify(outcome)})`,
    };
  }
  if (normOutcome !== "succeeded") {
    return {
      ok: false,
      code: "REFUSED",
      message: "inline worker done shortcut only supports --outcome succeeded (STATUS: DONE); write the report file and run worker done without inline flags",
    };
  }
  if (!job || typeof job.job !== "string" || !job.job.trim()) {
    return { ok: false, code: "REFUSED", message: "job ledger is missing job id" };
  }
  if (job.subject?.kind !== "adhoc") {
    return {
      ok: false,
      code: "REFUSED",
      message: `inline worker done shortcut is only allowed for adhoc jobs (got ${JSON.stringify(job.subject?.kind ?? "unknown")}); use the standard report file flow`,
    };
  }
  if (job.state !== "dispatched") {
    return {
      ok: false,
      code: "REFUSED",
      message: `inline worker done shortcut requires job state "dispatched" (got ${JSON.stringify(job.state)}); use the standard report file flow`,
    };
  }
  if (!round || !Number.isInteger(round.n) || round.n !== job.rounds?.at(-1)?.n) {
    return {
      ok: false,
      code: "REFUSED",
      message: `inline worker done shortcut only applies to the active latest round (round ${round?.n ?? "?"} is not active)`,
    };
  }
  if (round.settledAt || round.deadAt || round.supersededBy || round.report) {
    return {
      ok: false,
      code: "REFUSED",
      message: `round ${round.n} is already settled, closed, or reported; refusing inline worker done shortcut`,
    };
  }
  if (round.kind !== "work" && round.kind !== "followup") {
    return {
      ok: false,
      code: "REFUSED",
      message: `inline worker done shortcut only applies to work/followup rounds (got ${JSON.stringify(round.kind)}); use the standard report file flow`,
    };
  }
  if (round.worker?.cli !== "agy") {
    return {
      ok: false,
      code: "REFUSED",
      message: `inline worker done shortcut only applies to AGY workers (got ${JSON.stringify(round.worker?.cli ?? "unknown")}); use the standard report file flow`,
    };
  }
  if (
    !isAdhocInlineShortcutEligible({
      isAgy: round.worker?.cli === "agy",
      job,
      kind: round.kind,
      caps: round.caps,
      login: round.login,
      loginBlock: round.loginBlock === true,
      liveTheme: round.liveTheme === true,
      themeRole: round.themeRole ?? null,
      tokenProbe: round.tokenProbe ?? null,
      skipTokenProbe: round.skipTokenProbe ?? null,
    })
  ) {
    return {
      ok: false,
      code: "REFUSED",
      message: "inline worker done shortcut is disabled for rounds with special guards (caps, login, live/theme context); use the standard report file flow",
    };
  }
  return { ok: true };
}

/** Validate explicit inline report arguments (never synthesizes missing values). */
export function validateInlineReportArgs({ noFiles, files, summary, evidence, notChecked }) {
  const rawFilesList = Array.isArray(files) ? files : files === undefined ? [] : [files];
  const hasFilesFlag = rawFilesList.length > 0;
  if (noFiles === true && hasFilesFlag) {
    return {
      ok: false,
      code: "USAGE",
      message: "cannot combine --no-files with --files (use --no-files for read-only work, or --files '<path>' for edited files)",
    };
  }
  const cleanFiles = [];
  if (hasFilesFlag) {
    const seen = new Set();
    for (let i = 0; i < rawFilesList.length; i++) {
      const raw = typeof rawFilesList[i] === "string" ? rawFilesList[i] : "";
      const parts = raw.split(",").map((s) => s.trim());
      if (parts.length === 0 || parts.some((p) => !p)) {
        return { ok: false, code: "USAGE", message: `--files[${i}] must be a non-empty path (or comma-separated paths)` };
      }
      for (const p of parts) {
        if (!seen.has(p)) {
          seen.add(p);
          cleanFiles.push(p);
        }
      }
    }
  }
  if (noFiles !== true && cleanFiles.length === 0) {
    return {
      ok: false,
      code: "USAGE",
      message: "inline worker done shortcut requires --no-files (for read-only work) or --files '<path>' (for edited files)",
    };
  }
  const summaryList = Array.isArray(summary) ? summary : summary === undefined ? [] : [summary];
  if (summaryList.length === 0) {
    return { ok: false, code: "USAGE", message: "inline worker done shortcut requires --summary '<one-sentence conclusion>'" };
  }
  if (summaryList.length > 1) {
    return { ok: false, code: "USAGE", message: "--summary may only be passed once" };
  }
  const cleanSummary = typeof summaryList[0] === "string" ? summaryList[0].trim() : "";
  if (!cleanSummary) {
    return { ok: false, code: "USAGE", message: "--summary must be a non-empty string" };
  }

  const evidenceList = Array.isArray(evidence) ? evidence : [];
  if (evidenceList.length === 0) {
    return { ok: false, code: "USAGE", message: "inline worker done shortcut requires at least one --evidence '<cmd->result + location>'" };
  }
  const cleanEvidence = [];
  for (let i = 0; i < evidenceList.length; i++) {
    const item = typeof evidenceList[i] === "string" ? evidenceList[i].trim() : "";
    if (!item) {
      return { ok: false, code: "USAGE", message: `--evidence[${i}] must be a non-empty string` };
    }
    cleanEvidence.push(item);
  }

  const notCheckedList = Array.isArray(notChecked) ? notChecked : [];
  if (notCheckedList.length === 0) {
    return { ok: false, code: "USAGE", message: "inline worker done shortcut requires at least one --not-checked '<limitation or explicit none>'" };
  }
  const cleanNotChecked = [];
  for (let i = 0; i < notCheckedList.length; i++) {
    const item = typeof notCheckedList[i] === "string" ? notCheckedList[i].trim() : "";
    if (!item) {
      return { ok: false, code: "USAGE", message: `--not-checked[${i}] must be a non-empty string` };
    }
    cleanNotChecked.push(item);
  }

  return {
    ok: true,
    files: cleanFiles,
    summary: cleanSummary,
    evidence: cleanEvidence,
    notChecked: cleanNotChecked,
  };
}

/** Build a compact leader-report/1 markdown envelope for an eligible adhoc DONE round. */
export function buildInlineAdhocReport({ job, round, files = [], summary, evidence, notChecked }) {
  const payload = {
    schema: "leader-report/1",
    status: "DONE",
    job: job.job,
    ...(typeof job.slug === "string" && job.slug ? { key: job.slug } : {}),
    round: round.n,
    summary,
    files: Array.isArray(files) ? files : [],
    evidence,
    notChecked,
  };
  return `STATUS: DONE\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
}

function lstatExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return { exists: true, error: null };
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, error: null };
    return { exists: false, error: err };
  }
}

/**
 * Atomically publish a report file without overwriting any existing file or symlink:
 * write to a unique temp file in the same directory, run optional pre-publish validation,
 * then publish via `linkFn` (`fs.linkSync`) and always unlink the temp file.
 */
export function writeReportNoClobber(targetPath, content, { jobDir = null, linkFn = fs.linkSync, prePublishCheck = null } = {}) {
  const resolvedTarget = path.resolve(targetPath);
  const parentDir = path.dirname(resolvedTarget);

  if (jobDir) {
    let realJobDir;
    let realParentDir;
    try {
      realJobDir = fs.realpathSync(path.resolve(jobDir));
      realParentDir = fs.realpathSync(parentDir);
    } catch (err) {
      return {
        ok: false,
        code: "REFUSED",
        message: `cannot resolve report parent directory inside jobDir: ${err?.message ?? err}`,
      };
    }
    const rel = path.relative(realJobDir, realParentDir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return {
        ok: false,
        code: "REFUSED",
        message: `refusing to write report outside job directory: ${fwd(resolvedTarget)}`,
      };
    }
  }

  const pre = lstatExists(resolvedTarget);
  if (pre.error) {
    return {
      ok: false,
      code: "REFUSED",
      message: `cannot inspect report path ${fwd(resolvedTarget)}: ${pre.error.message}`,
    };
  }
  if (pre.exists) {
    return {
      ok: false,
      code: "REFUSED",
      message: `report path already exists (including symlink); refusing to overwrite: ${fwd(resolvedTarget)}`,
    };
  }

  const tmpName = `.${path.basename(resolvedTarget)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(parentDir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    return {
      ok: false,
      code: "REFUSED",
      message: `failed to stage temporary report file: ${err?.message ?? err}`,
    };
  }

  try {
    if (typeof prePublishCheck === "function") {
      const check = prePublishCheck(tmpPath);
      if (!check?.ok) {
        return {
          ok: false,
          code: check?.code ?? "CHECK_FAILED",
          message: check?.message ?? "staged report failed pre-publish validation",
          ...(check?.errors ? { errors: check.errors } : {}),
          ...(check?.warnings ? { warnings: check.warnings } : {}),
        };
      }
    }
    try {
      linkFn(tmpPath, resolvedTarget);
    } catch (err) {
      if (err?.code === "EEXIST" || lstatExists(resolvedTarget).exists) {
        return {
          ok: false,
          code: "REFUSED",
          message: `report path already exists (including symlink); refusing to overwrite: ${fwd(resolvedTarget)}`,
        };
      }
      if (INLINE_REPORT_UNSUPPORTED_LINK_CODES.has(err?.code)) {
        return {
          ok: false,
          code: "REFUSED",
          message: `filesystem does not support atomic no-clobber linkSync (${err.code}); write the report file yourself and run worker done without inline flags`,
        };
      }
      return {
        ok: false,
        code: "REFUSED",
        message: `failed to publish report atomically (${err?.code ?? "ERR"}): ${err?.message ?? err}`,
      };
    }
    return { ok: true, report: fwd(resolvedTarget) };
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
}

/**
 * One-call inline `worker done` for eligible read-only AGY adhoc rounds:
 * checks all ledger gates, validates arguments, builds and lints the leader-report/1 payload,
 * publishes atomically with no-clobber at `round.reportPath`, then delegates to `emitWorkerDone`.
 */
export function emitInlineWorkerDone({
  jobDir,
  job,
  round,
  outcome,
  reportPath,
  inline = {},
  inboxFile = null,
  leader = null,
  lintReportFn,
  linkFn = fs.linkSync,
  now = Date.now(),
  env = process.env,
}) {
  const gate = checkInlineReportEligibility({ job, round, outcome });
  if (!gate.ok) return gate;

  if (!round?.reportPath || typeof round.reportPath !== "string") {
    return { ok: false, code: "REFUSED", message: `round ${round?.n ?? "?"} has no recorded reportPath in ledger` };
  }
  if (!reportPath || typeof reportPath !== "string") {
    return { ok: false, code: "USAGE", message: "--report <path> is required" };
  }
  const expectedReport = path.resolve(round.reportPath);
  const givenReport = path.resolve(reportPath);
  if (path.relative(expectedReport, givenReport) !== "") {
    return {
      ok: false,
      code: "REFUSED",
      message: `use the reportPath recorded for this round (${fwd(expectedReport)}), got ${fwd(givenReport)}`,
    };
  }

  const parsedArgs = validateInlineReportArgs(inline);
  if (!parsedArgs.ok) return parsedArgs;

  const reportText = buildInlineAdhocReport({
    job,
    round,
    files: parsedArgs.files,
    summary: parsedArgs.summary,
    evidence: parsedArgs.evidence,
    notChecked: parsedArgs.notChecked,
  });

  const pub = writeReportNoClobber(expectedReport, reportText, {
    jobDir,
    linkFn,
    prePublishCheck: (tmpPath) => {
      const lint = lintReportFn(tmpPath, { kind: round.kind, job, jobDir, isTemp: true });
      if (!lint.ok) {
        return {
          ok: false,
          code: "CHECK_FAILED",
          message: `report failed lint-report (${lint.errors.length} error(s)): ${lint.errors.join("; ")}`,
          errors: lint.errors,
          warnings: lint.warnings ?? [],
        };
      }
      return { ok: true };
    },
  });
  if (!pub.ok) {
    if (pub.code === "CHECK_FAILED") appendWorkerLintFailLog({ jobDir, job, round, errors: pub.errors ?? [pub.message], now });
    return { ...pub, report: fwd(expectedReport) };
  }

  const done = emitWorkerDone({
    jobDir,
    job,
    round,
    outcome,
    reportPath: expectedReport,
    inboxFile,
    leader,
    lintReportFn,
    now,
    env,
  });
  if (!done.ok) return done;
  return { ...done, inlineReport: true };
}

// ----------------------------------------------------------------------------------------- read output

function readTailText(filePath, maxBytes) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) return "";
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8");
}

function extractSafeTranscriptLines(rawText) {
  const out = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

    // 1. High-level planner/assistant text only (never tool arguments, file contents, or raw tool outputs).
    const assistantText =
      typeof entry.planner_response?.response === "string"
        ? entry.planner_response.response
        : typeof entry.assistant_message === "string"
          ? entry.assistant_message
          : typeof entry.response === "string"
            ? entry.response
            : entry.type === "message" && entry.message?.role === "assistant"
              ? Array.isArray(entry.message.content)
                ? entry.message.content
                    .filter((c) => c && c.type === "text" && typeof c.text === "string")
                    .map((c) => c.text)
                    .join(" ")
                : typeof entry.message.content === "string"
                  ? entry.message.content
                  : ""
              : "";
    if (assistantText && assistantText.trim()) {
      for (const piece of assistantText.split(/\r?\n/)) {
        const s = sanitizeLine(piece);
        if (s) out.push(s);
      }
      continue;
    }

    // 2. Tool invocation summary: NAME ONLY (never args, never stdout/output).
    const toolName =
      typeof entry.toolCall?.name === "string"
        ? entry.toolCall.name
        : typeof entry.tool_call?.name === "string"
          ? entry.tool_call.name
          : entry.customType === "tool_execution_start" && typeof entry.data?.toolName === "string"
            ? entry.data.toolName
            : null;
    if (toolName) {
      const safeName = toolName.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, "").slice(0, 80);
      if (safeName) out.push(`[tool] ${safeName}`);
    }
  }
  return out;
}

/** Read bounded safe tail lines from an Agy transcript JSONL file (never prints tool payloads or secrets). */
export function readAgyTranscriptTail(transcriptPath, { limit = DEFAULT_READ_LIMIT, maxBytes = TRANSCRIPT_TAIL_BYTES } = {}) {
  const cap = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  const raw = readTailText(transcriptPath, maxBytes);
  const lines = extractSafeTranscriptLines(raw);
  return lines.slice(-cap);
}

function readPaneBufferFromSnapshot(terminal, env = process.env) {
  const file = env?.AGY_PANE_SNAPSHOT_FILE?.trim();
  if (!file || !terminal) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  let row = null;
  if (Array.isArray(data?.sessions)) {
    row = data.sessions.find((s) => s && s.id === terminal) ?? null;
  } else if (data && typeof data === "object" && Object.hasOwn(data, terminal)) {
    row = data[terminal];
  }
  if (!row || typeof row !== "object" || typeof row.buffer !== "string") return null;
  return row.buffer;
}

function formatPaneTailLines(rawBuffer, limit) {
  const cap = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  const clean = stripAnsi(typeof rawBuffer === "string" ? rawBuffer : "");
  const lines = clean
    .split("\n")
    .map((l) => sanitizeLine(l))
    .filter(Boolean);
  return lines.slice(-cap);
}

/**
 * Read recent worker output for a round:
 * 1. Priority: Agy transcript path resolved by `agy-liveness` (safe text + tool names only, redacted).
 * 2. Fallback: Terminal pane buffer stripped of ANSI (redacted, bounded tail).
 */
export async function readWorkerOutput({
  jobDir,
  job,
  round,
  limit = DEFAULT_READ_LIMIT,
  agyDataDir = null,
  runsDir = null,
  readPane = null,
  mcpFactory = null,
  env = process.env,
}) {
  const cap = Math.max(1, Math.min(MAX_READ_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_READ_LIMIT));
  const terminal = round?.worker?.terminal ?? null;

  // 1. Priority: Agy transcript resolved via agy-liveness.
  const tInfo = resolveAgyTranscriptPath({
    agyDataDir,
    promptPath: round?.promptPath ?? null,
    sessionId: round?.resumedFrom?.session ?? null,
    terminal,
    runsDir,
    afterMs: typeof round?.dispatchedAt === "number" ? round.dispatchedAt : 0,
    env,
  });
  if (tInfo.transcriptPath && fs.existsSync(tInfo.transcriptPath)) {
    try {
      const lines = readAgyTranscriptTail(tInfo.transcriptPath, { limit: cap });
      return {
        ok: true,
        source: "transcript",
        job: job?.job ?? null,
        round: round?.n ?? null,
        worker: terminal,
        sessionId: tInfo.sessionId,
        transcriptPath: tInfo.transcriptPath,
        limit: cap,
        lines,
      };
    } catch {
      // fall through to pane buffer
    }
  }

  // 2. Fallback: pane buffer stripped of ANSI.
  let rawBuffer = null;
  if (typeof readPane === "function" && terminal) {
    try {
      const res = await readPane(terminal);
      if (typeof res === "string") rawBuffer = res;
      else if (res && typeof res === "object" && typeof res.buffer === "string") rawBuffer = res.buffer;
    } catch {
      rawBuffer = null;
    }
  }
  if (rawBuffer === null && terminal) {
    rawBuffer = readPaneBufferFromSnapshot(terminal, env);
  }
  if (rawBuffer === null && terminal && typeof mcpFactory === "function" && env.LEADER_DISABLE_PANE_PROBE !== "1") {
    const own = env.ANTIFAN_TERMINAL_SESSION_ID?.trim() || null;
    if (own && own !== terminal) {
      const mcp = mcpFactory();
      try {
        await Promise.race([
          mcp.start(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("mcp start timeout")), 2500)),
        ]);
        const ans = await Promise.race([
          mcp.call("terminal.list", { includeBuffer: true }),
          new Promise((_, rej) => setTimeout(() => rej(new Error("terminal.list timeout")), 2500)),
        ]);
        const row = Array.isArray(ans?.sessions) ? ans.sessions.find((s) => s && s.id === terminal) : null;
        if (typeof row?.buffer === "string") rawBuffer = row.buffer;
      } catch {
        // fail-open
      } finally {
        try {
          mcp.stop();
        } catch {}
      }
    }
  }

  if (typeof rawBuffer === "string") {
    return {
      ok: true,
      source: "pane",
      job: job?.job ?? null,
      round: round?.n ?? null,
      worker: terminal,
      limit: cap,
      lines: formatPaneTailLines(rawBuffer, cap),
    };
  }

  return {
    ok: true,
    source: "none",
    job: job?.job ?? null,
    round: round?.n ?? null,
    worker: terminal,
    limit: cap,
    lines: [],
    note: "no agy transcript or terminal pane buffer available",
  };
}

// ----------------------------------------------------------------------------------------- close guard

function findAnyJobForTerminal(terminal, jobsRoot = null, env = process.env) {
  if (!terminal) return null;
  const agyMatch = findAgyJobForTerminal(terminal, jobsRoot, env);
  if (agyMatch) return agyMatch;
  const root = jobsRoot || env.LEADER_JOBS_ROOT || DEFAULT_JOBS_ROOT;
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    const dir = path.join(root, name);
    let job;
    try {
      job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
    } catch {
      continue;
    }
    if (!job || job.schema !== "leader-job/1" || !Array.isArray(job.rounds)) continue;
    for (let i = job.rounds.length - 1; i >= 0; i--) {
      const r = job.rounds[i];
      if (r?.worker?.terminal !== terminal) continue;
      const open = isOpenRound(job, r) ? 1 : 0;
      const ts = typeof r.dispatchedAt === "number" ? r.dispatchedAt : job.updatedAt ?? 0;
      if (!best || open > best.open || (open === best.open && ts > best.ts)) {
        best = { dir: fwd(dir), job, round: r, open, ts };
      }
      break;
    }
  }
  return best ? { dir: best.dir, job: best.job, round: best.round } : null;
}

function readOmpRunSafe(runsDir, terminal) {
  if (!runsDir || !terminal) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(runsDir, `${terminal}.json`), "utf8"));
  } catch {
    return null;
  }
}

const THEME_CLI_STATE_FILE_RE = /^\.(?:(?:sapo|haravan)-cli|shopify(?:-cli|-state))(?:[._-][a-z0-9._-]+)?$/i;
const SHOPIFY_STATE_DIR = ".shopify";

/**
 * True ONLY for theme platform CLI state files at the top level of `rootDir`:
 * - `<root>/.sapo-cli_remote.json`, `.sapo-cli_local.json`, `.sapo-cli*`
 * - `<root>/.haravan-cli_local.json`, `.haravan-cli_remote.json`, `.haravan-cli*`
 * - `<root>/.shopify-cli.yml`, `.shopify-cli.json`, `.shopify-state*`
 * - direct files inside `<root>/.shopify/` (e.g. `.shopify/project.json`)
 * Always false for nested paths (e.g. `sub/.sapo-cli_remote.json`), `.shopifyignore`, or theme source files.
 */
export function isThemeCliStateFile(rootDir, filePath, { platform = process.platform } = {}) {
  if (typeof rootDir !== "string" || !rootDir.trim() || typeof filePath !== "string" || !filePath.trim()) {
    return false;
  }
  const rel = path.relative(path.resolve(rootDir), path.resolve(filePath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  const norm = (s) => (platform === "win32" ? s.toLowerCase() : s);
  if (parts.length === 1) {
    return THEME_CLI_STATE_FILE_RE.test(parts[0]);
  }
  if (parts.length === 2 && norm(parts[0]) === SHOPIFY_STATE_DIR) {
    return Boolean(parts[1] && !parts[1].startsWith(".."));
  }
  return false;
}

/**
 * Timestamp (epoch ms) at which `round`'s report was validated, or `null` when the round has no validated report.
 * Used by `checkWorkerCloseGuard` so edits made at or before the validated report do not falsely trigger
 * `WORKTREE_RECENT_EDIT`, while edits made AFTER validation remain blocked.
 */
export function validatedReportCutoffMs(round) {
  if (!round || round.report?.valid !== true) return null;
  if (typeof round.report.checkedAt === "number" && Number.isFinite(round.report.checkedAt)) {
    return round.report.checkedAt;
  }
  if (typeof round.settledAt === "number" && Number.isFinite(round.settledAt)) {
    return round.settledAt;
  }
  return null;
}

/**
 * Guard against closing a live active worker (`liveness: live` with `state: working|waiting_tool`)
 * or a worker whose worktree has files modified in the last `recentWorktreeMs` (default 5 min).
 * Returns `{ blocked: false }` or `{ blocked: true, code, liveness, state, reason, worktreeRecent? }`.
 */
export function checkWorkerCloseGuard({
  terminal,
  runsDir = null,
  jobsRoot = null,
  job = null,
  round = null,
  paneInfo = null,
  now = Date.now(),
  recentWorktreeMs = RECENT_WORKTREE_MS,
  worktreeOpts = {},
  env = process.env,
} = {}) {
  const effectiveRunsDir = runsDir || env.LEADER_RUNS_DIR || path.join(env.ANTIFAN_DATA_ROOT || DEFAULT_DATA_ROOT, "runtime", "runs");

  // 1. Check Agy hook activity (<runs>/<terminal>.agy.json) first.
  const hookRec = terminal ? readAgyActivity(terminal, { runsDir: effectiveRunsDir, env }) : null;
  const hookState = hookRec ? classifyAgyActivity(hookRec, now) : "unknown";
  if (hookState === "working" || hookState === "waiting_tool") {
    const toolSuffix = hookRec?.tool ? ` (tool: ${hookRec.tool})` : "";
    return {
      blocked: true,
      code: "WORKER_ACTIVE",
      liveness: "live",
      state: hookState,
      reason: `worker ${terminal} is live in state ${hookState}${toolSuffix}`,
    };
  }

  // 2. Check OMP run file (<runs>/<terminal>.json).
  const ompRun = terminal ? readOmpRunSafe(effectiveRunsDir, terminal) : null;
  if (ompRun) {
    const eff = effectiveRunState(ompRun, { now, pidAlive: pidAlive(ompRun.pid) });
    if (eff.ompAlive !== false && eff.state === "running") {
      return {
        blocked: true,
        code: "WORKER_ACTIVE",
        liveness: "live",
        state: "working",
        reason: `OMP worker ${terminal} is live and running (runSeq ${ompRun.runSeq ?? "?"})`,
      };
    }
  }

  // 3. Check pane snapshot / provided paneInfo.
  const resolvedPane = paneInfo ?? (terminal ? readPaneSnapshot(terminal, env) : null);
  if (resolvedPane && (resolvedPane.state === "working" || resolvedPane.state === "waiting_background")) {
    return {
      blocked: true,
      code: "WORKER_ACTIVE",
      liveness: "live",
      state: "working",
      reason: `worker ${terminal} pane is live (${resolvedPane.state})`,
    };
  }

  // 4. Check worktree recent modifications (<= 5 min).
  const match = job || round ? { job, round } : findAnyJobForTerminal(terminal, jobsRoot, env);
  const wtDirs = resolveAgyWorktreeDirs({
    job: match?.job ?? null,
    round: match?.round ?? null,
    paneCwd: resolvedPane?.cwd ?? null,
  });
  if (wtDirs.length > 0 && recentWorktreeMs > 0) {
    const existingIgnore = typeof worktreeOpts?.ignoreFile === "function" ? worktreeOpts.ignoreFile : null;
    const scan = scanWorktreeMtime(wtDirs, {
      ...worktreeOpts,
      ignoreFile: (root, file) => isThemeCliStateFile(root, file) || (existingIgnore ? Boolean(existingIgnore(root, file)) : false),
    });
    if (typeof scan.mtimeMs === "number" && Number.isFinite(scan.mtimeMs)) {
      const reportCutoffMs = validatedReportCutoffMs(match?.round ?? null);
      const editedBeforeValidatedReport = reportCutoffMs !== null && scan.mtimeMs <= reportCutoffMs;
      const ageMs = now - scan.mtimeMs;
      if (!editedBeforeValidatedReport && ageMs <= recentWorktreeMs && ageMs >= -60_000) {
        const ageSec = Math.max(0, Math.round(ageMs / 1000));
        return {
          blocked: true,
          code: "WORKTREE_RECENT_EDIT",
          liveness: hookState !== "unknown" ? "live" : "unverifiable",
          state: hookState !== "unknown" ? hookState : "working",
          worktreeRecent: {
            latestFile: scan.latestFile,
            mtimeMs: scan.mtimeMs,
            ageSec,
          },
          reason: `worktree of ${terminal} has a file modified ${ageSec}s ago (${scan.latestFile})`,
        };
      }
    }
  }

  return { blocked: false };
}
