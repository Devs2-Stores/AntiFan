# Báo cáo W6: P0.2 — Audit Log bền vững (action + actor) cho MCP

- **Ngày**: 2026-12-03
- **Nhiệm vụ**: Task W6 (`task_1fa2309c1b79` / `ctx_11cba396fe65`)
- **Trạng thái**: HOÀN THÀNH

---

## 1. Các file đã tạo / chỉnh sửa (đường dẫn + dòng)

### 1.1 `src/main/session/audit-sink.ts` (mới — 688 dòng)
- `DEFAULT_MCP_AUDIT_RETENTION_DAYS = 30` (`src/main/session/audit-sink.ts:7`)
- `resolveMcpAuditRetentionDays(override?, env?)` (`src/main/session/audit-sink.ts:429-444`): ưu tiên `override` hữu hạn `>= 0` > env `ANTIFAN_MCP_AUDIT_RETENTION_DAYS` > `30`.
- `mcpAuditDir(dataRoot)` (`src/main/session/audit-sink.ts:452-458`): trả `<dataRoot>/control-plane-v2/audit`; nếu `dataRoot` đã trỏ sẵn tới `control-plane-v2` (như `StorageLocations.getControlPlaneDir()` truyền vào `ControlPlaneRuntime`/`InvocationLedger`), tránh lồng lặp `control-plane-v2/control-plane-v2/audit`.
- `mcpAuditFilePath(dataRoot, tsOrDate)` (`src/main/session/audit-sink.ts:463-472`): tạo đường dẫn `<auditDir>/mcp-audit-YYYY-MM-DD.jsonl` theo ngày **UTC**.
- `redactAuditTarget(url)` (`src/main/session/audit-sink.ts:480-502`) & `extractAuditDomain(rawUrl)` (`src/main/session/audit-sink.ts:507-517`): xóa userinfo (`username`/`password`), lọc query param nhạy cảm (`token`, `access_token`, `refresh_token`, `id_token`, `key`, `apiKey`, `secret`, `password`, `sig`, `auth`, `cookie`, `session`, `jwt`, `bearer`, `code`, `x-amz-*`, giá trị `Bearer ...`/JWT/token prefix), xóa fragment chứa từ khóa nhạy cảm, giữ query/anchor an toàn (`?page=2`, `#details`), có nhánh fallback cho URL tương đối/lệch chuẩn và quét qua `redactCredentials`.
- `paramDigest(params)` (`src/main/session/audit-sink.ts:522-527`): `sha256:<hex>` trên JSON chuẩn hóa sắp thứ tự khóa, chống circular reference (`WeakSet`) và `BigInt`/`undefined`.
- `buildRedactedAuditTarget(params)` (`src/main/session/audit-sink.ts:533-565`): chỉ rút trích allowlist trường định vị an toàn (`selector`, `ref`, `tabId`, `path`, `filePath`, `sheetId`, `spreadsheetId`, `gid`, `range`, `themeId`, tọa độ, `url`/`targetUrl`/`expectUrl`/`href` đã redact). **Không** sao chép `text`, `secret`, `fromEnv`, `attachmentSecret`, `cookie`, `authorization`, `content`, `expression`, `code`.
- `getMcpAuditWriteFailures()` (`src/main/session/audit-sink.ts:570-572`) & `appendMcpAuditEvent(dataRoot, event)` (`src/main/session/audit-sink.ts:578-633`): sanitize phòng vệ bản sao event (giới hạn chỉ các field của `McpAuditEvent`, redact lại `targetUrl`/`redactedTarget`), tạo thư mục nếu thiếu (cache thư mục đã chuẩn bị + retry 1 lần nếu `ENOENT`), ghi đồng bộ `fs.appendFileSync`, **không bao giờ throw** (lỗi ghi tăng `auditWriteFailures`).
- `pruneMcpAudit(dataRoot, retentionDays = 30, now = new Date())` (`src/main/session/audit-sink.ts:639-688`): chỉ xét file thường khớp mẫu `/^mcp-audit-(\d{4})-(\d{2})-(\d{2})\.jsonl$/` với ngày UTC hợp lệ, xóa file có tuổi `> retentionDays` ngày và trả danh sách đường dẫn đã xóa.

### 1.2 `src/main/session/invocation-ledger.ts` (sửa)
- Import `type McpAuditEvent` và `appendMcpAuditEvent`, `pruneMcpAudit`, `resolveMcpAuditRetentionDays` (`src/main/session/invocation-ledger.ts:3-15`).
- Thêm `auditRetentionDays?: number` vào `InvocationLedgerOptions` (`src/main/session/invocation-ledger.ts:69-74`) và `private readonly auditRetentionDays: number` (`src/main/session/invocation-ledger.ts:108-112`, khởi tạo ở `:131-136`).
- Gọi `pruneMcpAudit(this.options.dataRoot, this.auditRetentionDays)` ngay đầu `initialize()` trước nhánh early-return khi chưa có `invocations/` (`src/main/session/invocation-ledger.ts:143-150`).
- Thêm `getDataRoot()` và `recordAuditEvent(event)` (`src/main/session/invocation-ledger.ts:776-782`).
- `pruneDeadPartitions` (`src/main/session/invocation-ledger.ts:192-210`) giữ nguyên phạm vi `this.partitionsDir` (`<dataRoot>/invocations`), không chạm thư mục `audit`.

### 1.3 `src/main/tools/capability-transport.ts` (sửa)
- Import `type McpAuditEvent` và các hàm từ `../session/audit-sink` (`src/main/tools/capability-transport.ts:16-33`).
- Thêm `AUDIT_DENIED_CODES`, `classifyAuditOutcome`, `extractAuditParamUrl` (`src/main/tools/capability-transport.ts:264-318`).
- Bắt đầu đo `startedAtMs` và ghi nhận `denied` cho lỗi `authenticateLineage` trên capability có `risk !== 'read'` mà không ghi `attachmentSecret` (`src/main/tools/capability-transport.ts:554-616`).
- Định nghĩa `emitAudit` chỉ chạy khi `Boolean(this.ledger) && capabilityRisk !== 'read'`, bảo đảm phát tối đa 1 dòng mỗi invocation mới (không ghi trùng khi replay/join), bọc `try/catch` thuần quan sát (`src/main/tools/capability-transport.ts:650-743`).
  - Đọc `projectId`, `workspaceId`, `shopId`, `environment`, `actor`, `grant`, `tabId` từ `auth` và `this.attachmentRegistry.getRecord?.(record.id) ?? record`.
  - Đọc URL thụ động qua `extractResultUrl(data)` → `attachmentRegistry.getTabUrl?.(resolvedTabId)` → `browserTarget.url` → `extractAuditParamUrl(intent.params)` (không gọi `catalogue.listUsableTabs`, giữ nguyên số lần gọi host API trong đường dispatch).
- Nối `emitAudit` tại các điểm kết thúc: `ledger.observe` catch (`:823-844`), `validateLiveExecution` catch (`:851-872`), `ledger.claimOwner` catch (`:946-969`), pre-dispatch abort (`:973-996`), `ledger.advanceStage` catch (`:1002-1025`), post-execute abort (`:1824-1841`), `completed` (`:1844-1861`), `handlerPromise` catch (`:1905-1916`).

### 1.4 `test/main/mcp-audit-sink.test.ts` (mới — 556 dòng)
- Gồm 7 test kiểm chứng đầy đủ đường dẫn, UTC date, redaction, pruning, bảo toàn audit qua `pruneDeadPartitions`, chống throw khi ghi lỗi, và tích hợp `CapabilityTransportAdapter`.

---

## 2. Dòng audit mẫu thật (đã redact)

Thu được trực tiếp khi chạy `appendMcpAuditEvent` với `params = { selector: 'button.save-theme', text: 'secret-token-value', secret: true, fromEnv: 'API_KEY', url: 'https://sartor.myharavan.com/admin?access_token=shpat_secret&page=2' }` và `targetUrl = 'https://sartor.myharavan.com/admin?token=tok123&access_token=shpat_secret&page=2#sig=xyz'`:

```json
{"ts":"2026-12-03T07:15:00.123Z","kind":"invocation","invocationId":"invocation-00000000-0000-4000-8000-000000000001","attachmentId":"attachment-00000000-0000-4000-8000-000000000001","actor":{"clientClass":"mcp","actorId":"orca_session_id:8fdf4120-772b-4fe8-b34b-5002f6c254be","taskId":"task_1fa2309c1b79","dispatchId":"ctx_11cba396fe65","role":"orca-worker","ownerPid":12345,"originTerminalSessionId":null},"identity":{"projectId":"project-1","workspaceId":"workspace-1","shopId":"haravan:sartor.myharavan.com","environment":"staging"},"action":{"capability":"anti.agent.cursor.click","risk":"write","grant":"write","tabId":"tab-1","targetUrl":"https://sartor.myharavan.com/admin?page=2","targetDomain":"sartor.myharavan.com","paramDigest":"sha256:15ea8d69286cbe8bac84af1b07c86f0c73a38df9584d4e40aacf42df85e9160a","redactedTarget":{"selector":"button.save-theme","url":"https://sartor.myharavan.com/admin?page=2"}},"approvalId":null,"outcome":"completed","errorCode":null,"durationMs":42}
```

---

## 3. Kiểm tra đã chạy & Kết quả

1. `npm run typecheck` (`node scripts/tsc-gate.mjs -p ./ --noEmit --tsBuildInfoFile .compiled/.tsbuildinfo.typecheck`): **PASS** (exit code `0`).
2. Biên dịch ra thư mục tạm (`node scripts/tsc-gate.mjs -p ./ --outDir $out --incremental false`, sau đó dọn sạch `$out`) để tránh đụng `.compiled` dùng chung, rồi chạy 4 bộ test qua `node --require ./scripts/test-file-roots.cjs --test --test-force-exit`:
   - `test/main/mcp-audit-sink.test.ts` → **7/7 PASS** (`268.92ms`).
   - `test/main/invocation-ledger.test.ts` → **19/19 PASS** (`520.04ms` + `48.26ms`).
   - `test/main/capability-transport-resync.test.ts` → **8/8 PASS** (`1263.54ms`).
   - `test/main/transport-retarget-refusal.test.ts` → **9/9 PASS** (`2681.62ms`).
   *(Tổng cộng: **43/43 PASS**, 0 fail, 0 skip.)*
3. `git status -s` & `git diff --stat` trên phạm vi W6: chỉ sửa `src/main/session/invocation-ledger.ts` (`+20/-0`), `src/main/tools/capability-transport.ts` (`+274/-6` dòng diff báo `+274/-6` trong stat tổng), tạo `src/main/session/audit-sink.ts`, `test/main/mcp-audit-sink.test.ts` và báo cáo này; không chạm các file bị cấm.

### Phần chưa xác minh
- Không chạy `npm run compile` toàn bộ (chỉ `typecheck` + biên dịch tạm) và không chạy toàn bộ test suite theo quy định phạm vi W6.
- `test/unit/capability-budget-partition.test.ts` (có liên quan `CapabilityTransportAdapter`) chưa được chạy trong lượt này.

Status: DONE
