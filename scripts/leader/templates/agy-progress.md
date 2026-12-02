# Nhật ký tiến độ & giao thức worker (bắt buộc cho worker agy)

- Ghi chú tiến độ (≤500 ký tự, ghi vào `{{PROGRESS_LOG_PATH}}`, KHÔNG đánh thức Leader): sau mỗi bước lớn (`setup`, `scout`, `implement`, `test`, `commit`), chạy:
  `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs worker note --job {{JOB_DIR}} --round {{ROUND}} --text "<bước>: <trạng thái ngắn>"`
  (hoặc ghi thêm một dòng `<ISO time> <bước> <trạng thái>` vào `{{PROGRESS_LOG_PATH}}`).
- Khi hoàn thành và đã ghi report vào `{{REPORT_PATH}}`, báo hoàn tất (tự kiểm `lint-report` và phát sự kiện `worker_done` vào hộp thư `inbox.jsonl` của Leader):
  `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs worker done --job {{JOB_DIR}} --round {{ROUND}} --outcome succeeded --report {{REPORT_PATH}}`
  (dùng `--outcome failed` chỉ khi không thể hoàn thành việc; xong việc có phát hiện lỗi vẫn dùng `succeeded` và liệt kê lỗi trong report).
