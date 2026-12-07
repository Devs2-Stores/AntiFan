# Báo cáo Audit luồng đăng nhập Haravan (đã thu hồi Chrome ngoài 07/12/2026), Bổ sung `hrv-token-check` và Kiểm thử Offline

> **Cảnh báo cập nhật (07/12/2026):** Theo quyết định cấm dùng Chrome ngoài để đăng nhập Haravan của owner Tài ngày 07/12/2026, tool MCP Chrome ngoài, capability handler tương ứng và bộ script Chrome ngoài đã được **rút bỏ hoàn toàn** khỏi AntiFan. Đường đăng nhập Haravan hợp lệ duy nhất hiện nay là **skill `haravan-login-via-otp` trong tab AntiFan** (qua `anti.browser.tabs.create` + `otp-fetch.mjs` / Telegram Web dự phòng). Riêng script kiểm tra hạn token `scripts/leader/hrv-token-check.mjs` vẫn được giữ lại và đã tách độc lập.

- **Ngày thực hiện**: `2026-12-06` (cập nhật ghi chú thu hồi `2026-12-07`)
- **Nhánh**: `Devs2-Stores/antifan-hrv-login-helper` (tách/fast-forward từ `main` cục bộ `bcc67a07`, ghi chú `main` cục bộ đang ahead 23 commit so với `origin/main` `997b8bb0`)
- **Phạm vi**: Lưu vết lịch sử audit helper đăng nhập Haravan ngày 06/12/2026 và checker token tươi; **không** sửa đổi cơ chế né/giải Cloudflare Turnstile, **không** gọi mạng Haravan thật, **không** login org thật, **không** merge hay restart AntiFan app.

---

## 1. Kết quả Audit luồng cũ (`bcc67a07`, phần Chrome ngoài đã thu hồi ngày 07/12/2026)

### 1.1 Bản đồ bước tự động vs bước cần thao tác tay của owner (lịch sử 06/12/2026)

| Giai đoạn | Bước | Thực hiện ở bản 06/12/2026 | Tự động / Tay | Ghi chú |
|---|---|---|---|---|
| 0. Tiền kiểm token | Kiểm tra danh sách org & hạn `refresh_token` | `scripts/leader/hrv-token-check.mjs` (đã giữ lại & tách độc lập) | **Tự động** | Đọc metadata store + chạy `hrv refresh-all` (không `--force`), cảnh báo `expiring` sớm từ ngày thứ 25/30. |
| 1. Khóa toàn máy | Giữ lock máy `.hrv-login.lock` | `scripts/leader/otp-fetch.mjs --lock --job <job>` | **Tự động** | Hết hạn 20 phút, đồng bộ clipboard + mailbox dùng chung. |
| 2. Mở phiên OAuth | Chạy `hrv login --no-open [--org <id>]` + mở Chrome desktop sạch (đã thu hồi) | Helper Chrome ngoài (đã thu hồi 07/12/2026) | **Đã thu hồi** | Thay bằng mở tab trong AntiFan theo skill `haravan-login-via-otp`. |
| 3. Xác minh cửa sổ | Kiểm tra foreground `HWND + PID + URL` `accounts.haravan.com` | Driver SendInput Chrome ngoài (đã thu hồi 07/12/2026) | **Đã thu hồi** | Không còn dùng trên Chrome ngoài. |
| 4. Nhập email | Lấy mốc `t0` (`otp-fetch --now`) + gõ email (`services`/`support`) + Enter | Helper Chrome ngoài (đã thu hồi 07/12/2026) | **Đã thu hồi** | Nay thực hiện trên tab AntiFan theo skill `haravan-login-via-otp`. |
| 5. Turnstile (nếu hiện) | Chặn ở `accounts.haravan.com/Account/Login` | Chủ shop bấm xác minh | **1 thao tác tay của owner** | Tuyệt đối không bấm/giải/lách Turnstile. |
| 6. Nhận & dán OTP | Poll `otp-fetch --since <t0> --wait` -> clipboard -> `Ctrl+V` -> `otp-fetch --clear` | `otp-fetch.mjs` (vẫn dùng trong tab AntiFan) | **Tự động** | Mã không bao giờ in ra stdout/stderr/log; xóa clipboard ngay sau dán. |
| 7. OrgSelect / Consent | Chọn org hoặc bấm `Đồng ý/Allow` | Theo skill `haravan-login-via-otp` | **Tự động** / **Tay** | Không tự ý chọn org khác `--org`. |
| 8. Hậu kiểm CLI | `hrv select <orgId>` + `hrv theme info --json` trong thư mục theme | Chạy CLI trong thư mục theme | **Tự động** | Xác nhận token mới dùng được ngay cho bot theme và bảo toàn `theme_id`. |
| 9. Dọn dẹp | Dừng `hrv login`, `--clear`, `--unlock` | Dọn dẹp lock OTP & clipboard | **Tự động** | Đảm bảo không giữ khóa OTP sau khi xong. |

### 1.2 Các lỗ hổng phát hiện trên `main` (`bcc67a07`) đã ghi nhận ngày 06/12/2026

1. **Thiếu hậu kiểm sau login**: Đã ghi nhận kiểm tra `readProjectBinding`, `ORG_MISMATCH` và hậu kiểm `hrv select <orgId>` + `hrv theme info --json` trong thư mục theme.
2. **Thiếu chế độ chờ thao tác tay**: Đã thử nghiệm trên helper Chrome ngoài trước khi phương án Chrome ngoài bị cấm ngày 07/12/2026.
3. **Bug `resolveHrvEntry` bỏ qua `PATH` trên Windows**: Đã sửa để ưu tiên tìm trong `PATH` trước khi fallback `%APPDATA%\npm`; hàm `resolveHrvEntry` cùng `runHrvSync`, `sanitizeText`, `stripAnsi` đã được tách thẳng sang `scripts/leader/hrv-token-check.mjs` khi rút script Chrome ngoài.
4. **Regression C4 ở nhánh `--no-chrome` cũ**: Thuộc script Chrome ngoài đã rút bỏ.
5. **Thiếu scrubber nhất quán cho `cookie`, `set-cookie`, `access_token`, `refresh_token`, `id_token`, JWT**: `sanitizeText` vẫn được giữ và dùng trực tiếp trong `scripts/leader/hrv-token-check.mjs`.
6. **Khối `# LOGIN` trong `scripts/leader/leader-job.mjs`**: Hướng dẫn worker mở tab trong AntiFan (`anti.browser.tabs.create`) theo skill `haravan-login-via-otp` — đây là luồng chuẩn được giữ lại.

---

## 2. Chi tiết thành phần giữ lại & phần đã rút

### 2.1 Capability & script Chrome ngoài (ĐÃ THU HỒI 07/12/2026)

- Tool MCP, capability handler trong Electron Main, driver SendInput Chrome ngoài và script Chrome ngoài đã được xóa khỏi codebase theo quyết định cấm Chrome ngoài của owner Tài ngày 07/12/2026.

### 2.2 `scripts/leader/hrv-token-check.mjs` (giữ lại, đã tách độc lập)

- **Cơ chế an toàn**:
  - Chỉ chiếu token store (`.haravan-cli.json` hoặc `--auth-file` / `HRV_TOKEN_STORE` / `haravan-cli_config_auth`) qua allowlist metadata: `orgId`, `orgName`, `hasAccessToken`, `hasRefreshToken`, `accessTokenExpiresAt`, `refreshTokenIssuedAt` (fallback `iat * 1000`), `revokedAt`, `revokedReason` (đã sanitize), `lastError` (đã sanitize). Tuyệt đối không đọc/in `access_token`, `refresh_token`, `id_token`, `cookie` hay tên cá nhân `name`.
  - Mặc định chạy `hrv refresh-all` (KHÔNG bao giờ truyền `--force`), đọc lại metadata sau refresh và trả JSON hoặc `--table` theo chuẩn `{ checkedAt, refreshed, warnDays, maxDays: 30, summary: { total, ok, expiring, invalid_grant }, orgs: [{ orgId, orgName, status, action, grantAgeDays, grantDaysLeft, accessExpiresInMin, refreshResult, reason }] }`.
- **Phân loại & Exit codes**:
  - `invalid_grant` (`action: "login_required"`): có `revoked_at`, hoặc `refresh-all` báo `REVOKED`/`BỎ QUA ... bị từ chối`/`THIẾU RT`, hoặc thiếu `refresh_token`, hoặc tuổi grant `>= 30` ngày mà không refresh được.
  - `expiring` (`action: "login_soon"`): tuổi grant `>= --warn-days` (mặc định `25/30` ngày, tức còn `<= 5` ngày), hoặc lỗi mạng/offline/lock khi refresh, hoặc ở chế độ `--no-refresh` mà `access_token` sắp hết hạn (`<= --access-warn-min`, mặc định `30` phút) / chưa rõ hạn.
  - `ok` (`action: "none"`): còn lại.
  - Exit codes: `0` tất cả `ok` (hoặc store trống), `3` có ít nhất 1 `expiring` (chưa có `invalid_grant`), `1` có ít nhất 1 `invalid_grant`, `2` lỗi tham số / file store hỏng / `hrv` không chạy được.

---

## 3. Quy trình chuẩn hiện tại cho bot theme

1. **Kiểm tra sớm tình trạng token toàn máy (trước khi vào job hoặc theo lịch)**:
   ```powershell
   node E:/Work/apps/AntiFan/scripts/leader/hrv-token-check.mjs --table
   ```
   Hoặc kiểm tra riêng org của shop đang làm (JSON cho bot parse):
   ```powershell
   node E:/Work/apps/AntiFan/scripts/leader/hrv-token-check.mjs --org 200001226892
   ```
   - Exit `0`: token tươi, chạy `hrv` bình thường.
   - Exit `3` (`expiring`): chạy tiếp được nhưng báo owner đăng nhập lại sớm trước khi chạm mốc 30 ngày.
   - Exit `1` (`invalid_grant`): token đã chết, cần login lại ngay.

2. **Đăng nhập Haravan khi token hết hạn hoặc thiếu org**:
   - **Không** mở Chrome ngoài; thực hiện hoàn toàn trong **tab AntiFan** theo hướng dẫn của **skill `haravan-login-via-otp`** (và khối `# LOGIN` do `scripts/leader/leader-job.mjs` cấp khi dispatch).
   - Mở tab mới bằng `anti.browser.tabs.create`, chạy `hrv login --no-open` (async), lấy mốc `t0` qua `scripts/leader/otp-fetch.mjs --now`, nhận OTP qua `otp-fetch.mjs --since <t0> --wait --job <job>` (dự phòng Telegram Web trong tab AntiFan theo `haravan-login-via-otp`), dán OTP qua `anti.agent.sequence` và xóa clipboard bằng `otp-fetch.mjs --clear`.
   - Sau khi đăng nhập xong, chạy `hrv select <orgId>` và `hrv theme info --json` trong thư mục theme để xác nhận binding trước khi `hrv theme fetch` / `hrv theme push --nodelete`.

---

## 4. Bảng kết quả kiểm thử Offline ngày 06/12/2026 (lưu vết lịch sử)

| Hạng mục kiểm tra | Lệnh chạy (ở bản 06/12/2026) | Kết quả | Thời lượng | Ghi chú |
|---|---|---|---|---|
| Unit + Integration offline (9 file test tại thời điểm 06/12/2026) | Bộ test `hrv-token-check`, `otp-fetch`, `otp-job-flag`, `hrv-token-probe`, `shop-tools`, `proxy-tool-rows`, `mcp-published-schema`, `leader-job-dispatch-probe` và test helper Chrome ngoài (đã gỡ 07/12/2026) | **PASS 120 / 120** (`0` fail) | `33.0s` | Dùng fake OTP Worker `127.0.0.1`, stub `hrv.cmd` trên `PATH`, fake token store tạm; kiểm tra cả redaction OTP/JWT/cookie/refresh_token/personal name. |
| TypeScript build + Static assets + Post-emit MCP parity checks | `npm run build:site-clone; npm run compile` | **PASS (exit 0)** | `~24s` | Kết quả tại thời điểm `2026-12-06`; sau khi rút tool Chrome ngoài ngày `2026-12-07`, inventory `tools/list[full]` giảm từ `178` xuống `177`. |
| Compiled Main Capabilities & Storefront Unlock Tests (3 file tại thời điểm 06/12/2026) | `.compiled/test/main/storefront-unlock.test.js`, `.compiled/test/main/theme-mcp-capabilities.test.js` và test capability Chrome ngoài (đã gỡ 07/12/2026) | **PASS 66 / 66** (`0` fail) | `6.6s` | Test capability Chrome ngoài đã được gỡ đồng bộ khi rút tool. |
| `verify-changed` đối chiếu với `main` | `node scripts/verify-changed.mjs --base main` | `unit (25 files)`: **PASS**<br>`tsc emit + static assets`: **PASS**<br>`lane src-tests (7)`: **PASS**<br>Pre-existing fail ngoài phạm vi: `wave1-hardening-invariants.test.ts` (4/9), `jsdom` `@exodus/bytes/encoding-lite.js` | `299.8s` | Đã kiểm chứng trực tiếp trên `E:/Work/apps/AntiFan/.compiled/test/unit/wave1-hardening-invariants.test.js`: lỗi 4/9 fail tồn tại sẵn trên `main` (`bcc67a07`), không do thay đổi này gây ra. |

---

## 5. Ghi chú hiện trạng sau quyết định 07/12/2026

- Script CLI `scripts/leader/hrv-token-check.mjs` vẫn dùng được trực tiếp bằng `node` và không còn phụ thuộc script Chrome ngoài.
- Mọi luồng đăng nhập Haravan dùng skill `haravan-login-via-otp` trong tab AntiFan; không còn tool MCP hay script Chrome ngoài nào tồn tại trong repo.
