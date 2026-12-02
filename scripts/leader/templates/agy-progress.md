# Nhật ký tiến độ (bắt buộc cho worker agy)

Sau mỗi bước lớn (vd: `setup`, `scout`, `implement`, `test`, `commit`), ghi thêm một dòng dạng `<ISO time> <bước> <trạng thái>` vào `{{PROGRESS_LOG_PATH}}` (ví dụ: `2026-12-02T15:45:00+07:00 implement started`) để Leader theo dõi trực tiếp trên `status`/`needs-me` và không đánh nhầm `stalled`.
