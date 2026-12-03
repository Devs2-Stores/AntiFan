# Báo cáo W3 — P0 Định danh `project_id`/`shop_id` tường minh & Fail-Closed cho thao tác ghi qua AntiFan MCP

- **Ngày**: 2026-12-03
- **Repo khảo sát**: `E:/Work/apps/AntiFan` (HEAD `1e28a411`, chỉ đọc — không sửa code)
- **Mục tiêu P0**: Mọi thao tác của agent qua AntiFan MCP phải gắn `project_id` / `shop_id` tường minh; **fail-closed** khi ngữ cảnh chưa xác định; kiểm tra domain & environment (`production` vs `staging`/`dev`/`local`); phân tách rõ `read-only` và `write`; bắt buộc xác nhận trước khi ghi production; ghi audit log bền vững (action + actor). **Không suy `project`/`shop` từ tên thư mục (`cwd`) hay tab đang active.**
- **Bối cảnh kiến trúc 03/12**: Orca là workbench, OMP là agent runtime, AntiFan là browser + control plane nối qua MCP (`scripts/antifan-omp-mcp.cjs` → `BridgeServer` → `CapabilityTransport` → `CapabilityCatalogue`). Terminal Manager và Leader/worker đã đóng băng.

---

## Tóm tắt điều hành (Executive Summary)

1. **AntiFan đã có nền tảng control plane tốt cho đường nội bộ (Terminal Manager), nhưng đường kết nối ngoài từ Orca/OMP đang FAIL-OPEN ở nhiều mắt xích**:
   - Trên máy thực tế, `C:/Users/Admin/.omp/agent/mcp.json` chạy `node E:/Work/apps/AntiFan/scripts/antifan-omp-mcp.cjs --safe-tool-names` ở mức toàn cục, không có `env` gắn project/shop.
   - `scripts/antifan-omp-mcp.cjs:1585-1594` đặt quyền mặc định `resolveSessionGrant() = 'eval'` (cao nhất — cho phép chạy JS tùy ý và mọi thao tác ghi).
   - `scripts/antifan-omp-mcp.cjs:541-558` chỉ đọc `ANTIFAN_PROJECT_ID`/`ANTIFAN_WORKSPACE_ID` khi `ANTIFAN_ATTACHMENT_SECRET` có mặt; khi tự pair từ Orca/OMP (chưa có secret), `performPairingExchange` (`scripts/antifan-omp-mcp.cjs:2332-2333`) gửi `projectId: undefined, workspaceId: undefined`.
   - `src/main/bridge/bridge-server.ts:1316-1398` khi không có `terminalSessionId` khiến `ambientTabFitsTerminal()` trả về `true` vô điều kiện → bám vào tab ambient hoặc `getAutomationTabId()` toàn cục; dòng `1331-1338` bỏ qua `projectId` caller gửi nếu `!staleAnchor`; sau đó `ControlPlaneRuntime.resolveBrowserSessionWorkspace` (`src/main/control-plane/control-plane-runtime.ts:822-857`, kết hợp `resolveWorkspaceForSession` tại `497-554`) đoán từ tab hoặc `findWorkspaceByCwd(cwd)` rồi rơi về default workspace (`CONTROL_PLANE_DEFAULT_PROJECT_ID` = `'project-00000000-0000-4000-8000-000000000001'` trong `src/shared/control-plane-contracts.ts:19`), còn `bridge-server.ts:1357-1358` fallback tiếp về `'default-project'` / `'default-workspace'`.
   - `AttachmentRegistry.assertTerminalOriginScope` (`src/main/run/attachment-registry.ts:1073-1110`) thoát ngay ở dòng `1074` (`if (!record.originTerminalSessionId) return;`), nên lớp tái kiểm tra project/tab affiliation ở mỗi lần dispatch (`validateLiveExecution` dòng `1189`) bị **bỏ qua hoàn toàn** cho mọi agent Orca/OMP.
2. **Chưa có nguồn sự thật `project ↔ shop ↔ environment` và chưa có Domain/Environment Gate cho browser write**:
   - `WorkspaceCapsule.brief` (`src/main/project/workspace-capsule.ts:52, 220-274`) chỉ có `{ storefrontUrl, siteName, themeId, rules }` — thiếu `shopId`, `platform`, `environment`, `allowedDomains`, `adminOrigins`, `liveThemeId`, `allowedSheetIds`, `writePolicy`.
   - `shop-identity.ts` (`src/main/qa/shop-identity.ts:14-252`) chỉ được gọi duy nhất trong `theme.transaction.write_cas` khi ghi `config/settings_data.json` trên Haravan (`src/main/tools/theme-transaction-capabilities.ts:328-386`) — bỏ sót mọi file `.liquid`/`.css`/`.js`, `file.write`, `anti.browser.evaluate`, `click`/`type`/`file_upload`, `anti.sheet.write_*`, `device.*`.
   - `installActionGuards` (`src/main/tools/action-effects.ts:112-215`) đã bọc 17 capability ghi bằng `expectUrl`, nhưng `expectUrl` chỉ là tham số **tùy chọn** (`200`) và chưa kiểm tra live URL của tab theo project/shop/production.
3. **2 điểm mù về audit & bypass**:
   - `InvocationLedger` (`src/main/session/invocation-ledger.ts:29-55`) đã có WAL JSONL + SHA-256 + `authoritySnapshot`, nhưng `pruneDeadPartitions` (`141, 181`) **xóa sạch partition của attachment cũ khi app khởi động lại** (vì `AttachmentRegistry` loại các attachment thuộc runtime cũ ở `src/main/run/attachment-registry.ts:456`); đồng thời thiếu trường `actor` (`orcaSessionId`/`taskId`/`dispatchId`/`pid`), `shopId`, `environment`, `targetUrl`/`targetDomain`, `approvalId`.
   - Toàn bộ 63 tool `core.*` trong `CORE_DISPATCH` (31 read + 32 write, tại `scripts/antifan-omp-mcp.cjs:899-964`) chạy **in-process tại `scripts/antifan-omp-mcp.cjs:4161-4196`**, bỏ qua hoàn toàn `BridgeServer`, `AttachmentRegistry` và `InvocationLedger`.
4. **Hướng giải quyết tối thiểu, tăng dần (5 bước P0.1 → P0.5)**: Tái dùng `ProjectRegistry`/`WorkspaceCapsule`, `BridgeServer` pairing, `AttachmentRegistry`, `CapabilityCatalogue.dispatchAuthenticated`, `action-effects.ts`, `shop-identity.ts`, cơ chế 1-use approval file của `src/omp-hooks/theme-push-approval.ts` và `InvocationLedger` — **không dựng hệ thống mới**.

---

## 1. Kiểm kê MCP Tool & Phân loại tác động

### 1.1 Tổng quan bề mặt đăng ký
- **Trong `src/main/tools/**` + `src/main/workflow/**`**: có 218 `catalogue.register(...)` (gồm canonical names + aliases như `browser.*`, `anti.*`, `antifan_*`, `theme.*`, `device.*`, `file.*`, `artifact.*`, `report.*`, `workflow.*`, `terminal.*`) + vòng đăng ký `core.*` tại `src/main/tools/core-capabilities.ts:204` + aliases `antifan_cockpit_*` tại `src/main/tools/cockpit-capabilities.ts:915-920`.
- **Surface thực tế expose qua MCP cho OMP/Orca** (`scripts/antifan-omp-mcp.cjs:80-234`, kết hợp annotations từ `scripts/mcp-annotations.json` sinh bởi `scripts/generate-mcp-capability-map.mjs` từ `src/main/tools/capability-annotations.ts`):
  - `annotationsFromPolicy` (`src/main/tools/capability-annotations.ts:49-65`):
    - `readOnlyHint: true` khi `policy.effect === 'read'` và `!touches` (không có cờ chạm ngoài trong `EFFECT_FLAGS`).
    - `destructiveHint` bỏ emit (mặc định MCP = `true`) khi `policy.effect === 'destructive-mutation' || flags.executesForeignCode || flags.arbitraryShell`; ngược lại set `destructiveHint: false` (`57`).
    - `EFFECT_FLAGS` (`src/main/tools/capability-annotations.ts:25-39`) chỉ liệt kê **13 tool** (`browser.eval`, `anti.browser.evaluate`, `anti.browser.evaluate_frame`, `anti.inspect.eval`, `terminal.write`, `terminal.create`, `browser.agent-click/type`, `anti.agent.cursor.click/type`, `browser.open-tab`, `anti.browser.tabs.create`, `anti.agent.file_upload`).
  - **Sai lệch phân loại / annotation đáng chú ý**:
    1. `anti.agent.cursor.click`, `anti.agent.cursor.type`, `anti.agent.set_control`, `anti.agent.file_upload`, `anti.agent.drop`, `anti.agent.drag`, `anti.agent.sequence`, `anti.sheet.write_cell`, `anti.sheet.write_range`, `file.write`, `device.tap`, `device.type` mang **`destructiveHint: false`** dù có thể bấm Publish/Delete trên admin shop hoặc ghi đè Google Sheet/file theme.
    2. `anti.screenshot.viewport` / `anti.screenshot.full_page` (`scripts/antifan-omp-mcp.cjs:93-94`) khai báo `risk: 'read'`, `readOnlyHint: true`, nhưng nhận tham số `saveTo` **ghi file xuống ổ đĩa** (`src/main/tools/browser-capabilities.ts:1836-1856`; có check `grant >= write` ở `1839` nhưng `confinedOutputFile` ở `1793` vẫn fallback `process.cwd()`).
    3. `theme.cockpit_scan` (`src/main/tools/cockpit-capabilities.ts:695, 920`) khai báo **`risk: 'read'`**, nhưng `effect: 'interactive-effect'` — vừa navigate tab, vừa ghi state checklist lên disk, vừa có tùy chọn `autoSeed: true` (`417-426, 724`) gọi `/cart/add.js` thêm hàng thật vào giỏ storefront.
    4. `anti.qa.menu_depth` (`src/main/tools/qa-probe-capabilities.ts:163`) khai báo `risk: 'read'`, `effect: 'interactive-effect'` (hover/click DOM menu).
    5. `scripts/mcp-execute-allowlist.json:4-5` hạ `terminal.write` và `terminal.create` xuống tier `write` thay vì `execute` (`scripts/antifan-omp-mcp.cjs:5252` ẩn 6 tool `terminal.*` khi `!hasAntiFanTerminalContext()`, nhưng vẫn lộ nếu env có terminal context).

### 1.2 Bảng kiểm kê MCP Tool theo 4 nhóm tác động

> Ký hiệu: **FO** = Fail-Open (thiếu ngữ cảnh project/shop/domain vẫn chạy hoặc tự suy/fallback); **FC** = Fail-Closed (từ chối rõ ràng khi thiếu/lệch); **P-FC** = Fail-Closed một phần (đã chặn 1 trục như workspace hoặc tab, nhưng vẫn FO về project/shop/domain/environment).

#### Nhóm A — Read-only (Đọc thuần + ngoại lệ đọc-có-tác-dụng-phụ)

| Tool (canonical & alias chính) | Risk / Effect / Annotations | Cách xác định ngữ cảnh hiện tại (`file:dòng`) | Trạng thái (FO/FC) & Mã lỗi hiện có |
|---|---|---|---|
| `anti.browser.tabs.list`, `browser.list-tabs`, `anti.browser.tabs.get` | `read` / `read` / `readOnly:true` | `browser-capabilities.ts:1720, 1860, 4291`; `mcp-server.ts:268-277` giữ riêng `projectId` cho `tabs.list/get/create` | **P-FC**: Lọc `affiliatedOnly` theo `context.projectId`, nhưng `all:true` thấy tab mọi project và session rơi `default-project` không cách ly được |
| `anti.inspect.dom`, `snapshot`, `styles`, `matched_styles`, `region`, `layout`, `font`, `console`, `network`, `page_inventory`, `style_diff`, `responsive_matrix`, `browser.get-viewport`, `anti.browser.get_viewport`, `anti.browser.wait`, `anti.browser.extract` | `read` / `read` / `readOnly:true` | `browser-capabilities.ts:1983-2299, 2557-2625, 5370-5513`; `capability-catalogue.ts:838-1020` xác thực `browserTarget` | **P-FC**: FC cho dead/foreign tab (`TARGET_STALE`, `TARGET_MISMATCH`, `TARGET_REQUIRED`), nhưng FO nếu session bị bind nhầm tab do pairing không có `projectId` |
| `anti.screenshot.viewport`, `anti.screenshot.full_page`, `anti.reference.capture` | `read` / `read` / `readOnly:true` (**có `saveTo` ghi file!**) | `browser-capabilities.ts:1789-1856, 2018-2084`; `captureWithSaveTo:1839` đòi `grant >= write` cho `saveTo` (`POLICY_DENIED`), nhưng `confinedOutputFile:1793` fallback `process.cwd()` | **P-FC / FO ở `saveTo`**: Cần xếp nhánh `saveTo` vào **Ghi cục bộ** và cấm fallback `process.cwd()` |
| `theme.qa_validate`, `theme.debug_bundle`, `theme.settings_check`, `theme.assert_cart`, `theme.resolve_product`, `theme.package_check`, `anti.theme.resolve_element`, `anti.qa.pdp_contract`, `anti.qa.visual_quality`, `anti.qa.page_structure`, `anti.qa.pick_product`, `anti.visual.compare`, `anti.spec.validate_gate` | `read` / `read` / `readOnly:true` | `browser-capabilities.ts:3168-3935, 4057-4268, 5214-5273, 5456-5532`; `qa-probe-capabilities.ts:124-233`; `anti.visual.compare` có route gate (`URL_EXPECTATION_MISSING` tại `browser-capabilities.ts:5267-5269`) | **P-FC**: `visual.compare` check route URL tốt; phần còn lại không xác minh tab thuộc đúng `shopId` của project |
| `theme.cockpit_list`, `theme.cockpit_findings`, `theme.cockpit_report` | `read` / `read` / `readOnly:true` | `cockpit-capabilities.ts:302, 536-568, 915`; scope lấy từ `tab.url` hoặc assertion `scope` (`SCOPE_MISMATCH`) | **P-FC**: Scope theo host của tab đang bind (`SCOPE_MISMATCH`), không kiểm tra host thuộc `projectId` |
| `anti.sheet.extract`, `anti.sheet.find_rows` | `read` / `read` / `readOnly:true` | `browser-capabilities.ts:5620-5746`; `sheet-capabilities.ts:1469` | **FO về project/sheet**: Đọc được mọi Google Sheet mở trong profile trình duyệt mà không check `allowedSheetIds` |
| `file.read`, `file.assert_not_contains` | `read` / `read` / `readOnly:true` | `file-capabilities.ts:14-119, 181-228`; `resolveTenantWorkspaceRoot` + `assertWorkspaceContained` (`control-plane-contracts.ts:897-1028`) | **FC (workspace)** / **FO (project)**: Chặn thoát root (`OUTSIDE_WORKSPACE`, `WORKSPACE_UNBOUND`), nhưng phụ thuộc `projectId`/`workspaceId` lúc pairing |
| `artifact.read` (`anti.artifact.read`), `artifact.stat` (`anti.artifact.stat`), `artifact.preflight`, `anti.diagnostics.memory`, `anti.diagnostics.list_issues`, `anti.verification.list`, `anti.automation.list`, `anti.automation.runs`, `anti.perf.lighthouse_result`, `device.list`, `device.status`, `device.screenshot`, `device.wait`, `terminal.list`, `terminal.wait` | `read` / `read` / `readOnly:true` | `artifact-capabilities.ts:17-121` (map tại `antifan-omp-mcp.cjs:738-740`); `diagnostics-capabilities.ts:1178`; `automation-capabilities.ts:56`; `perf-capabilities.ts:35`; `device-capabilities.ts:86-248`; `terminal-capabilities.ts:1455-1573` | **P-FC**: `terminal.list/wait` có `TERMINAL_FORBIDDEN`; `artifact.*` scoped theo tenant lease; `diagnostics`/`automation`/`device` là **global** không gắn `projectId`/`shopId` |
| 31 tool `core.*` đọc trong `CORE_DISPATCH` (`core.query`, `context_pack`, `stats`, `health`, `reuse_metric`, `domain`, `experience_chain`, `anti_patterns`, `workarounds`, `fix_patterns`, `find_similar`, `classify_uncertainty`, `decay_check`, `corpus_audit`, `candidates`, `knowledge_gaps`, `check_phase_gate`, `principles`, `hidden_requirements`, `commercial_intel`, `tool_intel`, `archetypes`, `platform_semantics`, `practice_parity`, `skill_genealogy`, `context_pack_v2`, `search_index`, `timeline`, `get_many`, `unknowns`, `last_summary`) | `read` / `read` / `readOnly:true` | `core-capabilities.ts:179-228` **NHƯNG thực tế MCP proxy gọi in-process SQLite tại `scripts/antifan-omp-mcp.cjs:899-964, 4161-4196`** | **FO**: Dùng chung một DB `.super-core/core.db` toàn máy, bỏ qua `BridgeServer`, không lọc tenant bắt buộc |
| ⚠️ **Ngoại lệ đội lốt read**: `theme.cockpit_scan` (`antifan_cockpit_scan`) | `read` / **`interactive-effect`** / `readOnly:false` | `cockpit-capabilities.ts:417-426, 695-815, 920`; navigate các route storefront, ghi checklist lên disk, và nếu `autoSeed: true` thì gọi `/cart/add.js` thêm hàng vào giỏ! | **FO (nguy cơ ghi ngoài & cục bộ dưới nhãn `risk: 'read'`)**: Chạy được ngay cả khi `grant='read'`! |
| ⚠️ **Ngoại lệ đội lốt read**: `anti.qa.menu_depth` | `read` / **`interactive-effect`** / `readOnly:false` | `qa-probe-capabilities.ts:163-186`; hover/click DOM thật trên tab | **FO**: Chạy được với `grant='read'`, có thể kích hoạt click trên trang không phải storefront |

#### Nhóm B — Ghi cục bộ (File workspace / Store nội bộ của AntiFan / Tiến trình cục bộ)

| Tool (canonical & alias chính) | Risk / Effect / Annotations | Cách xác định ngữ cảnh hiện tại (`file:dòng`) | Trạng thái (FO/FC) & Mã lỗi hiện có |
|---|---|---|---|
| `file.write` | `write` / `idempotent-write` / `destructive:false` | `file-capabilities.ts:122-180`; `resolveTenantWorkspaceRoot` (`WORKSPACE_UNBOUND`), chặn lock transaction (`TRANSACTION_CONFLICT` dòng `169`), `WorkspaceFilePort` chặn thoát root (`OUTSIDE_WORKSPACE`) | **P-FC**: FC mạnh về path & lock, nhưng **FO về project/shop** nếu pairing rơi về `default-project` hoặc không check `shopId`/theme live |
| `browser.dump_dom`, `anti.browser.dump_dom`, `anti.theme.export_clean` | `write` / `idempotent-write` / `destructive:false` | `browser-capabilities.ts:1789-1832, 1957-1982`; qua `confinedOutputFile` | **P-FC / FO**: `confinedOutputFile:1793` fallback `process.cwd()` nếu `authoritativeRootOf(context)` là `undefined` |
| `anti.perf.lighthouse` | `write` / `idempotent-write` / `destructive:false` | `perf-capabilities.ts:47, 75`; đòi workspace root (`WORKSPACE_UNBOUND`), chạy Chrome headless mượn cookie từ tab, ghi JSON | **P-FC**: Không kiểm tra URL có thuộc domain project/shop không |
| `theme.transaction.begin`, `write_cas`, `settle`, `rollback`, `resolve_hold` | `write` / `idempotent-write` (`rollback`/`resolve_hold`: `destructive-mutation`) | `theme-transaction-capabilities.ts:144-618`; `ThemeTransactionRegistry` khóa (`TRANSACTION_CONFLICT`), `assertWorkspaceContained` (`OUTSIDE_WORKSPACE`). **RIÊNG `write_cas` (`328-386`)** kiểm tra `shop-identity.ts` (`SHOP_IDENTITY_MISMATCH` dòng `381`) **chỉ khi path là `config/settings_data.json`** | **P-FC**: Rất tốt cho lock & containment, nhưng **FO cho mọi file `.liquid`/`.css`/`.js`** (không chạy `shop-identity` gate), không phân biệt `liveThemeId` vs `draftThemeId` |
| `theme.qa_repair.begin`, `theme.qa_repair.verify`, `theme.qa_rollback` (+ `antifan_theme_qa_*`) | `write` / `idempotent-write` (`rollback`: `destructive-mutation`) | `browser-capabilities.ts:3937-4046`; yêu cầu `runId`, `attemptId`, `resolveAuthoritativeWorkspace`, tạo/rollback R0 snapshot | **P-FC**: Có `UNAUTHENTICATED`, `WORKSPACE_UNBOUND`, nhưng không check `shopId`/environment |
| `theme.cockpit_mark`, `mark_page`, `add_item`, `remove_item` (+ `antifan_cockpit_*`) | `write` / `idempotent-write` / `destructive:false` | `cockpit-capabilities.ts:570-692, 916-919`; ghi checklist cục bộ theo host của `tab.url` (`SCOPE_MISMATCH`) | **P-FC**: Dựa vào host của tab đang bind, không gắn `projectId`/`shopId` cứng |
| `browser.promote-baseline`, `anti.visual.promote_baseline` | `write` / `idempotent-write` / `destructive:false` | `browser-capabilities.ts:5274-5330`; ghi baseline PNG immutable theo workspace/tab | **P-FC**: Không verify tab URL thuộc domain của project/shop |
| `anti.verification.record_claim`, `anti.verification.verify_claim` | `write` / `idempotent-write` / `destructive:false` | `browser-capabilities.ts:5748-5965`; ghi vào `IssueRegister` singleton toàn cục; kiểm tra `tabId === context.browserTarget.tabId` (`TARGET_MISMATCH`); `actor` cho caller tự truyền `'agent'\|'user'` | **FO về tenant & actor**: `IssueRegister` dùng chung toàn app, không gắn `projectId`/`shopId`/actor thật |
| `anti.diagnostics.record_issue`, `anti.diagnostics.resolve_issue`, `anti.telemetry.record_fallback` | `write` / `idempotent-write` / `destructive:false` | `browser-capabilities.ts:2628-2657, 5566-5617`; `requiresBrowserTarget: false`, ghi vào `IssueRegister` / telemetry toàn cục | **FO**: Không ghi `projectId`/`shopId`/`actor` |
| `artifact.release_lease`, `report.generate`, `workflow.run` | `write` / `idempotent-write` | `artifact-capabilities.ts:124-246`; `workflow-capabilities.ts:1-63` | **P-FC**: `workflow.run` không expose trong MCP proxy mặc định; `report.generate` gắn `runId` |
| 32 tool `core.*` mutating/non-degradable trong `CORE_DISPATCH` (`receipt`, `receipt_v2`, `ingest_outcome`, `adjudicate`, `adjudicate_batch`, `invalidate`, `revoke`, `snapshot`, `rollback`, `record_experience_node/edge`, `record_anti_pattern`, `record_workaround`, `record_fix_pattern`, `resolve_conflict`, `record_regression`, `replay_regression`, `record_observation`, `record_principle`, `record_hidden_requirement`, `record_commercial`, `record_tool`, `record_archetype`, `record_platform_semantic`, `record_practice_parity`, `record_skill_version`, `mark_injected`, `reinforce`, `record_unknown`, `update_unknown`, `upsert_session_summary`, `recommend`) | `write` (trong đó `core.recommend` được `core-capabilities.ts:216` khai `READ_POLICY` nhưng `CORE_DISPATCH:902` gắn cờ mutating `true`; `rollback`/`revoke`/`invalidate` mang tính hủy) | **Bỏ qua `BridgeServer`!** Thực thi in-process SQLite tại `scripts/antifan-omp-mcp.cjs:899-964, 4161-4196` (`core-capabilities.ts:195-204` chỉ dùng nội bộ) | **FO hoàn toàn**: Không qua `AttachmentRegistry`, không ghi `InvocationLedger`, không xác thực `projectId`/`actor`, không tách môi trường |
| `terminal.create`, `terminal.write`, `terminal.resize`, `terminal.close` (đã đóng băng 03/12, ẩn khi `!hasAntiFanTerminalContext()`) | `write` (allowlisted từ `execute` trong `scripts/mcp-execute-allowlist.json:4-5`) | `terminal-capabilities.ts:512-706, 1574-2542`; `resolveTerminalCallerScope` + `assertTerminalOwnership` + `WorkerTerminalInputGate` (`worker-terminal-input-gate.ts:131-250`) | **FC (trong Terminal Manager)** (`TERMINAL_FORBIDDEN`, `TERMINAL_BUSY`, `THEME_PUSH_*`): Nên **tắt hẳn trên external MCP Orca/OMP** |

#### Nhóm C — Ghi ra ngoài (Storefront theme sync, Storefront cart, Google Sheet, Thiết bị iOS vật lý)

| Tool (canonical & alias chính) | Risk / Effect / Annotations | Cách xác định ngữ cảnh hiện tại (`file:dòng`) | Trạng thái (FO/FC) & Mã lỗi hiện có |
|---|---|---|---|
| `theme.transaction.await_sync_and_reload`, `anti.theme.await_cdn_sync` | `write` / `idempotent-write` / `destructive:false` | `theme-transaction-capabilities.ts:401-466`; `browser-capabilities.ts:6591-6683`; check `WORKSPACE_MISMATCH`, `WORKSPACE_NOT_THEME`, reload tab storefront sau khi CDN đồng bộ | **P-FC**: Nếu `hrv theme dev` đang đẩy lên theme LIVE của shop production, `write_cas` + `await_sync_and_reload` cập nhật storefront thật mà **không check `environment=production` hay `shopId` cho file `.liquid`/`.css`/`.js`** |
| `anti.sheet.write_cell`, `anti.sheet.write_range` | `write` / `idempotent-write` / **`destructive:false`** | `sheet-capabilities.ts:721, 911-1230, 1436-1478`; có guard sheet nội tại tốt (URL `docs.google.com/spreadsheets/d/`, `gid`, Name Box confirm, `SHEET_HEADER_PROTECTED`, check `expectedPrevious`) | **FO về project/shop/approval**: Không kiểm tra `spreadsheetId` có thuộc project hiện tại hay `allowedSheetIds` |
| `anti.qa.cart_contract` (khi `exerciseCart`/`allowRemove`/`autoSeed`) | `write` / `interactive-effect` / `destructive:false` | `qa-probe-capabilities.ts:134-162`; `scripts/antifan-omp-mcp.cjs:153`; gọi `/cart/add.js`, bấm `+`/`-`/remove trên storefront của tab đang bind | **FO về environment**: Chạy được trên storefront production mà không kiểm tra `environment` hay xác nhận |
| `device.open_safari`, `device.navigate`, `device.reload`, `device.tap`, `device.swipe`, `device.type` | `write` / `interactive-effect` / `destructive:false` | `device-capabilities.ts:112-225`; gửi lệnh WebDriverAgent thẳng tới điện thoại iOS vật lý cắm USB | **FO hoàn toàn**: Không gắn `projectId`/`shopId`, không kiểm tra URL/domain/environment trên thiết bị vật lý |

#### Nhóm D — Điều khiển trình duyệt có thể gây ghi (Vector ghi tùy ý lên Admin Haravan/Sapo/Shopify, Facebook, Google Sheet, Cloudflare...)

| Tool (canonical & alias chính) | Risk / Effect / Annotations | Cách xác định ngữ cảnh hiện tại (`file:dòng`) | Trạng thái (FO/FC) & Mã lỗi hiện có |
|---|---|---|---|
| `anti.browser.evaluate`, `browser.eval`, `anti.inspect.eval`, `anti.browser.evaluate_frame` | **`eval`** / `interactive-effect` / `destructive:true` (`executesForeignCode:true`) | `browser-capabilities.ts:1495-1529, 2507-2585`; `action-effects.ts:124-125` (chỉ `browser.eval` & `anti.browser.evaluate` có `expectUrl` **tùy chọn**; `evaluate_frame` và `anti.inspect.eval` **không** có `expectUrl`) | **FO nghiêm trọng**: Chạy JS tùy ý với cookie đăng nhập thật (Admin shop prod, Facebook, Google, Cloudflare); grant mặc định của `antifan-omp-mcp.cjs:1593` lại là `'eval'` |
| `anti.agent.cursor.click`, `type`, `anti.agent.set_control`, `anti.agent.sequence`, `anti.agent.file_upload` (+ aliases `browser.agent-*`, `browser.upload-file`) | `write` / `interactive-effect` / **`destructive:false`** | `browser-capabilities.ts:2300-2368, 2588, 4498`; `action-effects.ts:113-123, 198-204` (`expectUrl` tùy chọn); `executeFileUpload` (`browser-capabilities.ts:2341-2357`) kiểm tra file nguồn trong workspace, **không kiểm tra trang đích** | **FO về domain/shop/environment**: Có thể bấm Publish/Delete, đăng bài FB, sửa cấu hình admin shop production |
| `anti.agent.drop`, `browser.drop-files`, `anti.agent.drag`, `browser.keyboard-press`, `anti.browser.dialog`, `anti.trace.interaction`, `anti.qa.state_matrix`, `anti.qa.variant_image_probe`, `anti.layout.compare_candidates`, `anti.media.freeze`, `theme.style_override` | `write` / `interactive-effect` / `destructive:false` | `browser-capabilities.ts:2369-2440, 2658-3167, 5333-5454`; **KHÔNG nằm trong `GUARDED_CAPABILITIES`** của `action-effects.ts:112-130` | **FO về domain/shop/environment**: Riêng `browser.drop-files` (`2370-2385`) truyền `filePaths` mà không qua `executeFileUpload` |
| `anti.browser.navigate`, `browser.navigate`, `anti.browser.reload`, `anti.qa.batch_matrix` | `write` / `idempotent-write` / `destructive:false` | `browser-capabilities.ts:1278-1325, 1907-1947, 6685-6711`; chặn `file:` ngoài root (`1321`), `data:`, `javascript:`, nhưng **cho phép mọi `http(s)://` URL** | **FO về domain/shop**: Không có allowlist domain theo project/shop |
| `anti.browser.tabs.create`, `browser.open-tab`, `anti.browser.tabs.close`, `anti.browser.tabs.activate`, `anti.browser.rebind_target`, `anti.browser.set_automation_target`, `anti.browser.set_viewport`, `browser.set-device-preset`, `anti.agent.cursor.{move,hover,scroll,highlight,clear}` | `write` / `idempotent-write` hoặc `interactive-effect` / `destructive:false` | `browser-capabilities.ts:834-851, 1729-1782, 1876-1906, 4324-4443`; `tab-ambient-authority.ts:76-160`; `capability-catalogue.ts:936` (`anti.browser.tabs.activate` **bỏ qua session pool allowlist**) | **P-FC**: `tabs.create` FC cross-project anchor (`POLICY_DENIED`) và multi-window (`TARGET_REQUIRED`), nhưng `tabs.activate` mở tab ngoài pool; `set_automation_target` đụng target chung; `antifan-omp-mcp.cjs:4435-4468` tự `rebind_target` khi gặp `TARGET_MISMATCH`/`autoBindCandidate` |

---

## 2. Kiểm toán ngữ cảnh hiện có: Chỗ Fail-Open vs Chỗ đã Fail-Closed

### 2.1 Bản đồ 5 trục ngữ cảnh đang tồn tại trong AntiFan

1. **Project / Capsule / Workspace (`src/main/project/**`)**:
   - `ProjectRegistry` (`src/main/project/project-registry.ts:1-263`) lưu `ProjectRecord` + `WorkspaceRecord` (in-memory, đồng bộ từ `WorkspaceCapsuleManager` qua `synchronizeCapsulesWithRegistry` tại `src/main/index.ts:5048, 5803`).
   - `WorkspaceCapsule` (`src/main/project/workspace-capsule.ts:42-53, 220-274`) lưu durable trên disk (`capsules.json`), gắn `projectId`, `workspaceId`, `folderPath`, `brief: { storefrontUrl, siteName, themeId, rules }`.
   - **Khoảng trống**: Chưa có thực thể `Shop` / `ShopBinding` (`shopId`, `platform`, `environment`, `storefrontDomains[]`, `adminOrigins[]`, `liveThemeId`, `allowedSheetIds[]`, `writePolicy`). `CONTROL_PLANE_DEFAULT_PROJECT_ID` (`src/shared/control-plane-contracts.ts:19`) đang làm điểm rơi mặc định cho session không rõ danh tính.

2. **Terminal & OwnerKey (`src/main/index.ts:5031-5043`, `control-plane-runtime.ts:691-735`, `terminal-capabilities.ts:512-706`)**:
   - Đường Terminal Manager cũ **đã thiết kế chặt**: `ControlPlaneRuntime.resolveTerminalScope()` (`691-735`) phân 3 trạng thái `measured | unattributed | unmeasurable`, fail-closed `TERMINAL_SCOPE_UNRESOLVED` (`826, 829, 923-930`) khi terminal thuộc project nhưng workspace mơ hồ; `AttachmentRegistry.assertTerminalOriginScope()` (`attachment-registry.ts:1073-1110`) tái đo phạm vi terminal và tab affiliation ở mỗi `validateLiveExecution` (`1189`).
   - **Đường Orca/OMP (kiến trúc chính từ 03/12) KHÔNG đi qua Terminal Manager**: mọi agent Orca/OMP chạy không có `originTerminalSessionId` → thoát ngay tại `attachment-registry.ts:1074` → **bỏ qua lớp tái kiểm tra tab affiliation**.

3. **Tab Binding & Ambient Authority (`tab-ambient-authority.ts`, `capability-catalogue.ts:838-1020`, `bridge-server.ts:1316-1400`)**:
   - `CapabilityCatalogue.authorizeAndResolveEffectiveTarget()` (`capability-catalogue.ts:838-1020`): FC tốt cho target đã bind (`TARGET_MISMATCH`, `TARGET_STALE`, `DIALOG_OPEN`).
   - `TabAmbientAuthority` (`src/main/browser/tab-ambient-authority.ts:87, 98, 148`): FC khi có nhiều cửa sổ project (`TARGET_REQUIRED`) hoặc tạo tab cross-project trên anchor tab ngoại (`POLICY_DENIED`).
   - **Chỗ hổng**:
     - `tab-share-grants.ts` (`capability-catalogue.ts:365`) hỗ trợ `isAllProjectsGrant` (mở chia sẻ tab xuyên mọi project).
     - `bridge-server.ts:1316-1326, 1395-1398`: khi `pairingTerminalScope?.kind !== 'measured'`, `ambientTabFitsTerminal()` trả `true` vô điều kiện → bám tab ambient hoặc `getAutomationTabId()`.
     - `capability-catalogue.ts:936`: `anti.browser.tabs.activate` miễn kiểm tra session pool.

4. **Shop / Theme ID & Push Policy (`sync-identity.ts`, `shop-identity.ts`, `theme-transaction-capabilities.ts`, `src/omp-hooks/theme-push-policy.ts`, `theme-push-approval.ts`)**:
   - Đã có sẵn các mảnh ghép tốt:
     - `src/main/project/sync-identity.ts:1-174`: đọc `.haravan-cli_local.json` (`shop`, `themeId`) và `.sapo-cli_local.json`.
     - `src/main/qa/shop-identity.ts:14-252`: đối chiếu `workspaceShop` với `probeTabShopIdentity` từ DOM/CDN Haravan (`theme-transaction-capabilities.ts:381` phát `SHOP_IDENTITY_MISMATCH`, nhưng `shop-identity.ts:130` fallback `'default-project'`).
     - `src/omp-hooks/theme-push-policy.ts` + `src/omp-hooks/theme-push-approval.ts:1-321`: mô hình **one-use approval file** (`APPROVAL_MAX_TTL_MS = 30 * 60_000`, spend atomic bằng `fs.renameSync` sang `.used.json`).
   - **Chưa nối vào MCP**:
     - `shop-identity.ts` chỉ chạy trong `theme.transaction.write_cas` khi path là `config/settings_data.json` (`theme-transaction-capabilities.ts:328-386`).
     - `theme-push-policy.ts` & `theme-push-approval.ts` chỉ bảo vệ bash hook của OMP và `WorkerTerminalInputGate` (`src/main/tools/worker-terminal-input-gate.ts:1-250`) trong `terminal.write`, không chạy cho MCP write.

5. **Invocation Journal / Audit (`src/main/session/invocation-ledger.ts`, `capability-transport.ts:1596-1650`)**:
   - `InvocationLedger` (`invocation-ledger.ts:29-55`) lưu WAL JSONL tại `<dataRoot>/control-plane-v2/invocations/<attachmentId>.jsonl` gồm `invocationId`, `name`, `paramDigest`, `policyDigest`, `authoritySnapshot` (`projectId`, `workspaceId`, `runId`, `attemptId`, `backendId`, `grant`, `browserTarget`), `state`, `error`, `evidence`, `createdAt`, `settledAt`.
   - **4 thiếu hụt so với yêu cầu P0**:
     1. `pruneDeadPartitions` (`invocation-ledger.ts:141, 181`) **xóa toàn bộ file invocation của attachment cũ** khi app khởi động lại (do `AttachmentRegistry` thải attachment thuộc runtime cũ ở `attachment-registry.ts:456`) → mất audit trail qua restart.
     2. Không có danh tính **actor** (`orcaSessionId`, `taskId`, `dispatchId`, `role`, `ownerPid`, `originTerminalSessionId`) và không có `shopId`, `environment`, `targetUrl`, `targetDomain`, `approvalId`.
     3. Các lỗi từ chối trước `ledger.begin` (pairing/auth) và toàn bộ 32 `core.*` write tại `antifan-omp-mcp.cjs:4161-4196` không vào ledger.
     4. `paramDigest` chỉ là digest nên không tra được đích tác động (`path`, `domain`, `sheetId`, `range`, `themeId`) nếu không có `redactedTarget`.

### 2.2 Tổng hợp các điểm FAIL-OPEN cần bịt ngay vs điểm đã FAIL-CLOSED cần giữ & mở rộng

| Mắt xích | Hiện trạng | Dẫn chứng `file:dòng` | Mã lỗi / Hậu quả |
|---|---|---|---|
| **FO-1**: Quyền mặc định MCP proxy = `'eval'` | **FAIL-OPEN** | `scripts/antifan-omp-mcp.cjs:1585-1594`; `bridge-server.ts:3125` | Mọi session Orca/OMP mặc định chạy được `evaluate` + mọi `write` |
| **FO-2**: Bỏ qua `ANTIFAN_PROJECT_ID` khi auto-pair không có secret | **FAIL-OPEN** | `scripts/antifan-omp-mcp.cjs:541-558, 2332-2333`; `bridge-server.ts:1331-1338` | Env `ANTIFAN_PROJECT_ID` bị vứt bỏ khi chưa có `ANTIFAN_ATTACHMENT_SECRET`; server cũng bỏ qua `projectId` caller gửi nếu `!staleAnchor` |
| **FO-3**: Tự suy project từ tab ambient / `cwd` / rơi về `default-project` | **FAIL-OPEN** | `control-plane-runtime.ts:497-554, 822-857`; `bridge-server.ts:1316-1326, 1357-1358, 1395-1398, 3070-3075` | Vi phạm trực tiếp luật P0 ("không suy project/shop từ tên thư mục hay tab đang active"); session không định danh bám global tab và chạy tiếp |
| **FO-4**: `assertTerminalOriginScope` bỏ qua external MCP clients | **FAIL-OPEN** | `attachment-registry.ts:1073-1110, 1189` | Agent từ Orca/OMP không bị tái kiểm tra tab affiliation khi dispatch |
| **FO-5**: Strip `projectId` trên mọi MCP tool ngoài `tabs.list/get/create` | **FAIL-OPEN** | `src/main/mcp/mcp-server.ts:268-277` | Agent không thể khai báo assertion `projectId`/`shopId` trên các tool ghi |
| **FO-6**: Không có Domain / Environment / Production Gate trên browser write, `evaluate`, `sheet.write_*`, `device.*`, `theme.transaction` | **FAIL-OPEN** | `action-effects.ts:112-215`; `sheet-capabilities.ts:1436-1478`; `device-capabilities.ts:111-225`; `theme-transaction-capabilities.ts:328-386` | Agent có thể ghi admin prod, Google Sheet khác project, theme live, hoặc điện thoại thật mà không bị chặn |
| **FO-7**: `core.*` write chạy in-process bỏ qua bridge & ledger | **FAIL-OPEN** | `scripts/antifan-omp-mcp.cjs:899-964, 4161-4196` | 32 tool `core.*` mutating ghi SQLite không kiểm soát project/actor và không vào audit log |
| **FO-8**: `confinedOutputFile` fallback `process.cwd()`; `cockpit_scan` mang `risk:'read'` | **FAIL-OPEN** | `browser-capabilities.ts:1793`; `cockpit-capabilities.ts:695, 920` | `saveTo`/`dump_dom` có thể ghi ngoài workspace bind; `cockpit_scan(autoSeed)` ghi cart/disk ở `grant='read'` |
| **FC-1 (tái dùng)**: Bắt buộc `projectId`/`workspaceId` + `grant` + `RuntimeLease` tại `CapabilityCatalogue.dispatch` | **FAIL-CLOSED** | `capability-catalogue.ts:757-837` | `WORKSPACE_UNBOUND`, `PROJECT_MISMATCH`, `WORKSPACE_MISMATCH`, `POLICY_DENIED`, `REFUSED_TOOL_SURFACE` |
| **FC-2 (tái dùng)**: Target fence & anti-dialog | **FAIL-CLOSED** | `capability-catalogue.ts:838-1020`; `tab-ambient-authority.ts:87, 98, 148` | `TARGET_REQUIRED`, `TARGET_MISMATCH`, `TARGET_STALE`, `DIALOG_OPEN` |
| **FC-3 (tái dùng)**: Containment file & transaction lock | **FAIL-CLOSED** | `control-plane-contracts.ts:897-1028`; `file-capabilities.ts:14-180`; `theme-transaction-registry.ts:151-299` | `OUTSIDE_WORKSPACE`, `WORKSPACE_UNBOUND`, `TRANSACTION_CONFLICT` |
| **FC-4 (tái dùng)**: `shop-identity` & `theme-push-approval` | **FAIL-CLOSED** | `shop-identity.ts:14-252`; `theme-transaction-capabilities.ts:381`; `theme-push-approval.ts:1-321` | `SHOP_IDENTITY_MISMATCH`, 1-use TTL 30m approval |
| **FC-5 (tái dùng)**: `expectUrl` pre-action wrapper | **FAIL-CLOSED** | `action-effects.ts:92-103, 179-215` | `URL_HOST_MISMATCH`, `URL_THEME_MISMATCH`, `URL_PATH_MISMATCH` |

---

## 3. Đề xuất thiết kế tối thiểu, tăng dần (Tái dùng cơ chế có sẵn)

Nguyên tắc: **không dựng Control Plane mới**, **không tạo database mới**, chỉ mở rộng đúng các điểm neo đã có trong AntiFan (`WorkspaceCapsule`/`ProjectRegistry`, `BridgeServer` pairing, `AttachmentRegistry`, `CapabilityCatalogue` + `action-effects.ts`, `theme-push-approval.ts` → `write-approval.ts`, `InvocationLedger`).

### 3.1 Hợp đồng định danh (Identity Contract)

#### A. Nguồn sự thật `Project ↔ Shop ↔ Environment` trong AntiFan
Mở rộng `WorkspaceCapsule` (`src/main/project/workspace-capsule.ts`) và ánh xạ vào `ProjectRegistry` (`src/main/project/project-registry.ts`) bằng 1 cấu trúc `shopBinding` lưu durable ngay trong `capsules.json` (hoặc file đi kèm `<configDir>/project-shop-bindings.json` được `ProjectRegistry` nạp khi boot — khóa bằng `projectId` + `workspaceId`):

```ts
export type TargetEnvironment = 'production' | 'staging' | 'dev' | 'local';
export type ShopPlatform = 'haravan' | 'sapo' | 'shopify' | 'non-shop';

export interface ProjectShopBinding {
  projectId: string;                  // Bắt buộc, khác CONTROL_PLANE_DEFAULT_PROJECT_ID
  workspaceId: string;                // Bắt buộc, gắn với rootPath đăng ký trong ProjectRegistry
  shopId: string;                     // Canonical, vd: "haravan:sartor.myharavan.com", "sapo:xyz.mysapo.net", "non-shop:antifan-repo"
  platform: ShopPlatform;
  environment: TargetEnvironment;     // Khai báo tường minh bởi chủ, KHÔNG tự đoán
  storefrontDomains: string[];        // vd: ["sartor.vn", "sartor.myharavan.com"]
  adminOrigins: string[];             // vd: ["https://sartor.myharavan.com/admin"]
  liveThemeId?: string;               // Theme đang LIVE (production) — mọi ghi vào theme này đòi hỏi approval
  draftThemeIds?: string[];           // Danh sách theme draft/dev được phép ghi khi environment !== 'production'
  allowedSheetIds?: string[];         // Allowlist Google Spreadsheet ID được phép ghi trong project này
  allowedExternalDomains?: string[];  // Các domain ngoài shop được phép tương tác write (nếu có)
  writePolicy: 'read-only' | 'dev-write' | 'prod-approval-required';
  updatedAt: number;
  updatedBy: 'owner' | 'migration';
}
```

- **Quy tắc chống suy đoán**:
  - Có thể cung cấp lệnh/UI hỗ trợ chủ *nhập gợi ý* từ `.haravan-cli_local.json` / `.sapo-cli_local.json` (`sync-identity.ts`) và `WorkspaceCapsule.brief`, nhưng chỉ bản ghi có `shopId` + `environment` đã được lưu trong registry mới có hiệu lực cho thao tác ghi.
  - **Cấm tuyệt đối** suy `projectId`/`shopId` từ `path.basename(cwd)` hoặc từ URL của tab đang active khi gọi tool ghi.
  - Nếu workspace có `.haravan-cli_local.json` / `.sapo-cli_local.json` mà `shop`/`themeId` trên disk **lệch** với `ProjectShopBinding` trong registry → fail-closed `SHOP_IDENTITY_MISMATCH`.

#### B. Cách truyền ngữ cảnh từ Orca / OMP vào AntiFan MCP (2 tầng)

1. **Tầng phiên (Session Bootstrap — Orca → OMP → `antifan-omp-mcp.cjs`)**:
   - **Cách truyền ưu tiên (env do Orca bơm vào tiến trình agent/workspace, hoặc workspace `.mcp.json` override)**:
     - `ANTIFAN_PROJECT_ID` (bắt buộc cho mọi phiên có nhu cầu ghi)
     - `ANTIFAN_SHOP_ID` (bắt buộc cho mọi phiên có nhu cầu ghi; dùng `non-shop:<slug>` cho repo kỹ thuật không phải shop)
     - `ANTIFAN_ENVIRONMENT` (tùy chọn để cross-check với registry: nếu khai báo lệch → `ENVIRONMENT_MISMATCH`)
     - `ANTIFAN_WORKSPACE_ID` (tùy chọn nếu project chỉ có 1 workspace; bắt buộc nếu project có >= 2 workspace)
     - `ANTIFAN_SESSION_GRANT` (`read` mặc định! Chỉ nâng lên `write` hoặc `eval` khi Orca task/role hoặc người dùng bật tường minh)
     - **Actor metadata** (chỉ dùng cho audit + approval binding, không làm quyền):
       - `ANTIFAN_ACTOR_ID` (hoặc tự đọc `ORCA_SESSION_ID` nếu có)
       - `ANTIFAN_TASK_ID` (hoặc `ORCA_TASK_ID`)
       - `ANTIFAN_DISPATCH_ID` (hoặc `ORCA_DISPATCH_ID`)
       - `ANTIFAN_ACTOR_ROLE` (vd `orca-worker`, `orca-coordinator`, `omp-interactive`)
   - **Thay đổi trong `scripts/antifan-omp-mcp.cjs` và `BridgeServer`**:
     - Tách hàm `readDeclaredIdentityFromEnv()` khỏi `getBootstrap()` (không phụ thuộc `ANTIFAN_ATTACHMENT_SECRET`).
     - `performPairingExchange` (`scripts/antifan-omp-mcp.cjs:2322-2335`) và `antifan.cli.startSession` (`3192-3212`) luôn gửi `{ declaredProjectId, declaredWorkspaceId, declaredShopId, declaredEnvironment, actor, requestedGrant }`.
     - `BridgeServer` (`/api/pairing/exchange` ở `bridge-server.ts:1299-1425` và `antifan.cli.startSession` ở `3050-3135`):
       - **Khi caller truyền `declaredProjectId`/`declaredShopId`**: xác thực tồn tại trong `ProjectRegistry` + khớp `ProjectShopBinding` (lệch → `PROJECT_MISMATCH` / `SHOP_IDENTITY_MISMATCH`); **chỉ chọn tab thuộc project đó** (không bám tab ambient của project khác).
       - **Khi caller KHÔNG truyền `declaredProjectId`/`declaredShopId`**:
         - Nếu `requestedGrant !== 'read'` → **fail-closed ngay tại pairing** hoặc ép hạ xuống **`grant = 'read'`** kèm cảnh báo `IDENTITY_UNBOUND_READ_ONLY` (khuyến nghị ép hạ xuống `read` trong giai đoạn chuyển tiếp và chặn mọi tool ghi với mã `PROJECT_IDENTITY_REQUIRED`).
         - **Cấm fallback `cwd` (`findWorkspaceByCwd`) và cấm bám `getAutomationTabId()` của project khác** khi không có `declaredProjectId`.

2. **Tầng lời gọi tool (Per-call assertion chống drift)**:
   - Bỏ đoạn strip `projectId` tại `src/main/mcp/mcp-server.ts:268-277`; cho phép mọi tool nhận optional assertion `{ projectId?, shopId?, approvalToken? }` (và **bắt buộc** `projectId` + `shopId` + `expectUrl` cho các external/production write nhạy cảm ở pha enforce).
   - Tại `CapabilityCatalogue.dispatchAuthenticated` (`capability-catalogue.ts:613-764`): nếu params mang `projectId` hoặc `shopId` khác với `authority.projectId` / `authority.shopId` đã mint → từ chối ngay trước khi chạy (`PROJECT_MISMATCH` / `SHOP_IDENTITY_MISMATCH`).
   - Mở rộng `assertTerminalOriginScope` (`attachment-registry.ts:1073-1110`) thành `assertAttachmentProjectScope`: **chạy cho cả external MCP attachment (không có `originTerminalSessionId`)** để kiểm tra `tabAffiliation.projectId === record.projectId` ở mọi lần dispatch.

### 3.2 Quy tắc Fail-Closed cho từng nhóm tool

| Nhóm tool | Điều kiện bắt buộc để ĐƯỢC phép chạy | Điều kiện từ chối (Fail-Closed) & Mã lỗi |
|---|---|---|
| **1. Read-only thuần** (`inspect.*`, `tabs.list/get`, `screenshot` không `saveTo`, `file.read`, `theme.qa_validate`, `theme.debug_bundle`, `core.*` read) | `grant >= read`; nếu có `projectId` thì chỉ thấy/đọc tab thuộc project đó (`affiliatedOnly: true` mặc định cho external MCP) | Không bind tab hợp lệ → `TARGET_REQUIRED` / `TARGET_STALE`; tab thuộc project khác → `POLICY_DENIED`; `file.read` ngoài root → `OUTSIDE_WORKSPACE`. **Tách `screenshot(saveTo)` và `theme.cockpit_scan(autoSeed)` khỏi nhóm read-only** |
| **2. Ghi cục bộ** (`file.write`, `dump_dom`, `screenshot(saveTo)`, `lighthouse`, `theme.transaction.*`, `theme.qa_repair.*`, `cockpit_{mark,add,remove}`, `promote_baseline`, `verification.*`, `diagnostics.{record,resolve}_issue`) | 1) `grant >= write`; 2) `projectId !== CONTROL_PLANE_DEFAULT_PROJECT_ID` và có `ProjectShopBinding` hợp lệ; 3) `workspaceId` đo khớp trong `ProjectRegistry`; 4) Với theme workspace (`theme.transaction.*` và `file.write` nằm trong thư mục có `.haravan-cli_local.json`/`.sapo-cli_local.json`): **kiểm tra `shop-identity` trên MỌI file** (không chỉ `settings_data.json`) | Thiếu `projectId`/`shopId` hoặc là `default-project` → `PROJECT_IDENTITY_REQUIRED`; `confinedOutputFile` không có `authoritativeRoot` → `WORKSPACE_UNBOUND` (bỏ fallback `process.cwd()`); lệch shop/theme trên disk → `SHOP_IDENTITY_MISMATCH`; ghi vào `liveThemeId` khi chưa có approval → `PROD_WRITE_CONFIRMATION_REQUIRED` |
| **3. Ghi ra ngoài** (`theme.transaction.await_sync_and_reload`, `anti.sheet.write_*`, `anti.qa.cart_contract` mutating, `theme.cockpit_scan(autoSeed)`, `device.*` mutating) | 1) Đủ toàn bộ điều kiện Nhóm 2; 2) **Target allowlist match**: `sheetId` ∈ `binding.allowedSheetIds` (cho Google Sheet), `liveTabHost` ∈ `binding.storefrontDomains` (cho cart/CDN sync), `device` phải có binding tường minh; 3) Nếu target thuộc `production` → **bắt buộc có `approvalToken` hợp lệ** | Thiếu `shopId`/`projectId` → `PROJECT_IDENTITY_REQUIRED`; `sheetId` không thuộc allowlist của project → `SHEET_SCOPE_DENIED`; `liveTabHost` không thuộc `storefrontDomains` → `DOMAIN_POLICY_DENIED`; môi trường `production` chưa có approval → `PROD_WRITE_CONFIRMATION_REQUIRED` |
| **4. Điều khiển trình duyệt có thể gây ghi** (`evaluate`, `evaluate_frame`, `inspect.eval`, `click`, `type`, `set_control`, `file_upload`, `drop`, `drag`, `sequence`, `keyboard-press`, `dialog`, `navigate`, `tabs.create/activate`) | 1) `grant >= write` (và `grant === 'eval'` cho nhóm `evaluate*`); 2) `projectId` + `shopId` thật (không phải `default-project`); 3) **Pre-action Domain & Environment Gate** tại `CapabilityCatalogue.dispatchAuthenticated` (thay vì chỉ dựa vào `expectUrl` tùy chọn): đọc `liveTabUrl` (và `params.url` đối với `navigate`/`tabs.create`) → phân loại: `allowed-dev/staging` (cho chạy), `allowed-prod-storefront` (chỉ đọc hoặc cần approval khi mutate), `allowed-prod-admin` / `google-sheet` / `social-prod` (`facebook.com`, `tiktok.com`, `youtube.com`, `dash.cloudflare.com`, `*/admin*`) (**bắt buộc approval**), `foreign-domain` (**chặn luôn**) | Tab đang ở domain ngoài `binding` (`storefrontDomains ∪ adminOrigins ∪ allowedExternalDomains`) → `DOMAIN_POLICY_DENIED`; tab ở trang admin/production/social mà chưa có `approvalToken` → `PROD_WRITE_CONFIRMATION_REQUIRED`; `navigate` sang domain ngoài allowlist (khi `grant >= write` và chế độ strict bật) → `DOMAIN_POLICY_DENIED`; `tabs.activate` xóa ngoại lệ bỏ qua pool cho external MCP |
| **5. Ngoại lệ đặc biệt (`core.*` & `terminal.*`)** | `terminal.*`: **tắt hoàn toàn** trên external MCP (Orca/OMP) vì Terminal Manager đã đóng băng. `core.*` write: bắt buộc gắn `projectId` + `actor` (hoặc phạm vi `global` khai báo tường minh) và ghi audit log | `terminal.*` từ external MCP → `REFUSED_TOOL_SURFACE`; `core.*` write thiếu `actor`/`scope` → `PROJECT_IDENTITY_REQUIRED` (từ P0.5) |

### 3.3 Cơ chế xác nhận trước khi ghi Production (Tái dùng `theme-push-approval.ts`)

Không dựng hệ thống approval mới — tổng quát hóa pattern đã chạy ổn định ở `src/omp-hooks/theme-push-approval.ts:1-321` thành module dùng chung `src/main/security/write-approval.ts`:
- **Vị trí lưu**: `<dataRoot>/runtime/write-approvals/<approvalId>.json` (nằm ngoài mọi workspace root nên agent không thể dùng `file.write` tự tạo).
- **Schema approval token (1-use hoặc scope-bounded có TTL ngắn)**:
  ```json
  {
    "schema": "antifan-write-approval/1",
    "id": "appr_<uuid>",
    "approvedBy": "owner",
    "issuedAt": 1796280000000,
    "expiresAt": 1796280900000,
    "maxUses": 1,
    "scope": {
      "projectId": "proj_...",
      "shopId": "haravan:sartor.myharavan.com",
      "environment": "production",
      "actorId": "orca_session_id:...",
      "capabilities": ["anti.agent.cursor.click", "anti.sheet.write_cell"],
      "targetHost": "sartor.myharavan.com",
      "targetPathPrefix": "/admin",
      "themeId": "100123456",
      "sheetId": "..."
    },
    "reason": "Cập nhật banner khuyến mãi tháng 12"
  }
  ```
- **Luồng thực thi fail-closed**:
  1. Agent gọi tool ghi trên target được phân loại `production` (hoặc `liveThemeId`, hoặc `adminOrigins`, hoặc `allowedSheetIds` đánh dấu prod) mà chưa có approval → AntiFan từ chối ngay **trước khi gửi bất kỳ input nào** (`mayHaveStarted: false`) với mã `PROD_WRITE_CONFIRMATION_REQUIRED`, kèm `pendingApprovalPreview` (tóm tắt: `actorId`, `projectId`, `shopId`, `capability`, `liveUrl`/`path`/`themeId`, lý do cần duyệt).
  2. Chủ xác nhận qua 1 trong 2 cửa an toàn (không để agent tự bấm):
     - **Cửa 1 (khuyến nghị cho Orca/OMP)**: Lệnh CLI cục bộ của chủ (hoặc hộp thoại xác nhận trên cửa sổ AntiFan Desktop hiện banner "Duyệt / Từ chối thao tác ghi Production" kèm chi tiết actor + shop + URL + nút cấp token TTL 10-15 phút).
     - **Cửa 2**: Chủ cấp trước token 1-use/scoped cho 1 task cụ thể (tương tự cơ chế approval của `theme-push-approval.ts`).
  3. Khi agent gọi lại kèm `approvalToken` (hoặc AntiFan tự khớp pending approval theo `actorId + projectId + shopId + capability + targetHost`): `write-approval.ts` kiểm tra đủ mọi trường (chưa hết hạn, khớp `projectId`, `shopId`, `actorId`, `targetHost`/`themeId`/`sheetId`, `capability`) rồi **consume atomic** bằng `fs.renameSync` sang `.used.json` (khi `maxUses === 1`) giống hệt `theme-push-approval.ts:272`, đồng thời ghi `approvalId` vào audit log.

### 3.4 Audit Log bền vững (Action + Actor) — Tái dùng `InvocationLedger`

Giữ nguyên `InvocationLedger` (`src/main/session/invocation-ledger.ts`) cho crash-recovery/replay-protection theo từng attachment, và bổ sung **Durable Audit Sink** ngay bên cạnh trong `control-plane-v2`:
- **Đường dẫn**: `<dataRoot>/control-plane-v2/audit/mcp-audit-YYYY-MM-DD.jsonl` (append-only, xoay theo ngày, **KHÔNG bao giờ bị `pruneDeadPartitions` xóa**).
- **Những sự kiện bắt buộc ghi vào Audit Sink**:
  1. Mọi `pairing/exchange` và `startSession` (thành công hoặc từ chối, kèm `declaredProjectId`, `resolvedProjectId`, `shopId`, `grant`, `actor`).
  2. Mọi invocation có `risk !== 'read'` (gồm `write`, `execute`, `eval`, kể cả `screenshot(saveTo)` và `cockpit_scan(autoSeed)`) — ghi cả trường hợp **thành công** lẫn **bị từ chối** (`PROJECT_IDENTITY_REQUIRED`, `SHOP_IDENTITY_MISMATCH`, `DOMAIN_POLICY_DENIED`, `PROD_WRITE_CONFIRMATION_REQUIRED`, `POLICY_DENIED`).
  3. Mọi lời gọi ghi `core.*` (từ P0.5 ghi chung schema này).
- **Bản ghi chuẩn (JSONL, có SHA-256 chain/checksum giống `InvocationLedger`)**:
  ```json
  {
    "ts": "2026-12-03T07:15:00.123Z",
    "invocationId": "inv_...",
    "attachmentId": "att_...",
    "actor": {
      "clientClass": "mcp",
      "actorId": "orca_session_id:...",
      "taskId": "task_...",
      "dispatchId": "ctx_...",
      "role": "orca-worker",
      "ownerPid": 12345,
      "originTerminalSessionId": null
    },
    "identity": {
      "projectId": "proj_...",
      "workspaceId": "ws_...",
      "shopId": "haravan:sartor.myharavan.com",
      "environment": "staging"
    },
    "action": {
      "capability": "anti.agent.cursor.click",
      "category": "browser-write",
      "risk": "write",
      "grant": "write",
      "tabId": "tab_...",
      "targetUrl": "https://sartor.myharavan.com/products/ao-so-mi",
      "targetDomain": "sartor.myharavan.com",
      "paramDigest": "sha256:...",
      "redactedTarget": { "selector": "button.add-to-cart" }
    },
    "approvalId": null,
    "outcome": "completed",
    "errorCode": null,
    "durationMs": 240
  }
  ```
- **Bảo mật log**: tuyệt đối không ghi raw `text` của `type(secret/fromEnv)`, không ghi `attachmentSecret`, không ghi cookie/token; chỉ ghi `paramDigest` + `redactedTarget` (URL đã bỏ query token nhạy cảm, `path`, `selector`, `sheetId`, `range`, `themeId`).

---

## 4. Lộ trình triển khai tăng dần (5 bước — nhỏ, kiểm chứng được, ít đứt gãy)

> Chiến lược chuyển tiếp an toàn: đặt cờ cấu hình `ANTIFAN_P0_IDENTITY_MODE = 'warn' | 'enforce'` (mặc định `'warn'` trong 2-3 ngày đầu để đo thực tế trên audit log xem workflow nào đang thiếu env, sau đó chuyển mặc định sang `'enforce'`).

### Bước P0.1 — Nguồn sự thật `ProjectShopBinding` & Bịt lỗ hổng Pairing/Grant mặc định
- **Mục tiêu**:
  - Thêm `ProjectShopBinding` vào `ProjectRegistry` / `WorkspaceCapsule` (lưu durable, có IPC/CLI tối thiểu để chủ khai báo & xem).
  - Sửa `scripts/antifan-omp-mcp.cjs`:
    - Đổi mặc định `resolveSessionGrant()` từ `'eval'` → **`'read'`** (`1585-1594`).
    - Đọc `ANTIFAN_PROJECT_ID`, `ANTIFAN_WORKSPACE_ID`, `ANTIFAN_SHOP_ID`, `ANTIFAN_ENVIRONMENT`, `ORCA_SESSION_ID`/`ANTIFAN_ACTOR_*` độc lập với `ANTIFAN_ATTACHMENT_SECRET`, luôn gửi trong `/api/pairing/exchange` và `startSession`.
  - Sửa `BridgeServer` (`bridge-server.ts:1299-1425, 3050-3135`) & `ControlPlaneRuntime` (`control-plane-runtime.ts:822-857`):
    - Tôn trọng & xác thực `declaredProjectId`/`declaredShopId` ở mọi pairing (không chỉ `staleAnchor`).
    - Khi không có `declaredProjectId` và không có `terminalSessionId`: **không đoán từ `cwd`, không bám global `getAutomationTabId()`**, hạ xuống `grant = 'read'` (chế độ `warn`) hoặc từ chối ghi với `PROJECT_IDENTITY_REQUIRED` (chế độ `enforce`).
  - Mở rộng `ExecutionAttachmentRecord` & `MainResolvedAuthority` (`src/shared/control-plane-contracts.ts`) lưu `shopId`, `environment`, `actor`.
  - Mở rộng `assertTerminalOriginScope` (`attachment-registry.ts:1073-1110`) áp dụng kiểm tra `tabAffiliation.projectId === record.projectId` cho cả external MCP attachment.
- **File cần sửa**:
  - `src/shared/control-plane-contracts.ts`
  - `src/main/project/workspace-capsule.ts`
  - `src/main/project/project-registry.ts`
  - `src/main/control-plane/control-plane-runtime.ts`
  - `src/main/run/attachment-registry.ts`
  - `src/main/bridge/bridge-server.ts`
  - `scripts/antifan-omp-mcp.cjs`
- **Rủi ro tương thích**:
  - Agent cũ chạy qua `C:/Users/Admin/.omp/agent/mcp.json` chưa truyền `ANTIFAN_SESSION_GRANT` / `ANTIFAN_PROJECT_ID` sẽ tụt xuống `grant='read'` và không gọi được `write`/`eval`.
  - **Giảm thiểu**: Phối hợp cấu hình Orca (khi spawn worker/session trong workspace thì bơm `ANTIFAN_PROJECT_ID`, `ANTIFAN_SHOP_ID`, `ANTIFAN_ACTOR_ID`, `ANTIFAN_SESSION_GRANT`) + dùng chế độ `warn` trong giai đoạn chuyển tiếp + in hướng dẫn khắc phục rõ trong thông báo lỗi `PROJECT_IDENTITY_REQUIRED`.
- **Test cần có**:
  - Unit test `BridgeServer` `/api/pairing/exchange` & `startSession`: (1) thiếu `projectId` + `requestedGrant='write'` → fail-closed `PROJECT_IDENTITY_REQUIRED` (hoặc hạ `read`); (2) truyền `projectId` nhưng lệch `shopId` → `SHOP_IDENTITY_MISMATCH`; (3) không fallback `cwd` và không bám `getAutomationTabId()` thuộc project khác; (4) `resolveSessionGrant()` mặc định là `'read'`.
  - Unit test `AttachmentRegistry.validateLiveExecution`: external attachment (không có `originTerminalSessionId`) bind sang tab thuộc project khác → `POLICY_DENIED`.

### Bước P0.2 — Audit Log bền vững (Action + Actor) trên nền `InvocationLedger`
- **Mục tiêu**:
  - Thêm `src/main/session/audit-sink.ts` (append-only daily JSONL tại `<dataRoot>/control-plane-v2/audit/mcp-audit-YYYY-MM-DD.jsonl`, không bị `pruneDeadPartitions` xóa).
  - Nối vào `CapabilityTransport` (`capability-transport.ts:1596-1665`) và `BridgeServer` pairing để ghi mọi thao tác non-read, mọi pairing, và mọi lệnh bị từ chối policy kèm `actor`, `identity` (`projectId`, `workspaceId`, `shopId`, `environment`), `targetUrl`/`targetDomain`, `redactedTarget`, `approvalId`, `outcome`, `errorCode`.
  - Sửa `anti.verification.record_claim` và `anti.diagnostics.record_issue` gắn tự động `projectId`/`shopId`/`actor` từ `AuthenticatedCapabilityContext` thay vì tin vào tham số caller gửi.
- **File cần sửa**:
  - `src/main/session/audit-sink.ts` (mới)
  - `src/main/session/invocation-ledger.ts`
  - `src/main/tools/capability-transport.ts`
  - `src/main/bridge/bridge-server.ts`
  - `src/main/tools/browser-capabilities.ts` (`record_claim`, `record_issue`)
- **Rủi ro tương thích**: Thấp (chỉ bổ sung ghi log append-only). Cần đảm bảo append không làm nghẽn dispatch và redact tuyệt đối secret/password/query token.
- **Test cần có**:
  - Test `AuditSink`: ghi thành công + ghi từ chối (`POLICY_DENIED`, `PROJECT_IDENTITY_REQUIRED`), kiểm tra còn nguyên file audit sau khi chạy `InvocationLedger.pruneDeadPartitions()`, kiểm tra redaction không làm lộ `attachmentSecret` hay `fromEnv`.

### Bước P0.3 — Quy tắc Fail-Closed theo nhóm tool + Domain/Environment Gate tập trung
- **Mục tiêu**:
  - Bỏ strip `projectId` tại `src/main/mcp/mcp-server.ts:268-277`; thêm kiểm tra per-call assertion `projectId`/`shopId` tại `CapabilityCatalogue.dispatchAuthenticated` (`capability-catalogue.ts:613-764`).
  - Tạo 1 gate tập trung `evaluateWriteTargetPolicy(...)` chạy ngay trong `CapabilityCatalogue.dispatchAuthenticated` (và mở rộng `action-effects.ts` phủ đủ các tool thiếu: `evaluate_frame`, `inspect.eval`, `drop`, `drag`, `keyboard-press`, `dialog`, `sheet.write_*`, `qa.cart_contract`, `device.*`):
    - Cấm `CONTROL_PLANE_DEFAULT_PROJECT_ID` cho mọi tool thuộc Nhóm B/C/D.
    - Kiểm tra `liveTabUrl` (và `params.url` cho `navigate`/`tabs.create`) khớp `binding.storefrontDomains ∪ binding.adminOrigins ∪ binding.allowedExternalDomains`; phân loại `prod` vs `staging/dev` vs `foreign` (`DOMAIN_POLICY_DENIED`).
    - Kiểm tra `sheetId` ∈ `binding.allowedSheetIds` cho `anti.sheet.write_cell/write_range` (`SHEET_SCOPE_DENIED`).
    - Mở rộng `shop-identity.ts` gate trong `theme.transaction.write_cas` và `file.write` (khi ghi vào theme workspace) áp dụng cho **mọi file**, không chỉ `config/settings_data.json`.
    - Bỏ fallback `process.cwd()` trong `confinedOutputFile` (`browser-capabilities.ts:1793`) → `WORKSPACE_UNBOUND`.
    - Nâng `theme.cockpit_scan` (nhánh `autoSeed: true` hoặc ghi checklist) và `anti.qa.menu_depth` lên đúng `risk: 'write'` (hoặc tách chế độ đọc thuần).
    - Chặn `terminal.*` cho external MCP client không có `originTerminalSessionId` (`REFUSED_TOOL_SURFACE`) và bỏ miễn trừ session pool của `tabs.activate` (`capability-catalogue.ts:936`) cho external MCP.
    - Cập nhật `EFFECT_FLAGS` & `annotationsFromPolicy` (`src/main/tools/capability-annotations.ts`) và chạy `scripts/generate-mcp-capability-map.mjs` để gắn `destructiveHint` chính xác hơn.
- **File cần sửa**:
  - `src/main/security/write-target-policy.ts` (mới — hàm thuần phân loại URL/domain/shop/sheet/environment)
  - `src/main/tools/capability-catalogue.ts`
  - `src/main/tools/action-effects.ts`
  - `src/main/mcp/mcp-server.ts`
  - `src/main/tools/theme-transaction-capabilities.ts`
  - `src/main/tools/file-capabilities.ts`
  - `src/main/tools/sheet-capabilities.ts`
  - `src/main/tools/cockpit-capabilities.ts`
  - `src/main/tools/qa-probe-capabilities.ts`
  - `src/main/tools/device-capabilities.ts`
  - `src/main/tools/browser-capabilities.ts`
  - `src/main/tools/capability-annotations.ts` (+ regen `scripts/mcp-annotations.json`)
- **Rủi ro tương thích**:
  - Trung bình-cao với các tác vụ đa domain (vd agent mở Google Sheet hoặc Facebook để lấy tài liệu/đăng bài trong một project shop).
  - **Giảm thiểu**: Cho phép khai báo `allowedSheetIds` và `allowedExternalDomains` trên `ProjectShopBinding`, hoặc dùng project chuyên dụng (vd `project: gac-social`, `shopId: non-shop:gac-social`, `allowedExternalDomains: ["facebook.com", "business.facebook.com"]`). Chạy `warn` trước 2-3 ngày để thu thập danh sách domain hợp lệ từ audit log rồi mới bật `enforce`.
- **Test cần có**:
  - Unit test bảng chân trị `evaluateWriteTargetPolicy`: đủ các tổ hợp (`default-project`, `dev-storefront`, `prod-storefront`, `prod-admin`, `foreign-domain`, `allowed-sheet`, `foreign-sheet`, `liveThemeId` vs `draftThemeId`).
  - Integration test `CapabilityCatalogue.dispatchAuthenticated`: `evaluate`/`click`/`sheet.write_cell`/`file.write`/`theme.transaction.write_cas` bị chặn khi sai domain/shop/thiếu identity, và thành công khi đúng binding.
  - Test `confinedOutputFile` fail-closed `WORKSPACE_UNBOUND` khi không có authoritative workspace.

### Bước P0.4 — Xác nhận trước khi ghi Production (Tái dùng mô hình `theme-push-approval.ts`)
- **Mục tiêu**:
  - Tổng quát hóa `src/omp-hooks/theme-push-approval.ts` thành `src/main/security/write-approval.ts` (lưu tại `<dataRoot>/runtime/write-approvals/`, kiểm tra quyền thư mục, TTL ngắn, atomic spend bằng `fs.renameSync`).
  - Nối vào `evaluateWriteTargetPolicy` (P0.3): mọi ghi lên `environment === 'production'`, `liveThemeId`, `adminOrigins`, hoặc external target đánh dấu prod mà chưa có approval hợp lệ → trả về `PROD_WRITE_CONFIRMATION_REQUIRED` kèm payload tóm tắt để chủ duyệt.
  - Cung cấp 1 lệnh CLI nội bộ (chỉ chủ/Orca coordinator chạy được, không expose qua MCP) và/hoặc hộp thoại duyệt trên AntiFan UI để cấp approval token, ghi `approvalId` vào `AuditSink`.
- **File cần sửa**:
  - `src/main/security/write-approval.ts` (mới, chiết xuất pattern từ `src/omp-hooks/theme-push-approval.ts`)
  - `src/main/security/write-target-policy.ts`
  - `src/main/tools/capability-catalogue.ts`
  - `src/main/tools/capability-transport.ts` (ghi `approvalId` vào `AuditSink`)
  - (Tùy quyết định của chủ ở Mục 5) IPC + UI prompt xác nhận trong AntiFan hoặc lệnh CLI cấp approval.
- **Rủi ro tương thích**: Agent chạy autonomous (vd `/goal` ban đêm) trên `staging`/`dev`/`local` không bị ảnh hưởng vì gate chỉ đòi approval cho `production` / `adminOrigins` / `liveThemeId`. Nếu ghi vào production thì dừng chờ chủ duyệt đúng mục tiêu P0.
- **Test cần có**:
  - Unit test `write-approval.ts`: token hợp lệ dùng 1 lần rồi hết hiệu lực (atomic spend chống race condition 2 lệnh gọi song song), hết TTL → từ chối, lệch `projectId`/`shopId`/`actorId`/`targetHost`/`capability` → từ chối, file approval nằm trong workspace bị bỏ qua (chỉ đọc từ `<dataRoot>/runtime/write-approvals/`).

### Bước P0.5 — Bịt đường vòng `core.*` write & đồng bộ Orca/OMP config
- **Mục tiêu**:
  - Với 32 tool `core.*` mutating (`CORE_DISPATCH` ở `scripts/antifan-omp-mcp.cjs:899-964`) hiện chạy in-process tại `4161-4196`:
    - Tối thiểu (ít thay đổi nhất): thêm lớp kiểm tra `grant >= write` + `actor` + `projectId` (hoặc `scope: 'global'` cho tri thức dùng chung) ngay trước `invokeCore`, và ghi bản ghi vào chung `AuditSink` (hoặc gửi về endpoint `/api/audit/append` của BridgeServer).
    - Hoặc (chặt nhất): đưa toàn bộ `core.*` write đi qua `BridgeServer` → `CapabilityCatalogue` → `InvocationLedger` (vốn đã đăng ký sẵn ở `src/main/tools/core-capabilities.ts:204-450`).
  - Chuẩn hóa cấu hình Orca/OMP truyền `ANTIFAN_PROJECT_ID`, `ANTIFAN_SHOP_ID`, `ANTIFAN_ENVIRONMENT`, `ANTIFAN_ACTOR_ID`, `ANTIFAN_TASK_ID`, `ANTIFAN_SESSION_GRANT` khi mở phiên agent cho từng project/workspace.
- **File cần sửa**:
  - `scripts/antifan-omp-mcp.cjs`
  - `src/main/tools/core-capabilities.ts` (nếu route qua BridgeServer)
  - Tài liệu cấu hình tích hợp Orca ↔ AntiFan MCP
- **Rủi ro tương thích**: Nếu route `core.*` write qua BridgeServer thì khi AntiFan Desktop đang tắt, agent sẽ không ghi được Super Core (hiện tại in-process vẫn ghi được khi Desktop tắt). Cần chủ chốt lựa chọn ở Mục 5.
- **Test cần có**:
  - Test `core.record_fix_pattern` / `core.rollback` / `core.revoke` bắt buộc ghi audit log có `actor` + `projectId`/`scope`, và bị từ chối khi `grant='read'`.

---

## 5. Danh sách câu hỏi cần chủ quyết định trước khi code

1. **Danh sách shop Production vs Staging/Dev và phân loại project phi-shop**:
   - Chủ vui lòng chốt danh sách ban đầu các shop đang vận hành (`shopId`, `platform`, `environment: production | staging | dev`, `storefrontDomains`, `adminOrigins`, `liveThemeId` nếu biết) và quy ước cho project không phải shop (vd `AntiFan`, `GAC Studio` → `shopId = "non-shop:<slug>"`, `environment = "local"`).
   - *Đề xuất (Recommended)*: Seed file `project-shop-bindings.json` từ các capsule hiện có, mặc định mọi shop chưa phân loại được coi là `production` (fail-safe: thà hỏi duyệt còn hơn ghi nhầm prod).

2. **Cơ chế xác nhận ghi Production & ai được phép duyệt**:
   - Khi agent gặp `PROD_WRITE_CONFIRMATION_REQUIRED`, chủ muốn duyệt theo cơ chế nào?
     - **Lựa chọn A (Recommended)**: Cả hai — (1) Lệnh CLI/Orca do chủ chạy để cấp approval token có TTL (vd 15 phút, 1-use hoặc giới hạn 1 shop+host) cho tác vụ đã biết trước, VÀ (2) Hộp thoại/banner xác nhận ngay trên cửa sổ AntiFan Desktop khi agent đang tương tác trực tiếp.
     - **Lựa chọn B**: Chỉ lệnh CLI/Orca (nhanh, không cần sửa UI Electron).
     - **Lựa chọn C**: Chỉ UI popup trên AntiFan Desktop.
   - Quyền ghi production: chỉ **chủ duyệt từng lần**, hay cho phép Orca coordinator cấp approval cho worker? (*Đề xuất: Chỉ chủ duyệt cho `production`; Orca coordinator chỉ cấp quyền ghi cho `staging`/`dev`/`local`.*)

3. **Mức `grant` mặc định cho phiên MCP mở từ Orca/OMP**:
   - *Đề xuất (Recommended)*: Mặc định **`read`** tại `scripts/antifan-omp-mcp.cjs`; Orca/OMP chủ động truyền `ANTIFAN_SESSION_GRANT=write` cho worker thực thi code/QA trên môi trường `dev`/`staging`/`local`, và chỉ truyền `eval` khi task thực sự cần `anti.browser.evaluate` (hoặc cấp `eval` giới hạn domain không phải admin/prod).
   - Chủ có chấp nhận đổi mặc định từ `'eval'` → `'read'` ngay từ P0.1 (kèm giai đoạn `warn` trước khi bật `enforce`), hay muốn mặc định `'write'` cho môi trường `dev`/`local`?

4. **Chính sách cho các đích ghi ngoài storefront shop (Google Sheet, Facebook/TikTok/YouTube, Cloudflare, thiết bị iOS `device.*`)**:
   - *Đề xuất (Recommended)*:
     - `anti.sheet.write_cell/write_range`: bắt buộc `spreadsheetId` nằm trong `allowedSheetIds` của project; sheet được gắn nhãn prod/khách hàng thì đòi approval.
     - Mạng xã hội (`facebook.com`, `tiktok.com`, `youtube.com`) và trang hạ tầng (`dash.cloudflare.com`, `*/admin*`): mặc định phân loại `production` → **bắt buộc approval** trừ khi project có `writePolicy` được chủ cho phép riêng.
     - `device.*` (điện thoại iOS thật): mặc định đòi `projectId` + approval cho mọi thao tác mutating (`navigate`, `tap`, `swipe`, `type`).

5. **Định tuyến nhóm `core.*` write (Super Core SQLite)**:
   - *Lựa chọn A (Recommended — tối thiểu, không làm mất khả năng dùng Super Core khi AntiFan Desktop tắt)*: Giữ in-process SQLite trong `antifan-omp-mcp.cjs`, nhưng buộc tuân theo `grant >= write`, gắn `actor` + `projectId`/`scope`, và append chung vào `control-plane-v2/audit/mcp-audit-YYYY-MM-DD.jsonl`.
   - *Lựa chọn B (chặt tuyệt đối)*: Đưa mọi `core.*` write đi qua `BridgeServer` → `InvocationLedger` (nhưng sẽ không ghi được Super Core khi Desktop không chạy).

6. **Chính sách lưu giữ Audit Log & xóa `terminal.*` khỏi MCP ngoài**:
   - Thời gian lưu giữ file `mcp-audit-YYYY-MM-DD.jsonl`? (*Đề xuất: giữ tối thiểu 30 ngày, không tự xóa khi restart AntiFan.*)
   - Xác nhận **tắt hẳn** 6 tool `terminal.*` cho mọi external MCP client (Orca/OMP) vì Terminal Manager đã đóng băng? (*Đề xuất: Tắt hẳn qua `REFUSED_TOOL_SURFACE`, chỉ giữ cho legacy terminal nội bộ nếu còn bật.*)

---

Status: DONE
