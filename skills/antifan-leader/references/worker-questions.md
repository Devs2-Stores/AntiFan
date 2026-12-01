# Mid-round worker questions (`questions` / `reply`)

When a running worker hits a quick decision mid-round without ending its turn (`STATUS: NEEDS_INPUT`), it writes a question file into `<job>/questions/` and waits for the matching answer file.

## File contract

- Question (written by worker): `<job>/questions/q-<n>.json`
  ```json
  { "id": "q-1", "round": 1, "worker": "terminal-7", "text": "...", "options": ["A", "B"], "askedAt": 1793000000000 }
  ```
  `options` is optional. `n` increases monotonically (`q-1`, `q-2`, ...).
- Answer (written atomically via temp file + rename by `LJ reply`): `<job>/questions/q-<n>.answer.json`
  ```json
  { "id": "q-1", "text": "...", "choice": "A", "answeredBy": "leader", "answeredAt": 1793000005000 }
  ```
  `choice` is included only when `--choice` is passed. `answeredBy` is `"leader"` or `"owner"`.

## Commands

- List unanswered questions:
  - `LJ questions --job DIR` (ordered by question number `n` ascending)
  - `LJ questions [--leader TERMINAL] [--all]` (across a Leader's open jobs, ordered earliest `askedAt` first; `--all` includes closed jobs)
- Reply to a pending question:
  - `LJ reply --job DIR --id q-<n> --text "<answer>" [--choice "<option>"] [--owner-quote "<owner's words>"] [--answered-by leader|owner]`
  - `--choice` must match one of `question.options` verbatim; passing `--choice` when `options` is missing or empty, or passing a value outside `options`, is refused (exit 4).
  - Replying twice to the same `q-<n>` is refused (exit 4); the first answer file is never overwritten.
  - `--text` is scanned like a follow-up prompt: naming a theme CLI command outside `E:/Work/AGENTS.md` §8 is refused (exit 4) unless `--owner-quote` is supplied (stored in `job.approvals[]`).
  - Default `answeredBy` is `"owner"` when `--owner-quote` is present, otherwise `"leader"`.
  - Difference from `LJ answer`: use `LJ reply` for live mid-round `<job>/questions/q-<n>.json` while the round stays `dispatched`; use `LJ answer` only after a round has settled with `STATUS: NEEDS_INPUT` (`state: needs_input`).

## `wait`, `wait-any`, and `needs-me`

- `LJ wait --job DIR` watches `<job>/questions/` alongside worker run files. As soon as an unanswered `q-<n>.json` is present or appears, `wait` emits `{"cmd":"wait","event":"question",...}` and exits with code **`10`** (`EXIT.QUESTION`). The round stays open (`dispatched`) and will not be falsely flagged `stalled` while waiting for a reply. Reply with `LJ reply`, then run `wait` again.
- `LJ wait-any` returns the first job with an unanswered question immediately with exit code **`10`**, `firstEvent: "question"`, and `question` on the `first` event line.
- `LJ needs-me` (both JSON and `--text`) is read-only and places jobs with unanswered mid-round questions at the very top of the board, ahead of `needs_input`, `worker_dead`, `verified`, and `stale`.
