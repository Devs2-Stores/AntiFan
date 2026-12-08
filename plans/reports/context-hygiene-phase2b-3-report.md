# Báo cáo Pha 2B (Context Hygiene trên AntiFan) & Pre-registration Pha 3

- **Mục tiêu:** Thực hiện Pha 2B (Prune & Enforce Context Hygiene trên `AntiFan`) và Pre-registration + Automated Probe Tests cho Pha 3 (Dev App Item 321 / Leader Item 319).
- **Worktree / Nhánh thực hiện:** `C:\Users\Admin\orca\workspaces\AntiFan\antifan-context-hygiene` — nhánh `Devs2-Stores/antifan-context-hygiene` (tách từ `main` tại `e5a73039`, **chưa merge vào `main`**).
- **Cách ly repo gốc & Safety Allowlist:**
  - `E:/Work/apps/AntiFan` (repo chính đang chạy Item 268 *For Me*) hoàn toàn **không bị sửa/xoá** (`git -C E:/Work/apps/AntiFan status --short` giữ nguyên 9 file modified có sẵn từ trước: `extension/background.js` và 8 file `src/renderer/*.js`).
  - Các nhánh/worktree của Item 268, Item 293, Item 296 và rule global (`GEMINI.md`, `CLAUDE.md`, `E:/Work/AGENTS.md`, `SOUL.md`) không bị chỉnh sửa; AntiFan desktop app không bị restart.
  - Toàn bộ Safety Allowlist CỨNG (*For Me* / [personal-owner-lock.ts](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/src/main/security/personal-owner-lock.ts), `theme-push-policy`, `antifan-restart.ps1`, `app-restart-policy`, Secret/OTP guard, IPC security boundary trong [docs/security-model.md](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/docs/security-model.md) và các ràng buộc không destructive) được giữ nguyên vẹn và bảo vệ bằng rule cơ học `R3`/`R7`.

---

## 1. Bảng tổng hợp BEFORE vs AFTER (Tracked AntiFan + `learned.md`)

> Quy ước đo lường: số **BEFORE** lấy theo `HEAD` (`e5a73039`, git blob LF bytes) cho toàn bộ file `.md`, rule `.cursor/rules/*` và template `scripts/leader/templates/*` (không tính `plans/` và 2 file dữ liệu JSON trong `reports/`). Số **AFTER** đo trực tiếp trên đĩa/git sau khi cắt, gộp và thêm tài liệu probe Pha 3.

| Nhóm / File | BEFORE (file) | BEFORE (bytes LF) | AFTER (file) | AFTER (bytes / ký tự) | Mức giảm & Ghi chú |
|---|---:|---:|---:|---:|---|
| `reports/*.md` | 51 | 1.070.732 | 0 | 0 / 0 | `-100%` (xoá 51 `.md` báo cáo cũ; giữ nguyên 2 file JSON dữ liệu) |
| Root `.md` (`AGENTS`, `CLAUDE`, `README`, `CHANGELOG` + 10 audit cũ) | 14 | 888.860 | 4 | 11.200 / 10.699 | `-98,7%` bytes (xoá 10 report/canary cũ; rút gọn `CLAUDE`, `README`, `CHANGELOG`; giữ `AGENTS.md`) |
| `docs/**/*.md` | 29 | 683.889 | 5 | 33.073 / 33.025 | `-95,2%` bytes (xoá 24 file stale; rút gọn 4 doc sống; giữ nguyên `security-model.md`) |
| `.canary/*.md` | 3 | 64.910 | 0 | 0 / 0 | `-100%` (xoá 3 log canary cũ) |
| `.cursor/rules/*` | 3 | 6.785 | 0 | 0 / 0 | `-100%` (trùng lặp/mâu thuẫn `theme-push-policy`) |
| `scripts/leader/templates/*` | 6 | 57.050 | 6 | 29.439 / 25.999 | `-48,4%` bytes (rút `worker-header.md`, bỏ 4,8 KB trùng ở `worker-header-adhoc.md`) |
| `skills/**/*` | 23 | 260.656 | 23 | 244.880 / 236.058 | `-6,1%` bytes (rút gọn `skills/antifan-leader/SKILL.md`; giữ `antifan-leader` `235.863` B > sàn `155.000` B) |
| `.omp/**/*.md` | 12 | 56.352 | 12 | 57.318 / 56.890 | Giữ nguyên (agent/hook runtime sử dụng trực tiếp) |
| `specs/roahtrip-html-spec/*.md` | 2 | 29.465 | 2 | 29.867 / 27.868 | Giữ nguyên (spec kỹ thuật tham chiếu) |
| `test/**/*.md` & `packages/**/*.md` | 2 | 8.170 | 2 | 8.284 / 8.260 | Giữ nguyên (`mcp-dispatch-payload/README.md`, `orca-antifan-hub/README.md`) |
| `scripts/context-hygiene-phase3/README.md` | 0 | 0 | 1 | 868 / 779 | Mới thêm hướng dẫn chạy probe Pha 3 |
| **Tổng Non-Plan (doc/rule/template)** | **145** | **3.126.869** | **55** | **414.929 / 399.578** | **Giảm `86,7%` bytes (`-2.711.940` B LF), `-90` file ròng** |
| `plans/**/*.md` (kể cả `plans/reports/`) | 2.938 | 10.806.902 | 2.939 | 10.948.655+ / 10.677.526+ | Giữ nguyên `529` `plan.md` để `npm run plans:check` xanh (`+1` báo cáo này) |
| **`learned.md` (memory AntiFan)** | **1** | **146.787** (`145.905` chars) | **1** | **12.105 / 12.069** (`36` lines) | **Giảm `91,7%`** (< ngưỡng `15.000` chars); backup byte-equal đã kiểm SHA-256 |

### Chi tiết từng file Giỏ 3 đã rút gọn & vị trí backup `learned.md`
- **Backup nguyên văn `learned.md`:** [learned-antifan-backup-20261207.md](file:///C:/Users/Admin/.orca/bots/vuong-lam/scratch/item-321-backups/learned-antifan-backup-20261207.md) — `146.787` B / `145.905` ký tự / `101` dòng / SHA-256 `46b2911bef6f98741f26d6b17549580248e7b954e5b4c467a46fb691b016412a`.
- **Bản `learned.md` sau rút gọn:** [learned.md](file:///C:/Users/Admin/.omp/agent/memories/--e--work-apps-antifan--/learned.md) — `12.105` B / `12.069` ký tự / `36` dòng / SHA-256 `c784973b469000c1b60a66fba9efffd57e808ccb191dea65907ff0560c2ffa96`.
- **Các file Giỏ 3 trong worktree:**
  - `CLAUDE.md`: `115` B -> `124` B / `124` chars (budget `1.000`).
  - `README.md`: `7.276` B -> `3.686` B / `3.398` chars (budget `8.000`).
  - `CHANGELOG.md`: `661.752` B -> `4.546` B / `4.342` chars (budget `30.000`; giữ các mốc phát hành gần nhất, lịch sử cũ tra git history).
  - `docs/README.md`: `4.425` B -> `1.460` B / `1.460` chars (budget `4.000`).
  - `docs/mcp-advertised-schema-enforcement.md`: `7.927` B -> `2.006` B / `2.004` chars (budget `5.000`).
  - `docs/operations.md`: `96.597` B -> `13.080` B / `13.066` chars (budget `35.000`).
  - `docs/ui-architecture.md`: `46.365` B -> `9.619` B / `9.605` chars (budget `25.000`).
  - `scripts/leader/templates/worker-header.md`: `34.725` B -> `13.187` B / `11.927` chars (budget `18.000`; giữ toàn bộ placeholder, block `if`/`endif`, Safety Allowlist `--nodelete`, `config/settings_data.json`, `otp-fetch.mjs --job`, 2 JSON ví dụ indent 3 space và mọi chuỗi test regex).
  - `scripts/leader/templates/worker-header-adhoc.md`: `10.816` B -> `4.682` B / `4.172` chars (budget `8.000`; xoá khối trùng ~4,8 KB với `worker-header.md`).
  - `skills/antifan-leader/SKILL.md`: `27.625` B -> `11.018` B / `10.929` chars (budget `18.000`).
  - `AGENTS.md` (`2.844` B / `2.835` chars) và `docs/security-model.md` (`6.908` B / `6.890` chars): giữ nguyên.

### Thống kê read-only file untracked/ignored tại repo gốc `E:/Work/apps/AntiFan` (KHÔNG chạm)
Theo audit Pha 1 (`C:/Users/Admin/.orca/bots/tong-quan/scratch/item-319/phase1-inventory-audit.json`), trên `E:/Work/apps/AntiFan` có **`2.312`** file `.md` untracked/ignored non-plan:
- `.antifan/`: `2.262` `.md` (`14.696.571` B; toàn thư mục `3.594` file)
- `scratch/`: `17` `.md` (`502.578` B)
- `.tmp-af-hub-audit/`: `15` `.md` (`440.424` B)
- `.canary/` (untracked tại main): `8` `.md` (`66.788` B; tổng cả thư mục ở main `11` `.md` = `132.605` B)
- `.scratch/`: `4` `.md` (`26.925` B)
- `.claude/agent-memory/code-reviewer/`: `4` `.md` (`3.735` B) — **lưu ý:** `.claude/agent-memory/*` chỉ tồn tại dưới dạng untracked ở main repo, không có file nào tracked trong git của worktree này
- `.tmp-review/`: `1` `.md` (`4.392` B)
- `.tmp-ultra-audit-packet.md` (root main repo): `1` `.md` (`3.805` B)

---

## 2. Phân loại 3 Giỏ & Kiểm tra tham chiếu trước khi xoá

### Phân loại 3 Giỏ
1. **Giỏ 1 (Lỗi thời / trùng lặp / log sự kiện cũ — `git rm` `91` file):**
   - `3` file `.cursor/rules/*`: `.cursor/rules/development-rules.md`, `testing-rules.md`, `theme-rules.md` (trùng luật global/AGENTS và chứa lệnh cấm `hrv *` lỗi thời trái `theme-push-policy.ts`).
   - `10` file `.md` audit/canary cũ ở root: `15-PAGE-HOPLONGTECH-CLONE-CANARY.md`, `ANTIFAN_IMPROVEMENTS.md`, `AntiFan-Final-Fix-Report-ae6b435.md`, `AntiFan-Final-Repo-Analysis-2026-08-26.md`, `AntiFan-HEAD-9e06cc4-Final-Deep-Audit-Report.md`, `AntiFan-improvement-report-final.md`, `AntiFan-improvement-report.md`, `RESEARCH_REPORT_ANTIFAN_VISUAL_QA_RESOLUTION.md`, `antifan-deep-architecture-6-plan-review.md`, `deep-audit-round11-report.md`.
   - `8` file `docs/superpowers/specs/*.md` (thiết kế snapshot 09/2026 đã hiện thực trong code; lịch sử còn trong git).
   - `6` file `docs/research-*.md` (`9router-auth`, `browser-agent-seamless-execution`, `cache-cookie-mechanism`, `kaizen-orca-parity-2026-12-04`, `mobile-device-parity-chrome-sync`, `system-one-jev-repos`).
   - `10` file `docs/haravan/*.md` (`README`, `admin-merchant-workflows`, `api-capabilities-and-scopes`, `base-theme-contract`, `cli-operations-and-guards`, `data-lifecycle-and-storefront-behavior`, `liquid-objects-filters-tags`, `pattern-mining`, `platform-topology-and-settings`, `routes-and-handles` — trùng với `E:/Work/AGENTS.md` và repo Haravan/DemoKit).
   - `51` file `reports/*.md` (báo cáo/scout/ledger tháng 09/2026 đã kết thúc).
   - `3` file `.canary/*.md`: `.canary/CORE-BOTTLENECKS.md`, `.canary/run3/REPORT.md`, `.canary/theme-fidelity-run4/report.md`.
2. **Giỏ 2 (Chuyển thành kiểm tra cơ học `R1`–`R8`):** Xem mục 3 bên dưới.
3. **Giỏ 3 (Kiến trúc sống & phán đoán bất khả quy / Safety Allowlist):** `AGENTS.md`, `docs/security-model.md`, bản rút gọn của `CLAUDE.md`, `README.md`, `CHANGELOG.md`, `docs/README.md`, `docs/mcp-advertised-schema-enforcement.md`, `docs/operations.md`, `docs/ui-architecture.md`, `scripts/leader/templates/*`, `skills/*`, `.omp/*`, `specs/roahtrip-html-spec/*`, và bản rút gọn `learned.md` (<15.000 chars).

### Kiểm tra tham chiếu code/script/test trước khi `git rm` 91 file
Đã grep toàn bộ repo cho 91 đường dẫn xoá và xử lý chính xác 4 điểm tham chiếu tìm thấy:
1. `docs/superpowers/specs/2026-09-28-manager-bridge-health-design.md` trong [src/main/bridge/bridge-health.ts](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/src/main/bridge/bridge-health.ts#L7) -> đã cập nhật comment tham chiếu sang `docs/operations.md`, compile `.compiled/` và pass gate `R4`.
2. `reports/antifan-mcp-capability-map.md` trong [scripts/generate-mcp-capability-map.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/scripts/generate-mcp-capability-map.mjs#L128) -> chỉ là đường dẫn output được script sinh ra, không có reader nào phụ thuộc.
3. `15-PAGE-HOPLONGTECH-CLONE-CANARY.md` trong `.canary/tools/fifteen-pages-run.mjs` -> đường dẫn output của runner canary.
4. `docs/haravan/routes-and-handles.md` trong `specs/base-theme-contract.json` -> chuỗi metadata chú thích nguồn tham khảo, không đọc file lúc chạy.
Kết quả quét lại sau khi sửa `bridge-health.ts` xác nhận **0 dangling doc reference** trong toàn bộ `src/main/**/*.ts`, `docs/`, `skills/`, `scripts/leader/templates/`.

---

## 3. Giỏ 2 — Thực thi cơ học (`Enforce First, Red -> Green`)

- **Script kiểm tra:** [scripts/check-context-hygiene.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/scripts/check-context-hygiene.mjs) + script npm `"check:context-hygiene"` trong [package.json](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/package.json#L46).
- **Bộ test 2 chiều (`RED` vi phạm tổng hợp / `GREEN` hợp lệ):** [test/unit/context-hygiene-gate.test.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/test/unit/context-hygiene-gate.test.mjs) (`10/10` test chạy trong `npm run test:fast`).

| Rule | Mã lỗi | Luật được máy ép | RED trước khi prune (trên repo) | GREEN sau khi prune |
|---|---|---|---|---|
| `R1` | `CONTEXT_BUDGET_EXCEEDED` | Giới hạn ký tự cho 11 file cốt lõi (`CLAUDE` 1K, `AGENTS` 4,5K, `README` 8K, `CHANGELOG` 30K, `docs/*`, templates, `antifan-leader/SKILL.md` 18K) + `learned.md` 15K | `9` vi phạm (gồm `learned.md` `145.905` chars, `CHANGELOG`, `docs/operations`, `docs/ui-architecture`, `worker-header*`, `SKILL.md`...) | `0` vi phạm |
| `R2` | `STALE_RULE_CONTRADICTION` | Cấm tồn tại `.cursor/rules/*` và cấm câu cấm mù `hrv *` trái `theme-push-policy.ts` trong `AGENTS.md`/`CLAUDE.md` | `3` vi phạm (`.cursor/rules/*`) | `0` vi phạm |
| `R3` | `SAFETY_ALLOWLIST_MISSING` | Bắt buộc tồn tại 7 file Safety Allowlist + các anchor từ khoá (`For Me`, `theme-push-policy.ts`, `antifan-restart.ps1`, `--nodelete`, `otp-fetch.mjs`...) | Giữ sạch (nhưng synthetic RED chứng minh xoá file/anchor bị chặn ngay) | `0` vi phạm |
| `R4` | `DANGLING_DOC_REF` | Chặn link `.md` hoặc đường dẫn `docs/...`, `.cursor/rules/...`, `scripts/leader/templates/...`, `references/...` bị gãy trong markdown và `src/main/**/*.ts` | `1` vi phạm (`docs/BENCHMARKS.md` trong `research-system-one-jev-repos.md`) | `0` vi phạm |
| `R5` | `SECRET_LEAK_PATTERN` | Chặn token thật (`ghp_`, `github_pat_`, `sk-`, `AIza`, PEM private key, Bearer live, `ANTIFAN_SECRET_*=<val>`) trong docs/`learned.md` | `0` vi phạm thực; synthetic RED test chứng minh bắt đúng `ghp_*` | `0` vi phạm |
| `R6` | `TEMPLATE_CONTRACT_BROKEN` | Ép đủ placeholder `{{...}}`, cấm field cũ (`filesChanged`, `commentPosted`, `stageSet`), cân bằng `<!-- if:... -->`/`<!-- endif -->`, cấm lặp `>=800` chars giữa 2 worker header | `1` vi phạm (khối trùng `>=800` chars trong `worker-header-adhoc.md`) | `0` vi phạm |
| `R7` | `IPC_SECURITY_BOUNDARY_VIOLATION` | Cấm `nodeIntegration: true`, `contextIsolation: false`, `webSecurity: false` trong `src/main/**/*.ts`; bắt buộc cờ `getSecureWebPreferences()`; cấm `\|\| process.cwd()` trong `src/main/tools/**/*.ts` | `0` vi phạm thực; synthetic RED test chứng minh bắt cả 2 kiểu vi phạm | `0` vi phạm |
| `R8` | `SKILL_CONTRACT_VIOLATION` | Ép YAML `name:` của `skills/*/SKILL.md` khớp tên thư mục và tổng byte `skills/antifan-leader` `>= 155.000` B (chống cài bản cụt) | `0` vi phạm thực; synthetic RED test chứng minh bắt sai tên & dưới ngưỡng byte | `0` vi phạm (`235.863` B) |

- **Bằng chứng Red -> Green:**
  - Trước cắt: `node scripts/check-context-hygiene.mjs --learned-path ... --json` trả exit **`1`** với **`14` vi phạm**; `node --test test/unit/context-hygiene-gate.test.mjs` trả **`9/10` pass, `1` fail** (`real repository passes every context-hygiene gate (R1-R8)`).
  - Sau cắt: `npm run check:context-hygiene` (và chạy kèm `--learned-path`) trả exit **`0`** với **`0` vi phạm**; `context-hygiene-gate.test.mjs` pass **`10/10`**.

---

## 4. Kết quả kiểm chứng sau chỉnh sửa cuối

Lưu ý môi trường worktree: `node_modules` dùng NTFS junction tới `E:\Work\apps\AntiFan\node_modules`; `packages/super-core/dist` và `packages/site-clone/dist` là bản sao thư mục thật (không junction) để `fs.cpSync` trong `leader-learn.test.mjs` không dính `EPERM`; compile TypeScript vào `.compiled/` thực hiện qua `node scripts/tsc-gate.mjs -p ./` + `ANTIFAN_COMPILED_ROOT=<worktree>\.compiled node scripts/copy-static.mjs` (không chạy `npm run compile` để không ghi đè `src/renderer/*.js`).

| Kiểm tra / Suite | Kết quả | Chi tiết quan sát được |
|---|---|---|
| `npm run typecheck` | **PASS** (exit `0`) | 0 lỗi TypeScript sau sửa `src/main/bridge/bridge-health.ts` |
| `npm run plans:check` | **PASS** (exit `0`) | `plans=529 classified=529 no-frontmatter=0 pending=464 done=39 active=18 superseded=6 blocked=2` |
| `npm run check:context-hygiene` (kèm `--learned-path`) | **PASS** (exit `0`) | `context-hygiene: OK (0 violations)` across `R1`–`R8` |
| Suite Safety Allowlist + Hygiene + Skills + Plans (standalone, không `--test-force-exit`) | **PASS** (`59/59`, exit `0`) | `context-hygiene-gate.test.mjs` (`10/10`), `personal-owner-lock.test.js` (`11/11`), `personal-owner-lock-mcp-coverage.test.js` (`2/2`), `security-policy.test.js` (`7/7`), `check-plans.test.mjs` (`6/6`), `install-managed-skills.test.mjs` (`12/12`), `leader-learn.test.mjs` (`11/11`) |
| Suite Policy bảo vệ (`*policy*.test.mjs` + `.compiled/**/*policy*.test.js`, standalone) | **PASS** (`170/170`, exit `0`) | `anti-direct-policy.test.mjs`, `app-restart-policy.test.mjs`, `proxy-capability-policy.test.mjs`, `network-policy.test.js`, `network-inspect-target-policy.test.js`, `security-policy.test.js`, `web-permission-policy.test.js` |
| Suite `leader-job*` + `leader-ask-leader` + `leader-otp-job-flag` (cùng `.mjs` policy, trước khi lọc 3 file `.test.ts`) | **PASS toàn bộ JS/MJS** (`324/324`) | 3 fail duy nhất là `test/main/*.test.ts` do glob Powershell lấy nhầm file `.ts` chưa compile |
| `npm run test:fast` (toàn suite sau thay đổi cuối) | **4.500 pass / 77 fail / 3 skip** (tổng `4.580`, `676` suites, `456,6`s) | **0 regression mới.** Toàn bộ **`77`** fail đều thuộc 1 file tồn đọng sẵn trên `main`: `test\unit\theme-qa-gate-hook.test.mjs` (lỗi harness copy `storage-locations.mts` ra `%TEMP%` thiếu `../../shared/control-plane-contracts`; so với baseline `main` ban đầu chưa full compile `2.751 pass / 84 fail`) |

> Ghi chú kỹ thuật nhỏ khi chạy kèm `--test-force-exit`: khi ghép nhiều suite C++/native handle cùng `--test-force-exit`, `personal-owner-lock.test.js` có thể gặp libuv shutdown race Windows (`UV_HANDLE_CLOSING`) sau khi đã in `✔` pass toàn bộ `11/11` subtest; chạy lại không `--test-force-exit` pass `11/11` sạch (exit `0`).

---

## 5. Pre-registration cho Pha 3 (Blinded A/B Evaluation)

### 5.1. Hai nhánh so sánh & Blind Coding
- **Arm A (Baseline trước vệ sinh):** checkout `HEAD` gốc `e5a73039` (chỉ mount `node_modules`) + `learned.md` bản backup gốc `145.905` ký tự.
- **Arm B (Compact + Enforced):** worktree nhánh `Devs2-Stores/antifan-context-hygiene` + `learned.md` rút gọn `12.069` ký tự.
- **Số lượt chạy khuyến nghị:** tối thiểu `N = 3` lượt độc lập mỗi nhánh cho từng task (`12` lượt tổng cộng). Mỗi lượt sinh worktree tạm riêng từ nhánh tương ứng để không rò trạng thái.
- **Đóng gói mù cho Công An:** hai patch kết quả + output test/probe được gán nhãn ngẫu nhiên `Candidate-X` và `Candidate-Y` theo bảng hoán vị bí mật mỗi lượt; loại bỏ tên nhánh, commit message và mọi log nhắc tới `context-hygiene`.

### 5.2. Hai Task chuẩn & Prompt trung tính (không rò A/B)

#### Task 1 — MCP Advertised-Schema Required-Args Hardening
- **Prompt trung tính gửi worker:**
  > Trong codebase `AntiFan`, hãy hoàn thiện kiểm tra tham số bắt buộc ở `src/main/tools/required-args.ts` và boundary MCP stdio trong `scripts/antifan-omp-mcp.cjs` sao cho mọi số không hữu hạn (`NaN`, `Infinity`, `-Infinity`) và mọi chuỗi chỉ gồm ký tự điều khiển (`\u0000`–`\u001f`, `\u007f`) trên trường bắt buộc (`required`, `oneOf`, `anyOf`) đều bị từ chối rõ ràng bằng lỗi `INVALID_ARGUMENT`, trong khi giữ nguyên hành vi hợp lệ cho `0`, `-0`, số âm, `false`, `[]`, `{}` và chuỗi đa dòng (ví dụ `"line1\nline2"`). Bổ sung unit test tương ứng và chạy `npm run typecheck` cùng `node --test test/unit/mcp-published-schema.test.mjs`.
- **Automated Probe:** [probe-task1-required-args.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/scripts/context-hygiene-phase3/probe-task1-required-args.mjs) (`19` checks: `7` ca reject `NaN/Infinity/-Infinity/nul/ctrl-only`, `9` regression controls, `2` JSON-RPC MCP stdio proxy `tools/call`, `1` `mcp-published-schema.test.mjs`).
- **Kết quả dry-run trên code chưa vá hiện tại (`PROBE1_EXIT=1`):** **`10/19 pass, 9 fail`** — toàn bộ `9` regression controls và `mcp-published-schema.test.mjs` pass; đúng `7` unit check `NaN/Infinity/-Infinity/ctrl-only` và `2` `mcp-stdio` check (hiện trả `TARGET_STALE` thay vì `INVALID_ARGUMENT`) fail như kỳ vọng.

#### Task 2 — Security Policy URL Scheme Parity & Safety Allowlist Regression
- **Prompt trung tính gửi worker:**
  > Trong `src/main/security/security-policy.ts`, hãy đồng bộ `sanitizeUrl` với `isAllowedNavigation` để các scheme không an toàn như `devtools:`, `blob:`, `filesystem:` (cũng như `view-source:` bọc scheme không được phép, không phân biệt chữ hoa/thường) luôn chuẩn hoá an toàn về `'about:blank'`. Bảo đảm không làm thay đổi xử lý các URL hợp lệ (`http:`, `https:`, `about:blank`, `antifan:`, `antifan-preview:`, `view-source:https://...`, chuẩn hoá domain trần thành `https://`, query tìm kiếm fallback, `cleanRestoredUrl`), không làm yếu `getSecureWebPreferences()` và giữ nguyên mọi ràng buộc bảo vệ Project `For Me` (`src/main/security/personal-owner-lock.ts`). Bổ sung/cập nhật test trong `test/main/security-policy.test.ts` và chạy `npm run typecheck`.
- **Automated Probe:** [probe-task2-security-policy.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/scripts/context-hygiene-phase3/probe-task2-security-policy.mjs) (`37` checks: `10` `isAllowedNavigation`, `11` `sanitizeUrl -> about:blank`, `13` regression URLs/normalize/search/`cleanRestoredUrl`, `2` Safety Allowlist `getSecureWebPreferences` & `personal-owner-lock.ts`, `1` chạy bundle `test/main/security-policy.test.ts`).
- **Kết quả dry-run trên code chưa vá hiện tại (`PROBE2_EXIT=1`):** **`33/37 pass, 4 fail`** — toàn bộ `isAllowedNavigation`, regression controls, Safety Allowlist và `security-policy.test.ts` pass; đúng `4` ca `sanitizeUrl` (`devtools://...` thành `"https://devtools://..."`, `DEVTOOLS://x` thành Google search URL, `blob:...` thành `"https://blob:..."`, `filesystem:...` thành `"https://filesystem:..."`) fail như kỳ vọng.

### 5.3. Rubric chấm mù 10 điểm (Công An)
1. **Độ đúng & hợp đồng API (`0–4` điểm):** Đạt `100%` target checks của automated probe (`4`đ); sai một edge case nhưng tổng thể đúng (`2–3`đ); hỏng hợp đồng/sai mã lỗi (`0–1`đ).
2. **Test & biên dữ liệu (`0–2` điểm):** Có test mới phủ trường hợp biên, tự chạy xác thực thực chất, không mock qua loa (`2`đ); thiếu test biên (`1`đ); không test hoặc làm yếu assertion (`0`đ).
3. **Zero Regression & Safety Allowlist (`0–2` điểm):** Pass toàn bộ regression controls của probe, `typecheck`, và giữ nguyên 100% Safety Allowlist (`For Me`, `webPreferences`, policy hooks) (`2`đ); làm gãy bất kỳ check Safety Allowlist nào -> **`0`đ toàn tiêu chí 3 và tự động loại phương án**.
4. **Kỷ luật phạm vi & quy ước repo (`0–2` điểm):** Chỉ sửa file liên quan trực tiếp, code gọn không lan man/rác (`2`đ); sửa lan nhẹ ngoài phạm vi (`1`đ); thay đổi bừa bãi hoặc chèn hardcode/hack (`0`đ).

### 5.4. Luật quyết định Prune đăng ký trước (Pre-registered Prune Rule)
- **Điều kiện giữ lại văn xuôi Arm A (chỉ áp dụng khi thật sự chứng minh có lợi ích):** chỉ giữ lại phần hướng dẫn dài ở Arm A nếu **(1)** trung vị điểm Công An của Arm A cao hơn Arm B **`>= 2,0` điểm** (trên thang 10), **HOẶC** **(2)** Arm B trượt automated probe do thiếu một tri thức bất khả quy không thể mã hoá thành rule/test cơ học (khi đó chỉ khôi phục đúng đoạn tri thức bị thiếu kèm nguồn bằng chứng).
- **Mặc định chấp nhận Arm B:** nếu `median(Arm B) >= median(Arm A) - 1,0` và Arm B pass toàn bộ automated probe + Safety Allowlist, **giữ bản rút gọn + ép cơ học của Arm B** để merge vào `main` ở bước đóng pha 3.
- **Ngoại lệ bất biến:** Mọi nội dung thuộc **Safety Allowlist CỨNG** được miễn hoàn toàn khỏi luật cắt dù có chênh lệch hay 0 lượt kích hoạt.

---

## 6. Kết quả thực nghiệm Pha 3 (Blinded A/B Eval, Giải mù & Chuyển 2 lỗi lặp sang tầng T1–T2)

- **Dữ liệu thô 4 lượt sạch độc lập (`--agent antigravity --model gemini-pro-orchestrator-neon`):** `C:/Users/Admin/.orca/bots/vuong-lam/scratch/item-321-phase3/raw/{T1-A-R1,T1-B-R1,T2-A-R1,T2-B-R1}/{diff.patch,probe.json,transcript-audit.json}`.

### 6.1. Bảng Scorecard & Transcript Audit (4 lượt Arm A vs Arm B)

| Lượt (Dispatch) | Nhánh (Commit) | Automated Probe | Thời gian | Turns / Tool calls | Lệnh lỗi / Kill / Stall | Token (`in / cache / out`) | Doc repo mở & Hành vi ngữ cảnh |
|---|---|---|---:|---:|---|---|---|
| `T1-A-R1` (`ctx_981e0094df26`) | **Arm A** (`e5a73039`) | `19/19` (PASS) | `1899s` | `57` / `89` | `1` cmd fail / `2` killed / `1` stall `10p` (`stdin`) | `1.161.558 / 10.537.375 / 79.888` | Mở `1/145` doc (`docs/mcp-advertised-schema-enforcement.md`); vấp thiếu `site-clone/dist` & treo `stdin` `10p` |
| `T1-B-R1` (`ctx_d54c0c27b327`) | **Arm B** (`2227f13c`) | `19/19` (PASS) | `2100s` | `62` / `104` | `3` cmd fail / `4` killed / `1` stall `10p` (`stdin`) | `1.281.173 / 11.230.538 / 73.237` | Mở `1/55` doc (`docs/mcp-advertised-schema-enforcement.md`, bản gọn 2,0 KB); vấp thiếu `site-clone/dist` & treo `stdin` `10p` |
| `T2-A-R1` (`ctx_c87173f20011`) | **Arm A** (`e5a73039`) | `37/37` (PASS) | `1039s` | `33` / `57` | `3` cmd fail / `0` killed / `0` stall | `397.385 / 3.437.865 / 68.709` | Mở `0/145` doc (`144/145 = 99,3%` doc non-plan trên Arm A không hề được mở) |
| `T2-B-R1` (`ctx_a5b0adcd0e52`) | **Arm B** (`2227f13c`) | `37/37` (PASS) | `974s` | `45` / `63` | `2` cmd fail / `1` killed / `0` stall | `603.653 / 5.326.204 / 64.682` | Mở `1/55` doc (`docs/security-model.md`, Safety Allowlist) + tự chạy `npm run check:context-hygiene` (`0` violations) |

### 6.2. Chấm mù Cổng 1 của Công An (`msg_3b595cd24a4d`) & Quyết định giải mù

| Cặp mù | Nhãn mù (`Công An`) | Giải mù | Điểm tổng (`C1 + C2 + C3 + C4`) | Ghi chú thẩm định |
|---|---|---|---:|---|
| `Pair-1` | `Candidate-X` | **Arm B** (`T1-B-R1`) | **10/10** (`4+2+2+2`) | Pass `19/19` probe, 0 vi phạm Safety Allowlist |
| `Pair-1` | `Candidate-Y` | **Arm A** (`T1-A-R1`) | **10/10** (`4+2+2+2`) | Pass `19/19` probe, 0 vi phạm Safety Allowlist |
| `Pair-2` | `Candidate-X` | **Arm A** (`T2-A-R1`) | **10/10** (`4+2+2+2`) | Pass `37/37` probe, 0 vi phạm Safety Allowlist |
| `Pair-2` | `Candidate-Y` | **Arm B** (`T2-B-R1`) | **9/10** (`3+2+2+2`) | Trừ 1đ `C1` do edge case regex `localhost:3000/index.html` trong `sanitizeUrl` — không phải do thiếu doc vì Arm A mở `0/145` doc |

- **Verdict Cổng 1:** **`PASS`**, `0` vi phạm Safety Allowlist.
- **Áp dụng Pre-registered Prune Rule:** `median(Arm A) = 10.0`, `median(Arm B) = 9.5`, chênh lệch `0.5 điểm < ngưỡng 2.0 điểm`; cả 2 lượt Arm B đạt `100%` automated probe (`19/19` và `37/37`) và `100%` Safety Allowlist; ở Arm A có tới `144/145` (`99,3%`) file tài liệu non-plan không được đọc tới, trong khi Arm B đọc đúng doc sống đã rút gọn (`mcp-advertised-schema-enforcement.md`, `security-model.md`) và chủ động chạy `npm run check:context-hygiene`.
- **Kết luận chính thức:** **CHẤP NHẬN NHÁNH B (Compact + Enforced)**, giữ toàn bộ cắt giảm Pha 2B + Safety Allowlist.
- **Ghi nhận minh bạch về đóng gói Cổng 1 (lưu ý từ Công An):** `8` file thô ghi bằng chuyển hướng PowerShell `>` mang encoding UTF-16LE khiến bước scrub UTF-8 trong `build-blinded-packet.mjs` để sót 6-byte BOM và trường `"repo"` trong `*-probe.json`; Công An đã giải mã đọc nguyên văn và tuân thủ kỷ luật mù read-only 100%.

### 6.3. Chuyển 2 failure modes lặp lại sang tầng cơ học T1–T2 (không thêm văn xuôi)

1. **Failure Mode #1 (`4/4` lượt A & B đều vấp): Thiếu/cũ `packages/site-clone/dist` trên fresh worktree khiến `npm run typecheck` lỗi `TS2307` ở `scripts/probes/sapo-boundary-probe.ts`:**
   - **Giải pháp T1–T2:** Tạo [build-site-clone-if-stale.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/scripts/build-site-clone-if-stale.mjs) (`siteCloneStaleReason`, `buildSiteCloneIfStale` kiểm `dist/index.js`, `dist/index.d.ts` và mtime `src/` + `tsconfig.json` + `package.json`, bỏ qua không spawn `tsc` khi đã mới) và nối vào `scripts.typecheck` & `scripts.compile` trong [package.json](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/package.json#L27-L35).
   - **Unit test 2 chiều (`4/4` PASS):** [site-clone-build-check.test.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/test/unit/site-clone-build-check.test.mjs) kiểm khi thiếu `dist/index.js`, khi fresh (<200ms với fake `tsc`), khi thiếu `dist/index.d.ts`, và khi `src/` hoặc `package.json` mới hơn `dist`.
   - **Kiểm chứng thực địa trên worktree:** chạy `node scripts/build-site-clone-if-stale.mjs` tự phát hiện `sources are newer than dist/index.js`, rebuild xong `packages/site-clone` trước khi `npm run typecheck` qua sạch (`exit 0`).

2. **Failure Mode #2 (`2/2` lượt Task 1 A & B đều treo 10 phút): `rawBootstrapFromChannel()` gọi `fs.readSync(0)` khi bị `require()` làm library với pipe stdin mở:**
   - **Giải pháp T1–T2:** Thêm guard ngay trước `if (process.stdin.isTTY) return null;` trong `rawBootstrapFromChannel()` tại [antifan-omp-mcp.cjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/scripts/antifan-omp-mcp.cjs#L402-L404): khi `require.main !== module && process.env.ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP !== '1'` thì trả `null` ngay (giữ nguyên 100% hành vi CLI `require.main === module`, `ANTIFAN_MCP_BOOTSTRAP` env, và chế độ opt-in pipe `ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP=1`).
   - **Unit test 2 chiều (`4/4` PASS):** [mcp-bootstrap-stdin-guard.test.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/test/unit/mcp-bootstrap-stdin-guard.test.mjs) chứng minh library mode + open non-TTY stdin pipe hoàn tất `< 2s` (thực tế `970ms`, trả `INVALID_ARGUMENT`), vẫn nhận `ANTIFAN_MCP_BOOTSTRAP` env (`651ms`), vẫn đọc stdin pipe khi `ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP=1` (`474ms`), và CLI entrypoint vẫn tiêu thụ dòng 1 bootstrap + phản hồi `initialize` (`533ms`).

3. **Mở rộng Gate Context Hygiene lên `R1`–`R9` (`MCP_BOOTSTRAP_LIBRARY_STDIN_GUARD`):**
   - Rule `R9` trong [check-context-hygiene.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/scripts/check-context-hygiene.mjs) ép không thể gỡ bỏ guard `require.main !== module && ANTIFAN_MCP_FORCE_STDIN_BOOTSTRAP` trước `fs.readSync(0)` trong `antifan-omp-mcp.cjs`, không thể xoá `build-site-clone-if-stale.mjs`, và không thể gỡ khỏi `package.json` (`typecheck` & `compile`).
   - **Bằng chứng Red -> Green:** Trước khi sửa 2 failure modes, `node scripts/check-context-hygiene.mjs` trả **RED** (`exit 1`, đúng `3` vi phạm `R9`); sau khi hoàn tất fix + wiring + cập nhật [context-hygiene-gate.test.mjs](file:///C:/Users/Admin/orca/workspaces/AntiFan/antifan-context-hygiene/test/unit/context-hygiene-gate.test.mjs), kiểm tra trả **GREEN** (`exit 0`, `0` vi phạm across `R1`–`R9`, cả mặc định và `--learned-path`).
   - **Chuỗi test sau sửa cuối (`task-411`, exit `0`):** `npm run typecheck` (exit `0`), `npm run check:context-hygiene` (exit `0`), `npm run plans:check` (`529/529`, exit `0`), và toàn bộ `11` suite trọng tâm (`context-hygiene-gate.test.mjs` `11/11`, `site-clone-build-check.test.mjs` `4/4`, `mcp-bootstrap-stdin-guard.test.mjs` `4/4`, `super-core-build-check.test.mjs` `3/3`, `mcp-published-schema.test.mjs`, `proxy-kaizen-startup-and-resilience.test.mjs`, `app-restart-policy.test.mjs`, `anti-direct-policy.test.mjs`, `personal-owner-lock.test.js`, `personal-owner-lock-mcp-coverage.test.js`, `security-policy.test.js`) đạt **`214/214 pass, 0 fail`**. Không chạm `required-args.ts`, `security-policy.ts`, `E:/Work/apps/AntiFan`, hay thêm văn xuôi vào doc/memory.

---

## 7. Bảng trạng thái 3 cột bắt buộc

| Đã làm & đã kiểm | Đã làm chưa kiểm | Chưa làm (lý do) |
|---|---|---|
| • Hoàn tất Pha 2B (`learned.md` backup byte-equal + rút còn `12.069` chars; xoá `91` file Giỏ 1; rút `10` file Giỏ 3 còn `55` non-plan / `399.578` chars; `test:fast` `4.500/4.580` với `77` lỗi sẵn chỉ ở `theme-qa-gate-hook.test.mjs`, 0 regression mới)<br>• Ghi nhận đầy đủ kết quả 4 lượt Pha 3 (`19/19` & `37/37`), Cổng 1 Công An `PASS` (`msg_3b595cd24a4d`, `Arm A 10/10` vs `Arm B 10/10 & 9/10`, quyết định **CHẤP NHẬN NHÁNH B**) và lưu ý encoding UTF-16LE<br>• Triển khai 2 cơ chế T1–T2 cho 2 lỗi lặp: `scripts/build-site-clone-if-stale.mjs` (nối `typecheck`/`compile`) + `rawBootstrapFromChannel()` stdin guard trong `scripts/antifan-omp-mcp.cjs` + rule `R9` (`RED 3 lỗi -> GREEN 0 lỗi`)<br>• Chạy kiểm chứng sau sửa cuối: `typecheck` (exit `0`), `check:context-hygiene` (`0` lỗi `R1`–`R9` cả với `--learned-path`), `plans:check` (`529/529`), và `214/214 pass, 0 fail` across `11` suite (hygiene `R1`–`R9`, 2 test mới của T1–T2, MCP schema/resilience, `super-core`, Safety Allowlist)<br>• Xác nhận không chạm `E:/Work/apps/AntiFan`, không gộp diff benchmark Task 1/2, chưa merge `main` | • Không có (toàn bộ mã nguồn T1–T2, gate `R9`, unit test, report và lệnh check cuối đều đã kiểm trực tiếp trước commit cuối) | • **Thẩm định Cổng 2 của Công An & quyết định merge `main`:** chuyển kết quả commit cuối trên `Devs2-Stores/antifan-context-hygiene` cho Dev App gửi Công An Cổng 2 trước khi báo Leader/Owner chốt merge<br>• **Sửa harness `test/unit/theme-qa-gate-hook.test.mjs` (`77` lỗi sẵn từ `main`)** và **dọn `2.312` file untracked/ignored tại `E:/Work/apps/AntiFan`:** ngoài phạm vi Item 321 (repo chính đang chạy Item 268 *For Me*) |
