# Báo cáo W7 — P0.4 (phần lõi): Approval Token cho thao tác ghi Production & CLI cấp token

- **Ngày**: 2026-12-03
- **Task**: W7 (`task_5b8b91cd48ff`, dispatch `ctx_89df6b042fbe`)
- **Phạm vi**: Chỉ tạo file mới (không sửa bất kỳ file có sẵn nào, chưa nối vào dispatch và chưa làm banner UI — để vòng sau).

---

## 1. Vị trí file & lý do chọn cấu trúc

1. **`src/main/security/write-approval.ts`** (thay vì `src/main/policy/`):
   - Repo đã có sẵn thư mục `src/main/security/` (`security-policy.ts`, `windows-acl.ts`).
   - Tài liệu thiết kế `plans/reports/w3-p0-identity-design-261203.md` (mục 3.3 và Bước P0.4) cũng định danh `src/main/security/write-approval.ts`.
   - `scripts/package-windows.mjs:60,116` đã đưa sẵn `.compiled/src/main/security` vào `unpackDir` khi đóng gói Windows.
2. **`scripts/lib/write-approval-core.cjs`** (lõi thuần JS dùng chung):
   - `package.json:15` đặt `"type": "commonjs"`, còn `tsconfig.json:3-4` dùng `"module": "nodenext"`. Theo đúng pattern repo đang dùng ở `src/main/spawn/machine-pressure-probe.ts:144` + `scripts/lib/machine-pressure-probe.cjs` và `src/main/spawn/spawn-queue.ts:170` + `scripts/lib/spawn-queue.cjs`, lõi thuần Node (`node:crypto`, `node:fs`, `node:os`, `node:path`) nằm tại `scripts/lib/write-approval-core.cjs`.
   - `src/main/security/write-approval.ts` nạp lõi qua `require(resolveScriptsLib('write-approval-core.cjs'))` làm typed TypeScript facade; đồng thời `scripts/antifan-approve-write.mjs` nạp trực tiếp qua `createRequire(import.meta.url)('./lib/write-approval-core.cjs')` nên không bao giờ lệch logic giữa Electron main và CLI.
3. **`scripts/antifan-approve-write.mjs`**: CLI standalone cho chủ chạy tay (không cần AntiFan đang chạy).
4. **`test/unit/write-approval.test.mjs`** và **`test/main/write-approval.test.ts`**: bộ test đơn vị, concurrency đa tiến trình, CLI và kiểm tra kiểu TS.

---

## 2. Schema bản ghi & API module

### 2.1 Đường dẫn lưu & Schema (`antifan-write-approval/1`)
- Thư mục lưu: `<dataRoot>/runtime/write-approvals/<approvalId>.json` (ngoài mọi workspace root).
- Trạng thái vòng đời trên đĩa:
  - Còn hiệu lực / chờ kiểm hạn: `<approvalId>.json`
  - Đã dùng hết (`maxUses === 1` rename atomic): `<approvalId>.used.json`
  - Đã thu hồi: `<approvalId>.revoked.json`
- Trường bản ghi:
  - `schema`: `'antifan-write-approval/1'`
  - `approvalId`: `appr_<YYYYMMDDHHMMSS>_<hex12>` (khớp `/^appr_[A-Za-z0-9_-]{6,80}$/`)
  - `projectId`, `shopId`: bắt buộc, non-empty, không khoảng trắng/control char
  - `environment`: tùy chọn (`string | null`)
  - `actorId`: tùy chọn (`string | null`; `null` = khớp mọi actor)
  - `capability` (`string | null`, đặt khi chỉ có 1 capability) và `capabilities` (`string[]`, rỗng = mọi capability; hỗ trợ exact, wildcard đuôi `*`, và nhóm trong `CAPABILITY_GROUPS`: `browser-write`, `browser-eval`, `sheet-write`, `theme-write`, `device-write`, `local-write`, `*`, `all`)
  - `targetHost` (`string | null`, tự chuẩn hóa từ host hoặc URL về lowercase `host[:port]`), `targetPathPrefix` (`string | null`, khớp theo ranh giới path segment)
  - `themeId`, `sheetId`, `reason`: tùy chọn (`string | null`)
  - `issuedAt`, `expiresAt`: epoch ms (mặc định 15 phút, tối đa 60 phút)
  - `maxUses` (mặc định `1`, tối đa `50`), `usedCount`, `issuedBy` (`'cli' | 'ui'`)

### 2.2 API công khai (`src/main/security/write-approval.ts` & `scripts/lib/write-approval-core.cjs`)

| Export | Mô tả |
|---|---|
| `issueWriteApproval(input, options?)` | Validate tham số, sinh `approvalId`, ghi atomic temp+`fsyncSync`+`renameSync` vào `<dataRoot>/runtime/write-approvals/<approvalId>.json`. |
| `findMatchingApproval(request, nowOrOptions?, maybeOptions?)` | Quét read-only các token active khớp toàn bộ trường đã đặt (`projectId`, `shopId`, `environment`, `actorId`, `capabilities`, `targetHost`, `targetPathPrefix`, `themeId`, `sheetId`) và chưa hết hạn; ưu tiên token có độ đặc hiệu (specificity) cao nhất, sắp hết hạn sớm nhất. Trả `{ matched, record, filePath, miss, nearestApprovalId }`. |
| `consumeWriteApproval(request, nowOrOptions?, maybeOptions?)` | Tiêu thụ nguyên tử token khớp: với `maxUses === 1` thực hiện 1 lần `fs.renameSync` sang `<approvalId>.used.json` (2 caller đồng thời chỉ 1 caller thắng), sau đó ghi audit `usedCount=1, lastUsedAt, uses[]`; với `maxUses > 1` dùng `fs.renameSync` tạm sang `.claiming-<pid>-<rand>.json` để cập nhật `usedCount` an toàn rồi đổi lại `.json` hoặc `.used.json`. |
| `listWriteApprovals(options?)` | Liệt kê token (mặc định chỉ `active`; hỗ trợ `projectId`, `shopId`, `includeAll`, `includeExpired`, `includeUsed`, `includeRevoked`) kèm `status`, `remainingMs`, `remainingUses`. |
| `revokeWriteApproval(approvalId, options?)` | Kiểm tra `APPROVAL_ID_RE`, rename `<id>.json` sang `<id>.revoked.json` kèm `revokedAt`/`revokedReason`; trả rõ `revoked | already-revoked | already-used | not-found | invalid-id`. |
| `pendingApprovalPreview(request)` | Tạo `PROD_WRITE_CONFIRMATION_REQUIRED` preview gồm `summary`, `scope`, `cliCommand` (chạy được thẳng với `antifan-approve-write.mjs`) và `uiPayload` để main/UI hiển thị hoặc agent in lệnh cho chủ. |
| `resolveDataRoot`, `approvalsDirOf`, `approvalFilePathOf` | Giải quyết `dataRoot` giống `src/main/config/storage-locations.ts:59-105` và các script trong `scripts/` (`--data-root` / `ANTIFAN_DATA_ROOT` / `ANTIFAN_CONFIG_DIR` / `E:\Work\.antifan-data` / fallback OS). |
| `namesWriteApprovalStore(text)` | Phát hiện text shell/eval/path nhắc tới `write-approvals` hoặc `antifan-approve-write` (tương tự `namesApprovalStore` của `src/omp-hooks/theme-push-approval.ts:312-320`) để hook OMP vòng sau dùng chặn tự cấp token. |

---

## 3. Lệnh CLI (`scripts/antifan-approve-write.mjs`)

- Cấp token mặc định 15 phút, 1 lần dùng (đặt `--actor` cụ thể):
  ```sh
  node scripts/antifan-approve-write.mjs issue --project proj_sartor --shop haravan:sartor.myharavan.com --capability anti.agent.cursor.click --host sartor.myharavan.com --path-prefix /admin --theme 100123456 --actor orca_session_id:worker-1 --minutes 15 --uses 1
  ```
- Cấp token cho Google Sheet, không khóa actor (khớp mọi actor trong project/shop):
  ```sh
  node scripts/antifan-approve-write.mjs issue --project proj_sartor --shop haravan:sartor.myharavan.com --capability sheet-write --sheet 1AbCdEfGh --minutes 10 --reason "Cap nhat bang gia"
  ```
- Liệt kê token đang còn hiệu lực (hoặc toàn bộ lịch sử với `--all`, hỗ trợ `--json` và `--data-root <dir>`):
  ```sh
  node scripts/antifan-approve-write.mjs list --project proj_sartor --all
  ```
- Thu hồi token trước hạn:
  ```sh
  node scripts/antifan-approve-write.mjs revoke appr_20261203071500_a1b2c3d4e5f6 --reason "Huy thao tac"
  ```

---

## 4. Phân tích bảo mật: Vì sao agent không tự tạo qua MCP/`file.write` & lỗ hổng còn hở

### 4.1 Vì sao agent không tự cấp được qua MCP / `file.write`
1. **Cách ly đường dẫn thư mục**: Token chỉ được đọc từ `<dataRoot>/runtime/write-approvals/` (mặc định `E:\Work\.antifan-data\runtime\write-approvals`), nằm hoàn toàn ngoài mọi thư mục workspace dự án.
2. **Containment trên `file.write` của AntiFan MCP**: `file.write` (`src/main/tools/file-capabilities.ts:122-179`) ép ghi tương đối trong `authoritativeRoot` thông qua `assertWorkspaceContained` (`src/shared/control-plane-contracts.ts:923-948`), từ chối mọi path thoát workspace với mã `OUTSIDE_WORKSPACE`.
3. **Không có MCP tool phát hành token**: Không có capability nào trên `CapabilityCatalogue` hoặc `antifan-omp-mcp.cjs` gọi `issueWriteApproval` hoặc `revokeWriteApproval`.

### 4.2 Chỗ còn hở khi agent chạy ngoài MCP (bash/eval cục bộ) & đề xuất hook chặn
- **Lỗ hổng còn hở**: Trong kiến trúc desktop Windows hiện tại, phiên OMP/worker chạy bằng tài khoản Windows của chủ có công cụ `bash` / `eval` cục bộ, nên về mặt OS vẫn có thể chạy `node scripts/antifan-approve-write.mjs issue ...` hoặc tự ghi file JSON thẳng vào `E:\Work\.antifan-data\runtime\write-approvals\`. Đây là cùng mô hình uy hiếp với `theme-push-approval.ts:19-21`.
- **Đề xuất bịt bằng hook OMP** (làm ở vòng nối `src/omp-hooks/`):
  1. Trong `src/omp-hooks/edit-guard.ts` (`gateApprovalTampering` tại dòng `553-568`, gọi ở `760`): ngoài `namesApprovalStore(text)` từ `theme-push-approval.ts`, gọi thêm `namesWriteApprovalStore(text)` (đã có sẵn trong `write-approval-core.cjs` / `write-approval.ts`) cho mọi tool `bash`, `eval` và `WRITE_TOOLS` (`edit`/`write`). Nếu khớp `write-approvals` hoặc `antifan-approve-write`, trả refusal `REFUSED_WRITE_APPROVAL_SELF` (`WRITE_APPROVAL_SELF_REASON`) và ghi audit log.
  2. Trong `src/omp-hooks/leader-guard.ts` (`planLeaderToolCall` tại dòng `813-858`): chặn `namesWriteApprovalStore` ở `bash`, `eval` và `FILE_WRITERS` cho phiên worker/subagent, hoặc chỉ miễn trừ nếu session được xác nhận là cửa sổ điều phối của chủ (tương tự cơ chế Leader ở `approve-push` nhưng chặt hơn: với `production` theo quyết định `p0-decisions.md`, kể cả agent/Leader cũng không được tự chạy `antifan-approve-write.mjs`; chỉ shell ngoài agent của chủ hoặc UI nút bấm của chủ mới cấp được).
  3. Để chặt hơn nữa ở tầng OS (tùy chọn): giới hạn ACL thư mục `<dataRoot>/runtime/write-approvals/` và cân nhắc sinh chữ ký HMAC bằng secret chỉ Main/CLI đọc được khi chuyển sang pha cứng hóa.

---

## 5. Kiểm tra đã chạy & kết quả thực tế

1. **`npm run typecheck`** (`node scripts/tsc-gate.mjs -p ./ --noEmit --tsBuildInfoFile .compiled/.tsbuildinfo.typecheck`):
   - **Kết quả**: **PASS** (exit code `0`, không có lỗi TypeScript trên cả `src/main/security/write-approval.ts` và `test/main/write-approval.test.ts`).
2. **`node --test test/unit/write-approval.test.mjs`**:
   - **Kết quả**: **12/12 tests PASS, 0 fail** (`duration_ms: 13095.476`), bao gồm:
     - `issue -> match -> consume` 1 lần và đổi file sang `.used.json`; lần 2 không khớp (`miss: 'used'`).
     - Hết hạn (`now >= expiresAt` và lệch đồng hồ vượt `CLOCK_SKEW_MS`) trả `miss: 'expired'`, không consume.
     - Lệch `projectId`, `shopId`, `environment`, `targetHost`, `targetPathPrefix` (khớp ranh giới segment), `themeId`, `sheetId`, `capability` (exact + wildcard + `CAPABILITY_GROUPS`) đều trả miss tương ứng.
     - `actorId` để trống khớp mọi actor (`orca_session_id:a`, `orca_session_id:b`, và không truyền `actorId`); có đặt `actorId` thì chỉ khớp đúng actor đó.
     - `revokeWriteApproval`: đổi sang `.revoked.json`, chặn match/consume sau revoke, chặn path traversal (`../escape` -> `invalid-id`), báo `already-revoked` / `not-found`.
     - **Concurrency 2 tiến trình Node thật sự chạy song song** cùng `consumeWriteApproval` trên 1 token `maxUses=1`: đúng 1 tiến trình thành công, 1 tiến trình thất bại, trên đĩa chỉ có 1 file `.used.json`.
     - **Multi-use (`maxUses=2`)**: dùng đủ 2 lượt chuyển sang `.used.json`, lượt 3 trả `used`; 4 tiến trình song song trên 1 token `maxUses=2` không bao giờ vượt `2` lượt thành công.
     - `listWriteApprovals`: lọc active mặc định, lọc `projectId`/`shopId`, `includeAll: true` hiện đủ 4 trạng thái.
     - `pendingApprovalPreview`: sinh `uiPayload` + round-trip thực thi `cliCommand` qua CLI rồi `consumeWriteApproval` khớp thành công.
     - CLI `scripts/antifan-approve-write.mjs`: `issue`, `list`, `revoke` chạy với `--data-root <tmp>` và `ANTIFAN_DATA_ROOT=<tmp>`, kiểm tra in `approvalId` + hạn dùng, `--json`, mã thoát `2` khi thiếu flag/TTL quá hạn và `1` khi revoke lặp.
     - Edge cases: bỏ qua file JSON hỏng / tên file lệch `approvalId` / TTL vượt `MAX_TTL_MS`; kiểm tra `resolveDataRoot` từ chối Windows reserved name; kiểm tra `namesWriteApprovalStore`.
     - Parity check biên dịch trực tiếp `src/main/security/write-approval.ts` qua `esbuild.transformSync` với `__dirname = src/main/security` xác nhận khớp 100% với lõi CJS.
3. **`git status --short`**: xác nhận chỉ thêm 6 file mới (bao gồm báo cáo này), không sửa file có sẵn nào trong working tree dùng chung.

---

## 6. Đề xuất nối vào Dispatch & Banner UI cho vòng sau

1. **Nối vào `CapabilityCatalogue.dispatchAuthenticated` (`src/main/tools/capability-catalogue.ts:613-692`)**:
   - Tại `src/main/mcp/mcp-server.ts:266-278`: cho phép truyền optional `approvalId` (hoặc `approvalToken`) trong `transportArgs` (hoặc lấy từ ngữ cảnh session/request) để caller có thể trỏ rõ token nếu có.
   - Sau bước xác thực `authoritativeWs` và `authorizeAndResolveEffectiveTarget`, gọi `evaluateWriteTargetPolicy(...)` (P0.3). Khi target rơi vào nhánh `production` (`environment === 'production'`, `liveThemeId`, `adminOrigins`, social/Cloudflare, `allowedSheetIds` đánh dấu prod, `device.*` mutating):
     - Gọi `consumeWriteApproval({ approvalId: params.approvalToken, projectId, shopId, environment, actorId: context.actor?.actorId, capability: definition.name, targetUrl: liveTabUrl ?? params.url, themeId, sheetId })`.
     - Nếu `consumed === true`: cho chạy capability và truyền `approvalId: consumed.approvalId` xuống `CapabilityTransport` (`src/main/tools/capability-transport.ts:669,735`) để ghi vào `McpAuditEvent.approvalId` (`src/shared/control-plane-contracts.ts:1194`).
     - Nếu `consumed === false`:
       - Nếu đang ở `ANTIFAN_P0_IDENTITY_MODE = 'warn'` (`p0-decisions.md` mục 3): ghi `AuditSink` với `wouldDeny: true`, `expectedErrorCode: 'PROD_WRITE_CONFIRMATION_REQUIRED'` và cho tiếp tục.
       - Nếu ở `'enforce'`: ném `CapabilityError('PROD_WRITE_CONFIRMATION_REQUIRED', preview.summary, { miss: consumed.miss, nearestApprovalId: consumed.nearestApprovalId, pendingApprovalPreview: pendingApprovalPreview(...) })` **trước khi chạy `definition.execute`** (`mayHaveStarted: false`).
2. **Banner Duyệt / Từ chối trên AntiFan Desktop UI (`p0-decisions.md` mục 2)**:
   - Khi `dispatchAuthenticated` trả về yêu cầu cần duyệt (hoặc trong chế độ interactive đợi xác nhận ngắn trước khi fail): Main giữ danh sách pending request keyed by `requestId` kèm `pendingApprovalPreview(req).uiPayload`, phát IPC event xuống BrowserWindow toolbar (`antifan:write-approval:pending`).
   - Renderer hiện banner gọn (không cướp focus cửa sổ) hiển thị `uiPayload.title`, `actorId`, `shopId`, `targetHost`/`targetPath`, `capability`, TTL mặc định 15 phút + hai nút **Duyệt (15p, 1 lần)** và **Từ chối**.
   - Khi chủ bấm **Duyệt**, handler IPC trên Main (chỉ nhận từ trusted BrowserWindow shell của app, không expose qua MCP hay tab web) gọi `issueWriteApproval({ ...preview.scope, reason: preview.reason, issuedBy: 'ui', minutes: 15, maxUses: 1 })` và trả `approvalId` (hoặc đánh thức request đang đợi / để agent gọi lại).

Status: DONE
