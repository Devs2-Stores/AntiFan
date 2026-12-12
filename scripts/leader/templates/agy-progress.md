# Nhật ký tiến độ & giao thức worker (bắt buộc cho worker agy)

- **Cấm quit/restart/kill app AntiFan:** TUYỆT ĐỐI KHÔNG tự quit/restart/kill app AntiFan (`electron.exe`, main process, `daemon-host`), không chạy `scripts/antifan-restart*.ps1` (trừ `-DryRun`/`-ReportInFlightOnly`), không gửi `--antifan-quit-request`/`--antifan-force-quit-request`, không `Stop-Process`/`taskkill`/`kill` vào `electron.exe` hay PID main/daemon khi chủ chưa duyệt rõ; cần restart để áp dụng thì ghi `STATUS: NEEDS_INPUT` "cần restart app AntiFan để áp dụng".
- Ghi chú tiến độ (≤500 ký tự, ghi vào `{{PROGRESS_LOG_PATH}}`, KHÔNG đánh thức Leader): sau mỗi bước lớn (`setup`, `scout`, `implement`, `test`, `commit`), chạy:
  `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs worker note --job {{JOB_DIR}} --round {{ROUND}} --text "<bước>: <trạng thái ngắn>"`
  (hoặc ghi thêm một dòng `<ISO time> <bước> <trạng thái>` vào `{{PROGRESS_LOG_PATH}}`).
- Chỉ một lệnh sau khi ghi xong report. Với AGY, lệnh dưới **thay** bước tự kiểm riêng ở trên: chạy cùng bộ kiểm tra theo job và vòng, chỉ phát `worker_done` khi hợp lệ. Nếu báo lỗi, sửa đúng trường trong report rồi chạy lại; không dùng `validate-report`, không làm lại thao tác trên shop.
  `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs worker done --job "{{JOB_DIR}}" --round {{ROUND}} --outcome succeeded --report "{{REPORT_PATH}}"`
  (dùng `--outcome failed` chỉ khi không thể hoàn thành việc; xong việc có phát hiện lỗi vẫn dùng `succeeded` và liệt kê lỗi trong report).
