# Broadcast (`LJ broadcast`)

> **Terminal & worker:** app AntiFan sở hữu terminal: tạo pane worker bằng `terminal.create`, ghi prompt/followup bằng `LJ dispatch --job <dir> --worker <terminalId>` (hoặc `LJ send`), đọc trạng thái bằng `worker-status.mjs`, đóng đúng pane của Leader bằng `node E:/Work/apps/AntiFan/scripts/leader/close-worker.mjs <terminalId>`.

Gửi một thông điệp ngắn cùng lúc tới các worker còn sống thuộc những job đang mở của Leader (`E:/Work/apps/AntiFan/scripts/leader/broadcast.mjs`, gọi qua `E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs`).

## Cú pháp

```text
node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs broadcast --text "<one line>" [--all|--idle|--busy] [--job DIR...] [--leader T] [--send]
```

## Chọn worker và phân loại trạng thái
- **Nguồn job**:
  - Mặc định lấy tất cả job thuộc `--leader T` (hoặc `ANTIFAN_TERMINAL_SESSION_ID`).
  - Có thể thu hẹp bằng `--job DIR` (lặp được, tự dedup). Job có `state === "closed"` luôn bị bỏ qua (`skipped`).
- **Worker mục tiêu**: chỉ xét worker hiện hành của job (ưu tiên các round chưa `settledAt`/`deadAt`; nếu không còn round mở thì lấy round cuối cùng). Worker cũ của round trước đã bị thay thế không bao giờ bị chọn. Nếu nhiều job đang dùng chung một terminal, lệnh chỉ sinh/gửi **một** payload `terminal.write` cho terminal đó nhưng ghi log cho từng job.
- **Liveness**: dùng `worker-status.mjs` / `worker-liveness.mjs` (và registry cho pane `agy`):
  - Worker đã chết (`NO_RUN_FILE`, `ended`, `ompAlive === false`, `dead === true`) bị bỏ qua vào `skipped`, không ghi `broadcasts.jsonl`.
  - OMP `idle`: đánh dấu `status: "ready"`, `deferred: false`, tạo payload `terminal.write { sessionId, message }`.
  - OMP `running`, `waiting_user`, `starting` hoặc `agy`: đánh dấu `status: "deferred"`, `deferred: true` kèm `deferredReason`. **Không bao giờ dùng `force: true`**.
- **Bộ lọc**: `--all` (mặc định: lấy cả `ready` và `deferred`), `--idle` (chỉ lấy worker đang `idle`), `--busy` (chỉ lấy worker còn sống đang `running`/`waiting_user`/`starting`/`agy` để báo cáo trạng thái `deferred`). Truyền quá một cờ trong ba cờ này trả exit `2`.

## Ràng buộc `--text`
Khớp quy tắc `terminal.write { message }` trong `src/main/tools/worker-terminal-input-gate.ts`:
- Phải là một dòng plain text khác rỗng, tối đa 8192 ký tự.
- Cấm xuống dòng (`\n`, `\r`), tab (`\t`), ký tự điều khiển hoặc zero-width/bidi/BOM.
- Không được bắt đầu bằng `!`, `$`, `&`, `>` hoặc `/` (OMP sẽ chạy như lệnh shell/code/slash). Hướng dẫn dài cần ghi ra file rồi gửi câu một dòng trỏ tới đường dẫn file đó.

## Chế độ chạy
- **Mặc định (plan)**: không gọi `terminal.write`; in từng dòng JSON `type: "target"` kèm `tool: "terminal.write"` và `payload: { sessionId, message }` cùng dòng tổng hợp cuối.
- **`--send`**: gửi trực tiếp các target `ready` qua `McpStdio` (`E:/Work/apps/AntiFan/scripts/antifan-agent.cjs mcp`, cùng kiểm tra Leader scope với `close-worker.mjs`). Target `deferred` không bị gửi và không bị ép. Nếu `terminal.write` trả `TERMINAL_BUSY` do worker vừa chạy lại, target tự chuyển sang `deferred` (không fail, không ép). Target không thuộc Leader hoặc gặp lỗi khác (`OMP_NOT_RUNNING`, `written: false`, ...) ghi `status: "failed"` và trả exit `1`.

## Nhật ký `broadcasts.jsonl`
Mỗi job có worker khớp bộ lọc được append một dòng JSON (`schema: "leader-broadcast/1"`) vào `<jobDir>/broadcasts.jsonl`, gồm: `id`, `at`, `leader`, `job`, `round`, `worker`, `cli`, `filter`, `workerState`, `mode`, `status`, `deferred`, `deferredReason`, `text`, `tool`, `payload`, `sent`, cùng `written`/`writtenAt`/`delivery`/`error` nếu có. Không làm thay đổi `job.json`.

## Exit codes
- `0`: thành công (hoặc không có lỗi khi `--send`).
- `1`: có ít nhất một target `--send` thất bại (`status: "failed"`).
- `2`: sai tham số (`--text`, filter, thiếu `--leader`) hoặc không khởi động được MCP proxy khi `--send`.
- `4`: từ chối theo policy scope của `--send` (không chạy từ đúng Leader terminal hợp lệ trong `leader-terminals.json`).
