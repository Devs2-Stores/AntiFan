<!-- leader-brief:start -->
# Cách làm vòng này (Leader chọn mức {{BRIEF}})
<!-- if:fast -->
- Việc cơ học, cách làm đã rõ: làm ĐÚNG các bước phần "Việc" nêu, không khảo sát thêm, không refactor, không sửa ngoài phạm vi.
- Chỉ đọc những file phần "Việc" nêu (gộp vào một lượt đọc); lệnh kiểm là lệnh đề bài nêu, không có thì một lệnh hẹp nhất phủ chỗ sửa.
- Gặp chỗ cần suy luận rộng (nguyên nhân chưa rõ, nhiều cách sửa, phải đụng file khác): DỪNG, ghi `STATUS: NEEDS_INPUT` nêu đúng chỗ vướng; Leader giao lại ở mức sâu hơn.
<!-- endif -->
<!-- if:standard -->
- Nguyên nhân hoặc cách làm đã biết: đọc đúng các file liên quan trong một lượt, sửa nhỏ nhất đúng chỗ, chạy kiểm tra hẹp nhất phủ chỗ sửa.
- Không mở rộng phạm vi: lỗi khác thấy được ghi vào `notChecked`, không tự sửa.
- Hai lần thử vẫn không qua: dừng, ghi `STATUS: FAILED` hoặc `STATUS: NEEDS_INPUT` kèm bằng chứng, không thử tiếp kiểu khác.
<!-- endif -->
<!-- if:deep -->
- Việc cần suy luận sâu: tìm và CHỨNG MINH nguyên nhân gốc (code, log, số đo) trước khi sửa; ghi giả thuyết đã loại vào report.
- Việc nhiều file: lên kế hoạch ngắn rồi sửa tận gốc, cập nhật mọi chỗ gọi bị ảnh hưởng trong cùng lượt sửa.
- Kiểm tra: test hẹp của phần sửa trước, rồi test của chỗ gọi khi đổi hợp đồng dùng chung.
<!-- endif -->
- Tốc độ (mọi mức): gộp các lệnh đọc/tìm độc lập vào một lượt, không đọc lại file vừa đọc, không in log dài vào hội thoại (lọc bằng `rg`, đọc theo dòng), không quét đệ quy `~/.gemini` hoặc `~/.omp` (đọc thẳng `SKILL.md` theo 3 thư mục gốc `skills`/`managed-skills`). Hội thoại càng dài thì mỗi lượt càng chậm.
- Đủ dữ liệu thì viết report một lần theo mẫu gọn (không điều tra lại để kể lại, không tạo báo cáo thứ hai trong JSON), tự kiểm rồi kết thúc chat 1 dòng; không chờ, không hỏi lại.
<!-- leader-brief:end -->
