# Job dependencies (`job.json.deps`)

Phụ thuộc giữa các Leader job để chặn `dispatch --kind work` khi job tiên quyết chưa xong.

- **Hợp đồng dữ liệu (`job.json.deps`)**: `string[]` chứa các đường dẫn tuyệt đối chuẩn hóa tới thư mục job phải hoàn thành trước. Job cũ không có trường `deps` được coi là sẵn sàng (`ready: true`).
- **Trạng thái "xong"**: `state ∈ { verified, user-approved, closed }`. Mọi trạng thái khác (hoặc thư mục bị xóa `missing` / `job.json` hỏng `unreadable`) đều tính là đang chặn.
- **Khởi tạo kèm phụ thuộc**: `LJ init ... --after <jobDir>` (lặp được nhiều lần cho cả `feedback` và `adhoc`). Kiểm tra tồn tại `job.json` trước khi tạo thư mục job (sai -> exit 2).
- **Quản lý phụ thuộc**: `LJ deps --job DIR [--add <jobDir>]... [--remove <jobDir>]...`
  - Không truyền `--add`/`--remove`: xem danh sách `deps`, `ready`, `blocking` (chạy được ở mọi state).
  - Có `--add`/`--remove`: chỉ sửa được khi job đang `open` (khác `open` -> exit 4). Phát hiện tự phụ thuộc hoặc vòng lặp bắc cầu khi thêm -> exit 2, không ghi file. `--remove` gỡ được cả dep đã bị xóa khỏi đĩa.
- **Chặn lúc dispatch**: `LJ dispatch --kind work` (bao gồm vòng 1 mặc định) từ chối exit 4 với dòng `next:` liệt kê các dep đang chặn. Truyền `--ignore-deps --reason "<why>"` để vượt (thiếu `--reason` -> exit 2); lý do và danh sách `blocking` được lưu vào `round.ignoreDeps`. `followup`, `review`, `close` không bị chặn.
- **`LJ next --job DIR`**: với job đang `open` có dep chưa xong, trường `blocking`, `blockingDeps` và `next` liệt kê chi tiết các dep đang chặn cùng lệnh kiểm tra hoặc vượt `--ignore-deps`.
- **Module dùng lại (`E:/Work/apps/AntiFan/scripts/leader/job-deps.mjs`)**: export `depState(jobDir) -> { ready: boolean, blocking: Array<{ job, state, jobDir }> }` (cùng `DONE_DEP_STATES`, `findCycle`, `canonDir`) để `lj-ready` và các script khác dùng chung.
