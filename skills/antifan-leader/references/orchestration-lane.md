# Orchestration lane

> **Terminal & worker:** app AntiFan sở hữu terminal: tạo pane worker bằng `terminal.create`, ghi prompt/followup bằng `LJ dispatch --job <dir> --worker <terminalId>` (hoặc `LJ send`), đọc trạng thái bằng `worker-status.mjs`, đóng đúng pane của Leader bằng `node scripts/leader/close-worker.mjs <terminalId>`.

REQUIRED before dispatching more than one worker at a time, before deciding a
worker is stalled, and before writing a multi-job plan. This file ports the
durable parts of AK's `orchestrate` skill onto
the `LJ` tooling that actually exists in this repo. Read `dispatch.md`,
`ledger-and-rounds.md` and `leader-discipline.md` first; this file does not
repeat them.

Verified counterpart commands: `LJ dispatch|wait|wait-any|status|read|next|
overlap|gate-create|gate-resolve|worker note|worker done|answer|reply|
dedupe-lesson`. Anything an external guide names that `LJ --help` does not
list is not available here.

## 1. Dispatch lane: start, then stop watching

The rule is: "start the whole stage from one command, then end your turn".
AntiFan equivalent:

1. Plan the stage offline: one job per worker, disjoint `--files`, `--after`
   for real dependencies, `--worktree auto` for any two writers that could
   touch the same tree.
2. `LJ init` + `fill-task` every job **before** the first `terminal.create`.
   A job created after the stage started is a re-plan, not a dispatch.
3. Create panes and `dispatch` them in one batch (capacity permitting), then
   arm **one** `wait-any --mine` (bash `async:true`, `timeout:0`) and end your
   turn. Never a per-job waiter, never a polling loop, never `while true`
   around `status`.
4. A second waiter replaces the first. Two live waiters double-count wakes and
   race `answer`; kill the old one in the same breath.

Do not turn "up to ~4 in parallel" into a fixed number: the cap is
`LEADER_MAX_LIVE_WORKERS` (default 4, `--allow-busy-host` overrides) plus the
real gates `dispatch` already applies (RAM, disk, IDE-suffix route, credential
block, OVERLAP, deps). Those gates are the admission evidence; a worker that
would only wait is not a worker.

## 2. Evidence levels: liveness, activity, progress, acceptance

`worker-status.mjs` and AK `observation.md` both refuse to
infer state from silence. Same three levels here, in this order:

| Level | Question | Evidence in AntiFan | Never conclude |
|---|---|---|---|
| Liveness | is the pane process alive? | `terminal.list`/`status` row, pid | anything about work |
| Activity | did it do something since last look? | `LJ read --job DIR` tail, `agy-liveness`, `lastSeq` change, `job/progress.log` note (`LJ worker note`) | that it is progressing |
| Progress | did the accepted artifact move? | new/modified files in `round.files`/worktree, new report file, `run.state` transition | that the result is correct |
| Acceptance | is it verified? | `validate-report` + your own re-measure + `record PASS` | — |

Rules that follow:

- **`unknown` is not `running`.** If you cannot read the pane (`TERMINAL_FORBIDDEN`,
  empty buffer, `NO_RUN_FILE`), the state is unknown; say so and use the
  artifact-level probe instead of guessing.
- **Silence is a reason to look, not a reason to kill.** `--stall-min` (default
  60, owner uses 40 for agy) is a wake threshold, not proof of a stall. Agy
  does not write `run.json`, so a silent agy pane is the normal case.
- **A report lists its own `notChecked`.** Those lines are part of acceptance:
  a round whose `notChecked` holds the thing the owner asked for is not done,
  whatever its `status` says.
- **Re-measure, do not re-read.** For theme/dashboard/sheet claims the Leader
  runs the probe/QA itself (`LJ probe`, `theme.qa_validate`,
  `anti.inspect.responsive_matrix`, `anti.theme.await_cdn_sync`) and stores the
  output with `record`. "The worker said it checked" is not evidence.
- **Late report ≠ current round.** A report that arrives after you dispatched a
  retry belongs to the abandoned round; reconcile by `round` number before
  accepting it.

## 3. Worker task shaping

Every work prompt, via `fill-task` + the template, must name exactly:

- **Target**: absolute paths or the bound theme folder (`--cwd`), plus the one
  artifact that proves success (test file, screenshot, report path).
- **Change**: the behaviour to reach, not a rewrite licence.
- **Constraints**: what must not change (public contracts, other agents' hunks,
  no commit/push unless told, no app restart).
- **Editable set**: the files it may write; everything else is read-only. This
  is the same set you pass to `--files`, so OVERLAP enforces it mechanically.
- **Evidence contract**: `leader-report/1` per `report-contract.md`, with the
  commands the Leader can rerun (`verify[]`) and an honest `notChecked[]`.
- **Stop line**: `Status: DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT`
  and, for a question, `LJ worker done`/`ask-leader` instead of a guess.

A failing check is a **result**, not a failed task: a worker that reports "test
X fails, cause Y" has done the job. A worker that reports "all good" with no
rerunnable command has not, even when it is green.

## 4. Route and scope discipline (AK scope gate)

- Current worker set is `agy` by default, `omp` on fallback (owner, 02/12/2026).
  A fallback is a **route change**: it is already recorded as
  `round.worker.cliFallback` and warns on stderr — repeat it to the owner; never
  let a fallback silently raise or lower the tier.
- `--tier`/`--model`/`--effort` are floors, not menu items: `deep` work does not
  drop to `mechanical` because a pane is busy, and a paid model needs `--reason`.
  After a FAIL the ledger already suggests one tier up (`afterFail`); take it.
- Widening is visible: more jobs, a new repo, `--allow-busy-host`,
  `--allow-overlap`, `--ignore-deps`, `--allow-extra-round` are all
  scope-widening flags. Each needs the reason the owner would accept, and each
  appears in the report.
- Do not add a runtime the owner did not ask for. AntiFan has exactly two
  worker CLIs; "install a third orchestrator" is an owner decision, not a
  Leader improvisation.

## 5. Ownership and worktrees

- One writer per file per round. `--files` + OVERLAP is the mechanism; when a
  job legitimately spans a shared file, sequence the rounds instead of
  `--allow-overlap`.
- Two writers on the same tree with no isolation: use `--worktree auto` and
  integrate yourself after the review round. A worktree prevents edit
  collisions, it is not a sandbox (no OS isolation, no network policy).
- A timed-out or killed round may still be writing. Never start a second writer
  on the same files until the pane is closed (`close-worker.mjs`) or the
  worktree is checked; a cancelled request is not a stopped writer.
- The Leader never edits code: it holds the tree, reviews diffs, and merges.
- Builds in a fresh `wt/<slug>` have no incremental gain and cost 1-1.3 GB each;
  two at once already paged this 16 GB box (02/12/2026, 22,948 hard faults/s).
  Run every worker build through `node scripts/leader/tsc-slot.mjs --slots 2 --
  <build command>` (wait-for-slot, stale locks reclaimed) instead of plain
  `tsc`/`npm run check`, and put that command in the round prompt.

## 6. Gates instead of improvised questions

A step that needs the owner (restart the app, push, login, spend, delete) is a
gate: `LJ gate-create`, shown by `board`/`status`, resolved by `LJ gate-resolve`
with the owner's words. Do not encode it as a `NEEDS_INPUT` round the worker
invented, and do not decide it yourself because the worker asked.

Questions a worker asks that `leader-discipline.md` §4b already allows the
Leader to answer (restart a dev server it started, pick its model, close it,
rerun tests) are answered by the Leader with the `Leader quyết:` prefix; they
never become gates.

## 7. Failure ladder (bounded, in this order)

1. **Inspect**: `LJ read`, `LJ status`, artifact mtime, `LJ overlap`. Classify:
   real failure, stall, drift, or your own monitoring bug.
2. **Nudge once per distinct symptom**: `LJ send --kind message` (agy: the dialog
   nudge path). Two nudges maximum (`AGY_MAX_NUDGES`), then escalate.
3. **Retry as a new round** with the previous round abandoned and the cause
   written into the prompt. Never re-dispatch identical text against an
   unchanged cause.
4. **Re-scope**: split the job, narrow `--files`, raise the tier, change the
   worker CLI.
5. **Block**: `worker_dead`/`needs_input` is reported to the owner with the
   probe evidence, not papered over.

Exit codes are the ladder's vocabulary: 3 wait timeout, 5 needs input, 6 worker
dead, 7 undelivered, 8 OVERLAP, 9 stalled, 10 mid-round question, 11
ESCALATION, 12 CAPACITY. Never `--force` a refusal; the reason names the fix.

## 8. What not to copy from AK

- **No server, daemon, broker or dashboard.** `LJ` files under the job dir are
  the state. Adding a coordination service is out of scope for this skill.
- **No numeric `reasoning_effort`.** Effort here is `--effort` for OMP only; agy
  takes a model, not an effort. Model names never travel between CLIs.
- **No heredocs.** Prompts go through `fill-task`/`write`; a heredoc into
  `terminal.write` mangles the pane.
- **No polling loops.** A watcher is one `wait-any` process; a script that
  loops `status` every N seconds is a defect.
- **No subagent fallback in place of a worker.** When a pane cannot start, the
  answer is a visible setup step or a report to the owner, not a silent switch
  to an in-session agent that loses its own resume handle.
- **No "the worker said it worked".** Same as §2: the Leader's own measurement
  is the acceptance.

## 9. Multi-Leader reality

Several Leader sessions may share this host. Before sizing a stage: check
`anti.diagnostics_memory` (or `status --all`), count other Leaders' live panes,
and remember `terminal.create` refuses under the memory reserve. A stage that
would starve another Leader's waiter is a bad stage: drop to one or two workers,
or sequence.
