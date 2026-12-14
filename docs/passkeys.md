# Passkey trong AntiFan

Hướng dẫn cho chủ máy: dùng passkey để đăng nhập Shopify (và mọi trang web khác) ngay trong tab AntiFan, không còn hộp thoại Windows Security "Insert your security key into the USB port".

## Vì sao trước đây không dùng được

- Trên Windows, Electron chuyển mọi yêu cầu passkey cho Windows, mà Windows chỉ biết Windows Hello và khoá bảo mật USB. Nên tab AntiFan chỉ hiện hộp thoại Windows Security.
- Passkey tạo trong Chrome nằm trong Google Password Manager. Google không cho xuất passkey ra ngoài, nên AntiFan không đọc được passkey đó. Đây là giới hạn của Google, không sửa được ở phía AntiFan.

## AntiFan làm gì bây giờ

AntiFan có kho passkey riêng. Khi một trang web muốn tạo hoặc dùng passkey, AntiFan hỏi chủ máy trong một hộp thoại của chính AntiFan trước, rồi mới làm:

- **Tạo passkey:** hộp thoại "AntiFan — Tạo passkey" có 3 lựa chọn: **Lưu passkey trong AntiFan**, **Dùng Windows Hello / khoá bảo mật USB** (đường cũ), **Huỷ**.
- **Đăng nhập:** hộp thoại "Đăng nhập … bằng passkey của AntiFan" liệt kê các tài khoản AntiFan đang giữ cho trang đó. Bấm tên tài khoản là đăng nhập xong. Nút Windows Hello / khoá USB vẫn còn trong hộp thoại.
- **Chưa có passkey cho trang đó:** AntiFan hiện hộp thoại giải thích cách thêm passkey, kèm nút Windows Hello / khoá USB.

Không có passkey nào được tạo hay dùng mà không qua cú bấm của chủ máy trong hộp thoại đó, kể cả khi agent đang điều khiển tab.

## Chuyển đăng nhập Shopify sang passkey AntiFan

Làm một lần cho mỗi tài khoản Shopify:

1. Mở `accounts.shopify.com` trong tab AntiFan. Ở màn "Verify with your passkey", bấm **Verify**: AntiFan báo chưa có passkey cho trang này. Bấm **Đóng**.
2. Đăng nhập bằng cách khác: chọn "Can't use your passkey? Recover your account", hoặc mật khẩu và mã gửi qua email. Các bước này do Shopify quyết định.
3. Vào phần bảo mật của tài khoản Shopify (Security), mục Passkeys, chọn thêm passkey. Tên nút có thể khác chút tuỳ giao diện Shopify lúc đó.
4. Hộp thoại "AntiFan — Tạo passkey" hiện ra, ghi `accounts.shopify.com` (hoặc `shopify.com`) và email tài khoản. Bấm **Lưu passkey trong AntiFan**.
5. Shopify hiện passkey mới trong danh sách. Từ lần sau, bấm **Verify** ở màn passkey, chọn tài khoản trong hộp thoại AntiFan là đăng nhập xong.

Passkey Google Password Manager cũ vẫn còn trên tài khoản Shopify và vẫn dùng được trong Chrome. Hai passkey chạy song song.

## Quản lý passkey

Bấm nút **⋮** ở góc phải thanh công cụ của cửa sổ dự án, chọn **Quản lý passkey (Passkey Vault)**. Cửa sổ nào còn thanh menu thì mục này cũng nằm ở **Tools → 🔐 Quản lý passkey (Passkey Vault)**.

- Liệt kê passkey AntiFan đang giữ: trang, tài khoản, ngày tạo, ngày dùng lần cuối.
- Bấm một passkey để xoá (có hỏi lại). **Xoá tất cả** cũng hỏi lại.
- Sau khi xoá trong AntiFan, nên xoá luôn passkey đó trong phần bảo mật của tài khoản trên trang web.

## Giới hạn cần biết

- **Chỉ nằm trên máy này.** Passkey được Windows mã hoá (DPAPI) theo tài khoản Windows hiện tại, lưu ở `<thư mục cấu hình AntiFan>/passkey-vault.json`. Cài lại Windows, đổi tài khoản Windows hoặc sang máy khác là mất passkey. Luôn giữ một cách đăng nhập khác cho mỗi tài khoản (mật khẩu, mã email, passkey Chrome).
- **Không đồng bộ** giữa các máy, không nhập được passkey từ Chrome hay điện thoại.
- Trang đăng nhập nằm trong iframe của trang khác không có hộp thoại AntiFan, vẫn đi đường Windows cũ.
- Trang Google (accounts.google.com, youtube.com…) giữ nguyên đường cũ, vì Google kiểm tra trình duyệt có bị can thiệp hay không.
- Nếu Windows không cho mã hoá (safeStorage không sẵn sàng), AntiFan không lưu gì và để Windows xử lý như trước.
- Nếu file `passkey-vault.json` hỏng hoặc do bản AntiFan mới hơn ghi, AntiFan không ghi đè nó: file được đổi tên thành `passkey-vault.json.corrupt-<thời điểm>` để còn cứu lại, và kho bắt đầu trống. Nếu không đổi tên được (file đang bị khoá), lần chạy đó AntiFan không lưu passkey mới và để Windows xử lý.
