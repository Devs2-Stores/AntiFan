# AntiFan Browser Desktop — UI Architecture

Authoritative visual hierarchy, layout, scope, state, and cutover contracts for the Chromium-first Project UI. Companion to the automated suites (`test/main/`, `test/unit/`, `test/e2e/`) and [`docs/security-model.md`](docs/security-model.md).

## Product Thesis

Chromium (`WebContentsView`) is the primary surface of every Project window. AntiFan serves as the WebHub and Control Plane cockpit for merchant storefronts and MCP browser/QA execution, while Orca orchestrates AntiFan development itself. No sidebar, run card, terminal, or QA surface silently retargets or steals focus from Chromium; visible UI selection never mutates a run's bound target.

## Visual Direction

- Desktop developer tool: density 6/10, variance 3/10, motion 2/10; dark graphite shell with Geist Sans + JetBrains Mono.
- No generic gradients/SaaS cards or purple AI styling; teal = action, amber = binding, semantic colors for status.
- No `prefers-reduced-motion` branches anywhere.

## Window And Layout Model

| Constraint | Value |
|---|---|
| Supported minimum | 960x640 DIP (enforced by shell factory in `src/main/index.ts`) |
| Wide layout | >=1180 DIP: left nav, Chromium center, right Harness dock, bottom Terminal |
| Wide browser minimum | >=60% content width and >=55% content area with both docks open |
| Narrow layout | <1180 DIP: collapsed nav, overlay Harness, one auxiliary pane at a time (terminal <=40% height) |
| Chromium visibility | Never fully occluded at any supported size |

- **Layout Authority:** Each window's Main-process `NativeTabHost` (`src/main/browser/native-tab-host.ts`) + `calculateSplitLayout` (`src/main/browser/split-review-coordinator.ts`) computes exact DIP bounds for `toolbarView`, `frameBackdropView`, `sidebarView`, and web `WebContentsView`s. Renderers never resize Chromium views directly. `ProjectWindowShell.disposeChrome()` records destroyed chrome contents before nulling references.
- **Capture & Hibernation:** Presented panes stay in their owning window during capture; only background panes move to the offscreen capture host (`IN_WINDOW_CAPTURE_LIFT_MAX_MS` cap, buried on user input). Hibernation rechecks activation, playback, bindings, agent locks, pinned/dirty-form/password-gate state after async scroll snapshots before destroying a `WebContentsView` (`scripts/probe-tab-hibernation.cjs`).

## Surface Hierarchy

Presentation is **one browser window per owner** (`project:<id>` or `unassigned`), sharing one Main-process authority for tab identity, queues, and attachments:

- `ProjectWindowManager` (`src/main/browser/project-window-manager.ts`): tracks at most one live shell per owner key (excludes offscreen capture hosts and terminal popouts).
- `ProjectWindowShell` (`src/main/browser/project-window-shell.ts`): owns native `BrowserWindow` + chrome views without owning tab maps.
- `ensureProjectWindow` (`src/main/index.ts`): sole production shell factory; registers `NativeTabHost` in `TabAuthorityDirectory` (`src/main/browser/tab-authority-directory.ts`). User intent presents on first paint (`presentShellOnFirstPaint`); agent intent never raises/focuses windows unless `agent-visible` opens a real web page unfocused.

Window chrome views:
- **Top (`toolbarView`):** `src/renderer/toolbar.html` + `src/preload/toolbar-preload.ts` (`antifanToolbar`). Shows tab strip, omnibox, device presets, phone status, split controls, and close-refusal banner (`antifan:close:refused`, optional sender-scoped `Bắt buộc đóng`).
- **Center/Canvas:** Desktop or Split-Review (Desktop + Mobile) `WebContentsView`s (`SplitNavigationCoordinator` syncs URLs without echo loops or reloading matching sibling panes).
- **Backdrop (`frameBackdropView`):** `src/renderer/frame-backdrop.html` + `src/preload/frame-backdrop-preload.ts` (`antifanFrameBackdropApi`).
- **Sidebar/Bottom (`sidebarView`):** `src/renderer/standalone.html` + `src/preload/standalone-preload.ts` (`antifanStandalone`).

Tab capsule/partition inheritance (`resolveNewTabCapsuleId` in `native-tab-host.ts`): explicit routed/agent/restored/`window.open` opener capsule > window's verified workspace > active capsule fallback (only when window has no verified workspace). All tabs in a profile share `NativeTabHost.getSharedProfilePartition`, except the owner-only `For Me` project which is strictly isolated into `persist:for-me-owner*` (`src/main/security/personal-owner-lock.ts`).

## Scope Rules & State Model

- **Immutable Scope:** Every Project/Workspace/Run/Tab carries explicit scope. Selecting a project in the UI never retargets existing runs or MCP attachments.
- **Edit Mode (`src/omp-hooks/edit-mode.ts`):** Element Picker chips (`[⚡Direct-Edit]`, `[🚀Super-Fast]`, `[🧠Core-Context]`) latch per session (`ANTIFAN_EDIT_MODE`, mirrored to `%ANTIFAN_DATA_ROOT%/runtime/edit-mode/<sid>.json` and audited to `<workspaceRoot>/.antifan/edit-guard/<sid>.jsonl`), confining writes to the resolved theme root (`resolveWorkspaceShape`).
- **Owner-Key & Project Isolation:** `parseOwnerKey` (`src/main/project/project-context.ts`) and `windowSessionScope` enforce strict `project:<id>` / `unassigned` / `agent:<tabId>` visibility. Unresolved subjects fail closed (`UNKNOWN_SUBJECT`, `MALFORMED_OWNER_KEY`, `STALE_CAPSULE`, `TERMINAL_SCOPE_UNRESOLVED`).
- **Project Identity & Persistence:** Single `ProjectRegistry` exported from `src/main/index.ts` is shared with `WorkspaceCapsuleManager` and `ControlPlaneRuntime`. `synchronizeCapsulesWithRegistry` projects explicit capsule affiliations at boot; `CONTROL_PLANE_DEFAULT_PROJECT_ID` is never listed as a user project. Appearance (`color`/`starred`) persists via `project-preferences.json` (`APPEARANCE_NOT_CLEARED` fails closed on delete error).
- **Saved Tabs & Preferences (`saved-tabs.json`):** Per-project tab lists under `project:<id>`. Document-level prefs (`bookmarks`, `mutedSites`, `activeChromeProfileId`, `sidebarWidth`, `isSidebarOpen`, `idleTabDiscardMinutes`) write only changed keys per window to avoid sibling overwrites.
- **Ambient Authority:** `NativeTabHost.canHostTabs()` is required for tab creation/resolution; `tab-ambient-authority.ts` rejects ambient operations on `Unassigned` when no target exists (`TARGET_REQUIRED`), and generation mismatches inside operation locks fail closed (`TARGET_STALE`).
- **Authoritative Status Types:** `RunState` & `AttachmentState` live in `src/shared/control-plane-contracts.ts`; close/quit outcomes live in `src/main/browser/project-close-coordinator.ts`.

## Keyboard And Focus

- Command palette is project-scoped and catalog-driven; Escape / dock close restores focus to the browser or invoker.
- Agent operations use focus emulation and defer tab activation (`ACTIVATION_DEFERRED_USER_INPUT`) for 2000ms after recent user input.

## Cutover Contract (Shipped Architecture)

- Single production boot path via `src/main/index.ts` using `installChromeIpcOnce` (`src/main/browser/ipc-router.ts`) with channels from `src/shared/contracts.ts` (`TOOLBAR_CHANNELS`, `SIDEBAR_CHANNELS`, `TERMINAL_CHANNELS`, `FRAME_BACKDROP_CHANNELS`, `PROJECT_WINDOW_ROUTES`).
- IPC routes bind strictly to sender `webContents` and declared surface; foreign/unknown senders are refused fail-closed.
- Storefront tabs run strictly under `src/preload/tab-preload.ts` in isolated worlds (`contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`).

## Close, Quit And Admission

- **Owner:** `ProjectCloseCoordinator` (`src/main/browser/project-close-coordinator.ts`) owns all destructive window/app closures (`closed` | `vetoed` | `unknown` | `failed`; app quit `committed` | `not-committed`).
- **Timer-Free Safety:** Three deadlock bounds (`INJECTED_OUTCOME_DEADLINE_MS`, `PAGE_CLOSE_OUTCOME_DEADLINE_MS`, `SHELL_CLOSE_OUTCOME_DEADLINE_MS`) turn hung native callbacks into `unknown` refusals (retaining the shell), never assuming `closed`. `armForceExitWatchdog` runs only 2s after a committed quit and disarms on `will-quit`.
- **Authoritative Busy Reads & Admission Order:** Live-use checks read active attachments (after pruning dead-owner pids), streaming runs, in-flight operations, and agent affinities; unreadable reads become `unknown`. `PageCloseReservations` enforces application reservation before per-page reservation across `AttachmentRegistry`, `capability-transport.ts`, `PassiveExecutionPool`/`WaitRegistry`/`ViewportGate`, and `NativeTabHost.admitAgentAction` (`RUNTIME_DRAINING` / `TARGET_STALE`).
- **User Controls & Force Close:** Refusals display actionable release guidance without implicit overrides. Explicit sender-scoped `PROJECT_WINDOW_CHANNELS.FORCE_CLOSE_WINDOW` requires native confirmation before `forceClose`. Closing one project window never disposes sibling windows or shared services.
- **Agent Reopen Policy:** When a closed project receives an agent mint, `agent` intent reopens off-screen (`project-window.reopened-off-screen`), while `http(s)` web work (`tabs.create`/`navigate`) opens unfocused on first paint (`agent-visible`, `project-window.opened-for-agent`). Automation-minted blank tabs (`mintedByAutomation`) are not persisted into `saved-tabs.json`.

## Screenshot Matrix & Parity

| Viewport | States |
|---|---|
| 1920x1080 | browser+harness+terminal, home, settings, QA |
| 1280x800 | browser+harness, browser+terminal |
| 960x700 | narrow overlay, annotation, terminal cap |
| 960x640 | minimum supported, loading/error/recovery |

Regression parity is gated by `npm run verify`, `npm run test:main`, `npm run smoke:split`, `npm run smoke:theme-qa`, and `npm run smoke:device`.
