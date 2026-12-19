# AntiFan Browser Desktop — Operations

Local Control Plane operations for OMP / agent CLI clients through MCP. Browser, device, terminal, artifact, and theme QA services execute explicit capabilities; external agents retain planning and repair responsibility.

> **Scope Invariant (Personal / Non-Public Tooling):**
> AntiFan Browser Desktop is strictly an internal, personal developer companion. Chrome Web Store publishing, EV Code Signing certificates, and public auto-update servers are out-of-scope. Packaging uses `npm run package` and local script runners.

## Request autonomy (opt in)

Use Node 24. No worker, pilot, schedule or trial is started by installing the code.
`observe` measures supervised work. `pilot` executes only bounded local file operations;
neither mode grants permission to publish, change a live store, charge an account or send
a message. A job can be closed administratively and still fail acceptance.

### Before enabling

1. Work in a private data directory. For drills, isolate `ANTIFAN_DATA_ROOT`,
   `LEADER_JOBS_ROOT`, `LEADER_RUNS_DIR`, `ANTIFAN_CONFIG_DIR` and `SUPER_CORE_DB` from
   production; point them at absolute paths, not junctions. Create the jobs directory
   outside the source workspace.
   Use `LEADER_LEARN=off` unless measuring learning in a separate database. Back up
   the ledger, configuration and a consistent SQLite snapshot before live enrollment.
2. The installed Main, launcher, OS identity, environment, configuration, jobs and
   ledger must be trusted. Restrict write access to the operator. This is not isolation
   from a process with arbitrary write access to those files. Never run an untrusted
   shell in that account. The unattended executor does not launch models or shells.
3. Keep the owner's Ed25519 private key offline. Install only its PEM SPKI public key at
   `config/autonomy-owner.pub` under the data root. Sign exact UTF-8 JSON bytes
   `{"operation":"…","subject":"…","payload":{…}}`; place the raw 64-byte signature
   beside the input as `<filename>.sig`. Do not paste keys, quotes or exports in chat.
   Use operation/subject `touch`/case key, `shift`/shift ID, `resume`/shift ID,
   `gate`/case key and `protocol`/policy ID. Use a new decision reference each time.
4. First rehearse a successful handoff, a refused action and a lost Leader on
   throwaway inputs. Verify the installed version, then run a supervised case.
   Keep real work in observe mode until all four checks and operator approval.

### Intake and owner time

Run `node scripts/leader/autonomy.mjs --help` for the argument list. Unless noted,
the commands below are subcommands of this script. Dates in files are integer UTC
milliseconds. Digests are lowercase SHA-256 hex. Use short, stable, non-personal
codes, not titles, URLs or free text.

* `describe --workspace DIR --plan FILE` hashes a proposed action **without running
  it**. The JSON plan has `action` and a relative source `file` with `/` separators.
  Use the exact spelling and casing on disk. `inspect` takes no other fields.
  `compare` and `verify` take `expected` (the case revision digest);
  `stage` takes literal `before` and `after`, with exactly one match. Only a new
  `isolated-rN.txt` in the job directory can be written. Review the output digest
  and the source before authorizing it.
* `intake --spec FILE` takes `source` (`adhoc` or `feedback`), immutable `sourceId`,
  `workUnit`, `projectId`, `mode`, `cohort` (`internal` or `feedback` respectively),
  `kind`, `complexity`, `receivedAt`, `dueAt`, `scopeDigest`, product `revision`
  and `requiredChecks` (objects with `checkId` and `targetDigest`). Feedback also
  needs `host` and `shop`; use the exact source identifiers from the job. Use `adhoc`
  for a technical check or `storefront`, `dashboard`, `sheet` for feedback. Never
  remove a required external action to qualify for pilot. Use the authorized target
  digest and the intended product digest from `describe` for local work.
* Use `policyId` and `pairId` to register both arms before results are known. For
  excluded cases use `exclusionCode` instead of a pair: `drill`, `supervised`,
  `dependent`, `live` or `out-of-scope`. Pilot always requires a policy. The
  `caseKey` covers source identity and original work unit, not attempts or titles.
  Reuse it on every job, retry and reopen. Do not rotate the ledger HMAC key.
* `touch --case-key KEY --event FILE` consumes a signed event with a stable
  32–64 hex `eventId`, `actor: "owner"`, `kind`, `reasonCode`, `startedAt` and
  `endedAt`. Durations are `brief`, `approval`, `status`, `rescue`, `review` or
  `measurement`. Record outside intervention too; routine approval is not rescue.
  For point events set the two times equal: `reopen`, `attest`, `attest-zero`,
  `cost` (add nonnegative integer `costMicros`), or `safety` (reason `authority`,
  `replay`, `wrong-target`, `data-leak` or `cost-cap`). Confirm minutes at end of
  shift after all activity. Unattested minutes and unrecorded cost are unknown, not zero.
  Time is the union of active intervals split across simultaneous requests. Coordination
  excludes measurement; owner minutes include it. Waiting time is not labor.
* `digest [--as-of ISO]` lists decisions, deadlines, ownership, next checks, learning and
  the weekly opportunity, including requests with no job. Use a timezone such as
  `+07:00`. `schedule --export FILE` groups filtered rows `automationId,scheduledFor,
  runId,status,receiptDigest?,reasonCode?` by occurrence. `queued` then `ok` without a
  downstream receipt is unknown. `missing-sub2` indicates an attribution gap.

### Running and stopping a shift

After intake, wait for Main to observe the registered Leader and any fallback in the
same project. Main writes that view to `leader/autonomy/main.json` under the data root
about once a minute; the first sample after the first intake can take five minutes. It
expects `ANTIFAN_CONFIG_DIR` to be the data root's `config`. `shift --spec FILE`
requires a signed payload with `shiftId`, `projectId`, `caseKeys`, `owner`, `fallback`
(or null), `dueAt`, `expiresAt`, `ownerDecisionRef`,
`maxExtraCostVnd: 0`, `maxRounds: 2`, `actions` and `targets`. For each actor copy
`{terminal,ompSessionId,projectId}` from the corresponding `live` row in Main's
local `leaders` array. Each target is the complete `describe` result
plus `caseKey`, `scopeDigest` and `revision`. Use at most twelve hours. A verified
project and current process lineage are required; a terminal ID alone is not authority.
A case joins at most one shift, and a second work round needs its own declared target.
If the shift expires before acceptance, park the job; the request returns to the operator.

1. Run the usual `node scripts/leader/leader-job.mjs init` with `--case-key KEY`.
   For example, add `--kind adhoc --slug comparison` for a technical request.
   Use `--no-sheet` or a vetted offline snapshot for feedback pilot initialization.
   Never enroll an in-flight job. `next --shift ID` previews the decision list.
   `notify --shift ID` publishes deduplicated alerts to the internal inbox. Review
   `digest` each morning and alert on missing authority or imminent deadlines.
2. For a runnable pilot job use `leader-job.mjs assess --job DIR --plan FILE` then
   `leader-job.mjs dispatch --job DIR --plan FILE --assessment HASH --request-id ID`.
   Use the same request ID only to retrieve the same result. No manual sends,
   queue, `--force`, model selection, shell commands or extra rounds. Reassess after
   any change. Parallel work must have independent targets and accepted dependencies.
3. A verified shift participant can run `hold --shift ID` without taking the case lock.
   If Main is unavailable, use `hold --shift ID --decision FILE` with the owner's
   signature over operation `hold`, subject `ID` and payload `{ownerDecisionRef}`
   for the current shift approval. A fresh resume invalidates that stop document.
   Hold prevents new work; a step already past its final check still completes.
   `park` remains available only for reconciled cases. The `draining` list names
   cases whose lock still exists: reconcile those first.
   `reconcile --case-key KEY` reads ownership, intent, pending tickets and reports.
   With ambiguous effects, a partial transfer or a stale lock, keep the hold and
   reconcile manually: no command clears an `intent` or `uncertain` step. Never erase
   the lock on a timer or replay based on a missing ACK.
   `resume --shift ID --decision FILE` requires a fresh signed `ownerDecisionRef`,
   `approvedAt`, `expiresAt` and `reconciled: true`. It does not replenish limits.
4. Only the predesignated live fallback may run `claim --case-key KEY --expected-epoch N`
   after at least 120 seconds of continuous verified absence. Main requires a missing
   Manager session plus either no run file or the matching session's confirmed dead PID.
   A busy pane, stale heartbeat, ended flag alone or failed read is not absence.
   Reassess under the new epoch. The fallback can never stage a change. With no eligible
   fallback the job remains for the operator; inbox delivery is not guaranteed while offline.
5. Use `leader-job.mjs gate-create --job DIR --title TEXT` and `gate-resolve --job DIR
   --id ID --decision FILE`. Sign `job`, `epoch`, `id`, `shiftId`, `approvedAt`,
   `expiresAt`, exactly one of `approve` or `reject` set to true, and `ownerQuote`.
   Rejection is not approval. A gate cannot expand the signed operation.

### Acceptance, learning and trial decision

After handover, independently measure the output. `leader-job.mjs record --job DIR
--kind CHECK --status PASS|WARN|FAIL --proof ABSOLUTE_FILE` takes a fresh JSON proof:
`caseKey,job,round,epoch,checkId,revision,targetDigest,actor,result,measuredAt,measurement`.
Use the verifying Leader terminal as actor, and optionally set `expiresAt`. Observe jobs
still require their ordinary `--evidence` checks. Local technical proofs must give
`productPath` relative to the round's working directory, `actualDigest` and `expectedDigest`.
A local round proves only the check whose `targetDigest` matches its receipt; split a
request with several targets into one job per target under the same `caseKey`, then
measure every check after the last handover. Supervised technical tests can give
`passed` and `failed` counts instead. Storefront
proofs require certified QA `summary` including the matrix; dashboard probes must
identify `id,host,shop,found,commentsSource,commentCount`. A sheet check needs the
existing `verify-sheet` readback and matching deltas; never run it unattended.

`verdict --case-key KEY` is internal acceptance only. Preserve warnings through close,
remeasure after repair, and use `reopen` for a regression. `leader-job.mjs close --job DIR`
does not imply release. Only delivered, approved, scoped guidance with acknowledged
injection is eligible for learning. Application needs a separate proof `application`
with `claimId,step` and optional Core `receiptId`. Weekly retrieval, rendering,
acknowledgment, application, outcome links and recurrence are distinct counts. Do not
infer that a retrieved claim fixed a problem.

Sign and freeze `policyId,startedAt,costCapMicros` before recruitment. Run
`pilot-summary --policy ID --protocol FILE [--as-of ISO]` after 14 days and all
deadlines plus the 48-hour reopening window. Register ten pairs total in arrival
order, observe before pilot, within cohort, kind, difficulty and checks. The first
acceptance starts the reopening window even if a repair later passes. If the initial
acceptance cannot be reconstructed, the trial lacks evidence. Include
both cohorts and report them separately. Do not replace failed or pending slots.
An incident or overspend means **stop**: hold the affected shifts immediately,
reconcile and contact the owner. Missing measurements mean insufficient evidence.
Otherwise require at least eight on-time, accepted, unrescued pilot cases without
reopen, at least 50% lower median owner minutes, and no regression in acceptance,
timeliness or reopens in either cohort. Eligibility is a recommendation, not a grant.
Keep data local; present records due for expiry to the owner within 90 days of the
decision. Do not delete evidence or roll back writers while effects are unresolved.

### Owner decisions and shared evidence

Use `node scripts/leader/leader-job.mjs owner-inbox` for a redacted queue across
Leaders. Match `jobRef` privately with `needs-me --leader TERMINAL --all --owner-refs`;
never paste the private board into another project. `INCOMPLETE_DATA` means reconcile
locally, not “nothing pending”. A closed job can still owe verification. For a tracked
WARN, remeasure after a new handover; for a legacy warning without proof, see the
signed `resolve-warning` format in `leader-job.mjs --help`. Retiring a warning is
neither product acceptance nor a gate approval.

`owner-inbox --shift ID` is for a verified shift participant. Estimated slack can
change the order and advance a warning, not relax the minimum warning window.
Reassess any suggested alternative before dispatch: an old preview is not permission.
`shared-lessons` is a peer view of measured check patterns, not a transfer of Core
claims or proof of causality. `skill-proposals` is a review queue, not a skill editor.

### Comparing duration estimates offline

Run `node scripts/leader/kaizen-trial.mjs --help` for the isolated cycle. Give it
an absolute jobs directory and a separate private state directory. Use
`<dataRoot>/leader/autonomy/kaizen` for proposals intended for the global inbox;
use a disposable directory for experiments. Never share state between inventories.
The [trial](../scripts/leader/kaizen-trial.mjs) compares the current forecast and
a median on the same later rounds. The metric is absolute prediction error, not
minutes saved. Review tail error as well as the mean: a more accurate typical
estimate can still understate a long job. Rejections remain in `kaizen-trials.json`;
no result changes dispatch, alert thresholds or permissions. Reconcile a stranded
lock with its writer before another cycle.

### Offline opportunity scan

Run `node scripts/leader/opportunity-scan.mjs preview` with an absolute
`ANTIFAN_DATA_ROOT`; AntiFan terminals and Automation export it, a plain shell must set
it or the command refuses. Below `leader/autonomy/opportunities/`, the operator controls
`sources.json` (`schema: "opportunity-sources/1"`, `scopeDigest`, `sources`).
An `affiliate` entry needs `source,exportDigest,approvedAt,expiresAt,rules`. Each rule
specifies `axis` (`product` or `content`), `channelKey,formatKey,candidateKey,controlKey,
currency,oneTimeMinutes,upkeepMinutes,risk`. Scope, entity and attribution keys are
64-character lowercase hex pseudonyms, not account IDs.

Place filtered bytes at `exports/<scopeDigest>/affiliate-<exportDigest>.json`. Match the
exact digest. Supply `schema: "opportunity-export/1"`, `scopeDigest,source,generatedAt,
counterEvidence,currency,clips,orders`. Clips include `entityKey,sourceRef,axis,
channelKey,formatKey,groupKey,periodStart,periodEnd,publishedAt,windowDays,observedAt,
confirmedNoOrders,directCost,settled,sub1,sub2`; orders include `checkoutKey,orderKey,
orderedAt,settledAt,settled,commissionAfterReturns,sub1,sub2`. Use consistent minor
units and deduct returns only once. Compare net commission less known direct cost
across at least five independent clips in each comparable group, not views or basket value.
   Treat duplicate or unattributed orders, missing costs and unsettled rows as gaps:
   repair the export before comparing. An undersized group can qualify in a later
   complete export; observations from different exports are never pooled.

A `service` (F1GENZ) or `internal` (AntiFan) entry uses rules `needCode,members,
oneTimeMinutes,upkeepMinutes,risk` and an export
`exports/<scopeDigest>/<source>-<exportDigest>.json` with `signals`: `entityKey,
sourceRef,observedAt,needCode,metric` (minutes), `unit: "minutes"` and `confidence`.
Only `observed` (and `external` for service) counts; `qa` and `warranty` rows are
ignored and `counter` blocks the export. A service proposal needs two independent
shops and one external signal. Internal rows rank recoverable minutes, never sales.

`scan` records at most one weekly proposal. `digest` shows coverage and gaps; `card`
shows the owner's private evidence card. `decide` reads operator-controlled
`decision.json` with `proposalId,decidedAt,decision,reasonCode`, plus `minutesCap` for
`approved-for-test` or `evidenceDigest,periodStart,periodEnd,minutesUsed` from an
independent period for `tested`. Approval authorizes planning only. `recipe` describes a
disabled Monday 08:00 Asia/Ho_Chi_Minh automation; `scheduled` is its fixed action and
runs only until 09:00, after which the digest reports `schedule-missed` without catch-up.
Do not enable it, use raw data or contact anyone without separate authorization.
Disable the schedule to roll back; preserve prior rejections and history.

## Repair and Final Artifact Verification

- `theme.qa_repair.verify` runs fresh QA with a unique verification attempt. Failed/inconclusive checks keep `awaiting_fix` (workspace must change before retry), bounded at 3 attempts (`STOP_CRITERIA_EXCEEDED`), or terminal `blocked` on `CIRCUIT_BREAKER_TRIPPED`.
- `revision` hashes scanned workspace files before and after QA; concurrent edits reject certification.
- Final visual certification requires matching target URL (including `?themeid=` preview query), surface (case-insensitive), and artifact revision; diagnostic metrics alone cannot certify parity.
- Source CSS/JS requires `codeApprovals` (`--code-approvals <path>` JSON array of `{ sha256, classification, usage, evidence }` where `classification` is `THEME_REQUIRED` or `EXTRACTED`). Unclassified/changed code fails with `UNRESOLVED_CODE_OWNERSHIP`.
- Compiler asset filenames retain meaningful stems; generic names (`image`, `download`, `untitled`, `default`, `screenshot`, pure digits, hashes) map to `asset-<source-url-hash>`.
- `anti.media.freeze` pauses `media`, `css`, `waapi` (infinite), and `smil` animations without altering native `requestAnimationFrame`; unfreeze restores only handles it paused.

Executable checks (emit `.compiled` first):

```sh
npm run typecheck
npm run build:site-clone
node scripts/tsc-gate.mjs -p .
node --test --test-force-exit .compiled/test/main/theme-qa-workflow-differential-and-rollback.test.js .compiled/test/unit/sensory-and-spec-gate.test.js .compiled/test/unit/injected-script-store.test.js
node --test packages/site-clone/dist/generators/theme-compiler.test.js packages/site-clone/dist/qa/dod-validator.test.js
node scripts/run-electron.cjs scripts/smoke-media-freeze.cjs
```

## Install, Pairing, Upgrade & Logs

- User data lives in `<ANTIFAN_DATA_ROOT>` (default workstation live root: `E:\Work\.antifan-data`; profile partition under `Profile/`). Pre-upgrade schemas, profiles, and handoffs are preserved immutably.
- **Windows CPU priority:** on normal startup, AntiFan raises its main process, connected Terminal Host and Chromium Network Service to `AboveNormal`. Leader wake watchers (including late starts) and the Antigravity desktop language server present at startup run at `BelowNormal`. Only processes at `Normal` are changed; Worker sessions and manual overrides are left alone. Set `ANTIFAN_STARTUP_PRIORITY=0` before launch to skip this policy. This does not reset priorities of processes that survived a restart.
- External OMP/MCP child proxies (`scripts/antifan-omp-mcp.cjs`) do not hot-reload mid-process; relaunch the owning agent session/MCP server after proxy edits. Pairing exchanges verify `proxyBuild` (`sha256[:16]`) and emit `proxyStale` warnings on drift.
- Single-flight auto-heal re-measures terminal project/workspace before replacing stale anchors. Caller-explicit tab targets never silently retarget; non-read calls interrupted during transport recovery report `EXECUTION_UNCERTAIN` rather than replaying blindly. Attachment reuse re-adopts the host's live `authorityRevision` via `antifan.cli.renewSession`.
- Diagnostics export redacts secrets, cookies, authorization headers, and raw HTML/response bodies by default (`redactStringValues`).
- Uninstall preserves user browser profiles unless explicitly selected.

### Isolated performance measurements

After compiling, use `npm run benchmark:terminal-latency` for trusted input and
warm switches through a rendered xterm row, not physical display latency. Keep
`ANTIFAN_INSTANCE_RECORD` unset. If a PTY is unavailable, compare both builds
with `ANTIFAN_BENCH_TRANSPORT=pipe` and label these as stdio, not PTY measurements.
See the [benchmark](../test/e2e/terminal-latency-bench.cjs) for renderer selection.
`npm run benchmark:mcp-startup -- --help` describes the loopback comparison.
Include the first authenticated call alongside startup and idle memory: lazy
transport loading can move latency to that call rather than eliminate it.

## Super Core (Local Evidence / Provenance Store)

- `packages/super-core` is a local SQLite WAL store (`node:sqlite`), defaulting to `<repo>/.super-core/core.db` (override via `SUPER_CORE_DB`).
- `core.*` MCP tools run inside a worker thread of `scripts/antifan-omp-mcp.cjs` (no bridge dependency; `ANTIFAN_CORE_INLINE=1` runs inline). CLI entrypoint: `antifan-core <cmd>` via `scripts/antifan-core.cjs`.
- `core.adjudicate` requires a non-empty human `authority` (`production` | `acceptance-test` scope). `core.record_principle` requires non-empty `source` or `derivedFrom` (`PRINCIPLE_PROVENANCE_REQUIRED`).
- `core.context_pack({ diagnostics: true })` scopes `staleClaims`, `agingClaims`, `gapKinds`, `pendingCount`, and `pendingTop` to explicit `unitIds` → `platform` → store queue, emitting `[Core Health: ...]` only when `healthy === false`.

## Theme QA & Verification Gate Operations

### Local Verification Lanes
```sh
npm run smoke:theme-qa           # Automated Theme QA verification gate smoke suite
npm run smoke:theme-golden-live  # Real Chromium Product Card + Drawer proof
npm run test:visual-qa           # Layout integrity scan against 44 benchmark pages
npm run probe:visual-qa-live     # Live scan of 4 public Haravan stores at 375 and 1440
npm run certify:core-freeze      # Three sequential 45-minute Windows freeze certifications
npm run verify                   # Full local verification pipeline (no CI workflows exist)
npm run verify:changed           # Targeted check over changed modules (--plan supported)
```

### Key MCP QA & Browser Contracts
- `theme.qa_validate`: returns `summary` (`passed`, `totalIssues`, `criticalCount`, `readAs`). Third-party script/network noise is warning-only; first-party/theme-asset errors (`console >= 3`, negative Chromium net errors except `ERR_ABORTED`, main-frame failures) are critical. Intentional 404 routes report `documentStatus` without failing as `broken_asset`.
- `qaMatrix.domSemantics` and `checklist.interactions` stay `score: null` / unmeasured unless measured directly; enabling `interactions` without probe results yields `INCONCLUSIVE`.
- **LayoutIntegrityEngine (`active` + 7-width sweep `320,375,768,1024,1440,1920,2560`):**
  - Critical detectors (`FAIL`): `overlap`, `clipping`, `occlusion` / `sticky-obstruction`, `offscreen`.
  - Warning detectors (`visualAmbiguities` in `audit`; `STRICT_SPACING_RULES` fail in `build-strict`): `layout-shift`, `zero-size`, `sibling-content-overlap`, `spacing` (`edge-text`, `edge-control`, `sibling-gap`, `wrap-quality`, `content-drift`).
  - Truncated scans (`stats.truncated`) or failed detectors (`stats.failedDetectors`) force `INCONCLUSIVE` (never `PASS`).
- `summary.readAs` explicitly distinguishes `CERTIFIED` (whole-page or declared scope) from `STRUCTURAL` ("NOT a visual approval") and `INCONCLUSIVE`.
- `anti.agent.cursor.hover` returns `executionTier` (`'cdp_trusted'` | `'isolated_synthetic'`) and `hoverActive`; `anti.trace.interaction` extends the attribution window across the observed settle duration (5s cap).
- `anti.agent.file_upload` / `anti.agent.drop` require a workspace-bound tab (`WORKSPACE_UNBOUND` otherwise) and resolve real file paths via `realpath`.
- `anti.screenshot.viewport` / `anti.screenshot.full_page` return artifact metadata plus image (`inline: false` suppresses base64). `theme.style_override` requires `id` for `apply`, optional for `clear`/`remove`/`revert`.
- `browser.wait` (30s cap) and `terminal.wait` (28s cap) return `{ satisfied: false, timedOut: true, ... }` softly on expiry without emitting `LEASE_EXPIRED`.
- Tab refusals (`TARGET_STALE`, `POLICY_DENIED`, `TARGET_MISMATCH`) include `usableTabs`, `suggestedTabId`, and `nextCall` without auto-retargeting.
- `expressionFile`, `saveTo`, `outputPath` accept workspace roots plus subdirectories under `LEADER_JOBS_ROOT` (default `E:/Work/scratch/leader`) or `ANTIFAN_EXTRA_FILE_ROOTS`, rejecting symlinks/junctions, `.git`/`.omp`/`.ssh`/`node_modules`/`.env*`, and Leader ledger files (`job.json`, `*.report.md`, `*.prompt.md`, `*.followup.md`).

### Disk Pressure, Spawn RAM Gate & PII Hygiene
- **Disk Pressure (`src/main/diagnostics/disk-pressure.ts`):** polls data root, parent, temp, and system drive (5s timeout/volume); alarms below 5 GiB (clears at 10 GiB) into `<data root>/runtime/disk-pressure.json`. `leader-job.mjs dispatch` refuses `work`/`followup` (exit 4) when fresh (`<= 60s`) alarm exists unless `--allow-low-disk`.
- **Spawn RAM Gate & FIFO Queue (`scripts/lib/machine-pressure-probe.cjs`, `scripts/lib/spawn-queue.cjs`, `src/omp-hooks/spawn-ram-gate.ts`):** enforces hard `HARD_RESERVE_FLOOR_MB = 2048` (`freeMb - estimatedMb - inFlightReservedMb >= 2048`; estimates: `agy`/`omp` 600, `subagent` 300, `automation` 256, `shell` 128). Queued tickets persist in `<data root>/runtime/spawn-queue/queue.json` (10s drain poll while non-empty, 15s ramp reservation).
- **PII Sanitization:** QA reports and telemetry automatically strip emails, phone numbers, cookies, and bearer tokens before persistence.

## MCP Dispatch Accounting (`control-plane-v2/invocations`)

- Read-only reader: `src/main/diagnostics/mcp-dispatch-accounting.ts` (worker-thread in main via `McpDispatchService`; CLI via `scripts/antifan-mcp-dispatch-account.cjs`).
- **Publication Boundary:** `frame.state` / `frame.error.code` histogram keys are allowlisted by `HISTOGRAM_TOKEN_PATTERN` and rejected if location-shaped; non-matching keys fold into `UNRECOGNIZED` so totals reconcile (`fileCount == jsonlCount + quarantineCount + tempCount + otherCount`). Quarantine files are never replayed or repaired (`0 retained frames are repaired`).
- **Identity & Ceilings:** Composite identity `(attachmentId, idempotencyKey)`; files read newest-first (`mtimeMs-desc,name-asc`) bounded by `PASS_BUDGET_MS`, `MAX_CENSUS_BYTES`, `MAX_CENSUS_FILES`; truncated rows carry `lowerBound: true`.
- **CLI & Payload Gate:** `node scripts/antifan-mcp-dispatch-account.cjs [--store <dir>] [--as-of <iso>] [--json] [--no-memo] [--freeze]` or `--core-attempts [--dir <dir>] [--json]`. Requires explicit `--store` or `ANTIFAN_DATA_ROOT` (returns `UNMEASURED / NO_DATA_ROOT_RESOLVED` otherwise). Build-time schema/path gate: `scripts/check-mcp-dispatch-payload.mjs` + `test/fixtures/mcp-dispatch-payload/README.md`.
- **`core.*` Attempt Store:** Bounded ring in `ANTIFAN_PROXY_TELEMETRY_DIR` (`ANTIFAN_PROXY_TELEMETRY_MAX_BYTES` min 4096 / default 262144, `ANTIFAN_PROXY_TELEMETRY_RETAINED_FILES` 1..64 / default 5). Injected only by `scripts/antifan-agent.cjs`. Undercounts pre-wrap refusals (`REFUSED_TOOL_SURFACE`, `INVALID_ARGUMENT`).

## Agent-Facing Call Contracts

- **Tab Listing (`anti.browser.tabs.list` / `tabs.get`):** scoped by default to the authenticated session project/workspace (includes hibernated tabs without waking). `all: true` lists foreign rows with `affiliated: false` (discovery only); `scope: 'session'` returns only session-owned tabs.
- **Admission & Tab Quota:** `VIEWPORT_GATE_ADMISSION_BUDGET_MS` = 30s (`withLock`); `SESSION_TAB_LIMIT` = 10 tabs per session (`POLICY_DENIED`).
- **Capture Truth:** captures record `capture-freeze-classes-v1` + `isMediaFrozen`; failed settles diagnose dominant `Animation`/`CSSAnimation` class.
- **Core Health:** Hub usage (`stats.mcpDispatchCalls`) comes from ledger aggregate; `core.health` omits that ledger metric. Non-gating checks cannot pull overall status below `HEALTHY`.

## Semantic Ref Engine & Zero-Mutation World 1004

- Runs DOM walker strictly in isolated world `1004` without injecting `data-*` attributes or main-world globals.
- Main (`SemanticRefRegistry`) assigns monotonic `@e1`, `@e2` refs per document generation; click/move/type verify fingerprint + bounds (fail closed on stale DOM) and serialize per `(tabId, paneId)` FIFO queue.

## Real-Device (Phone Adapter) Operations

- **Tier-2 Reality Gate:** drives a physically connected iPhone over USB (`usbmuxd` on `tcp:27015` + `lockdownd` port `62078` + `WebDriverAgent` over HTTP, bridged via in-process usbmux forwarder unless `ANTIFAN_WDA_URL`/`ANTIFAN_WDA_CANDIDATES` is set).
- **Capabilities:** `device.list`, `device.status` (tri-state gates: attachment, trust, Developer Mode, UI Automation, WDA), `device.open_safari`, `device.navigate`, `device.reload`, `device.screenshot`, `device.tap`, `device.swipe`, `device.type`, `device.wait` (`timeout` | `page_loaded` | `stable` heuristic).
- **Honest Semantics & Lifetimes:** tracks `deviceEpoch` (USB plug) separately from `sessionGeneration` (WDA session). `device.navigate` is fire-and-forget deep-link; `device.reload` replays the last navigated URL (`DEVICE_OPERATION_UNSUPPORTED` if none); DOM/console/network inspection gates (`webInspector`, `remoteAutomation`) remain `unknown`. Failures return typed codes (`DEVICE_TRANSPORT_UNREACHABLE`, `DEVICE_NOT_CONNECTED`, `DEVICE_NOT_TRUSTED`, `DEVICE_DEVELOPER_MODE_REQUIRED`, `DEVICE_UI_AUTOMATION_REQUIRED`, `DEVICE_WDA_NOT_READY`, `DEVICE_SESSION_FAILED`, `DEVICE_OPERATION_UNSUPPORTED`, `DEVICE_TARGET_STALE`).
- **Startup & Verification:**
  - `scripts/start-itunes-hidden.vbs` / `scripts/start-itunes-background.ps1` ensures `tcp:27015` is listening idempotently without leaving a visible iTunes window.
  - Contract smokes (no hardware needed): `npm run smoke:device`, `npm run smoke:phone-ui`.
  - Hardware readiness probe (`npm run probe:device [-- --candidates <url>] [-- --forward 8100 --touch]`): returns `GO` (0), `NO_GO` (1), or `INCONCLUSIVE` (2) across `usb_presence` → `host_service` → `device_lockdown` → `usbmux_forward` → `transport`. On Windows iOS 17+, WDA runs via `ios tunnel start --userspace` + recursively signed `.ipa` + `ios runwda`.
