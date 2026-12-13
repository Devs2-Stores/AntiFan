# `LJ send`, job worktrees and auto-closing workers

> **Terminal & worker:** app AntiFan sở hữu terminal: tạo pane worker bằng `terminal.create`, ghi prompt/followup bằng `LJ dispatch --job <dir> --worker <terminalId>` (hoặc `LJ send`), đọc trạng thái bằng `worker-status.mjs`, đóng đúng pane của Leader bằng `node E:/Work/apps/AntiFan/scripts/leader/close-worker.mjs <terminalId>`.

## `LJ send --job DIR --text "<text>"`

One command for every worker state. It reads the job and picks the way itself (`--dry-run` prints the route and writes nothing):

| Job state | Route | What happens |
|---|---|---|
| worker posted an unanswered question (`questions/q-N.json`) | `reply` | the answer file is written (`--id q-<n>` when several are pending, otherwise refused as ambiguous) |
| state `needs_input` | `answer` | `answer` reopens the round, then the text is typed into the pane |
| open Agy round | `input` | `terminal.write {input}` then `{key:"enter"}` |
| open OMP round, worker idle | `message` | `terminal.write {message}` through the broadcast path |
| open OMP round, worker running/starting/waiting_user | `queue` | `broadcast-queue.jsonl`, flushed when idle, never forced |
| no open round, or the pane is gone | `followup` | can create a round; prefer the explicit `LJ dispatch --kind followup ...` command that `LJ assess --job DIR --kind followup --prompt FILE` prints, with a new request id, after proving the previous outcome |
| closed job | refused | exit 4 |

Only this Leader's own panes are reached (`checkSendScope` + registry owner check). Verify the pane model first. Check `<job>/sends.jsonl` for actual deliveries. Exit 0 means the selected route succeeded, not necessarily that a run began; 1 is unconfirmed and 4 refused. After a timeout, inspect the job, queue, actual pane activity and report before another write. `--dry-run` is not a receipt. Never replay a non-idempotent send because of silence.

## `dispatch --worktree auto`

For a git repo job: creates `<leader-scratch>/wt/<slug>` on a new branch `leader/<slug>` from `--worktree-base` (default `origin/main`; `--worktree-branch` renames), stores `{path, branch, base, repo}` in `job.json` as `worktree` and makes it the worker's cwd. Later rounds reuse it. `node_modules` is never linked: the worker runs `npm ci --ignore-scripts` there when it needs it.

- `close` is refused while the worktree has uncommitted changes (the refusal lists them); `close --force --reason "<why they may be lost>"` overrides and records `closeWorktreeOverride`.
- `worktree-clean --job DIR` (after `close`) unlinks symlinks and junctions without following them, then runs `git worktree remove` without `--force`. The branch stays; the output says how many commits it is ahead of its base.

## Auto-closing workers

`close` now closes the job's worker panes itself through `close-worker.mjs` (result in `autoClosed`). That script only closes panes this Leader's registry names, so another Leader's pane or an unregistered split is `refused` and the close stays refused for it. `--keep-workers` skips the auto-close and records `workersKept`.
