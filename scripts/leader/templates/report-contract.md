# Report (bắt buộc)
Ghi report vào `{{REPORT_PATH}}` (đúng đường dẫn này). Dòng 1 chính xác: `STATUS: DONE` | `STATUS: PENDING` | `STATUS: NEEDS_INPUT` | `STATUS: FAILED`, rồi tóm tắt ngắn (≤600 ký tự) và ĐÚNG MỘT khối ````json`:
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
  "summary": "...",
  "files": ["..."],
  "evidence": ["số đo/đầu ra thật của lệnh đã chạy"],
  "notChecked": ["..."]
}
```
- `notChecked` bắt buộc khi DONE; `NEEDS_INPUT` kèm `"needsInput": {"question": "...", "options": ["...", "..."]}` (2-3 lựa chọn).
<!-- if:feedback -->
- Vòng này ghi sheet, push theme hay bàn giao QA: thêm các khối `sheet`, `handover`, `themeRole`, `devSplit`, `rollback` đúng mẫu và quy tắc trong đề vòng 1 `{{FIRST_PROMPT}}`.
<!-- endif -->
- Tự kiểm đúng một lệnh: đề có mục `worker done` thì dùng lệnh đó; không có thì chạy `node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs lint-report --file "{{REPORT_PATH}}" --job "{{JOB_DIR}}" --round {{ROUND}} --kind {{KIND}}` (exit 0 mới hợp lệ; KHÔNG chạy `validate-report`).
