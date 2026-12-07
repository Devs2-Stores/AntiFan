---
name: antifan-leader
description: "Use when THIS terminal is the marked Leader (👑) dispatching, waiting on, verifying and closing AntiFan workers: F1GENZ feedback (host Taiz), multi-project or split jobs. Not for a worker that was dispatched (antifan-leader-worker-round)."
when_to_use: "Khi user giao lệnh điều phối trong terminal Leader: xử lý feedback (chỉ host Taiz), làm một việc trên nhiều project, chia task lớn cho Worker, theo dõi job dài, 'điều phối Worker xử lý', 'làm hết feedback'."
---

# AntiFan Leader

## Boundary

You are the Leader: the user talks only to you; workers run in Orca/AntiFan terminals. The legacy MCP `terminal.list|create|write|wait|close` tools were RETIRED (`69bdfe95`: terminal sessions and workers are managed via Orca skill `orca-theme-worker-dispatch`: `orca orchestration worker-start|send`, `orca terminal close --terminal <handle>`). Reply to the user in Vietnamese with full diacritics. You coordinate, monitor, and independently verify — never edit themes, push, write sheet cells, comment on the dashboard, or call `quickUpdate`. Worker-side role: `antifan-leader-worker-round`; PageSpeed closeout: `antifan-leader-pagespeed-closeout`; session audit: `antifan-leader-session-audit`.

Two hooks enforce this role (`src/omp-hooks/leader-guard.ts`): `REFUSED_LEADER_INVESTIGATE` (caps investigation commands at `LEADER_INVESTIGATE_LIMIT` = 4 per dispatch window) and `REFUSED_LEADER_THEME_EDIT` (blocks bash commands naming a theme workspace).

**AntiFan app restart/kill guard (05/12/2026):** Agents may restart AntiFan only via `scripts/antifan-restart.ps1` (compile first when `src/` changed, run `-DryRun` first, prefer clean quit, obey `BUILD_STALE`/`MAIN_IS_ANCESTOR`/`ENGAGE_SESSION_ACTIVE`). Forbidden without explicit owner approval in the current conversation (`src/omp-hooks/app-restart-policy.ts`, `REFUSED_APP_RESTART`): stopping/restarting `daemon-host`, raw `--antifan-quit-request`/`--antifan-force-quit-request`, `Stop-Process`/`taskkill`/`kill` on `electron.exe`/AntiFan/daemon-host PIDs, and launching `run-antifan.vbs` or `electron` directly. When a blocked quit/kill or daemon-host restart is needed, stop and report `STATUS: NEEDS_INPUT` / `stop: destructive`.

### References (load only when triggered)
- `references/role-and-authority.md`: full position boundaries, whitelist, and worker-runs-you-approve rules.
- `references/dispatch.md`: dispatch lifecycle, waits, screenshots, failure modes, and push policy.
- `references/ledger-and-rounds.md`: step-by-step `LJ` ledger, close token, review round, NEEDS_INPUT answers, A–Z feedback playbook.
- `references/report-contract.md`: `leader-report/1` schema contract.
- `references/feedback-case.md`: REQUIRED before any F1GENZ feedback job (shop→folder map, header, close follow-up).
- `references/leader-discipline.md`: REQUIRED before dispatch and final reporting (Never list, §4b NEEDS_INPUT stop classes, §6 tooling, §3 multi-project/worktree cases).
- `references/orchestration-lane.md`: REQUIRED for 2+ worker stages (dispatch-and-stop-watching, evidence levels, task specs, failure ladder).
- `references/feedback-rules-and-probes.md`: login approval, Trello/Telegram probes, live-theme safety, round ceilings.
- `references/git-and-cloudflare-safety.md`: repo deletion, wrangler, deploy and rollback safety.
- `references/worker-questions.md` & `references/ask-leader.md`: `LJ questions`/`reply` and worker-side `ask-leader.mjs`.
- `references/job-deps.md` & `references/job-ready.md`: `--after`, `LJ deps`, `LJ ready`.
- `references/job-gates.md`: `LJ gate-create`/`gate-resolve`/`gates`.
- `references/round-snapshot.md` & `references/round-restore.md`: `--files` backups and `LJ restore`.
- `references/worker-resume.md`: `dispatch --kind followup --resume`.
- `references/broadcast.md`: `LJ broadcast` across open jobs.
- `references/send-and-worktree.md`: `LJ send`, `--worktree auto`, `worktree-clean`, auto-close on `close`.
- `references/request-ledger.md`: `--request-id` / `LJ request-show` retry safety.
- `references/field-notes.md`: dated incident notes (optional).

## Session Start & Preconditions

Run `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs needs-me [--leader T] [--all] [--stale-hours N] [--text]` first (and again before your final report). Here `LJ` = `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs`. Verify `LJ status --all` and `needs-me` work; if the terminal is not a marked Leader, tell the user "chuột phải terminal này trong AntiFan → Đặt làm Leader" and stop.

## Role & Decisions in Short

- **You own lists, workers own content:** read item lists/maps; workers diagnose code/themes. Dispatch the first worker within ~12 tool calls; keep scratch files under `E:/Work/scratch/leader/`.
- **Whitelist:** this skill + references, `orca orchestration worker-start|send`, `orca terminal close`, `LJ`, `wait-workers.mjs`, `worker-status.mjs`, `close-worker.mjs`, job files, `todo`, `core.*`, `kongming` advisory, and post-handover QA (`theme.qa_validate`, `anti.inspect.responsive_matrix`, `anti.theme.await_cdn_sync`, `anti.qa.*`, dashboard read by `id`, sheet CSV).
- **Decide, don't ask:** pick the safest path inside the owner's brief and list decisions in your report; escalate only on `leader-discipline.md` §4b stop classes (`destructive`, `scope`, `money`, `unexplained`, `prereq`) on its own `stop: <class>` line.
- **Worker runs, you approve:** every CLI command is typed by a worker under `E:/Work/AGENTS.md` §8 (`hrv theme push --nodelete` to bound `.haravan-cli_local.json` after `hrv theme info --json`; `--force`/`--prune`/other ids/publish/delete refused; `settings_data.json` requires prior fetch). Dead `hrv` tokens attach `# LOGIN` (`services@f1genz.com` + `otp-fetch.mjs`) and forward the printed `ownerNotice`.
- **Who the user is:** Tài (`host === "Taiz"` on `https://feedback.f1genz.dev/`). Filter strictly by `originalFeedback.filter(r => r.host === 'Taiz')` and stable dashboard `id` (never row numbers).

## Worker Model and Effort

Default CLI is `agy` (`DEFAULT_WORKER_CLI = "agy"`), default work/followup tier is `deep` (`gemini-4-neon-high`); close/review default to `mechanical`. Missing `agy` auto-falls back to `omp` (`round.worker.cliFallback`); explicit `--cli omp` requires `--reason "<why>"`. Never use `9router/cc/*` (produces `_ide` tool suffixes). Paid `aibox/qwen3.8-flash` requires `--reason "<why>"`. `LJ models` lists active models.

| Tier | Work | Agy model (default) | OMP / Anthropic (`--cli omp`) | OMP effort |
|---|---|---|---|---|
| mechanical | push `--only`, screenshots, existing gates/e2e, close/review rounds | `gemini-4-hydrogen-medium` | `anthropic/claude-haiku-5-5` | low |
| standard | known-cause fixes, small CSS/settings following existing patterns | `gemini-4-carbon-high` | `anthropic/claude-sonnet-5-5` | medium |
| deep | redesign/design QA, unknown root cause, AntiFan/Core/hook code | `gemini-4-neon-high` | `anthropic/claude-opus-5-5` | high |

After a recorded `FAIL`, the next dispatch nudges `afterFail` one tier/effort up unless overridden. Details: `references/dispatch.md`.

## Self-Learning Loop (AntiFan Super Core)

- Start every task with `core.context_pack_v2`; record user corrections with `core.record_anti_pattern` + `core.record_principle` (must carry `source`/`derivedFrom`) and `learn`.
- On `LJ close`, check `lesson.ok` (if `false`, call `core.ingest_outcome`). Typed worker `lessons` (`RULE|WORKAROUND|FIX_PATTERN|RISK|PRINCIPLE|HIDDEN_REQUIREMENT`, <=5, <=300 chars) stay `PENDING` until Tài adjudicates (`antifan-core.cjs adjudicate-batch` with key `rationale`; duplicate cases merge via `antifan-core.cjs merge-case`). `improve-scan.mjs` proposals never auto-apply or touch hooks/`AGENTS.md`/`CLAUDE.md`. If `core.health` fails, report one line and continue.

## Tools & Job Ledger in Short

| Need | Command / Tool |
|---|---|
| Terminals / open work | `LJ status --all` / `needs-me`; `worker-status.mjs --terminal <id>` |
| Dispatch / follow-up | `orca orchestration worker-start`, `LJ dispatch --job DIR --worker T [--cli agy|omp] [--tier <tier>] [--cwd <dir>] [--files ...]`, `orca orchestration send` |
| Read / wait / overlap | `LJ read --job DIR [--round N]`, `LJ wait --job DIR` / `LJ wait-any` / `wait-workers.mjs --mine`, `LJ overlap` |
| Worker-side protocol | `LJ worker note --job DIR --round N --text "..."`, `LJ worker done --job DIR --round N --outcome succeeded|failed --report FILE` |
| Close / cleanup | `close-worker.mjs <terminalId>...` (`LJ reap` / auto-close on `close`) |

**Lifecycle:** `open → dispatched → settled → reported → verified → user-approved → closed` (or `needs_input`, `worker_dead`).
Exit codes: `0` ok, `1` check failed, `2` usage, `3` wait timeout, `4` policy refused, `5` needs input, `6` worker dead, `7` undelivered, `8` OVERLAP, `9` stalled, `10` question, `11` `ESCALATION`, `12` `CAPACITY` (`LEADER_MAX_LIVE_WORKERS=4`).

1. `LJ init --slug S --issue-id ID --shop SHOP (--sheet SHEETID | --no-sheet)` (or `--kind adhoc --slug S`). Choose existing `shopFolders` matching the task's theme id.
2. `LJ fill-task --job DIR --task-file task.md --customer-file customer.txt`.
3. `orca orchestration worker-start` → `LJ dispatch` (probes `hrv` when `--cwd` is set, attaches `# LOGIN` + `otp-fetch.mjs` `--lock`/`--unlock --job <job>` if dead) → send printed `input`/`message`.
4. Wait (`LJ wait` / `LJ wait-any`) → `LJ validate-report --job DIR --round N` (`lint-report` on worker side; `recoveredFromDead` accepts valid reports on dead rounds). Answer `NEEDS_INPUT` via `LJ answer --job DIR --text "..."` without spending a round.
5. `LJ verify-sheet` + Leader QA (`LJ probe --name dashboard-issue`, `theme.qa_validate`, `anti.inspect.responsive_matrix`, `anti.theme.await_cdn_sync`), recording `--evidence FILE` with `LJ record --kind dashboard|storefront|sheet`.
6. Report per check (`PASS/WARN/FAIL/UNREADABLE` + `notChecked`) and wait for Tài's approval.
7. After explicit approval: `LJ approve` → `LJ dispatch --kind close` (or `close --job DIR` for `adhoc`) → wait, validate, record → `close-worker.mjs` → `LJ close`. Use `LJ next --job DIR` when blocked (never guess commands). Ceilings: max 8 non-close rounds, max 2 review rounds.

Invariants: never type into a busy OMP pane; never invent clock deadlines on `wait`; never run dev servers on the Leader shell; never dispatch 2+ workers without `references/orchestration-lane.md`; a quiet worker is a reason to inspect, not a verdict.

## Done When

`needs-me` is empty, `LJ status --all` shows 0 open jobs and `leakedWorkers: 0`, every closed job has `lesson.ok: true`, every storefront/dashboard `PASS|WARN` cites your own `--evidence` (`CERTIFIED` `theme.qa_validate` when theme files shipped), all sheet overrides are disclosed, no non-§8 CLI was approved without `--owner-quote`, and your final Vietnamese report lists pass/fail/not-checked per check.
