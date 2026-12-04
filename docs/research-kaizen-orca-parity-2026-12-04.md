# Kaizen AntiFan 04/12/2026 — speed · quality · UX/UI · Orca parity

Research + implementation record. Method: `ak-scout --ultra` (5 independent read-only candidates over one immutable evidence packet, single verifier, deduplicated union) → `ak-atoz` autonomous delivery.

**Ultra receipt:** `ultra: union=60/72 single_candidate_only=22` — verifier ran on the strongest tier available to this runtime (claude-sonnet-5-5); candidates same tier, noted honestly as same-tier risk. Verifier ranking: ScoutA 65, ScoutB 63, ScoutE 59, ScoutC 51, ScoutD 50 (rubric R1 coverage, R2 file:line evidence, R3 signal density, R4 honesty). Full transcripts: session history of 04/12/2026.

Tracking: GitHub issue #11.

## What shipped (5 commits on main, all test-verified)

| Commit | Slice | Verification |
|---|---|---|
| `b9d82aa879` perf(orca-plugin) | Path-key cache per context refresh; hoisted reconcile key list; reconcile **re-registers** rows lost while AntiFan was offline; ownership writes debounced to 1/2s (flush on deactivate); failures logged once per process; `/health` probe before sync/reconcile; fail-fast after first transport error; burst concurrency window 4 (parents before workers) | `node --test` plugin suite 16/16 |
| `9bc54ea7b7` fix(project-intake) | 400/413 instead of 500 for bad bodies; 403 for browser-originated requests (foreign Origin/Referer); optional `ANTIFAN_INTAKE_TOKEN` shared-token auth (accept-all + one-time warning when unset); single-pass workspace lookup; realpath-aware normalization with bounded cache — junctions can't double-register | intake tests 10/10 (incl. real junction) |
| `35e83a80ff` fix(file-upload) | Every arg-shape INVALID_ARGUMENT names the offending field, lists accepted keys, minimal example; control-char paths diagnosed as unescaped Windows backslashes with the fix spelled out (targets the 14/26 INVALID_ARGUMENT telemetry cluster) | upload/drop suite 16/16 |
| `eedc03c787` feat(renderer) | `Ctrl+Shift+A` opens cross-project tab search (menu → Tools, wired host→preload→toolbar after the `antifan:focus-find` pattern); web mode < 640px grid fix (dead band above browser chrome removed); empty-state contrast 4.1:1 → ~7.6:1; static test pins hidden-control menu recovery | compile clean, renderer test 4/4 |
| `a40cab046d` perf(build) | Independent post-emit checks run concurrently (cap 3) via `scripts/run-post-emit-checks.mjs`; npm aliases `copy-static`, `test:orca-plugin`; plugin lane wired into the test pipeline | runner exit 0, plugin lane 12/12 |

Integrated-state verification after the last edit: temp-outDir compile clean + 30/30 tests across the four affected test files.

**Activation:** intake/file-upload/tab-search changes are main-process — they take effect at the next AntiFan restart. Renderer CSS/JS needs `node scripts/copy-static.mjs` + Ctrl+Alt+R in the Web Hub window (deferred: copy-static would also publish foreign uncommitted work in `terminal-write-dispatcher.js`). Plugin changes take effect on `orca plugin install folder` + consent + `orca plugin restart local.antifan-web-hub` — the live plugin is the repo tree (local-path install, verified via `orca plugin list`).

## Validated findings — implemented above

- `worker.mjs` registration never retried; reconcile never re-registers (root cause of "project missing until Orca reopens"). [fixed]
- `normalizePathKey` realpath syscalls per path per event; reconcile copied the key set per iteration; ownership file written per row (O(N²) bytes per burst). [fixed]
- Intake unauthenticated loopback, 500-for-bad-body, O(N·P·W) lookup, realpath divergence. [fixed]
- `file_upload` generic shape errors; aliases share one schema object already (nothing to collapse). [fixed]
- No npm lane ran the plugin tests. [fixed]
- Hidden controls at every width rung all have ⋮ menu recovery items (audit: nothing missing; `btnToggleSidebar`/`btnPopoutTerminal` are dead CSS, no such elements). [verified, no change needed]

## Decisions recorded (orchestrator, owner away)

1. **Idle-tab discard stays 2 min** — it is a deliberate commit (`f5568db6`), not a regression vs the older 5-minute note.
2. **TERMINAL_BUSY fail-fast unchanged** — intended design; error text already documents `waitIdleMs`.
3. **Inventory diff-push skipped** — the 250 ms trailing debounce already coalesces bursts; remaining cost is one rebuild per sync, and diffing the renderer contract is risk without measured benefit.
4. **External plugin tree** `E:/Work/apps/orca-plugins/orca-antifan-hub` is a different, larger lineage (TypeScript: `bridge-client` 1.3k lines, `panel.tsx`, `browser-default-guard`, `orca-target-sync`, bundled `worker.mjs` 6.9k lines, no git). It is NOT what Orca runs — live is the repo tree. Memory notes the Element-Picker/orcaTarget feature was removed, so `orca-target-sync` and the guard are probably dead lineage. **Not merged.** Residual value candidates: `panel.tsx` and `bridge-client` — evaluate only if a panel is ever wanted. Recommend archiving the tree (owner decision).
5. **`qa_validate` TARGET_STALE ×23 and `await_cdn_sync` INVALID_ARGUMENT 6/9 untraced** — needs telemetry detail (which args); await_cdn_sync's error messages are already example-carrying, suspected caller-side misuse. Logged as open.
6. **Alt+Left/Right** are window-level menu accelerators (Back/Forward) and are expected to swallow the terminal word-jump chord when an xterm pane has focus in a window carrying that menu. Documented, unfixed — mitigation is a design call.
7. **`mcp-server.ts:226`** is a credential-in-args rejection, not a shape error — correctly left as-is. **`:254`** already carries structured missing/alternatives info.

## Open gaps (noted for future waves)

- `native-tab-host.ts` (18k lines) hot paths and xterm hydration cost — no candidate read them; largest unmeasured speed risk.
- No benchmark covers tab create/attach or IPC round trip; no startup/terminal-paint regression gate.
- Orca parity gaps that remain absence-verified only: automation write/trigger tools, Leader ask/reply + broadcast + approval gates as MCP tools, Gmail/Drive connectors, native-GUI computer-use (Orca has these; AntiFan positioning is the evidence machine — adopt-or-skip is a product decision, not a defect).
- `project.list` called by the plugin without a declared `project:read` capability — no evidence such a key exists in the manifest schema; host currently grants it.

## Sidebar declutter — delivered

Worker analysis settled the data model: the colored-dot top rows are NOT capsules — they are promoted LIVE projects, and idle projects group below by parent folder. The same project could render twice (promoted row + idle path-group row) when a live top entry and its Orca-mirror entry shared a workspace path.

Shipped in `83dcce35b8` + `e583cc43af` (worker: Orca antigravity/agy, gemini-4-neon high; diff reviewed, verification rerun in orchestrator):
- Idle parent-folder groups render collapsed by default; expand/collapse persists per group in `localStorage:antifan:expandedParentGroups`.
- Groups containing any LIVE project/workspace stay expanded regardless.
- Empty groups render nothing; idle duplicates of promoted projects are dropped from path groups (dedupe by projectId + normalized path).
- Collapsed headers render quieter (CSS class only — markup/ids preserved for the test suite).
- Verification: temp compile clean; `node --test` all 17 renderer suites 144/144 (includes the wave-1 regression fix `1152c73055`: `onOpenTabSearch` stub missing in the close-refusal harness — a hole in wave-1 verification, found by the worker's baseline run).

Live visual confirmation pending owner reload (copy-static + Ctrl+Alt+R), same constraint as the rest of the renderer work.
## Wave 2 (same day, evening) — delivered

Four commits on main, each test-verified in a temp-outDir compile (`.compiled/_tmp-v2`):

- `0577c6ccd9` fix(qa): `'aborted'` joins `TargetStaleCause` — a caller-cancelled QA run no longer surfaces as `TARGET_STALE` tab loss, and auto-rebind correctly skips it (rebinding cannot resurrect an aborted run). Same-tab rebinds capped at 2 once a different tab was adopted (the old single global `autoReboundOnce` could ping-pong). `DoubleEscapeScanner` joins QA eval batch 1 — it was added to the pipeline after the batching design and never batched, costing one extra browser round-trip per audit run; a latent suite failure (`theme-qa-eval-batch`) pinned exactly this and now passes.
- `4582db4d0a` feat(project): single-owner workspace paths enforced realpath-aware across `createProject`/`attachWorkspace`/`registerWorkspace` — the duplicate-registry-row noise in the sidebar (2x f1genz/Haravan rows) is no longer constructible. Closed projects reopen on re-add preserving id/appearance/shop bindings; O(projects×workspaces) path lookup replaced with open/closed indexes plus an LRU realpath cache. Two legacy ambiguity tests repinned: dual ownership is impossible through the public API now, and an owned folder resolves to its owner.
- `f640601b06` fix(orca-plugin): intake health probe loop — on fail→pass transition the plugin immediately reruns full sync+reconcile, so AntiFan's registry refills after an app restart (the empty-sidebar-after-restart failure mode). Single-flight reconcile with a lifecycle generation counter; skip passes when Orca listing fails or is truncated; collision-safe workspace naming with parent-leaf disambiguation.
- `51aeaaeec0` fix(renderer): `:focus-visible` ring restored (the global outline reset swallowed keyboard focus); explicit user collapse/expand of a sidebar group wins over the live-content default.

Verification counts (temp compile, zero TS errors): renderer suites 144/144, theme-qa family incl. target-stale contract 209/209, intake/registry/capsule lanes 27+29+46/46+29+46 all green, plugin lane 22/22.

Activation: production compile into `.compiled` + in-app restart (owner-approved verbally for this wave); the in-memory registry resets on restart, so existing duplicate rows vanish and the new single-owner invariant keeps them gone.

### Orchestration lesson worth keeping

A wave-2 sidebar spec was drafted and dispatched before discovering wave-1 had already shipped exactly that design (`83dcce35`). The redundant worker was stopped before it started editing. Lesson: before writing a polish spec, grep the last wave's commits — the commit log is the cheapest dedupe index.
