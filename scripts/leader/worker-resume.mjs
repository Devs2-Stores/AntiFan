// worker-resume.mjs - resolve the previous session/conversation and build resume launch lines
// for `leader-job.mjs dispatch --kind followup --resume` on a newly opened worker pane.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultSessionsDir, effectiveRunState, findSessionFile, pidAlive } from "./worker-liveness.mjs";

const ID_RE = /^[\w-]+$/;
const TERMINAL_RE = /^[A-Za-z0-9._-]+$/;
const AGY_HEAD_BYTES = 16 * 1024;
const AGY_MTIME_SLACK_MS = 5_000;

const fwd = (p) => String(p).replace(/\\/g, "/");
const validId = (v) => typeof v === "string" && ID_RE.test(v);

/** Root directory where Agy CLI stores `brain/<id>/...` and `conversations/<id>.db`. */
export function defaultAgyDataDir(env = process.env) {
  if (env.AGY_DATA_DIR?.trim()) return path.resolve(env.AGY_DATA_DIR.trim());
  if (env.AGY_SETTINGS_PATH?.trim()) return path.dirname(path.resolve(env.AGY_SETTINGS_PATH.trim()));
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

/** True when `<agyDataDir>/conversations/<id>.db` exists for a valid conversation id. */
export function hasAgyConversation(agyDataDir, id) {
  if (!agyDataDir || !validId(id)) return false;
  try {
    return fs.existsSync(path.join(agyDataDir, "conversations", `${id}.db`));
  } catch {
    return false;
  }
}

function readHead(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Find the saved Agy conversation whose brain transcript's opening input names `promptPath` and whose
 * `conversations/<id>.db` exists. Returns `{ id, transcriptPath, dbPath, mtimeMs }` or null.
 */
export function findAgyConversation(agyDataDir, promptPath, { afterMs = 0 } = {}) {
  if (!agyDataDir || typeof promptPath !== "string" || !promptPath.trim()) return null;
  const brainDir = path.join(agyDataDir, "brain");
  let dirs;
  try {
    dirs = fs.readdirSync(brainDir);
  } catch {
    return null;
  }
  const needles = [
    ...new Set([
      fwd(promptPath),
      promptPath.replace(/\//g, "\\"),
      promptPath.replace(/\//g, "\\\\"),
    ]),
  ];
  const matches = [];
  for (const id of dirs) {
    if (!validId(id) || !hasAgyConversation(agyDataDir, id)) continue;
    const transcriptFile = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
    let st;
    try {
      st = fs.statSync(transcriptFile);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    let head;
    try {
      head = readHead(transcriptFile, AGY_HEAD_BYTES);
    } catch {
      continue;
    }
    if (!needles.some((needle) => head.includes(needle))) continue;
    matches.push({
      id,
      transcriptPath: fwd(transcriptFile),
      dbPath: fwd(path.join(agyDataDir, "conversations", `${id}.db`)),
      mtimeMs: st.mtimeMs,
    });
  }
  if (!matches.length) return null;
  const recent = afterMs > 0 ? matches.filter((m) => m.mtimeMs >= afterMs - AGY_MTIME_SLACK_MS) : [];
  const pool = recent.length ? recent : matches;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return pool[0];
}

/** Build the shell command line that resumes an OMP transcript in a fresh pane with a follow-up prompt. */
export function buildOmpResumeInput({ transcriptPath, model, effort, promptPath, configPath = null }) {
  const configFlag = configPath ? ` --config "${configPath}"` : "";
  return `omp --resume "${fwd(transcriptPath)}" --model ${model} --thinking ${effort}${configFlag} "@${fwd(promptPath)}"\r`;
}

/** Build the PowerShell invocation line that resumes an Agy conversation in a fresh pane. */
export function buildAgyResumeLine({ session, model, prompt, psSingle }) {
  return `& agy --resume ${psSingle(session)} --model ${psSingle(model)} --dangerously-skip-permissions -i ${psSingle(prompt)}`;
}

function readJsonSafe(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the previous session/conversation to resume for `dispatch --kind followup --resume`.
 * Returns `{ ok: true, cli, resumedFrom: { round, session }, transcriptPath, prevRound }` or
 * `{ ok: false, code: "USAGE" | "REFUSED", message, extra, next }`.
 */
export function resolveResumeTarget({
  job,
  cli = "omp",
  worker,
  kind,
  explicitMode,
  run = null,
  runsDir = null,
  sessionsDir = defaultSessionsDir(),
  agyDataDir = defaultAgyDataDir(),
  agyTerminalState = null,
  now = Date.now(),
  jobDir = "",
  cliScript = "",
} = {}) {
  const cmdPrefix = cliScript ? `node ${fwd(cliScript)}` : "node scripts/leader/leader-job.mjs";
  const jobArg = jobDir ? fwd(jobDir) : "<DIR>";
  const freshNext = (useCli = cli) =>
    `${cmdPrefix} dispatch --job ${jobArg} --worker ${worker || "<TERMINAL>"} --kind followup${useCli === "agy" ? " --cli agy" : ""} --tier <TIER>`;
  const fail = (code, message, extra = {}, next = null) => ({
    ok: false,
    code,
    message,
    extra,
    ...(next ? { next } : {}),
  });

  if (kind !== "followup") {
    return fail(
      "USAGE",
      `--resume only applies to --kind followup (got --kind ${kind})`,
      { kind },
      `${cmdPrefix} dispatch --job ${jobArg} --worker ${worker || "<TERMINAL>"} --kind followup --resume${cli === "agy" ? " --cli agy" : ""} --tier <TIER>`,
    );
  }
  if (explicitMode === "followup") {
    return fail(
      "USAGE",
      "--resume starts a resumed session on a fresh shell pane and cannot be combined with --mode followup",
      { mode: explicitMode },
      `${cmdPrefix} dispatch --job ${jobArg} --worker ${worker || "<TERMINAL>"} --kind followup --resume${cli === "agy" ? " --cli agy" : ""} --tier <TIER>`,
    );
  }

  if (cli === "omp" && run && run.ompSessionId) {
    const eff = effectiveRunState(run, { now, pidAlive: pidAlive(run.pid) });
    if (eff.state !== "ended") {
      return fail(
        "REFUSED",
        `worker ${worker} already runs OMP (state ${eff.state ?? run.state}): dispatch --kind followup without --resume to message this open pane, or create a new terminal pane for --resume`,
        { worker, runState: eff.state ?? run.state },
        `${cmdPrefix} dispatch --job ${jobArg} --worker ${worker} --kind followup --tier <TIER>   (or open a new terminal and pass --resume)`,
      );
    }
  }
  if (cli === "agy" && agyTerminalState === "alive") {
    return fail(
      "REFUSED",
      `Agy terminal ${worker} is still open: dispatch --kind followup --cli agy without --resume to message this open pane, or create a new terminal pane for --resume`,
      { worker, cli: "agy" },
      `${cmdPrefix} dispatch --job ${jobArg} --worker ${worker} --kind followup --cli agy   (or open a new terminal and pass --resume)`,
    );
  }

  const allRounds = Array.isArray(job?.rounds) ? job.rounds : [];
  const candidates = [...allRounds].reverse().filter((r) => r.kind === "work" || r.kind === "followup");
  if (!candidates.length) {
    return fail(
      "REFUSED",
      "cannot --resume: this job has no previous work or followup round to resume from",
      {},
      `${cmdPrefix} dispatch --job ${jobArg} --worker ${worker || "<TERMINAL>"} --kind work${cli === "agy" ? " --cli agy" : ""} --tier <TIER>`,
    );
  }

  const ompSessionIdOf = (r) => {
    if (validId(r?.worker?.ompSessionId)) return r.worker.ompSessionId;
    if (r?.worker?.cli !== "agy" && validId(r?.resumedFrom?.session)) return r.resumedFrom.session;
    const term = r?.worker?.terminal;
    if (!runsDir || typeof term !== "string" || !TERMINAL_RE.test(term)) return null;
    if (allRounds.some((x) => x.n > r.n && x.worker?.terminal === term)) return null;
    const prevRun = readJsonSafe(path.join(runsDir, `${term}.json`));
    if (!prevRun || !validId(prevRun.ompSessionId)) return null;
    if (r.dispatchedAt && !((prevRun.lastEventAt ?? 0) >= r.dispatchedAt || (prevRun.updatedAt ?? 0) >= r.dispatchedAt)) {
      return null;
    }
    return prevRun.ompSessionId;
  };

  const agyOpenerOf = (r) => {
    const term = r?.worker?.terminal;
    if (r?.mode !== "followup" || typeof term !== "string") return r;
    for (let i = allRounds.length - 1; i >= 0; i--) {
      const x = allRounds[i];
      if (!(x.n < r.n) || x.worker?.terminal !== term || x.worker?.cli !== "agy") continue;
      if (x.resumedFrom?.session || x.mode === "fresh") return x;
    }
    return r;
  };

  const findAgyForRound = (r) => {
    const opener = agyOpenerOf(r);
    if (opener.resumedFrom?.session) {
      return hasAgyConversation(agyDataDir, opener.resumedFrom.session)
        ? { id: opener.resumedFrom.session }
        : null;
    }
    return (
      findAgyConversation(agyDataDir, opener.promptPath, { afterMs: opener.dispatchedAt ?? 0 }) ??
      (opener !== r ? findAgyConversation(agyDataDir, r.promptPath, { afterMs: opener.dispatchedAt ?? 0 }) : null)
    );
  };

  let prev = null;
  for (const r of candidates) {
    if (!r.deadAt) {
      prev = r;
      break;
    }
    const rCli = r.worker?.cli === "agy" ? "agy" : "omp";
    if (rCli === "omp") {
      if (ompSessionIdOf(r)) {
        prev = r;
        break;
      }
      continue;
    }
    if (r.resumedFrom?.session || findAgyForRound(r)) {
      prev = r;
      break;
    }
  }

  if (!prev) {
    return fail(
      "REFUSED",
      "cannot --resume: every earlier work/followup round died before starting a session",
      {},
      freshNext(),
    );
  }

  const prevCli = prev.worker?.cli === "agy" ? "agy" : "omp";
  if (prevCli !== cli) {
    return fail(
      "REFUSED",
      `cannot --resume round ${prev.n} with --cli ${cli}: round ${prev.n} ran on ${prevCli}. Pass --cli ${prevCli} --resume to keep its context, or omit --resume to start fresh on ${cli}`,
      { prevRound: prev.n, prevCli, cli },
      `${cmdPrefix} dispatch --job ${jobArg} --worker ${worker || "<TERMINAL>"} --kind followup --cli ${prevCli} --resume --tier <TIER>   (or omit --resume to start fresh on ${cli})`,
    );
  }

  if (cli === "omp") {
    const sessionId = ompSessionIdOf(prev);
    if (!sessionId) {
      return fail(
        "REFUSED",
        `cannot --resume round ${prev.n}: no ompSessionId recorded on round ${prev.n} (worker ${prev.worker?.terminal ?? "?"})`,
        { prevRound: prev.n },
        freshNext("omp"),
      );
    }
    const transcript = findSessionFile(sessionsDir, { ompSessionId: sessionId, cwd: prev.cwd || job?.cwd });
    if (!transcript) {
      return fail(
        "REFUSED",
        `cannot --resume round ${prev.n}: OMP session transcript for ${sessionId} was not found under ${fwd(sessionsDir)}`,
        { prevRound: prev.n, session: sessionId, sessionsDir: fwd(sessionsDir) },
        freshNext("omp"),
      );
    }
    return {
      ok: true,
      cli: "omp",
      resumedFrom: { round: prev.n, session: sessionId },
      transcriptPath: fwd(transcript),
      prevRound: prev.n,
    };
  }

  const agyTranscriptPath = (id) => fwd(path.join(agyDataDir, "brain", id, ".system_generated", "logs", "transcript.jsonl"));

  if (prev.resumedFrom?.session) {
    const sid = prev.resumedFrom.session;
    if (hasAgyConversation(agyDataDir, sid)) {
      return {
        ok: true,
        cli: "agy",
        resumedFrom: { round: prev.n, session: sid },
        transcriptPath: agyTranscriptPath(sid),
        prevRound: prev.n,
      };
    }
    return fail(
      "REFUSED",
      `cannot --resume round ${prev.n}: Agy conversation ${sid} is no longer present under ${fwd(agyDataDir)}`,
      { prevRound: prev.n, session: sid, agyDataDir: fwd(agyDataDir) },
      freshNext("agy"),
    );
  }

  const opener = agyOpenerOf(prev);
  if (opener.resumedFrom?.session) {
    const sid = opener.resumedFrom.session;
    if (hasAgyConversation(agyDataDir, sid)) {
      return {
        ok: true,
        cli: "agy",
        resumedFrom: { round: prev.n, session: sid },
        transcriptPath: agyTranscriptPath(sid),
        prevRound: prev.n,
      };
    }
    return fail(
      "REFUSED",
      `cannot --resume round ${prev.n}: Agy conversation ${sid} is no longer present under ${fwd(agyDataDir)}`,
      { prevRound: prev.n, session: sid, agyDataDir: fwd(agyDataDir) },
      freshNext("agy"),
    );
  }

  const found =
    findAgyConversation(agyDataDir, opener.promptPath, { afterMs: opener.dispatchedAt ?? 0 }) ??
    (opener !== prev ? findAgyConversation(agyDataDir, prev.promptPath, { afterMs: opener.dispatchedAt ?? 0 }) : null);
  if (!found) {
    return fail(
      "REFUSED",
      `cannot --resume round ${prev.n} (--cli agy): no saved Agy conversation matching round ${opener.n} prompt (${opener.promptPath}) was found under ${fwd(agyDataDir)}`,
      { prevRound: prev.n, openerRound: opener.n, agyDataDir: fwd(agyDataDir) },
      freshNext("agy"),
    );
  }
  return {
    ok: true,
    cli: "agy",
    resumedFrom: { round: prev.n, session: found.id },
    transcriptPath: found.transcriptPath,
    prevRound: prev.n,
  };
}
