# AntiFan Browser Desktop — Changelog

Lịch sử commit chi tiết của các phiên bản trước được lưu trọn vẹn trong `git log`. Tệp này ghi lại các mốc phát hành và thay đổi kiến trúc gần nhất.

---

## [v1.3.6] - Unreleased (Recent Highlights)

- **Owner-only "For Me" Lock & Orphan Tab Hibernation (`e5a73039`, `8344e2b3`, `7ee2e4a1`):** Cô lập tuyệt đối dự án cá nhân `For Me` qua partition riêng `persist:for-me-owner*` (`src/main/security/personal-owner-lock.ts`), khoá truy cập MCP fail-closed (yêu cầu duyệt có TTL + one-way profile cookie sync), tự ngủ tab mồ côi, gắn `osPid` theo tab và chẩn đoán RAM.
- **Project Listing & Workspace/Shop Routing (`756e62b0`, `0cbfcfdb`):** Thêm capability `anti.project.list`, định tuyến tab theo workspace/shop binding, bỏ helper đăng nhập Haravan ngoài Chrome (`98771eaa`).
- **Orca ↔ AntiFan Integration & WebHub Cutover (12/2026):** Chuyển điều phối agent sang Orca (`packages/orca-antifan-hub`), giữ AntiFan tập trung làm WebHub + Control Plane MCP (`AntiFan` không tự gắn terminal làm điều kiện sống của cửa sổ project), debounce broadcast inventory 250ms, hỗ trợ auto-project theo `ORCA_WORKTREE_PATH`.
- **App Restart Safety & Idle MCP Check (`b9538206`):** Chuẩn hoá `scripts/antifan-restart.ps1` (`-DryRun`, `-ReportInFlightOnly`, kiểm `BUILD_STALE`/`MAIN_IS_ANCESTOR`/`ENGAGE_SESSION_ACTIVE`), chính sách `src/omp-hooks/app-restart-policy.ts` chặn kill/restart tùy tiện và bảo vệ `daemon-host`.
- **Leader Ledger, Dispatch & OTP Lock (11–12/2026):**
  - Thêm `leader-job.mjs send`, `--worktree auto`, `lint-report`, `next`, `answer`, `verify-sheet`, `adhoc` job (`worker-header-adhoc.md`), gỡ quy tắc `copy-first` cho theme live (đẩy thẳng vào theme đã bind với `--nodelete` và `backup/manifest.json`).
  - Tự đăng nhập Haravan bằng khối `# LOGIN` + `scripts/leader/otp-fetch.mjs` (khoá `--lock`/`--unlock --job`, không lộ OTP/env, hook `REFUSED_SECRET_EXPOSURE`).
  - Lắp `SpawnQueue` + `machine-pressure-probe.cjs` giữ sàn RAM cứng `2048 MB` và OMP pre-hook `spawn-ram-gate.ts`.
- **Theme QA, Visual QA & Core Hardening (11/2026):**
  - Bổ sung rule `text-escapes-box`, `contrast-low-hover`, `sibling-content-overlap`, `content-drift`, `summary.readAs`, multi-breakpoint sweep 7 viewport, `anti.media.freeze` phân loại WAAPI/CSS/SMIL/media, và `anti.perf.lighthouse`.
  - Siết chặt advertised schema (`required-args.ts`, `antifan-omp-mcp.cjs`), `agent.cursor.hover` executionTier, `browser.wait`/`evaluate` timeout clamp mềm, `terminal.write { message }` cho Leader, và `mcp-dispatch-accounting` + `check-mcp-dispatch-payload`.

---

## Release History Summary

| Version | Date | Key Changes |
|---|---|---|
| **v1.3.5** | 2026-09-01 | Canonical control-plane ID validation, workspace confinement & no-reparse traversal guards (`stageAttachment`), MCP alias parity (`anti.theme.assert_cart`, `anti.agent.cursor.move`). |
| **v1.3.3** | 2026-08-31 | Single-pass $O(1)$ UTF-8 tail slicing in `TerminalManager`, structured ref-lookup errors (no DOM leak), modular `TabAutomationHost` & `TabDevToolsHost`. |
| **v1.4.2** | 2026-08-28 | Compact `/queue ` annotation popup with responsive sizing. |
| **v1.4.1** | 2026-08-28 | Per-tab terminal selection persistence (`SET_TAB_TERMINAL_SESSION`), navigation-synced `TabDiagnosticsManager`, shared `diagnostics-filter.ts`, Self-QA annotation contract `3.1.0`. |
| **v1.3.0** | 2026-08-27 | Haravan/Sapo/Shopify platform detector, Liquid error scanner, responsive overflow attribution, HS-01..HS-06 rules, initial MCP QA tools & PII sanitization. |
| **v1.2.4** | 2026-08-19 | Desktop auto-fit viewport zoom, Ctrl+Wheel zoom, single-bridge workspace dispatch, rich Markdown table rendering. |
| **v1.2.3** | 2026-08-19 | GPU acceleration flags, live transcript sync with LRU cache, High-DPI Lens Zoom + pixel grid, visual AI cursor & trajectory, Windows shortcuts. |
| **v1.2.2** | 2026-08-19 | Single assistant work drawer aggregation, annotation comment requirement. |
| **v1.2.1** | 2026-08-19 | Per-session message queue editing, IDE pause sync, dynamic `SkillScanner`. |
| **v1.2.0** | 2026-08-19 | Auto-submit element picker annotations to active session, multi-monitor `WindowStateManager`. |
| **v1.0.0** | 2026-08-15 | Production release: multi-tab `WebContentsView` architecture, DevTools dock, Quick Inspect, Font Finder, Pixel Ruler. |
