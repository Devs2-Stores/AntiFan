# Mid-job approval gates (`LJ gate-*`)

Loaded when a job pauses mid-way for an explicit decision from the owner before the next round (`blocks: dispatch`) or before closing (`blocks: close`).

## Data contract (`job.json.gates`)

`job.json.gates` is an array of gate records managed only by `leader-job.mjs`:

```json
{
  "id": "g-1",
  "title": "Xác nhận đổi layout header live",
  "blocks": "dispatch",
  "state": "pending",
  "createdAt": 1796150000000
}
```

When resolved (`approved` or `rejected`), `resolvedAt` (epoch ms) and `ownerQuote` (single-line owner words, 1-500 chars) are added on the gate. Legacy jobs without `job.gates` behave identically to having an empty array.

## Commands

- Create a pending gate:
  `LJ gate-create --job DIR --title "<text>" [--blocks dispatch|close]`
  Assigns sequential id `g-<n>` (`g-1`, `g-2`, ...). `--blocks` defaults to `dispatch`. Refused (exit 4) on a `closed` job; invalid title/blocks exits 2.
- Resolve a pending gate with the owner's quote:
  `LJ gate-resolve --job DIR --id g-<n> --approve|--reject --owner-quote "<owner's own words>"`
  `--owner-quote` is mandatory (single non-empty line, 1-500 chars). Both `--approve` and `--reject` unblock the gate once resolved (`--reject` lets the Leader adjust the plan and dispatch a new round or close accordingly). Refused (exit 4) if the gate is already resolved or the job is `closed`.
- List gates (read-only):
  `LJ gates [--job DIR] [--leader TERMINAL] [--all]`
  With `--job`, lists all gates of that job; otherwise lists across the Leader's open jobs (pending first, then job name, then numeric gate id; `--all` includes closed jobs).

## Blocking and visibility

- `LJ dispatch` refuses with exit 4 while any gate with `blocks: "dispatch"` is `pending`, printing `next:` hints pointing to `gate-resolve` for each blocking gate.
- `LJ close` (including `close --force`) refuses with exit 4 while any gate with `blocks: "close"` is `pending`, printing `next:` hints pointing to `gate-resolve`.
- `LJ needs-me` prioritizes jobs with pending gates at the top (`needsMe: true`), prepends `GATE pending: g-<n> (blocks <type>): <title>` to `blocking`, and returns top-level `pendingGates`.
- `LJ next` and `LJ status` also include `pendingGates` and `gate-resolve` hints whenever a pending gate blocks the next action.
