# Report (bắt buộc)
Ghi vào `{{REPORT_PATH}}` một lần khi đủ dữ liệu (không điều tra lại để kể lại). Mặc định chỉ dòng 1 `STATUS: DONE` | `STATUS: PENDING` | `STATUS: NEEDS_INPUT` | `STATUS: FAILED` + ĐÚNG MỘT khối ````json` `leader-report/1`, không prose (tối đa 1 câu ngoài JSON chỉ khi thực sự cần):
```json
{
  "schema": "leader-report/1",
  "status": "DONE",
  "job": "{{JOB}}",
  "key": "{{KEY}}",
  "round": {{ROUND}},
<!-- if:feedback -->
  "guard": { "issueId": "{{ISSUE_ID}}", "host": "{{HOST}}", "shop": "{{SHOP}}", "sheetId": "{{SHEET_ID}}", "checkedAt": "<ISO thời điểm guard dashboard theo id đã chạy>" },
  "dashboard": { "commentsAdded": 0, "stageBefore": "<Stage lúc guard>", "stageAfter": "<Stage đọc lại cuối vòng>" },
<!-- endif -->
  "summary": "<1 câu kết luận <=160 ký tự>",
  "files": ["..."],
  "evidence": ["lệnh→số đo + vị trí"],
  "notChecked": ["giới hạn còn thiếu"]
}
```
- Mỗi dữ kiện ghi đúng 1 lần, không tạo báo cáo thứ hai trong JSON: `summary` là 1 câu kết luận duy nhất ≤160 ký tự (không lịch sử, lập luận/đo đạc hay chép lại `evidence`); `evidence` dạng `lệnh→số đo + vị trí`, gộp chung ngữ cảnh, loại trừ/đề xuất nếu có chỉ 1 vế ngắn (việc đơn lẻ mặc định 1–3 dòng, tổng phần tự do ≤80–120 từ; đề yêu cầu chi tiết/nhiều case thì ghi đủ, không cắt bằng chứng); `notChecked` bắt buộc khi DONE, chỉ nêu giới hạn còn thiếu (không nhắc việc không được giao); `NEEDS_INPUT` kèm `"needsInput": {"question": "...", "options": ["...", "..."]}` (2-3 lựa chọn).
<!-- if:feedback -->
- Vòng này ghi sheet, push theme hay bàn giao QA: thêm các khối `sheet`, `handover`, `themeRole`, `devSplit`, `rollback` đúng mẫu và quy tắc trong đề vòng 1 `{{FIRST_PROMPT}}`.
<!-- endif -->
- Tự kiểm đúng một lệnh: đề có mục `worker done` thì dùng lệnh đó; không có thì chạy `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs lint-report --file "{{REPORT_PATH}}" --job "{{JOB_DIR}}" --round {{ROUND}} --kind {{KIND}}` (exit 0 mới hợp lệ; KHÔNG chạy `validate-report`), xong kết thúc chat 1 dòng.
