# Playbook Chạy Đêm, Automation Native & Tinh Hoa AGY / Swarm

Tài liệu chuẩn hóa cách Leader vận hành các phiên chạy đêm, chuông hẹn giờ (`once@`), cơ chế zero-credit `precheck`, retry thông minh, cổng tài nguyên RAM 16 GB và các mẫu phối hợp đa tác vụ **thuần AntiFan**.

---

## 1. Lịch Một Lần (`once@` Bells) & Chọn Đúng Loại Action

### Soát toàn bộ Automations (chỉ đọc)

Giao kiểm kê theo **id**, kể cả lịch tắt và lịch nhập từ Orca. Lấy `anti.automation.list`, `anti.automation.runs` từng id và đối chiếu sổ hàng đợi. Ghi giờ lấy mẫu, múi giờ, giới hạn lịch sử và số dòng thực đọc. Không sao chép prompt, đường dẫn riêng hay bí mật vào báo cáo. **Không bấm Chạy ngay**: mặc định lệnh thủ công có thể bỏ qua `precheck`. Không bật, đổi lịch, xoá hay thử lại giao dịch khi chỉ được yêu cầu kiểm tra.

| Dấu hiệu | Bằng chứng bắt buộc |
|---|---|
| `queued`, 0 ms | Ghép `ticketId` → `status` → `result.runId` và `result.status`; phân biệt còn chờ, đã chạy, hết hạn và thiếu dữ liệu. Không đếm lần xếp hàng là một lần chạy. |
| `ok` nhưng thiếu sản phẩm | Đọc `exitCode`, cả hai luồng log, dấu cắt log và sản phẩm đầu ra. Chuỗi lệnh dùng `&` có thể trả mã của lệnh cuối. Tách “tiến trình OK” khỏi “nghiệp vụ đạt”. |
| `failed`, `timeout`, `missed`, `skipped_precheck` | Tách lỗi đầu vào, bỏ qua có chủ đích, script hỏng, quá giờ và áp lực máy. Kiểm `retryCount`, `nextRetryAt`, hạn và tác dụng phụ trước mọi đề xuất chạy lại. |
| Lịch cũ hoặc trùng | So lịch + đích + hành động, không chỉ tên. Kiểm `cwd`, executable, precheck, định danh pane, phụ thuộc Orca còn sót, lịch quá hạn và lịch tương lai đang tắt. Không tự phục hồi lịch có tác dụng ra ngoài. |

Khi được duyệt sửa lịch, kiểm lại `enabled` và hạn trước khi thực thi cả vé cũ. AGY `agent-turn` yêu cầu `agentTurn.model` là `gemini-4-neon-high` và lệnh phát ra có `--model gemini-4-neon-high`; không gửi `terminal-prompt` tới pane khác model hoặc chưa xác minh.

AntiFan Automation hỗ trợ đầy đủ lịch lặp (`cron` 5 trường, `hourly`, `daily`, `weekdays`, `weekly`, `@HH:MM`) và **chuông một lần (`once@`)**:

| Biểu thức lịch | Ý nghĩa | Khi nào dùng |
|---|---|---|
| `once@YYYY-MM-DD HH:MM` | Bắn đúng 1 lần theo giờ máy local | Hẹn sáng hôm sau (`06:30`), hẹn mốc retry quota theo giờ cụ thể |
| `once@<ISO-8601>` | Bắn đúng 1 lần theo mốc ISO cố định | Lịch xuất/nhập liên hệ thống, không lệch múi giờ |
| `once:+<N>m` / `once:+<N>h` | Resolve thành timestamp cố định khi lưu | Chuông kiểm tra lại sau 15 phút / 2 giờ |

- Đặt `notAfter` **sau** giờ hẹn, chừa đủ thời gian cho nhịp scheduler, hàng đợi và retry trong phạm vi đã duyệt. Ví dụ hẹn 06:30, hạn 06:45 cùng múi giờ. Nếu hai mốc bằng nhau, tick trễ 1 ms đã có thể hết hạn trước khi chạy.
- `once@` mặc định tự tắt sau thành công, trừ khi `autoDisableOnSuccess: false`. Hết hạn được xét riêng. Không suy ra kết quả từ nút bật/tắt; đối chiếu vé đã xếp hàng.

### Chọn Action Theo Chi Phí RAM (Máy 16 GB)

| `actionKind` | Chi phí RAM thêm | Khi nào dùng |
|---|---:|---|
| **`terminal-prompt`** | **0 MB** | **Ưu tiên số 1** để đánh thức pane Leader hoặc worker đang mở (gửi prompt thẳng vào session sống qua `sessionId` / `projectId` / `labelMatch`). |
| **`shell`** | ~20–60 MB | Script kiểm tra, backup, dọn dẹp, quét log, precheck độc lập không cần AI. |
| **`agent-turn`** | ~300–600 MB | Chạy phiên CLI headless (`agy` / `omp` / `claude` / `codex`) khi không có pane sẵn; luôn đi qua `SpawnQueue` (tự xếp hàng theo RAM-gate 16 GB). |

---

## 2. Mẫu Zero-Credit `precheck` (0 Token Khi Chưa Có Việc)

Không bao giờ đánh thức AI hay spawn `agent-turn` mù quáng theo lịch. Mọi automation chạy đêm hoặc định kỳ bắt buộc gắn **`precheck`** nhẹ (timeout `30–60s`):

- **Hợp đồng:** `precheck` chỉ chạy lệnh cục bộ rẻ (kiểm file, kiểm quota, kiểm trạng thái git/API, kiểm RAM).
  - Nếu **có việc & đủ điều kiện** → `precheck` thoát mã `0` → automation mới chạy `command` / `terminal-prompt` / `agent-turn`.
  - Nếu **chưa có việc / chưa đủ điều kiện** → `precheck` thoát mã khác `0` (hoặc in `SKIP` / `NO_WORK`) → automation ghi trạng thái `skipped_precheck`, **tốn 0 credit AI và 0 MB RAM worker**.
- **Kho script precheck tái sử dụng (`E:\Work\.antifan-data\scripts\`):**
  - `agy-quota-precheck.mjs`: kiểm tra quota AGY trước khi đánh thức worker AGY.
  - `bell-precheck.mjs`: kiểm tra điều kiện chuông hẹn trước khi gửi prompt.
  - `kaizen-precheck.mjs`: kiểm tra có việc tồn/thay đổi cần xử lý trước khi chạy lượt kaizen.
  - `cleanup-precheck.mjs`: chỉ chạy dọn ổ/cache khi vượt ngưỡng dung lượng.
- **Mẹo tiết kiệm CPU khi nhàn rỗi:** không bao giờ viết vòng lặp `sleep` trong shell hay polling dày; dùng `once@` / `cron` + `precheck` để main process hoàn toàn ngủ giữa các mốc.

---

## 3. Retry & Backoff Thông Minh (`retryPolicy`)

Dùng `retryPolicy` khi job chạy đêm có thể gặp lỗi tạm thời (hết quota tạm thời, rate limit `429`, kẹt RAM-gate, chờ precondition):

```json
{
  "retryPolicy": {
    "maxRetries": 4,
    "backoffMinutes": [5, 15, 30, 60],
    "retryOnPatterns": ["QUOTA", "429", "RATE_LIMIT", "RAM_GATE", "PRECONDITION_WAIT", "TIMEOUT"]
  }
}
```

- Gắn `deadlineIso` theo **hạn thực đã duyệt** trước khi dùng chính sách này. Khi lỗi khớp `retryOnPatterns`, còn lượt và mốc tiếp theo nằm trong cả `deadlineIso` lẫn `notAfter`, kiểm `nextRetryAt` trong dữ liệu lưu. Không tự retry hành động bên ngoài nếu chưa xác định lần trước có thành công không.
- Khi chạy thành công: `retryCount` tự reset về `0`.
- Khi hết lượt hay quá hạn, kiểm lịch sử rồi báo `Needs-You` kèm bằng chứng. Không giả định thẻ đã được gửi.
- **Ngoại lệ Shopify:** nếu `agent-turn` Shopify dùng model OMP đã được chủ duyệt gặp hết quota hoặc `429`, dừng và báo; không tự đổi model.

---

## 4. Cổng Tài Nguyên Máy 16 GB RAM (Hard Invariants)

Mọi lệnh spawn worker, automation `agent-turn` hoặc fan-out nhiều subagent phải tuân thủ `machine-pressure-probe` (sàn cứng `2048 MB` không thể hạ bằng config/env):

- **Công thức kiểm RAM:**
  `freeMb - inFlightReservedMb - estimatedMb >= 2048 MB`
- **Ước lượng chuẩn từng loại worker:**
  - `agy` / `omp`: **600 MB** (`requiredFreeMb >= 2648 MB`)
  - `subagent`: **300 MB** (`requiredFreeMb >= 2348 MB`)
  - `automation`: **256 MB** (`requiredFreeMb >= 2304 MB`)
  - `shell`: **128 MB** (`requiredFreeMb >= 2176 MB`)
- **Ngưỡng kèm theo:** `CPU < 90%`, `event-loop lag <= 250 ms`, `commit free >= 512 MB`.
- **Quy tắc thực chiến khi chạy đêm trên máy 16 GB:**
  1. Bắt đầu với một worker; chỉ tăng lên 2–3 khi có dư tài nguyên. `LEADER_MAX_LIVE_WORKERS` (mặc định 8 mỗi Leader) là trần, không phải chỉ tiêu.
  2. Chạy **1 canary trước** nếu chuẩn bị fan-out lớn (ví dụ audit nhiều trang / build nhiều module).
  3. **Xong là đóng pane ngay:** để `leader-fleet-host` tự đóng worker sau `RELEASE_GRACE_MS` (2 phút) hoặc gọi `node E:/Work/apps/AntiFan/scripts/leader/close-worker.mjs <terminalId>` ngay sau khi kiểm chứng xong — không để pane idle ngậm 300–600 MB RAM qua đêm.
  4. Không chạy đồng thời 2 tiến trình `npm run compile` / `tsc` hay `vite build` nặng; gom compile tập trung về cuối wave.

---

## 5. Ranh Giới An Toàn Chạy Đêm & Thẻ `Needs-You` 1-Tap

### Được Phép Tự Chạy Khi Chủ Đi Ngủ
- Audit chỉ đọc, rà soát code/log/receipt, chạy unit test cục bộ cô lập trong `%TEMP%` hoặc thư mục scratch.
- Tối ưu code / sửa bug đã được chốt phạm vi rõ trên nhánh/worktree an toàn (chưa deploy prod).
- Tổng hợp báo cáo buổi sáng, xuất dữ liệu backup, tạo bản nháp (draft) nội dung/tài liệu.
- Dọn cache/temp tái tạo được theo runbook an toàn.

### Bắt Buộc Dừng & Đẩy `Needs-You` (Cấm Tự Quyết Đêm)
- Deploy production, `theme publish`, xóa dữ liệu thật/repo/DB, `git push --force`, `theme delete`.
- Hành động tốn tiền / API trả phí vượt hạn mức chưa duyệt.
- Mọi bước dính CAPTCHA / Cloudflare Turnstile / đăng nhập OTP cần người thao tác trực tiếp.
- Đăng bài/bình luận công khai lên mạng xã hội, gửi email/tin nhắn ra ngoài cho khách hàng.
- Gặp lỗi cấu trúc ngoài phạm vi được giao hoặc cần chọn giữa nhiều hướng thay đổi kiến trúc lớn.

### Khuôn Thẻ `Needs-You` 1-Tap Chuẩn
Mỗi khi cần chủ máy quyết định, dừng sạch và xuất đúng cấu trúc ngắn gọn để chủ bấm chọn trong 5 giây:

```markdown
STATUS: NEEDS_INPUT
stop: <destructive | scope | money | unexplained | prereq>

**Cần quyết:** <1 câu nêu rõ nút thắt>
**Bối cảnh & bằng chứng:** <1–2 dòng kèm đường dẫn file/log>
**Lựa chọn:**
1. (Recommended) <Phương án an toàn nhất + hệ quả>
2. <Phương án thay thế + hệ quả>
3. Giữ nguyên / bỏ qua hạng mục này
```

---

## 6. Tinh Hoa AGY / Swarm Best Practices Cho Leader & Workers

Áp dụng trực tiếp các kỷ luật vận hành đã chứng minh hiệu quả trong AGY Swarm vào mọi phiên Leader AntiFan:

1. **Checklist Sống (Source of Truth):**
   - Trước khi triển khai tác vụ nhiều bước (3–8 bước), chốt danh sách bước ngắn gọn dạng mệnh lệnh và cập nhật trạng thái (`pending → in_progress → done`) mỗi lần chuyển pha.
   - Khi hoàn thành mỗi bước, tóm tắt 1–2 câu đã làm gì và bước tiếp theo là gì.
2. **Phân Vùng Sở Hữu File Tuyệt Đối (Zero File-Collision Waves):**
   - Khi chạy nhiều worker song song (Wave 1), **tuyệt đối không để 2 worker sửa chung một file**.
   - Ghi tường minh trong brief: `PHẠM VI ĐƯỢC SỬA` và `TUYỆT ĐỐI KHÔNG SỬA`.
   - Cuối Wave 1, mỗi worker công bố danh sách file đã sửa + contract hàm/types mới để Wave 2 (wiring/UI) và Wave 3 (compile + E2E + QA độc lập) nối vào sạch sẽ.
3. **Giao Tiếp Gọn & Peer-to-Peer Handoff:**
   - Không gửi tin chào hỏi hay xác nhận rỗng ("đã nhận", "sẵn sàng"). Mỗi tin báo phải là **kết quả có số liệu/đường dẫn**, **câu hỏi chặn**, hoặc **bàn giao hành động cụ thể**.
   - Trên luồng nhiều bước (`Author → QA độc lập → Leader`), chỉ đánh thức đúng vai trò hành động kế tiếp; chỉ báo Leader khi có sản phẩm hoàn chỉnh hoặc gặp blocker cần quyết định.
4. **Verification Before Completion (Đo Trước & Sau):**
   - Mọi tối ưu hiệu năng/RAM phải có số đo **trước & sau** trên cùng kịch bản; tối ưu nào đo ra chậm hơn hoặc không có lợi ích thực tế phải bỏ/chỉnh lại ngay.
   - Mọi sửa code phải chạy lại đúng test liên quan trước khi báo `[done]` (không tin vào "nhìn code thấy đúng").
   - Luôn tách rõ 3 nhóm trong báo cáo sáng cho chủ máy: **`Đã làm & đã kiểm | Đã làm chưa kiểm | Chưa làm (lý do)`**.
5. **Tách Luồng Xác Minh Độc Lập:**
   - Worker viết code không tự cấp dấu `PASS` cuối cùng cho các thay đổi lớn/UI: gọi thêm 1 worker QA độc lập theo `references/qa-taste-judge.md` trước khi chốt bàn giao.
