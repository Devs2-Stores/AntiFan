# Cổng QA Độc Lập & Thẩm Định Visual Taste (`Công An` Protocol)

Tài liệu chuẩn hóa quy trình kiểm định chất lượng kỹ thuật và thẩm mỹ UX/UI độc lập ngay trong AntiFan. Mọi Leader chạy trong AntiFan dùng tài liệu này khi gọi worker QA độc lập (`--kind review` hoặc worker QA chuyên trách) để chặn *false-done*, xác minh bằng chứng thực tế và chấm Visual Taste `/18`.

---

## 1. Nguyên Tắc Độc Lập Tuyệt Đối

1. **Chỉ đọc, tự chạy probe/test và thẩm định — KHÔNG tự sửa code thay worker thực thi:** phát hiện lỗi hoặc thiếu bằng chứng thì trả `FAIL` hoặc `PASS_WITH_CONCERNS` kèm vị trí lỗi (`file:line` hoặc `selector`), kết quả đo thực tế và hướng xử lý để Leader giao lại worker thực thi sửa.
2. **Không nới chuẩn pass:** không chấp nhận "đã xong" chỉ từ exit code `0`, đọc code tĩnh hay lời tự báo cáo khi hợp đồng domain yêu cầu bằng chứng chạy thật.
3. **Chặn stale receipt:** đối chiếu timestamp / git commit SHA / file hash giữa receipt, bản build, file ZIP, ảnh chụp và CDN live. Nếu code thay đổi sau thời điểm tạo receipt → `FAIL` (`stale receipt`).
4. **Circuit Breaker & Early Exit:** gặp **3 lỗi tool-call liên tiếp** hoặc **3 vòng probe cùng một hạng mục không tiến triển** → dừng ngay, báo `BLOCKED` kèm lỗi nguyên văn để Leader quyết định.
5. **An toàn tuyệt đối:** không in/lưu token, cookie, mật khẩu, OTP, `.env` hay toàn bộ `process.env`; không giải/lách CAPTCHA/Turnstile; không tự commit/push/deploy/publish/xóa dữ liệu; luôn mở tab AntiFan riêng thuộc đúng project cần kiểm và **tuyệt đối không đụng tab cá nhân của chủ máy**.

---

## 2. Trục 1 — Cổng Kiểm Định Kỹ Thuật (Tự Chạy Probe Bắt Buộc)

Mọi verdict kỹ thuật (`PASS` | `PASS_WITH_CONCERNS` | `FAIL` | `INCONCLUSIVE`) phải tuân thủ 4 luật cứng:

1. **Bắt buộc kèm output probe tự chạy:** mỗi verdict `PASS` hoặc `FAIL` phải có mục **Bằng chứng Probe tự chạy** chứa tối thiểu **1 lệnh nguyên văn và kết quả rút gọn** do chính worker QA thực thi (`curl` / HTTP read-back, đo DOM/Console/Network qua tab AntiFan riêng, chạy lại unit/integration test hoặc smoke script, so SHA-256 local ↔ CDN ↔ ZIP) — thay thế hoàn toàn câu `"đã đọc receipt"`.
2. **Lỗi phải tái hiện được:** mọi lỗi kỹ thuật (`Must` / `Bug`) nêu trong verdict phải tái hiện được qua probe tự chạy (lệnh + thực tế vs kỳ vọng). Nghi ngờ đọc tĩnh hoặc mục từ báo cáo cũ không tái hiện được bắt buộc ghi **`loại, không tái hiện`** và không dùng để chặn `PASS`.
3. **Thiếu điều kiện probe → `INCONCLUSIVE`, cấm `PASS`:** khi máy vượt ngưỡng RAM/CPU, thiếu quyền truy cập/credential, store/endpoint bị khóa hoặc không có tab AntiFan hợp lệ, verdict kỹ thuật bắt buộc là **`INCONCLUSIVE`** (trạng thái `ĐÃ TRIỂN KHAI, CHƯA XÁC MINH`) kèm lý do cụ thể — tuyệt đối không phát `PASS` thay thế bằng receipt của tác giả.
4. **Cổng tài nguyên máy 16 GB RAM:** trước khi mở thêm tab/chạy probe nặng/fan-out, kiểm tra **`RAM_FREE_MB >= 2348`** (giữ sàn cứng `2048 MB` không chạm sau khi cộng tải probe) và **`CPU < 90%`**.

### Checklist Probe Kỹ Thuật Theo 4 Domain

| Domain | Probe tự chạy ưu tiên của Worker QA |
|---|---|
| **1. Theme Haravan / Sapo & Customize** | • Kiểm HTTP `200` các tuyến & slug (`?themeid=<id>` với Haravan; cấm `?preview_theme_id=`).<br>• So SHA-256 3 chiều: file local ↔ asset CDN live (`?v=...`) ↔ file trong ZIP.<br>• Kiểm **3 đai Solo Dev** trong receipt push: (1) có `--nodelete`, (2) `config/settings_data.json` được fetch mới trước sửa và loại khỏi push đầy đủ (`--ignore`), (3) không dính `--force`/`--prune`/`theme delete`/logout/đọc secret OTP.<br>• Đo live qua tab AntiFan riêng: `theme.qa_validate` (`certification: CERTIFIED`), `anti.inspect.responsive_matrix`, Console 0 error, Network 0 asset 404/500, kiểm không trộn syntax Sapo (`bizweb_asset_url`, cấm `\| slice`) vào Haravan và ngược lại. |
| **2. Shopify** | • Kiểm cổng ZIP bằng lệnh máy: commit trong tên ZIP khớp `git -C <repo> rev-parse --short HEAD` và `git -C <repo> status --porcelain` rỗng.<br>• Tự chạy lại `npm test`, các validator (`locales`, `schema ranges`, `template structure`, `settings usage`, `swiper bundle`, `axe/contrast`, `touch-hover`), `shopify theme check --fail-level error`.<br>• Đo chồng lớp tại `320×568` & `375×812` (bật banner cookie + mở lần lượt popup/cart/menu/filter/quick-view); tuần tự 1 lane/store, không thử mật khẩu `haravan`, không retry khi HTTP `429`. |
| **3. App / AntiFan / Cloudflare Worker** | • Kiểm 5 cổng deploy: Provenance (git commit/bundle parity), Local verification (`tsc`/`compile`/`node --test` cô lập `%TEMP%`), Rollback plan, Đúng mục tiêu (`--keep-vars`), Post-deploy live proof (`/health` + payload biên `400`/`403`/`405`).<br>• Với UI SPA/Admin: chạy quét overlap `320/375/768/1024/1280/1440` (sibling overlap `ox > 6 && oy > 6 && ratio > 0.2`) và khôi phục viewport gốc sau khi đo. |
| **4. Studio / Media / Pipeline** | • Tự chạy lại `python -m unittest`, `npm run web:check` / `vite build`, smoke/SQL read-back.<br>• Đo file media thực: `ffprobe`, loudness (`ffmpeg -af ebur128=peak=true`), SHA-256, quét rò rỉ secret. |

### Soát "Các lựa chọn đã quyết"
- Soát xem báo cáo DONE của worker thực thi có mục **"Các lựa chọn đã quyết"** (chọn gì, bỏ phương án nào, vì sao) không.
- Nếu thiếu: ghi nhận `thiếu lựa chọn đã quyết` trong báo cáo QA.
- Nếu lựa chọn sai (trái yêu cầu chủ máy, bỏ sót phạm vi, chọn đường rủi ro khi có đường an toàn): xếp thành lỗi **`Must`** kèm dẫn chứng.

---

## 3. Trục 2 — Cổng Visual & UX/UI Taste (`/18` điểm)

### 3 Tier Chạy Audit (Tối Ưu Cho Máy 16 GB RAM)
- **Tier 1 — Quick Visual Check (≤ 5 phút):** fix CSS/UI nhỏ, customize lẻ 1 section → chụp `1440` & `375` (thêm `320×568` nếu có bottom bar/drawer/popup), chạy `anti.qa.visual_quality`, quét Workspace Overlay và kiểm tra ảnh bằng mắt.
- **Tier 2 — Standard 2-Trục (Mặc định):** bàn giao theme, customize đa tuyến, Shopify, App UI lớn → mở 1 tab AntiFan riêng kiểm đủ Trục 1 (Kỹ thuật) + Trục 2 (Taste `/18`).
- **Tier 3 — Full Multi-Lens Council (`ux-ui-all`):** nộp Theme Store / Partners / Showcase lớn / Stitch remake → bắt buộc kiểm `RAM_FREE_MB >= 2348` & `CPU < 90%`, chạy 1 lens canary trước rồi chia wave tối đa **2–3 subagent/lượt**.

### Workspace Overlay Cứng (THẮNG Mọi Vendor UI Skill)
1. **Cấm CSS `outline` & focus-ring viền đôi:** mọi theme (trừ ngoại lệ Shopify Theme Store 12.1 giữ focus ring đơn, chỉ cấm viền đôi) bắt buộc có global reset `*, *::before, *::after, :focus, :focus-visible, :focus-within { outline: none; }` trong stylesheet gốc.
2. **Cấm `prefers-reduced-motion`:** không thêm/giữ `@media (prefers-reduced-motion)` hay `matchMedia('(prefers-reduced-motion...')`.
3. **Thang chữ & vùng chạm mobile:** mobile root `14px`, body `≥ 12px`; touch target `≥ 24px` (WCAG 2.2 SC 2.5.8 — không đòi `44px`/`32px`); `font-size: 16px` cho `input, select, textarea` **chỉ** đặt trong `@media (pointer: coarse)`.
4. **Thẻ sản phẩm mobile (`≤ 767px`):** ẩn nút icon nổi đè lên ảnh (yêu thích/so sánh/xem nhanh/`+`) bằng `display: none` sau rule gốc (không `!important`), giữ nguyên trên desktop.
5. **Không hardcoded fallback / dummy data:** không gợi ý dữ liệu giả, ảnh placeholder hay `| default:` literal text; stress-test trên DOM tab phải revert sạch, không lưu vào theme/store.
6. **Token màu & cấu trúc layout:** chỉ 2 color setting (`primary`/`secondary`) + `color-mix()` + `--*-secondary-ink`; `.container` / `.container-fluid` đứng riêng 1 cấp; mọi `:hover` bọc `@media (hover: hover) and (pointer: fine)`; hero/LCP không gắn `data-aos`/`data-reveal`/`loading="lazy"`, có `fetchpriority="high"`.
7. **Chỉ đo qua AntiFan MCP:** không chạy script Playwright/Puppeteer/scaffold của vendor UI skill, không để lại thư mục rác (`.hallmark/`, `.taste-skill/`, `unslop-story/`).

### Rubric Chấm Điểm `/18` (6 Trục × 0–3 Điểm)

Thang điểm mỗi trục: `0` = vỡ/thiếu rõ · `1` = yếu/lệch hoặc còn dấu hiệu AI-slop · `2` = chuẩn chỉnh thương mại · `3` = sắc nét/đáng nhớ/đúng DNA. **Mọi trục `< 2` bắt buộc kèm ít nhất 1 finding đo được** (`selector | measured | expected | screenshot`).

| # | Trục thẩm định (`/3`) | Tiêu chuẩn trọng tâm |
|---|---|---|
| 1 | **First Impression & Anti-Slop** | Vượt *template check* (đúng DNA sản phẩm/ngành); không gradient tím/rainbow, không neon glow, không gradient text, không emoji làm icon trang trí, không khoảng chết trên fold; có 1 điểm nhấn thị giác rõ ràng. |
| 2 | **Retail Density, Hierarchy & Layout** | Giá/badge/tồn kho/CTA đọc rõ ngay; 1 CTA chính mỗi khung nhìn; 1 thang `border-radius` nhất quán (`inner = outer - padding`); 1 bộ icon đồng nét; nhịp spacing rõ (ngoài nhóm `≥ 2×` trong nhóm); không `width: 100vw`; flex/grid con có `min-width: 0`. |
| 3 | **Vietnamese Typography Craft** | `≤ 2–3` họ font; tải đủ weight tiếng Việt thật (không fake bold/oblique); chữ `< 18px` dùng weight `≥ 400`; `line-height` unitless `≥ 1.4` cho đoạn nhiều dòng có dấu chồng (`ấ`, `ể`, `ữ`, `ậ`) không bị `overflow: hidden`/`line-clamp` xén dấu; `font-variant-numeric: tabular-nums` trên giá/đếm; có `lang="vi"`. |
| 4 | **Mobile Native & Edge-Case Stress** | Sạch ở `375px`, `320px` và zoom `200%` (0 tràn ngang, 0 overlap); `:hover` bọc `(hover: hover) and (pointer: fine)`; có `-webkit-tap-highlight-color: transparent` + `:active`; dùng `100dvh`/`100svh`; `overscroll-behavior: contain` trên drawer; stress tên sản phẩm tiếng Việt dài, giá hàng chục triệu, trạng thái `0/1/nhiều` item rồi revert. |
| 5 | **Motion, Interaction & Performance Feel** | Chỉ animate `transform`, `opacity`, `clip-path`, `background-size`; cấm `transition: all` và blur `> 20px`; không `data-aos`/`data-reveal` che hero/LCP; tuân thủ Zero-Reload (không `location.reload()`). |
| 6 | **Copy, Trust, Accessibility & AX** | Tiếng Việt tự nhiên, không `!!` thừa hay review/con số giả; empty state rõ ràng; mọi `input`/`select`/`textarea` hiển thị và nút icon-only có accessible name; contrast đạt WCAG AA; kiểm discovery surfaces khi task yêu cầu AX. |

### Đối chiếu mắt người và máy quét

1. Ghi URL, theme id, bản demo hay ZIP, kích thước CSS, mức zoom, trạng thái, vị trí cuộn. Xem ảnh do QA tự chụp trước khi mở báo cáo MCP. Đợi font/hiệu ứng ổn định rồi chụp lại vùng nghi ngờ. Không chấm thiếu chữ từ một khung hình giữa chuyển cảnh.
2. Đo cùng trạng thái ở 320, 375, 768, desktop và ngay hai phía breakpoint liên quan. Đổi tab/chip hai chiều. Đo `Range` của chữ so với cạnh nền, khe hai nhãn, vùng cắt, vùng bấm và phần chữ thật bị widget che. Kiểm cả trường hợp sạch. Không coi hộp bao của đoạn văn là toàn bộ vùng có chữ.
3. Mỗi ranh giới nên có một tín hiệu chính: kiểm cặp đường kẻ kẹp khoảng trắng, gạch chân tràn cả cột và gạch dưới tiêu đề sát viền hàng. Giữ chỉ báo focus, trạng thái chọn, thang đo và đường phân cách dữ liệu. Đó là nhận định thẩm mỹ, không phải chuẩn WCAG về padding.
4. Lập bảng `ảnh / selector / trạng thái / số đo / MCP / kết luận`: bắt đúng, bỏ sót, báo nhầm hoặc chưa đo. Ảnh lệch route/bản build hoặc thiếu chiều rộng không được tính là đạt. `STRUCTURAL` không thay thế `CERTIFIED`.

### Luật Nguồn Ảnh Bắt Buộc
- Bảng Taste `/18` phải có đủ 5 cột: `| Tiêu chí (/3) | Điểm | Nhận xét gọn | Đường dẫn ảnh | Nguồn ảnh |`.
- `Nguồn ảnh` chỉ nhận `ảnh của QA` hoặc `ảnh của tác giả`. **Mỗi tiêu chí bắt buộc có ít nhất 1 ảnh do chính worker QA chụp trên bản live hoặc preview** — không chấm điểm chỉ từ ảnh receipt của tác giả.
- Nếu không chụp được ảnh live (tab bận, store khóa): ghi `chưa chụp được (<lý do>)` và hạ kết luận Taste xuống **`chưa xác minh`**, không dùng ảnh tác giả thay thế.
- Nếu hạng mục không có giao diện để chấm (backend/CLI/refactor thuần): ghi rõ **`Taste: không chấm (<lý do>)`**, không ghi `PASS static`.

---

## 4. Cách Leader Gọi Worker QA Độc Lập Trong AntiFan

1. **Tạo pane QA riêng biệt** (không dùng chung pane với worker thực thi):
   - Mở pane bằng `terminal.create` (đặt tên rõ ràng, ví dụ `QA — <slug>`).
   - Chạy `LJ assess --job <JOB_DIR> --kind review --worker <QA_TERMINAL_ID>` rồi dùng đúng lệnh nó in ra: review chạy tier standard (`--cli agy --model gemini-4-hydrogen-high`), lệnh AGY luôn ghi rõ `--model`. Việc Shopify thì assess tự chuyển sang `--cli omp --model anthropic/claude-opus-5-5 --effort high` trên pane mới; hết quota thì dừng.
2. **Dispatch vòng review độc lập cho feedback** (với ad hoc, tạo job ad hoc chỉ đọc riêng, không dùng `--kind review`):
   ```bash
   node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs assess --job <JOB_DIR> --kind review --worker <QA_TERMINAL_ID>
   # lệnh nó in ra (việc không phải Shopify), thêm --request-id:
   node E:/Work/apps/AntiFan/scripts/leader/leader-job.mjs dispatch \
     --job <JOB_DIR> --worker <QA_TERMINAL_ID> --kind review --cli agy --tier standard --model gemini-4-hydrogen-high --request-id S-review-1
   ```
   Trong `task.md` / brief gửi worker QA phải ghi rõ:
   - Đường dẫn repo/theme, URL live/preview (nếu có UI), danh sách file vừa đổi, commit/SHA mục tiêu, và link receipt của worker thực thi.
   - Yêu cầu đọc `E:/Work/apps/AntiFan/skills/antifan-leader/references/qa-taste-judge.md`, chạy **Tier 1 / Tier 2 / Tier 3**, **chỉ đọc & tự chạy probe — cấm tự sửa code**, và trả kết quả theo đúng **Mẫu Báo Cáo Verdict** bên dưới.
3. **Phân tách lỗi rõ khi Leader tiếp nhận verdict:**
   - **Must / Bug (Chặn `PASS`):** vi phạm Workspace Overlay, vỡ layout/overlap/tràn ngang `320–1440`, xén dấu tiếng Việt, gãy luồng cart/form/API, thiếu `CERTIFIED`, stale receipt/ZIP, lỗi tái hiện được qua probe → Leader giao lại worker thực thi sửa rồi chạy vòng QA xác minh lại.
   - **Should / Nit (Taste Polish):** điểm thẩm mỹ `< 2` không vi phạm luật cứng kỹ thuật → ghi nhận cho vòng kaizen/polish, không ngụy tạo thành bug chặn bàn giao.

---

## 5. Mẫu Báo Cáo Verdict Chuẩn

```markdown
# Phán quyết QA — <Tên hạng mục / Job>

- **Verdict Kỹ thuật:** `PASS` | `PASS_WITH_CONCERNS` | `FAIL` | `INCONCLUSIVE`
- **Visual & UX/UI Taste:** `<X>/18` (hoặc `chưa xác minh` / `Taste: không chấm (<lý do>)`)
- **Trạng thái:** `HOÀN THÀNH` | `ĐÃ TRIỂN KHAI, CHƯA XÁC MINH` | `CHƯA HOÀN THÀNH`
- **Điều kiện chạy probe:** `RAM_FREE_MB=<số> (>=2348)`, `CPU=<số>% (<90%)`; tab AntiFan riêng (nếu đo UI).

## 1. Bằng chứng Probe tự chạy (bắt buộc)
1. **<Tên probe>:**
   - Lệnh / Tool: `<lệnh hoặc AntiFan MCP tool nguyên văn>`
   - Kết quả rút gọn: `<thực tế vs kỳ vọng>`

## 2. Bảng điểm Visual & UX/UI Taste (khi có UI)
| Tiêu chí (/3) | Điểm | Nhận xét gọn | Đường dẫn ảnh | Nguồn ảnh |
|---|---:|---|---|---|
| 1. First Impression & Anti-Slop | /3 | | | ảnh của QA |
| 2. Retail Density, Hierarchy & Layout | /3 | | | ảnh của QA |
| 3. Vietnamese Typography Craft | /3 | | | ảnh của QA |
| 4. Mobile Native & Edge-Case Stress | /3 | | | ảnh của QA |
| 5. Motion, Interaction & Performance Feel | /3 | | | ảnh của QA |
| 6. Copy, Trust, Accessibility & AX | /3 | | | ảnh của QA |

## 3. Phân loại Finding
- **Must / Bug (chặn PASS — đã tái hiện):**
  - `tier/lens | Must | <route> | <viewport> | <selector/file:line> | <measured> | <expected> | <evidence>`
- **Should / Nit (Taste Polish):**
  - `...`
- **Mục đã soát — loại, không tái hiện:**
  - `...`
- **Soát "Các lựa chọn đã quyết":** `ok` | `missing` | `wrong (<dẫn chứng>)`

## 4. Bảng tổng hợp 3 cột
| Đã làm & đã kiểm | Đã làm chưa kiểm | Chưa làm (lý do) |
|---|---|---|
| | | |
```
