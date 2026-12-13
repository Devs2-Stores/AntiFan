# AntiFan Browser Desktop

Local Control Plane for OMP / agent CLI workflows: MCP exposes browser, device, terminal, artifact, clone, and theme QA capabilities. External agents own reasoning and authorized repairs; AntiFan owns execution and verification evidence.

> **LƯU Ý PHẠM VI DỰ ÁN (PERSONAL USE ONLY):**
> - Dùng cá nhân & nội bộ 100% cho quy trình Theme E-commerce & AI Automation.
> - Không Public / Không Thương mại hóa (bỏ qua Chrome Web Store, App Store, EV Code Signing, public auto-update).

## Kiến trúc Cốt lõi

1. **Chromium-First Authority (`WebContentsView`)**: Vượt qua hạn chế iframe/CORS/CSP/cookie; hỗ trợ đăng nhập Google, Facebook, Haravan Admin trong profile partition riêng biệt.
2. **High-Fidelity DOM Inspection & GPU Capture**: Element Picker trích xuất Selector/XPath/Computed Styles/snapshot, GPU Lens Zoom 1.5x–5.0x, WebSocket RPC Server bảo mật theo session token & lease.
3. **Semantic Ref Engine & Zero-Mutation World 1004**: Quét DOM thuần không mutate main-world, đánh số `@e1`, `@e2` đơn điệu thuộc quyền Main (`SemanticRefRegistry`), hỗ trợ Split Review (desktop + mobile) với hàng đợi cách ly.
4. **Model Context Protocol (MCP)**: Stdio proxy (`scripts/antifan-omp-mcp.cjs`) cung cấp tool duyệt web, QA, device và Super Core qua `scripts/antifan-agent.cjs` và bridge Main.
5. **Hiệu năng có đo lường**: Chromium, Terminal daemon và Bridge chạy cục bộ; benchmark tách riêng cold-start, tab switching và working set.

### Annotation & định tuyến Workspace
- Element Picker thu thập selector/XPath, ngữ cảnh DOM, styles và ảnh chụp vào `.antifan/annotations` và `.antifan/snapshots` của project đích; `Gửi ^` gửi prompt ngay tới terminal đã chọn, `Copy Prompt` chép vào clipboard.
- Prompt bắt đầu bằng `/queue` (hoặc chip `[⚡Direct-Edit]` / `[🧠Core-Context]` làm tín hiệu anti-direct cho `antifan-core-bridge`).

## Chạy & Phát triển

```powershell
npm install
npm run compile
npm run dev                  # mặc định read-only cho agent
npm run dev -- --allow-eval  # bật quyền write/eval opt-in
```

### Tests & Gates

```powershell
npm run typecheck
npm run check:context-hygiene
npm run plans:check
npm run audit
npm run test:fast
npm run test:canary
npm run test:file .compiled/test/main/<file>.test.js
npm run verify
npm run verify:changed
npm run rebuild
npm run smoke:persistence
npm run smoke:google
```

- `npm run test:file <path>` chạy một file/dir test đã compile.
- `npm run test:canary` chạy 7 suite `.test.mjs` canary (`scripts/lib/`).
- `npm run audit` đối chiếu `plans/bottlenecks.json` với `HEAD`.
- `npm run check:context-hygiene` kiểm tra ngân sách ngữ cảnh, Safety Allowlist, liên kết tài liệu và biên bảo mật IPC/template.
- `npm run compile` chạy incremental + kiểm tra emit; dùng `npm run rebuild` khi cần build sạch từ đầu.

### Zoom giao diện ứng dụng
- `Ctrl+Alt+=` / `Ctrl+Alt+-` / `Ctrl+Alt+0`: tăng / giảm / đặt lại zoom UI AntiFan (giữ nguyên `Ctrl+/-/0` cho trang Chromium).

## Giao thức Bridge & MCP Surface
- Danh mục tool MCP và schema công bố do `scripts/antifan-omp-mcp.cjs` và `src/main/tools/capability-catalogue.ts` sở hữu (sinh bản đồ bằng `node scripts/generate-mcp-capability-map.mjs` -> `reports/antifan-mcp-capability-map.json`).
- Mọi [profile OMP](scripts/mcp-profiles.json), kể cả `worker-lean` và `leader`, dùng `connector.list` và `connector.call` với các quyền đã cấp chung trong AntiFan. Phiên phải được xác thực và vẫn chịu các giới hạn riêng. Nếu phiên cũ chưa thấy công cụ hoặc còn giữ bộ quyền cũ, chạy `o2ctl mcp reconnect antifan-browser` trong phiên đó.
- Kiến trúc, mô hình bảo mật, vận hành và quy tắc ép schema xem tại [docs/README.md](docs/README.md).
