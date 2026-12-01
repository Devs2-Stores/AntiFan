# Hỏi Leader giữa vòng (không dừng lượt)

Khi đang làm mà gặp điểm mơ hồ nhỏ, cần chọn giữa các phương án hoặc cần xác nhận nhanh mà không muốn kết thúc lượt và mất ngữ cảnh, gọi đúng một dòng bash (không nối lệnh):

`node E:/Work/apps/AntiFan/scripts/leader/ask-leader.mjs --job {{JOB_DIR}} --text "<câu hỏi ngắn, rõ ngữ cảnh>" --option "<lựa chọn 1>" --option "<lựa chọn 2>" --timeout-min 10`

- `--option`: lặp lại cho từng lựa chọn (có thể bỏ qua nếu là câu hỏi mở).
- `--timeout-min N`: tùy chọn, mặc định chờ tới khi có câu trả lời; đặt timeout của tool bash dài hơn `--timeout-min`.
- **Exit 0**: stdout in một dòng JSON `{"id","text","choice?","answeredBy","answeredAt"}` — áp dụng câu trả lời và làm tiếp ngay trong vòng hiện tại.
- **Exit 3** (hết giờ): ghi `STATUS: NEEDS_INPUT` (kèm khối `needsInput`) vào `{{REPORT_PATH}}` rồi dừng lượt.
- Không bao giờ dùng tool `ask` tương tác. Vướng lớn, lệch guard hoặc bị hook từ chối vẫn ghi `STATUS: NEEDS_INPUT` và dừng ngay.
