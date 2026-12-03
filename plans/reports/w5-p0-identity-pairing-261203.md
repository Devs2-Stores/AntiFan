# Báo cáo W5: P0.1 + P0.5 — Định danh project/shop tường minh khi pairing, grant mặc định và chặn `core.*` write

- **Phiên worker**: `orca_session_id:ac0f069a-1b35-4651-b86c-129c0e7fe10b`
- **Task / Dispatch**: `task_f25027e51af0` / `ctx_edf3a3289b1d`
- **Ngày hoàn tất**: `2026-12-03`
- **Cờ chế độ mặc định**: `ANTIFAN_P0_IDENTITY_MODE` (`'warn' | 'enforce'`, mặc định `'warn'`, mọi giá trị khác rơi an toàn về `'warn'`).

---

## 1. Tóm tắt triển khai P0.1 + P0.5 & tích hợp audit sink (W6)

1. **Cờ chế độ P0 (`ANTIFAN_P0_IDENTITY_MODE`)**:
   - Đọc thống nhất qua `resolveP0IdentityMode()` ở cả main (`src/shared/control-plane-contracts.ts`) và stdio proxy (`scripts/antifan-omp-mcp.cjs`). Giá trị `'enforce'` (không phân biệt hoa thường sau `trim()`) bật chế độ siết; không đặt hoặc giá trị lạ đều rơi về `'warn'`.
2. **Hợp đồng & kho lưu bền vững `ProjectShopBinding` (P0.1)**:
   - Mở rộng hợp đồng P0 trong `src/shared/control-plane-contracts.ts`: `ProjectShopBinding`, `ShopPlatform` (`haravan | sapo | shopify | non-shop`), `ShopWritePolicy`, `PROJECT_IDENTITY_REQUIRED`, `ENVIRONMENT_MISMATCH`, các hàm chuẩn hoá (`parseShopId`, `effectiveShopEnvironment` — bỏ trống `environment` = `'production'`, `sanitizeProjectShopBinding`, `buildProjectIdentityRequiredMessage`), và metadata `shopId` / `environment` / `actor` trên `MainResolvedAuthority` và `AuthenticatedCapabilityContext`.
   - Thêm `ProjectShopBindingStore` (`<configDir>/project-shop-bindings.json`) với atomic write + retry cho Windows (`EPERM`/`EBUSY`) và tự reload theo `mtimeMs`/`size` khi file đổi từ ngoài (CLI) trong `src/main/project/project-registry.ts`, đồng bộ hai chiều với `WorkspaceCapsule.shopBindings` trong `src/main/project/workspace-capsule.ts`.
   - Bổ sung CLI quản trị cho chủ tại `scripts/antifan-project-binding.mjs` (không làm UI).
3. **Stdio MCP Proxy (`scripts/antifan-omp-mcp.cjs`)**:
   - `resolveSessionGrant()` / `resolveSessionGrantInfo()`: chế độ `'enforce'` mặc định `'read'`; chế độ `'warn'` giữ `'eval'` như cũ nhưng gắn cờ `defaultImplicitGrantWarn: true` khi là phiên ngoài (không có `ANTIFAN_TERMINAL_*` / `homeTerminalId`) và không khai `ANTIFAN_SESSION_GRANT` hay `--grant=`.
   - `readDeclaredIdentityFromEnv()`: đọc `ANTIFAN_PROJECT_ID`, `ANTIFAN_WORKSPACE_ID`, `ANTIFAN_SHOP_ID`, `ANTIFAN_ENVIRONMENT` (chỉ đối chiếu) và `actor` (`ANTIFAN_ACTOR_ID || ORCA_SESSION_ID || ORCA_AGENT_SESSION_ID`, `ANTIFAN_TASK_ID || ORCA_TASK_ID`, `ANTIFAN_DISPATCH_ID || ORCA_DISPATCH_ID`, `ANTIFAN_ACTOR_ROLE`) độc lập với `ANTIFAN_ATTACHMENT_SECRET`; gửi đầy đủ trong `/api/pairing/exchange` và `antifan.cli.startSession`, đồng thời lưu `shopId` / `environment` / `grant` vào `dynamicBootstrap`.
   - **P0.5 (`invokeCoreWriteWithP0Gate`)**: mọi tool `core.*` có `CORE_DISPATCH[method][2] === true` (32/63 tool mutating) kiểm tra grant ≥ `'write'` trước khi ghi `core.db` và luôn append 1 dòng JSONL `McpAuditEvent` (`kind: 'core-write'`, có `paramDigest` SHA-256 và `redactedTarget`, không lộ raw payload) vào `<dataRoot>/control-plane-v2/audit/mcp-audit-YYYY-MM-DD.jsonl`. Chế độ `'warn'` cho chạy kèm `outcome: 'would-deny'` + `wouldDeny: true`; chế độ `'enforce'` chặn `POLICY_DENIED` khi grant `< 'write'`. Toàn bộ xử lý theo hướng lazy để không thực hiện I/O lúc `require()` và vẫn chạy in-process khi AntiFan tắt.
   - Sửa lỗi phát hiện trong lúc chạy `test/unit/mcp-core-parity.test.mjs`: thêm `peekBootstrapNonBlocking()` để `invokeCoreWriteWithP0Gate` và `performPairingExchange` không gọi `getBootstrap()` → `rawBootstrapFromChannel()` → `fs.readSync(0, ...)` gây treo khi stdin không phải TTY.
4. **Main Bridge, ControlPlaneRuntime & AttachmentRegistry**:
   - `BridgeServer` (`/api/pairing/exchange` và `antifan.cli.startSession`): xác thực `declaredProjectId` (không tồn tại / đóng / default placeholder → `PROJECT_IDENTITY_REQUIRED` kèm hướng dẫn đặt env & chạy CLI binding) và `declaredShopId` / `declaredEnvironment` qua binding (`SHOP_IDENTITY_MISMATCH` / `ENVIRONMENT_MISMATCH`, luôn gắn `environment` từ binding, không tin env); chặn fallback `cwd` và chặn `getAutomationTabId()` / `binding.browserTarget.tabId` khác project; ở `'enforce'` thiếu danh tính thì từ chối `PROJECT_IDENTITY_REQUIRED` nếu đòi grant > `'read'` hoặc hạ về `'read'` (`grantSource: 'identity-unbound-read-only'`) nếu bỏ trống grant; ở `'warn'` giữ hành vi cũ kèm `wouldDeny: true`.
   - `AttachmentRegistry`: lưu & lan truyền `shopId`, `environment`, `actor` qua `issueAttachment`, `rotateAuthorityRevision`, `validateAttachment`, và mở rộng `assertTerminalOriginScope()` kiểm tra `tabAffiliation.projectId !== record.projectId` cho cả attachment ngoài (`!originTerminalSessionId`) — `'warn'` ghi audit `would-deny`, `'enforce'` từ chối `POLICY_DENIED` + ghi audit `denied`.
   - **Tích hợp W6 (`src/main/session/audit-sink.ts`)**: đã tồn tại sẵn đúng chữ ký `appendMcpAuditEvent(dataRoot, event)` và `mcpAuditDir(dataRoot)`; đã nối trực tiếp ở `AttachmentRegistry` (`kind: 'invocation'`) và `BridgeServer` (`emitPairingAudit`, `kind: 'pairing'`).

---

## 2. Danh sách file đã sửa và tạo mới (`file:dòng`)

### File đã sửa (7 file trong phạm vi cho phép)

| File | Dòng chính | Nội dung thay đổi |
| --- | --- | --- |
| [control-plane-contracts.ts](file:///E:/Work/apps/AntiFan/src/shared/control-plane-contracts.ts) | `L846-848`, `L1005-1020`, `L1113-1122`, `L1202-1363` | Chỉ THÊM: mã lỗi `PROJECT_IDENTITY_REQUIRED`, `ENVIRONMENT_MISMATCH`; trường `shopId`, `environment`, `actor` trên `MainResolvedAuthority` và `AuthenticatedCapabilityContext`; `ShopPlatform`, `ShopWritePolicy`, `ProjectShopBinding`, `resolveP0IdentityMode`, `parseShopId`, `effectiveShopEnvironment`, `sanitizeProjectShopBinding`, `buildProjectIdentityRequiredMessage`, `normalizeAuditDataRoot`. |
| [project-registry.ts](file:///E:/Work/apps/AntiFan/src/main/project/project-registry.ts) | `L1-190`, `L275-380` | Thêm `PROJECT_SHOP_BINDINGS_FILE` (`project-shop-bindings.json`), `ProjectShopBindingStorePort`, `ProjectShopBindingStore` (atomic write + Windows retry + `syncFromDiskIfNewer`), và các hàm `attachShopBindingStore`, `hasShopBindingStore`, `getShopBindings`, `findShopBinding`, `setShopBinding`, `removeShopBinding`, `listAllShopBindings` trên `ProjectRegistry`. |
| [workspace-capsule.ts](file:///E:/Work/apps/AntiFan/src/main/project/workspace-capsule.ts) | `L1-42`, `L64-85`, `L347-375`, `L608-645`, `L700-750` | Thêm `shopBindings?: ProjectShopBinding[]` trên `WorkspaceCapsule`, loader `loadTolerantShopBindings`, `getShopBindings` / `setShopBindings`, và tự gắn `ProjectShopBindingStore` cạnh `workspace-capsules.json` trong constructor của `WorkspaceCapsuleManager` nếu registry chưa có store. |
| [control-plane-runtime.ts](file:///E:/Work/apps/AntiFan/src/main/control-plane/control-plane-runtime.ts) | `L382-384`, `L501-584`, `L852-960`, `L1032-1110` | Thêm `getDataRoot()`; hỗ trợ `allowCwdFallback` và giải `projectId` đơn độc trong `resolveWorkspaceForSession`; bổ sung `declaredProjectId` / `declaredWorkspaceId` / `allowCwdFallback` cho `resolveBrowserSessionWorkspace`; nhận & truyền `shopId`, `environment`, `actor` trong `createCliSession` qua `setAttachmentIdentityMetadata`. |
| [attachment-registry.ts](file:///E:/Work/apps/AntiFan/src/main/run/attachment-registry.ts) | `L25-30`, `L925-975`, `L1070-1215`, `L1315`, `L1574` | Nối `appendMcpAuditEvent` từ `../session/audit-sink`; lưu/lan truyền `shopId`, `environment`, `actor` qua issue/rotate/validate; thêm `setAttachmentIdentityMetadata`; mở rộng `assertTerminalOriginScope` kiểm `tabAffiliation.projectId !== record.projectId` cho attachment ngoài (`!originTerminalSessionId`). |
| [bridge-server.ts](file:///E:/Work/apps/AntiFan/src/main/bridge/bridge-server.ts) | `L476-665`, `L1358-1900`, `L3255-3395`, `L3729-3890` | Gắn `ensureProjectShopBindingStore`, `sanitizeIncomingActor`, `emitPairingAudit`, `validateDeclaredShopAndEnv`; cập nhật `/api/pairing/exchange` và `antifan.cli.startSession` xác thực `declaredProjectId` / `declaredShopId` / `declaredEnvironment`, chặn fallback `cwd` & tab ngoại lai ở `'enforce'`, hạ `'read'` hoặc từ chối `PROJECT_IDENTITY_REQUIRED`, và ghi audit `kind: 'pairing'` cho mọi kết quả. |
| [antifan-omp-mcp.cjs](file:///E:/Work/apps/AntiFan/scripts/antifan-omp-mcp.cjs) | `L561-605`, `L1630-1870`, `L2402-2465`, `L3290-3385`, `L4304-4335`, `L5752-6015` | Thêm `peekBootstrapNonBlocking`, `resolveP0IdentityMode`, `resolveSessionGrantInfo`, `readDeclaredIdentityFromEnv`; gắn `PROJECT_IDENTITY_REQUIRED` / `SHOP_IDENTITY_MISMATCH` / `ENVIRONMENT_MISMATCH` vào `TERMINAL_PAIRING_ERRORS`; gửi declared identity & actor trên wire pairing/`startSession`; bổ sung P0.5 `invokeCoreWriteWithP0Gate` + `appendCoreWriteAuditEvent` cho 32 tool `core.*` mutating. |

### File mới được tạo (4 file)

1. [antifan-project-binding.mjs](file:///E:/Work/apps/AntiFan/scripts/antifan-project-binding.mjs) — CLI zero-dependency cho chủ quản lý `<configDir>/project-shop-bindings.json`.
2. [p0-identity-pairing.test.ts](file:///E:/Work/apps/AntiFan/test/main/p0-identity-pairing.test.ts) — Suite test main cho P0.1 (`resolveP0IdentityMode`, `ProjectShopBinding` CLI/Capsule/Store reload, pairing thiếu identity ở `warn` vs `enforce`, chặn fallback `cwd`/tab ngoại lai, `PROJECT_IDENTITY_REQUIRED` / `SHOP_IDENTITY_MISMATCH` / `ENVIRONMENT_MISMATCH`, và `assertTerminalOriginScope` cho attachment ngoài).
3. [omp-mcp-p0-identity-core-write.test.mjs](file:///E:/Work/apps/AntiFan/test/unit/omp-mcp-p0-identity-core-write.test.mjs) — Suite test unit cho `antifan-omp-mcp.cjs` (P0 grant default `'read'` vs `'eval'`, gửi `declared*` + Orca actor trên wire không cần `ANTIFAN_ATTACHMENT_SECRET`, và P0.5 `core.*` write in-process khi AntiFan offline kèm audit JSONL).
4. [w5-p0-identity-pairing-261203.md](file:///E:/Work/apps/AntiFan/plans/reports/w5-p0-identity-pairing-261203.md) — Báo cáo này.

*(Xác nhận không sửa bất kỳ file bị cấm nào: `src/main/session/*`, `src/main/tools/capability-transport.ts`, `src/main/tools/capability-catalogue.ts`, `src/main/mcp/mcp-server.ts`, `src/main/tools/terminal-capabilities.ts`, `src/main/index.ts`, `src/main/run/run-service.ts`, hoặc các file dirty khác trong repo.)*

---

## 3. Hướng dẫn chủ khai báo `ProjectShopBinding` (CLI `antifan-project-binding.mjs`)

File dữ liệu bền vững nằm tại `<configDir>/project-shop-bindings.json` (mặc định `<ANTIFAN_CONFIG_DIR>` hoặc `<ANTIFAN_DATA_ROOT>/config`, fallback `E:/Work/.antifan-data/config`). Cả `ProjectShopBindingStore` trong main lẫn CLI đều ghi nguyên tử và tự sync theo thay đổi trên đĩa (không cần restart AntiFan sau khi chỉnh binding).

- **Xem danh sách tất cả binding**:
  ```powershell
  node scripts/antifan-project-binding.mjs list
  node scripts/antifan-project-binding.mjs show --project project-<uuid> --json
  ```
- **Khai báo / cập nhật shop cho project**:
  ```powershell
  node scripts/antifan-project-binding.mjs set `
    --project project-<uuid> `
    --shop sapo:<domain>.mysapo.net `
    --env staging `
    --domains example.vn,www.example.vn `
    --admin-origins https://<domain>.mysapo.net `
    --live-theme <themeId> `
    --draft-themes <t1>,<t2> `
    --sheets <sheetId1>,<sheetId2> `
    --write-policy dev-write
  ```
  - Hỗ trợ 4 định dạng `shopId`: `haravan:<domain>`, `sapo:<domain>`, `shopify:<domain>`, `non-shop:<slug>`.
  - **Quy ước an toàn**: nếu bỏ trống `--env`, giá trị hiệu lực (`effectiveShopEnvironment`) là `'production'` (CLI có cảnh báo `ANTIFAN_ENV_UNSET`).
- **Xóa một shop khỏi project**:
  ```powershell
  node scripts/antifan-project-binding.mjs remove --project project-<uuid> --shop sapo:<domain>.mysapo.net
  ```

---

## 4. Kiểm chứng biến môi trường thật của worker Orca

Kết quả kiểm tra trực tiếp trên tiến trình worker Orca hiện hành (`Get-ChildItem Env:`) đối chiếu với yêu cầu định danh P0:

| Nhóm biến | Tên biến | Trạng thái ở Orca worker hiện tại | Ghi chú triển khai ở W5 |
| --- | --- | --- | --- |
| **Orca đang bơm sẵn** | `ORCA_AGENT_SESSION_ID` | Có (`uuid`) | Đọc làm fallback cho `actor.actorId` (khi thiếu `ORCA_SESSION_ID` / `ANTIFAN_ACTOR_ID`). |
| **Orca đang bơm sẵn** | `ORCA_AGENT_SESSION_SPAWN_TOKEN`, `ORCA_STRUCTURED_SESSION`, `ORCA_TERMINAL_HANDLE`, `ORCA_APP_VERSION`, `ORCA_CLI_COMMAND`, `ORCA_CHAT_SCRATCH_DIR`, `ORCA_USER_DATA_PATH`, `ORCA_WSL_HOSTS_GATE_STATE` | Có | Dùng cho vòng đời Orca (không phải danh tính project/shop AntiFan). |
| **Orca đang khai nhưng rỗng trong worker này** | `ORCA_ENVIRONMENT`, `ORCA_PAIRING_CODE`, `ORCA_REMOTE_PAIRING` | Khai rỗng | Không dùng được để định danh project/shop trừ khi Orca gán giá trị. |
| **Orca CHƯA bơm — CẦN BƠM KHI DISPATCH WORKER CHO SHOP** | `ANTIFAN_PROJECT_ID`, `ANTIFAN_SHOP_ID` | Chưa có | **Bắt buộc** ở chế độ `enforce` khi worker cần quyền `write`/`execute`/`eval` hoặc tránh nhầm shop giữa nhiều cửa sổ. |
| **Orca CHƯA bơm — NÊN BƠM** | `ANTIFAN_SESSION_GRANT`, `ANTIFAN_WORKSPACE_ID` | Chưa có | Nếu không đặt `ANTIFAN_SESSION_GRANT`, chế độ `enforce` mặc định chỉ cấp `'read'` (bao gồm cả chặn `core.*` write). |
| **Orca CHƯA bơm — ĐỐI CHIẾU & AUDIT** | `ANTIFAN_TASK_ID` / `ORCA_TASK_ID`, `ANTIFAN_DISPATCH_ID` / `ORCA_DISPATCH_ID`, `ANTIFAN_ACTOR_ROLE`, `ANTIFAN_ENVIRONMENT` | Chưa có | Proxy đã sẵn sàng đọc cả prefix `ANTIFAN_*` và `ORCA_*` để điền `actor.taskId` / `actor.dispatchId` / `actor.role` trong audit JSONL; `ANTIFAN_ENVIRONMENT` chỉ để đối chiếu với binding. |

---

## 5. Đề xuất nối 1 dòng cho coordinator tại `src/main/index.ts` (file bị cấm sửa)

Mặc dù `WorkspaceCapsuleManager` ([workspace-capsule.ts](file:///E:/Work/apps/AntiFan/src/main/project/workspace-capsule.ts#L368-L373)) và `BridgeServer` ([bridge-server.ts](file:///E:/Work/apps/AntiFan/src/main/bridge/bridge-server.ts#L501-L508)) đã tự gắn `ProjectShopBindingStore` làm lớp dự phòng nếu registry chưa có store, coordinator nên gắn tường minh sớm ngay sau dòng `5793` (`projectRegistry.attachAppearanceStore(...)`) trong `src/main/index.ts` để nhất quán với `ProjectPreferences`:

```ts
projectRegistry.attachShopBindingStore(
  new ProjectShopBindingStore(path.join(StorageLocations.getConfigDir(), PROJECT_SHOP_BINDINGS_FILE)),
);
```

Cần import thêm `ProjectShopBindingStore, PROJECT_SHOP_BINDINGS_FILE` từ `./project/project-registry` tại phần đầu `src/main/index.ts`.

---

## 6. Kết quả kiểm tra thực tế

Toàn bộ lệnh dưới đây đã được chạy lại **sau lần chỉnh sửa code cuối cùng** (trừ nhóm test main không bị ảnh hưởng sau bước sửa `peekBootstrapNonBlocking` trong `antifan-omp-mcp.cjs` được ghi rõ bên dưới — nhóm đó chạy ở lượt trước ngay sau khi xong toàn bộ file main):

| Hạng mục / Lệnh | Thời điểm chạy | Kết quả | Exit code |
| --- | --- | --- | --- |
| `npm run typecheck` (`node scripts/tsc-gate.mjs -p ./ --noEmit ...`) | Sau edit cuối (`antifan-omp-mcp.cjs`) | PASS (0 lỗi TS) | `0` |
| `node scripts/check-mcp-budget-dominance.mjs` | Sau edit cuối | PASS (189 tools parity OK, 32/63 `core.*` mutating, ceiling 240000 ms > 210000 ms) | `0` |
| `npm run test:file -- test/unit/mcp-core-parity.test.mjs` | Sau edit cuối | PASS **10 / 10** (`0 fail`) | `0` |
| `npm run test:file -- test/unit/omp-mcp-p0-identity-core-write.test.mjs` | Sau edit cuối | PASS **3 / 3** (`0 fail`) | `0` |
| `npm run test:file -- test/unit/mcp-core-isolation.test.mjs` | Sau edit cuối | PASS **1 / 1** (`0 fail`) | `0` |
| `npm run test:file -- .compiled/test/main/omp-mcp-adapter.test.js` | Sau edit cuối | PASS **31 / 31** (`0 fail`) | `0` |
| `npm run test:file -- .compiled/test/main/pairing-grant-authority.test.js` | Sau edit cuối | PASS **31 / 31** (`0 fail`) | `0` |
| `npm run test:file -- test/unit/omp-mcp-autoheal-binding.test.mjs` | Sau edit cuối | PASS **31 / 31** (`0 fail`) | `0` |
| `npm run test:file -- .compiled/test/main/p0-identity-pairing.test.js` | Sau edit cuối | PASS **5 / 5** (`0 fail`) | `0` |
| `npm run test:file -- .compiled/test/main/bridge-pairing-queue-concurrency.test.js` | Sau edit cuối | PASS **3 / 3** (`0 fail`) | `0` |
| `npm run test:file -- .compiled/test/main/bridge-attachment-dispatch.test.js` | Sau edit cuối | PASS **8 / 8** (`0 fail`) | `0` |
| `.compiled/test/main/control-plane-runtime.test.js` | Sau khi xong toàn bộ file TS main | PASS **11 / 11** (`0 fail`) | `0` |
| `.compiled/test/main/attachment-runtime-scoping.test.js` | Sau khi xong toàn bộ file TS main | PASS **9 / 9** (`0 fail`) | `0` |
| `.compiled/test/main/attachment-registry-compaction.test.js` | Sau khi xong toàn bộ file TS main | PASS **4 / 4** (`0 fail`) | `0` |
| `.compiled/test/main/workspace-capsule.test.js` | Sau khi xong toàn bộ file TS main | PASS **38 / 38** (`0 fail`) | `0` |
| `.compiled/test/main/project-registry-appearance.test.js` | Sau khi xong toàn bộ file TS main | PASS **9 / 9** (`0 fail`) | `0` |
| `.compiled/test/main/control-plane-contracts.test.js` | Sau khi xong toàn bộ file TS main | PASS **4 / 4** (`0 fail`) | `0` |
| `.compiled/test/main/control-plane-terminal-scope.test.js` | Sau khi xong toàn bộ file TS main | PASS **13 / 13** (`0 fail`) | `0` |
| `test/unit/omp-mcp-terminal-tools-visibility.test.mjs` | Sau khi xong toàn bộ file TS main | PASS **6 / 6** (`0 fail`) | `0` |

---

## 7. Rủi ro tương thích & lộ trình chuyển `warn` → `enforce`

1. **Rủi ro lớn nhất nếu bật `enforce` ngay**:
   - Orca hiện chưa bơm `ANTIFAN_PROJECT_ID`, `ANTIFAN_SHOP_ID`, `ANTIFAN_SESSION_GRANT` cho worker ngoài, nên nếu bật `ANTIFAN_P0_IDENTITY_MODE=enforce` ngay lập tức:
     - Worker ngoài gọi `antifan-omp-mcp.cjs` sẽ bị cấp mặc định grant `'read'` (không gọi được `core.*` write hay các browser/sheet mutation) hoặc bị từ chối `PROJECT_IDENTITY_REQUIRED` nếu khai `ANTIFAN_SESSION_GRANT=write` mà thiếu `ANTIFAN_PROJECT_ID`.
     - Project chưa có bản ghi trong `project-shop-bindings.json` nhưng worker truyền `ANTIFAN_SHOP_ID` sẽ bị `SHOP_IDENTITY_MISMATCH`.
2. **Rủi ro thứ hai (chống nhầm shop qua `non-shop` / omission)**:
   - Hiện tại nếu project đã có 1 shop binding duy nhất và caller bỏ trống `ANTIFAN_SHOP_ID`, main tự điền `shopId` & `environment` từ binding duy nhất đó; nhưng nếu 1 project gắn 2+ shop (`staging` + `production`), worker bắt buộc phải khai `ANTIFAN_SHOP_ID` để phân biệt chính xác môi trường khi cần kiểm policy ở các pha sau (P0.2/P0.3).
3. **Lộ trình rollout an toàn**:
   - **Pha hiện tại (`warn`, mặc định)**: thu thập audit log `mcp-audit-YYYY-MM-DD.jsonl` (`kind: 'pairing'`, `'invocation'`, `'core-write'`) và lọc tất cả dòng `outcome: 'would-deny'` để xác định từng client/worker còn thiếu env hoặc trỏ sai tab/project.
   - **Trước khi bật `enforce`**: (a) chủ chạy `node scripts/antifan-project-binding.mjs set ...` khai báo shop & `--env` cho mọi project shop thật; (b) cập nhật launcher Orca / `.mcp.json` bơm `ANTIFAN_PROJECT_ID`, `ANTIFAN_SHOP_ID`, `ANTIFAN_SESSION_GRANT` theo từng nhiệm vụ (giữ mặc định `'read'` cho tác vụ chỉ đọc); (c) nối 1 dòng ở `src/main/index.ts` và chờ W6/P0.2 hoàn chỉnh cổng URL/sheet/write.
   - **Chuyển `enforce`**: đặt `ANTIFAN_P0_IDENTITY_MODE=enforce` ở môi trường test trước, xác minh không còn `PROJECT_IDENTITY_REQUIRED` / `POLICY_DENIED` ngoài ý muốn trên workflow hợp lệ, rồi mới đặt mặc định production.

Status: DONE
