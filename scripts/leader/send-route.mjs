// send-route.mjs - which way `leader-job send` delivers a Leader's text to a job's worker.
//
// One command for every worker state (owner Tài, research 02/12/2026: Orca has a single `send`; AntiFan had answer, reply,
// broadcast and dispatch --kind followup, and the Leader had to pick). planSendRoute only decides; leader-job.mjs runs it.
//
// Routes, in priority order:
//   reply     the worker posted an unanswered mid-round question (questions/q-N.json): write its answer file.
//   answer    job state needs_input (the round ended NEEDS_INPUT): `answer` reopens the round, then the text goes to the pane.
//   input     an open Agy round whose pane is still registered: terminal.write {input: text} then {key: "enter"}.
//   message   an open OMP round, worker idle: terminal.write {message: text} (through the broadcast path).
//   queue     an open OMP round, worker busy/starting/waiting_user: broadcast-queue.jsonl, flushed when idle (never forced).
//   followup  no open round (settled or dead worker): a new followup round is dispatched and its prompt delivered.
//   refuse    closed job, or a headless round that is still running (no pane to type into).

import { activeWorkersOfJob, inspectWorkerForBroadcast } from "./broadcast.mjs";
import { isHeadlessRound } from "./headless-dispatch.mjs";

/**
 * @param {object} ctx
 * @param {object} ctx.job            parsed job.json
 * @param {Array}  ctx.pendingQuestions  unanswered questions of the job (listPendingQuestions)
 * @param {string|null} ctx.questionId   --id given by the caller
 * @param {object} ctx.inspect        { runsDir, sessionsDir, configDir, registry } for worker liveness
 * @param {number} [ctx.now]
 * @returns {{route: string, why: string, [k: string]: any}}
 */
export function planSendRoute({ job, pendingQuestions = [], questionId = null, inspect = {}, now = Date.now() }) {
  if (job.state === "closed") return { route: "refuse", why: "job is closed" };
  if (questionId) {
    const q = pendingQuestions.find((x) => x.id === questionId);
    if (!q) return { route: "refuse", why: `question ${questionId} is not pending (answered or never asked)` };
    return { route: "reply", questionId, why: `worker asked ${questionId} and waits for its answer file` };
  }
  if (pendingQuestions.length === 1) return { route: "reply", questionId: pendingQuestions[0].id, why: `worker asked ${pendingQuestions[0].id} and waits for its answer file` };
  if (pendingQuestions.length > 1) {
    return { route: "refuse", why: `${pendingQuestions.length} questions are pending (${pendingQuestions.map((q) => q.id).join(", ")}): pass --id q-<n> to pick the one this text answers`, ambiguous: true };
  }
  const openRounds = (job.rounds ?? []).filter((r) => !r.settledAt && !r.deadAt);
  if (job.state === "needs_input") {
    const last = job.rounds?.at(-1);
    if (last && isHeadlessRound(last)) return { route: "followup", why: "NEEDS_INPUT from a legacy headless worker (no pane): a followup round on a visible pane carries the answer" };
    return { route: "answer", why: "latest round ended NEEDS_INPUT: answer reopens it" };
  }
  const headlessOpen = openRounds.filter((r) => isHeadlessRound(r));
  if (headlessOpen.length) return { route: "refuse", why: `headless round ${headlessOpen[0].n} is still running and has no pane to type into: wait for it to settle, then send again` };
  if (openRounds.length) {
    const target = activeWorkersOfJob(job).find((w) => openRounds.some((r) => r.n === w.round));
    if (target) {
      const info = inspectWorkerForBroadcast(target.terminal, target.cli, inspect, now);
      if (!info.alive) return { route: "followup", terminal: target.terminal, cli: target.cli, why: `worker ${target.terminal} is gone (${info.why ?? info.state}): a followup round starts the work again` };
      if (target.cli === "agy") return { route: "input", terminal: target.terminal, cli: "agy", round: target.round, why: `Agy pane ${target.terminal} is open: typed as input, then Enter` };
      if (info.bucket === "idle") return { route: "message", terminal: target.terminal, cli: "omp", round: target.round, why: `OMP worker ${target.terminal} is idle` };
      return { route: "queue", terminal: target.terminal, cli: "omp", round: target.round, workerState: info.state, why: `OMP worker ${target.terminal} is ${info.state}: queued until idle, never forced` };
    }
  }
  return { route: "followup", why: "no open round: the worker finished, so a followup round carries the text" };
}
