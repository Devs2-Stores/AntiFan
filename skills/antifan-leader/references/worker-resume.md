# Resuming a closed worker pane (`--kind followup --resume`)

Use `--resume` on `LJ dispatch --kind followup` when the previous worker pane is closed or its CLI session ended, so a newly opened shell pane keeps the previous round's conversation context instead of starting from a blank session.

## Command syntax

`LJ assess --job <DIR> --kind followup --worker <OLD_TERMINAL> --prompt <FOLLOWUP_PROMPT>` prints this command, `--resume` included, when the old pane is closed or the round needs another model or effort; run what it prints with the new terminal id. The shapes:

Explicit OMP route (previous session must be OMP):

```text
node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs dispatch \
  --job <DIR> --worker <NEW_TERMINAL> --prompt <FOLLOWUP_PROMPT> \
  --kind followup --resume --cli omp --tier <TIER> --reason "<why omp>"
```

Agy worker (`--cli agy`):

```text
node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs dispatch \
  --job <DIR> --worker <NEW_TERMINAL> --prompt <FOLLOWUP_PROMPT> \
  --kind followup --cli agy --resume --tier <TIER> --model <MODEL> --brief <BRIEF>
```

## What dispatch produces

- Sets `mode: "fresh"` (sends `input` to a shell pane, no `message` field).
- For OMP: runs `findSessionFile` in `OMP_SESSIONS_DIR` (default `~/.omp/agent/sessions`) using the previous round's `ompSessionId` and prints:
  `omp --resume "<transcriptPath>" --model <id> --thinking <effort> "@<promptPath>"\r`
  The transcript path is quoted so directories with spaces work in PowerShell 5.1.
- For Agy: resolves the saved conversation ID in `AGY_DATA_DIR` (default `~/.gemini/antigravity-cli`, matching `brain/<id>/.system_generated/logs/transcript.jsonl` + `conversations/<id>.db`, or `resumedFrom.session` on a chained resume) and writes `launch-r<N>.ps1` with:
  `& agy --resume '<id>' --model '<MODEL>' --dangerously-skip-permissions -i '<agyPrompt>'` (the model the dispatch named)
- Records `round.resumedFrom: { round, session }` in `job.json` and emits `resumedFrom` and `resumeTranscript` in the dispatch JSON output.
- Still appends `followupPrefill` (`notChecked` / WARN notes from the prior round) and skips the fresh-round guard-value check (the resumed session already holds round 1's guard block).

## Round selection & refusals

- `--resume` is valid only with `--kind followup` and cannot be combined with `--mode followup` (exit 2).
- Refused (exit 4) if the target worker pane already runs an open OMP or Agy session (omit `--resume` to message an open pane, or create a new terminal pane).
- Selects the latest `work` or `followup` round, skipping `review`/`close` rounds and skipping `deadAt` rounds that died before starting a session. A non-dead round whose session or transcript cannot be found on disk is refused (exit 4) rather than silently falling back to an older round.
- Cross-CLI resume (e.g. `--cli agy --resume` against an OMP round, or vice versa) is refused (exit 4) with a clear `next:` command.
