---
name: orca-antifan-webhub
description: Quy trình vận hành chuẩn kết hợp Orca và AntiFan Web Hub (bật Web Hub thuần không terminal, ưu tiên AntiFan MCP thay browser khác, gắn đích orcaTarget cho nút Gửi ↑ của Element Picker, ghi Google Sheets an toàn qua scripts/orca-sheets-safe-write.mjs, và quản lý worktree/folder trên Orca).
---

# Vận hành Orca + AntiFan Web Hub

## 1. Bật AntiFan Web Hub thuần (không mở Terminal Manager)
Khi làm việc qua Orca (agent chạy thẳng trong Orca, không cần terminal nhúng của AntiFan):
- Khởi chạy bằng **`run-antifan-webhub.vbs`** (hoặc truyền cờ `--no-terminal` / đặt `ANTIFAN_NO_TERMINAL=1`).
- Chế độ này giữ nguyên toàn bộ Web Hub (tab storefront, Split Review, Element Picker, Theme QA, iPhone USB, MCP bridge) nhưng:
  - Không spawn Terminal Host Daemon (`node-pty`).
  - Ẩn sidebar terminal, tắt `theme-sync` autostart và tắt `projectInactivityCloser`.
  - Mọi tool MCP nhóm `terminal.*` trả mã `TERMINAL_DISABLED` (fail-fast, không treo).
- Khi cần quay lại chế độ có Terminal Manager mặc định: mở bằng `run-antifan.vbs` (bỏ `--no-terminal` và bỏ `ANTIFAN_NO_TERMINAL=1`).

## 2. Nguyên tắc Browser mặc định & Fallback có kiểm soát
Mọi agent OMP chạy trong Orca mặc định đi qua **AntiFan Web Hub** làm trình duyệt chính:
- **Ưu tiên AntiFan MCP:** dùng `anti_browser_*`, `anti_inspect_*`, `anti_screenshot_*`, `theme_qa_validate`, `core_*`.
- **Gate tự động (`src/omp-hooks/playwright-gate.ts`):** khi AntiFan MCP được cấu hình (hoặc chạy trong terminal AntiFan) và chưa mở khóa, hook sẽ:
  - Từ chối `mcp__playwright_*` với mã `REFUSED_PLAYWRIGHT_ANTIFAN_FIRST`.
  - Từ chối các lệnh shell gọi trình duyệt tích hợp của Orca (`orca goto|snapshot|screenshot|full-screenshot|click|fill|type|eval|exec|tab ...`, `orca set device`) với mã `REFUSED_ORCA_BROWSER_ANTIFAN_FIRST` **khi bridge AntiFan (`bridge-dev.json` / `bridge.json`) đang sống**.
- **Không ảnh hưởng các lệnh Orca khác:** các lệnh non-browser (`orca worktree`, `orca repo`, `orca orchestration`, `orca plugin`, `orca bot`, `orca sheets`, `orca drive`, `orca docs`, `orca gmail`, `orca terminal`, `orca status`, `--help`, `-h`) luôn đi qua bình thường.
- **Fail-open & Fallback hợp lệ:**
  - Nếu AntiFan bridge tắt hoặc PID chết, gate tự động fail-open để không chặn việc.
  - Phiên tự mở khóa khi AntiFan MCP trả về lỗi thuộc danh sách fallback (`MCP_BRIDGE_OFFLINE`, `PAIRING_UNAVAILABLE`, `BRIDGE_UNREACHABLE`, `CAPABILITY_NOT_FOUND`, `TERMINAL_TAB_CLOSED`, `TARGET_STALE`, `TARGET_REQUIRED`, `NO_RENDER_SURFACE`) hoặc `MCP_NOT_CONNECTED`.
  - Trường hợp chủ đích cần gọi Orca built-in browser khi bridge đang sống, truyền `ANTIFAN_ALLOW_ORCA_BROWSER=1`.

## 3. Gắn `orcaTarget` cho nút `Gửi ↑` của Element Picker
Khi chạy Web Hub thuần không có terminal AntiFan, nút **`Gửi ↑`** trên Element Picker vẫn gửi trực tiếp ghi chú + đường dẫn ảnh/markdown về đúng agent hoặc terminal trong Orca thông qua `orcaTarget` (dạng `orca_session_id:<id>` hoặc `term_<id>`):
1. **Cách 1 (từ Orca):** Mở panel **`AntiFan Web Hub`** trong Orca để gắn/chọn đích `orcaTarget` cho dự án tương ứng.
2. **Cách 2 (trực tiếp trên Web Hub):** Ở cửa sổ dự án AntiFan Web Hub, bấm menu **`⋮`** trên thanh toolbar → chọn **`Đích Orca cho dự án…`** → nhập `orca_session_id:<id>` (hoặc terminal handle) và lưu. Để trống rồi lưu nếu muốn xóa đích.
- Cơ chế gửi bên dưới: AntiFan ghi nội dung ra file tạm rồi gọi `orca orchestration send --to <orcaTarget> --subject "AntiFan Element Picker" --body-file <file> --json`.
- Nếu dự án chưa gắn `orcaTarget` và cũng không có terminal AntiFan chạy, dùng **`Copy Prompt`** hoặc cấu hình đích trước khi bấm `Gửi ↑`.

## 4. Ghi Google Sheets qua Orca an toàn (thay DOM Sheet)
Ưu tiên đọc/ghi giá trị Google Sheets bằng Orca Connector thay cho tự động hóa DOM Google Sheets (tránh kẹt rich-text editor, clipboard, lag CSV export):
- **Kiểm tra kết nối & đọc sheet:**
  ```powershell
  orca google status --check --json
  orca sheets read <spreadsheetId> --tab "<tabName>" --range A1:H50 --json
  ```
- **Ghi / nối / upsert an toàn qua helper chống formula injection (`scripts/orca-sheets-safe-write.mjs`):**
  Script tự động neutralize các chuỗi bắt đầu bằng `=`, `+`, `-`, `@` (kể cả đứng sau khoảng trắng, C0 control hoặc Unicode vô hình như `\u200b`, `\ufeff`) trước khi pipe JSON qua `--values-file -` của `orca sheets`:
  ```powershell
  # 1) Kiểm tra trước đầu ra đã neutralize (không gọi orca)
  type rows.json | node scripts/orca-sheets-safe-write.mjs --dry-run --numeric-cols 2

  # 2) Ghi đè vùng ô (write cần --range)
  node scripts/orca-sheets-safe-write.mjs --mode write --sheet <spreadsheetId> --tab "<tabName>" --range D2:F2 --input rows.json --json

  # 3) Nối dòng có cột số âm không bị thêm dấu nháy (append)
  node scripts/orca-sheets-safe-write.mjs --mode append --sheet <spreadsheetId> --tab "<tabName>" --numeric-cols 1,3 --input rows.json --json

  # 4) Cập nhật hoặc thêm theo cột khóa (upsert cần --key) + cho phép cột công thức chủ đích
  node scripts/orca-sheets-safe-write.mjs --mode upsert --sheet <spreadsheetId> --tab "<tabName>" --key "OrderID" --allow-formula-cols 4 --formulas --input rows.json --json
  ```
- **Giới hạn cần giữ Web Hub UI:** `orca sheets` chỉ đọc/ghi giá trị ô; mọi thao tác cấu trúc/trình bày (chèn/xóa dòng cột, format `#,##0`, màu/viền, wrap text, freeze/unfreeze, merge cells, trích ảnh nhúng > 2.9 MB) vẫn thực hiện qua AntiFan Web Hub.

## 5. Quy trình Worktree & thư mục không có Git trên Orca
- **Dự án Git có nhiều luồng việc:** đăng ký repo (`orca repo add --path "<abs-path>" --kind git --json`) và làm việc trên worktree tách riêng. Với repo JS/TS dùng chung `node_modules` trên Windows, tạo junction thay cho `npm install` lặp lại và **tuyệt đối không xóa đệ quy `node_modules`**:
  ```powershell
  New-Item -ItemType Junction -Path .\node_modules -Target E:\Work\apps\AntiFan\node_modules
  ```
- **Thư mục chưa khởi tạo Git** (theme customize, thư mục làm việc phẳng): đăng ký vào Orca bằng `--kind folder`:
  ```powershell
  orca repo add --path "E:/Work/customizes/<Project>" --kind folder --json
  ```
- **Tránh lỗi khớp nhầm workspace (longest-prefix match):** không đăng ký thư mục cha chứa nhiều dự án con (`E:/Work/customizes`, `E:/Work/themes/f1genz`, hoặc đăng ký trùng `E:/Work`) làm workspace chạy agent; hãy đăng ký và mở agent ở đúng thư mục gốc của từng project/theme con.
