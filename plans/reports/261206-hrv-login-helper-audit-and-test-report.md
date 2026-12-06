# Báo cáo Audit, Hoàn thiện `hrv-clean-login`, Bổ sung `hrv-token-check` và Kiểm thử Offline

- **Ngày thực hiện**: `2026-12-06`
- **Nhánh**: `Devs2-Stores/antifan-hrv-login-helper` (tách/fast-forward từ `main` cục bộ `bcc67a07`, ghi chú `main` cục bộ đang ahead 23 commit so với `origin/main` `997b8bb0`)
- **Phạm vi**: Hoàn thiện helper đăng nhập sạch Haravan và checker token tươi; **không** sửa đổi cơ chế né/giải Cloudflare Turnstile, **không** gọi mạng Haravan thật, **không** login org thật, **không** merge hay restart AntiFan app.

---

## 1. Kết quả Audit luồng hiện có (`bcc67a07`)

### 1.1 Bản đồ bước tự động vs bước cần thao tác tay của owner

| Giai đoạn | Bước | Thực hiện hiện tại | Tự động / Tay | Ghi chú |
|---|---|---|---|---|
| 0. Tiền kiểm token | Kiểm tra danh sách org & hạn `refresh_token` | `scripts/leader/hrv-token-check.mjs` (mới) | **Tự động** | Đọc metadata store + chạy `hrv refresh-all` (không `--force`), cảnh báo `expiring` sớm từ ngày thứ 25/30. |
| 1. Khóa toàn máy | Giữ lock máy `.hrv-login.lock` | `scripts/leader/otp-fetch.mjs --lock --job <job>` | **Tự động** | Hết hạn 20 phút, đồng bộ clipboard + mailbox dùng chung. |
| 2. Mở phiên OAuth | Chạy `hrv login --no-open [--org <id>]` + mở Chrome desktop sạch (không CDP/Electron) | `scripts/leader/hrv-clean-login.mjs` | **Tự động** | Cấm các cờ `--remote-debugging`, `--enable-automation`, `--headless`, `--auto-open-devtools`, `--disable-blink-features`. |
| 3. Xác minh cửa sổ | Kiểm tra foreground `HWND + PID + URL` `accounts.haravan.com` | `scripts/leader/win-chrome-input.mjs` + `.ps1` | **Tự động** | Lệch cửa sổ dừng ngay với `WRONG_FOREGROUND_WINDOW` (exit `6`), không gõ mù. |
| 4. Nhập email | Lấy mốc `t0` (`otp-fetch --now`) + gõ email (`services`/`support`) + Enter | `hrv-clean-login.mjs` + `SendInput` | **Tự động** | Chỉ khi không bị Turnstile chặn. |
| 5. Turnstile (nếu hiện) | Chặn ở `accounts.haravan.com/Account/Login` | Chủ shop bấm xác minh trên Chrome desktop sạch | **1 thao tác tay của owner** | Mặc định dừng ngay exit `4` (`NEEDS_HUMAN_TURNSTILE`); khi bật `--wait-human`, script phát `WAITING_HUMAN_TURNSTILE` và chờ thụ động, tuyệt đối không bấm/giải/lách Turnstile. |
| 6. Nhận & dán OTP | Poll `otp-fetch --since <t0> --wait` -> clipboard -> `Ctrl+V` -> `otp-fetch --clear` | `hrv-clean-login.mjs` + `otp-fetch.mjs` | **Tự động** | Mã không bao giờ in ra stdout/stderr/log; xóa clipboard ngay sau dán và trong `finally`. |
| 7. OrgSelect / Consent | Chọn org hoặc bấm `Đồng ý/Allow` | `win-chrome-input` hoặc tay khi org nằm ở email khác | **Tự động** (nếu cùng tài khoản) / **Tay** (nếu khác mail) | Không tự ý chọn org khác `--org`. |
| 8. Hậu kiểm CLI | `hrv select <orgId>` + `hrv theme info --json` trong thư mục theme | `hrv-clean-login.mjs` (mới bổ sung) | **Tự động** | Xác nhận token mới dùng được ngay cho bot theme và bảo toàn `theme_id`. |
| 9. Dọn dẹp | Đóng Chrome sạch, dừng `hrv login`, `--clear`, `--unlock` | `hrv-clean-login.mjs` (`finally`) | **Tự động** | Kể cả khi timeout hoặc bị hủy qua `AbortSignal` từ `anti.hrv.clean_login`. |

### 1.2 Các lỗ hổng phát hiện trên `main` (`bcc67a07`) đã vá & hạng mục follow-up

1. **Thiếu hậu kiểm sau login**: 7 nhánh `LOGIN_OK` trước đây thoát `0` ngay khi `hrv login` đóng, chưa tự chạy `hrv select <orgId>` + `hrv theme info --json` và chưa chặn `ORG_MISMATCH` sớm (dẫn tới nguy cơ `hrv select` làm rỗng `theme_id` nếu chọn nhầm org khác với `.haravan-cli_local.json`). Ngoài ra `hrv theme info --json` của CLI thật thoát `exit 0` ngay cả khi lỗi API (`"Không lấy được thông tin theme."` không phải JSON). **Đã sửa** qua `readProjectBinding`, `ORG_MISMATCH` (exit `2`), `verifyPostLogin`, `completeLogin` (exit `7` `VERIFY_FAILED`).
2. **Thiếu chế độ chờ 1 thao tác tay (`--wait-human`)**: trước đây gặp Turnstile luôn đóng Chrome và thoát `4` ngay, buộc owner phải mở lại quy trình từ đầu. **Đã bổ sung** `--wait-human` (giữ Chrome sạch + `hrv login` sống để owner bấm Turnstile 1 lần, rồi tự đi tiếp nhập email/lấy OTP/dán/xóa clipboard/hậu kiểm; mặc định không bật `--wait-human` vẫn fail-fast exit `4` cho bot chạy ngầm).
3. **Bug `resolveHrvEntry` bỏ qua `PATH` trên Windows**: khi gọi `hrv` trần, hàm nhảy thẳng vào `%APPDATA%\npm\node_modules\@local\haravan-theme-ops-cli\dist\index.js` nên stub `hrv.cmd` trên `PATH` bị bỏ qua. **Đã sửa** để ưu tiên tìm trong `PATH` trước khi fallback `%APPDATA%\npm`.
4. **Regression C4 làm fail `test/main/storefront-unlock.test.ts` trên `main`**: nhánh `--no-chrome` gán `clipboardTouched = true` ngay lúc spawn `pendingOtp` nhưng không reset về `false` khi `pendingOtp` tự kết thúc với `found: false` (exit `1`), khiến `finally` ghi chuỗi rỗng lên file clipboard giả và fail assert `r.clip === null`. **Đã sửa** tại nhánh tự kết thúc của `pendingOtp` trong cả `--no-chrome` và Chrome flow (vẫn giữ `clipboardTouched = true` khi bị `kill()` sớm để bảo toàn C4).
5. **Thiếu scrubber nhất quán cho `cookie`, `set-cookie`, `access_token`, `refresh_token`, `id_token`, JWT**: **Đã thêm** `sanitizeText` vào `hrv-clean-login.mjs` (áp dụng tự động trong `emit()` và `verifyPostLogin`), tái sử dụng ở `hrv-token-check.mjs`, và mở rộng `redactSensitiveText` trong `src/main/tools/hrv-login-capabilities.ts`.
6. **Ghi chú follow-up ngoài phạm vi PR (`scripts/leader/leader-job.mjs`)**: khối `# LOGIN` (dòng `1285–1303`) vẫn hướng dẫn worker mở tab trong AntiFan (`anti.browser.tabs.create`) thay vì gọi `hrv-clean-login.mjs` / `anti.hrv.clean_login`. Giữ nguyên chưa sửa trong PR này để bảo toàn bộ test hợp đồng dispatch hiện tại (`test/unit/leader-job-dispatch-probe.test.mjs`).

---

## 2. Chi tiết 2 script cập nhật / thêm mới & đồng bộ MCP

### 2.1 `scripts/leader/hrv-clean-login.mjs` (cập nhật) + `anti.hrv.clean_login`

- **Cờ CLI mới**:
  - `--cwd <dir>`: thư mục theme chứa `.haravan-cli_local.json` (tự động nhận diện nếu `process.cwd()` có `.haravan-cli_local.json`). Kiểm tra trước `ORG_MISMATCH` nếu `--org` khác `org_id` đang bind (exit `2`, không đụng lock/Chrome).
  - `--wait-human`: bật chế độ chờ thụ động owner hoàn tất Turnstile 1 lần trong Chrome sạch (không tự bấm/giải/lách Turnstile). Không truyền cờ này thì giữ nguyên hành vi fail-fast exit `4` `NEEDS_HUMAN_TURNSTILE`.
  - `--no-verify`: bỏ qua hậu kiểm `hrv select` + `hrv theme info --json`.
- **Hậu kiểm & Exit codes**:
  - Sau khi `hrv login` thoát `0`, nếu có `verifyDir` + `effectiveOrg` và không truyền `--no-verify`, tự chạy `hrv select <orgId>` và `hrv theme info --json` trong `verifyDir`. Kiểm tra JSON hợp lệ, không có `.error`, `theme_id` dạng số khớp binding, `org_id` khớp `<orgId>`.
  - Exit codes: `0` thành công (`LOGIN_OK`, kèm `verified: true|false`, `themeId`, `role`), `1` lỗi `hrv login`/auto-input/`OTP_TIMEOUT`, `2` lỗi tham số / thiếu Chrome / `ORG_MISMATCH`, `3` lỗi `otp-fetch`, `4` `NEEDS_HUMAN_TURNSTILE`, `5` `LOGIN_LOCK_HELD`, `6` `WRONG_FOREGROUND_WINDOW`, `7` `VERIFY_FAILED` (hậu kiểm `select`/`theme info` thất bại).
- **Đồng bộ MCP (`src/main/tools/hrv-login-capabilities.ts` & `scripts/antifan-omp-mcp.cjs`)**:
  - Thêm tham số `cwd` (bắt buộc là thư mục tồn tại chứa `.haravan-cli_local.json`) và `waitHuman` (boolean) vào schema của `anti.hrv.clean_login`.
  - Truyền tiếp `verified`, `themeId`, `role` vào kết quả capability và che JWT / cookie / `access_token` / `refresh_token` / `id_token`.

### 2.2 `scripts/leader/hrv-token-check.mjs` (mới)

- **Cơ chế an toàn**:
  - Chỉ chiếu token store (`.haravan-cli.json` hoặc `--auth-file` / `HRV_TOKEN_STORE` / `haravan-cli_config_auth`) qua allowlist metadata: `orgId`, `orgName`, `hasAccessToken`, `hasRefreshToken`, `accessTokenExpiresAt`, `refreshTokenIssuedAt` (fallback `iat * 1000`), `revokedAt`, `revokedReason` (đã sanitize), `lastError` (đã sanitize). Tuyệt đối không đọc/in `access_token`, `refresh_token`, `id_token`, `cookie` hay tên cá nhân `name`.
  - Mặc định chạy `hrv refresh-all` (KHÔNG bao giờ truyền `--force`), đọc lại metadata sau refresh và trả JSON hoặc `--table` theo chuẩn `{ checkedAt, refreshed, warnDays, maxDays: 30, summary: { total, ok, expiring, invalid_grant }, orgs: [{ orgId, orgName, status, action, grantAgeDays, grantDaysLeft, accessExpiresInMin, refreshResult, reason }] }`.
- **Phân loại & Exit codes**:
  - `invalid_grant` (`action: "login_required"`): có `revoked_at`, hoặc `refresh-all` báo `REVOKED`/`BỎ QUA ... bị từ chối`/`THIẾU RT`, hoặc thiếu `refresh_token`, hoặc tuổi grant `>= 30` ngày mà không refresh được.
  - `expiring` (`action: "login_soon"`): tuổi grant `>= --warn-days` (mặc định `25/30` ngày, tức còn `<= 5` ngày), hoặc lỗi mạng/offline/lock khi refresh, hoặc ở chế độ `--no-refresh` mà `access_token` sắp hết hạn (`<= --access-warn-min`, mặc định `30` phút) / chưa rõ hạn.
  - `ok` (`action: "none"`): còn lại.
  - Exit codes: `0` tất cả `ok` (hoặc store trống), `3` có ít nhất 1 `expiring` (chưa có `invalid_grant`), `1` có ít nhất 1 `invalid_grant`, `2` lỗi tham số / file store hỏng / `hrv` không chạy được.

---

## 3. Dòng lệnh mẫu cho bot theme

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

2. **Bot tự thử đăng nhập bằng Chrome desktop sạch + hậu kiểm trong thư mục theme**:
   ```powershell
   node E:/Work/apps/AntiFan/scripts/leader/hrv-clean-login.mjs --job purity-qa --account services --org 200001226892 --cwd E:/Work/themes/f1genz/Purity/Haravan
   ```
   - Nếu thoát `0` (`verified: true`): đã chạy xong `hrv select 200001226892` và `hrv theme info --json`, bot tiếp tục `hrv theme fetch` / `hrv theme push --nodelete`.
   - Nếu thoát `4` (`NEEDS_HUMAN_TURNSTILE`): dừng ngay, báo owner chạy bước dưới để bấm Turnstile 1 lần.

3. **Chế độ 1 thao tác tay của owner khi gặp Cloudflare Turnstile**:
   ```powershell
   node E:/Work/apps/AntiFan/scripts/leader/hrv-clean-login.mjs --job purity-qa --account services --org 200001226892 --cwd E:/Work/themes/f1genz/Purity/Haravan --wait-human
   ```
   - Chrome desktop sạch mở sẵn trang Haravan -> owner chỉ thao tác **1 lần** qua Turnstile -> script tự lấy OTP qua `otp-fetch`, dán OTP, xóa clipboard, hoàn tất `hrv login`, chạy `hrv select <orgId>` + `hrv theme info --json` và trả `LOGIN_OK` (`verified: true`).

---

## 4. Bảng kết quả kiểm thử Offline (100% không gọi mạng Haravan)

| Hạng mục kiểm tra | Lệnh chạy | Kết quả | Thời lượng | Ghi chú |
|---|---|---|---|---|
| Unit + Integration offline (9 file test: `hrv-clean-login`, `hrv-token-check`, `otp-fetch`, `otp-job-flag`, `hrv-token-probe`, `shop-tools`, `proxy-tool-rows`, `mcp-published-schema`, `leader-job-dispatch-probe`) | `node --require ./scripts/test-file-roots.cjs --test --test-force-exit test/unit/leader-hrv-clean-login.test.mjs test/unit/leader-hrv-token-check.test.mjs test/unit/leader-otp-fetch.test.mjs test/unit/leader-otp-job-flag.test.mjs test/unit/leader-hrv-token-probe.test.mjs test/unit/leader-shop-tools.test.mjs test/unit/proxy-tool-rows.test.mjs test/unit/mcp-published-schema.test.mjs test/unit/leader-job-dispatch-probe.test.mjs` | **PASS 120 / 120** (`0` fail) | `33.0s` | Dùng fake OTP Worker `127.0.0.1`, stub `hrv.cmd` trên `PATH`, fake token store tạm, mock OS driver; kiểm tra cả redaction OTP/JWT/cookie/refresh_token/personal name. |
| TypeScript build + Static assets + Post-emit MCP parity checks | `npm run build:site-clone; npm run compile` | **PASS (exit 0)** | `~24s` | `tsc-gate` 0 lỗi; `check-mcp-dispatch-payload` 4/4 fixture OK; `check-renderer-assets` 15/15 OK; `check-mcp-budget-dominance` 186/186 tool parity OK (`tools/list[full]=87412` bytes / baseline `87189`). |
| Compiled Main Capabilities & Storefront Unlock Tests (3 file) | `node --require ./scripts/test-file-roots.cjs --test --test-force-exit .compiled/test/main/hrv-login-capabilities.test.js .compiled/test/main/storefront-unlock.test.js .compiled/test/main/theme-mcp-capabilities.test.js` | **PASS 66 / 66** (`0` fail) | `6.6s` | Khắc phục luôn case `no OTP (held Turnstile)` từng fail trên `main` (`bcc67a07`). |
| `verify-changed` đối chiếu với `main` | `node scripts/verify-changed.mjs --base main` | `unit (25 files)`: **PASS**<br>`tsc emit + static assets`: **PASS**<br>`lane src-tests (7)`: **PASS**<br>Pre-existing fail ngoài phạm vi: `wave1-hardening-invariants.test.ts` (4/9), `jsdom` `@exodus/bytes/encoding-lite.js` | `299.8s` | Đã kiểm chứng trực tiếp trên `E:/Work/apps/AntiFan/.compiled/test/unit/wave1-hardening-invariants.test.js`: lỗi 4/9 fail tồn tại sẵn trên `main` (`bcc67a07`), không do thay đổi này gây ra. |

---

## 5. Ghi chú bàn giao cho Lao Công / Owner

- **Chưa merge, chưa push `main`/`master`, chưa restart AntiFan app.**
- Hai script CLI (`scripts/leader/hrv-clean-login.mjs` và `scripts/leader/hrv-token-check.mjs`) sau khi merge vào `E:/Work/apps/AntiFan` dùng được ngay bằng `node`.
- Phần cập nhật trong `src/main/tools/hrv-login-capabilities.ts` (hỗ trợ `cwd` và `waitHuman` cho tool MCP `anti.hrv.clean_login`) chỉ có hiệu lực sau khi **merge PR vào `main` → chạy `npm run compile` → restart AntiFan app** qua `scripts/antifan-restart.ps1` theo quy trình kiểm soát.
