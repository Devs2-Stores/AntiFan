# AntiFan Browser Desktop — Operations

Local Control Plane operations for OMP / agent CLI clients through MCP. Browser, device, terminal, artifact, and theme QA services execute explicit capabilities; external agents retain planning and repair responsibility.

> **Scope Invariant (Personal / Non-Public Tooling):**
> AntiFan Browser Desktop is strictly an internal, personal developer companion. Chrome Web Store publishing, EV Code Signing certificates, and public auto-update servers are out-of-scope. Packaging uses `npm run package` and local script runners.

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
