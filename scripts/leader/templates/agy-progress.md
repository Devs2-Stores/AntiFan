# Nhật ký tiến độ & giao thức worker (bắt buộc cho worker agy)

- **Cấm quit/restart/kill app AntiFan:** TUYỆT ĐỐI KHÔNG tự quit/restart/kill app AntiFan (`electron.exe`, main process, `daemon-host`), không chạy `scripts/antifan-restart*.ps1` (trừ `-DryRun`/`-ReportInFlightOnly`), không gửi `--antifan-quit-request`/`--antifan-force-quit-request`, không `Stop-Process`/`taskkill`/`kill` vào `electron.exe` hay PID main/daemon khi chủ chưa duyệt rõ; cần restart để áp dụng thì ghi `STATUS: NEEDS_INPUT` "cần restart app AntiFan để áp dụng".
- Ghi chú tiến độ (≤500 ký tự, ghi vào `{{PROGRESS_LOG_PATH}}`, KHÔNG đánh thức Leader): sau mỗi bước lớn (`setup`, `scout`, `implement`, `test`, `commit`), chạy:
  `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs worker note --job {{JOB_DIR}} --round {{ROUND}} --text "<bước>: <trạng thái ngắn>"`
  (hoặc ghi thêm một dòng `<ISO time> <bước> <trạng thái>` vào `{{PROGRESS_LOG_PATH}}`).
<!-- if:adhoc_shortcut -->
- **Đường tắt 1 lệnh cho việc chỉ đọc (không sửa file, `STATUS: DONE`):** ưu tiên chạy ngay khi có kết quả. **QUAN TRỌNG:** KHÔNG gọi `write_file` tạo report trước, KHÔNG chạy `lint-report`, KHÔNG gọi `worker done` lần hai sau khi exit 0 — kết thúc chat 1 dòng ngay:
  `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs worker done --job '{{JOB_DIR_PS}}' --round {{ROUND}} --outcome succeeded --report '{{REPORT_PATH_PS}}' --no-files --summary '<1 câu kết luận <=160 ký tự>' --evidence '<lệnh→kết quả + vị trí>' --not-checked '<giới hạn hoặc không có>'`
  Dùng nháy đơn PowerShell `'...'` (escape nháy đơn bên trong thành `''`), không đưa bí mật/dữ liệu khách vào CLI; mặc định 1–3 `--evidence` câu ngắn đủ số đo + vị trí nếu đủ (đề yêu cầu nhiều case thì lặp đủ, không cắt bằng chứng) và 1–2 `--not-checked` câu ngắn (nêu rõ giới hạn còn thiếu hoặc `không có`).
- **Trường hợp khác** (có sửa file, cần trường đặc biệt như `verify`/`lessons`/`needsInput`, `--outcome failed`, phản hồi lỗi chi tiết, hoặc lệnh quá dài): ghi `{{REPORT_PATH}}` một lần theo mục `# Report`, rồi chạy cùng lệnh `worker done` trên **bỏ** `--no-files`/`--summary`/`--evidence`/`--not-checked` (chỉ phát `worker_done` khi hợp lệ; lỗi thì sửa đúng trường trong report rồi chạy lại; không dùng `validate-report`, không làm lại thao tác trên shop; `--outcome failed` chỉ khi không thể hoàn thành việc, xong việc có phát hiện lỗi vẫn dùng `succeeded` và liệt kê lỗi trong report). Exit 0 thì kết thúc chat 1 dòng.
<!-- endif -->
<!-- if:standard_done -->
- Đủ dữ liệu thì ghi report một lần rồi chạy đúng một lệnh dưới đây (**thay** bước tự kiểm riêng ở trên; chỉ phát `worker_done` khi hợp lệ; lỗi thì sửa đúng trường trong report rồi chạy lại; không dùng `validate-report`, không làm lại thao tác trên shop). Exit 0 thì kết thúc chat 1 dòng.
  `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs worker done --job "{{JOB_DIR}}" --round {{ROUND}} --outcome succeeded --report "{{REPORT_PATH}}"`
  (dùng `--outcome failed` chỉ khi không thể hoàn thành việc; xong việc có phát hiện lỗi vẫn dùng `succeeded` và liệt kê lỗi trong report).
<!-- endif -->
