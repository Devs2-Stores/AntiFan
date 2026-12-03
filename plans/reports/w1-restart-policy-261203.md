# Báo cáo Task W1: Cấm Leader/worker tự restart/kill app AntiFan khi chưa có chủ duyệt

- **Task ID:** `task_eb1b1a45dbf9`
- **Worker session:** `orca_session_id:012e16f8-208c-4ca2-b008-a95eb7d10262`
- **Coordinator session:** `orca_session_id:4ce5f24d-7e3c-4ec2-b04c-a8449a0b6236`
- **Ngày hoàn thành:** 2026-12-03

---

## 1. Mục tiêu & tóm tắt giải pháp

Triển khai quy tắc và rào chắn hai lớp nhằm ngăn mọi agent (Leader OMP, worker OMP, worker `agy`) tự ý quit, restart hoặc kill app AntiFan đang chạy (`electron.exe`, main process) hay `daemon-host`, hoặc ra lệnh cho worker làm việc đó khi chưa có sự cho phép rõ ràng của chủ trong hội thoại:

1. **Lớp văn bản (skill + preamble dispatch + repo rules):** Cập nhật `skills/antifan-leader/**`, toàn bộ template dispatch trong `scripts/leader/templates/**` và `AGENTS.md`. Khi một thay đổi code/hook cần restart app AntiFan mới có hiệu lực, agent phải dừng và báo `STATUS: NEEDS_INPUT` (Leader dùng `stop: destructive`) `"cần restart app AntiFan để áp dụng"`.
2. **Lớp code cưỡng chế (OMP hooks):** Tạo module chính sách `src/omp-hooks/app-restart-policy.ts` (`REFUSED_APP_RESTART`) và gắn vào cả hai cổng `edit-guard.ts` (mọi session OMP kể cả `unset`/không có `ANTIFAN_*` env) và `leader-guard.ts` (`planLeaderToolCall` cho `bash` và `eval`, đồng thời che chắn cả Agy Leader sau khi cài lại hook).

---

## 2. Cơ chế chặn trong code (`src/omp-hooks/app-restart-policy.ts`)

- **Mã từ chối:** `APP_RESTART_CODES.APP_RESTART = "REFUSED_APP_RESTART"`. Thông điệp refuse nêu rõ đoạn lệnh bị chặn, lý do cụ thể và yêu cầu dừng để báo `STATUS: NEEDS_INPUT` / `stop: destructive` `"cần restart app AntiFan để áp dụng"`.
- **Ba nhóm bị chặn (cho `bash`, shell con bọc ngoài, pipeline, và `eval`/`node -e`/`python -c`):**
  - **Nhóm A (`RESTART_SCRIPT_RE`):** chạy `scripts/antifan-restart*.ps1` (kể cả `antifan-restart-np.ps1`, gọi trực tiếp, `&`, `powershell -File`/`-Command`, `pwsh -f`, `Start-Process`, `cmd /c`, `bash -c`, tách chuỗi bằng dấu nháy, command substitution `$(...)`, pipe chuỗi vào `iex`/`powershell`/`bash`, hoặc gọi từ `eval` JS/Python). Chỉ cho qua nếu trên **cùng statement** có `-DryRun` hoặc `-ReportInFlightOnly` hợp lệ (không đi kèm `:$false` / `$false` / `0` / `$null`). Nếu dòng lệnh nối tiếp có `-DryRun` ở statement trước nhưng gọi thật ở statement sau vẫn bị chặn.
  - **Nhóm B (`QUIT_FLAG_RE`):** truyền `--antifan-quit-request` hoặc `--antifan-force-quit-request` (luôn chặn ngay cả khi có `-DryRun`).
  - **Nhóm C (`KILL_VERBS`, `KILL_METHOD_RE`, `process.kill` / `os.kill`):** `Stop-Process`, `spps`, `taskkill`, `tskill`, `pkill`, `killall`, `kill`, phương thức `.Kill()` / `.Terminate()`, và `process.kill(...)` / `os.kill(...)` trong `eval`/`node -e`/`python -c` nhắm tới `electron`, `electron.exe`, `antifan.exe`, wildcard `*electron*`, hoặc PID đang sống của main AntiFan / `daemon-host`, kể cả qua pipeline (`Get-Process electron | Stop-Process`, `Get-NetTCPConnection -LocalPort 20130`, `daemon.json`) hoặc qua biến gán từ statement trước.
- **Đọc PID bảo vệ an toàn (`readProtectedAntifanPids`):** đọc tuần tự `bridge.json`, `bridge-dev.json` (`configDir`) và `daemon-host/daemon.json`, `daemon-host/daemon-handshake.json` (`dataRoot`), lọc PID còn sống bằng `process.kill(pid, 0)` (coi `EPERM` là tiến trình đang sống). Hoàn toàn không spawn subprocess, không đọc token/secret và luôn fail-open khi thiếu hoặc hỏng file.
- **Các trường hợp được phép đi qua (không false-positive):**
  - `scripts/antifan-restart*.ps1 -DryRun` và `-ReportInFlightOnly` (kể cả khi bọc qua `powershell -Command` hoặc từ `eval`).
  - Lệnh đọc/quan sát: `Get-Process`, `gps`, `Get-CimInstance`, `tasklist`, `Get-NetTCPConnection`.
  - Lệnh tìm kiếm / đọc file / git / chạy test hợp lệ: `rg`, `grep`, `Get-Content`, `git commit -m "..."`, `git log`, `node --test`.
  - Liveness probe signal `0`: `kill -0 <pid>`, `kill -s 0 <pid>`, `node -e "process.kill(..., 0)"`, Python `os.kill(..., 0)`.
  - Dừng/kill PID không liên quan (kể cả trường hợp trùng tiền tố số như `159360` với main PID `15936`).

---

## 3. Diff tóm tắt từng file

### File tạo mới (3 file)
| File | Vai trò / Nội dung chính |
|---|---|
| `src/omp-hooks/app-restart-policy.ts` | Policy thuần + `readProtectedAntifanPids`, `planAppRestartBash`, `planAppRestartEval`, `planAppRestartToolCall` (1319 dòng). |
| `test/fixtures/app-restart-policy/shapes.json` | Corpus 88 test case (`55 block`, `33 pass`) phủ cả `bash` lẫn `eval`, biến thể bọc shell/pipeline/bypass và look-alike hợp lệ. |
| `test/unit/app-restart-policy.test.mjs` | Bộ test replay 88 corpus cases + 5 unit/integration tests cho `readProtectedAntifanPids`, `edit-guard` (có audit log), `leader-guard`, và bundle `install-omp-hooks.mjs` bằng temp `PI_CODING_AGENT_DIR` (tổng 93 tests). |

### File đã sửa trong phạm vi task (11 file)
| File | Thay đổi (+ / -) | Nội dung tóm tắt |
|---|---|---|
| `skills/antifan-leader/SKILL.md` | `+4 / -1` | Thêm quy tắc `AntiFan app restart/kill prohibition (owner rule, 03/12/2026)` dưới `## Boundary` và bổ sung vào mục `Rules that never change:`. |
| `skills/antifan-leader/references/feedback-rules-and-probes.md` | `+2 / -1` | Sửa dòng `ownerKey` (yêu cầu restart thì báo `stop: destructive` / `NEEDS_INPUT`, không tự restart) và thêm bullet `AntiFan app restart/kill guard (03/12/2026)`. |
| `skills/antifan-leader/references/leader-discipline.md` | `+4 / -2` | Thêm mục cấm ở đầu `## 4. Never`; thêm hành vi restart/quit/kill app AntiFan / `daemon-host` vào lớp `destructive` trong `## 4b`; ghi rõ allowlist dev server không bao giờ gồm AntiFan / `daemon-host`. |
| `skills/antifan-leader/references/ledger-and-rounds.md` | `+1 / -1` | Cập nhật ghi chú build/restart ở mục stop hook: báo chủ `stop: destructive` / `NEEDS_INPUT` thay vì tự restart hoặc giao worker restart. |
| `scripts/leader/templates/worker-header.md` | `+1` | Thêm bullet đầu tiên dưới `# Tool gotchas` cấm OMP & `agy` quit/restart/kill app AntiFan hoặc `daemon-host`, nêu `REFUSED_APP_RESTART` và `STATUS: NEEDS_INPUT`. |
| `scripts/leader/templates/worker-header-adhoc.md` | `+1` | Thêm bullet tương tự vào preamble worker adhoc. |
| `scripts/leader/templates/agy-progress.md` | `+1` | Thêm bullet cấm quit/restart/kill app AntiFan vào đầu giao thức worker `agy`. |
| `scripts/leader/templates/close-followup.md` | `+1 / -1` | Bổ sung cấm quit/restart/kill app AntiFan / `daemon-host` vào đoạn ràng buộc vòng đóng. |
| `scripts/leader/templates/review-followup.md` | `+1 / -1` | Bổ sung cấm quit/restart/kill app AntiFan vào mục `3. TUYỆT ĐỐI KHÔNG:`. |
| `src/omp-hooks/edit-guard.ts` | `+22` | Import `planAppRestartToolCall`, `readProtectedAntifanPids`; thêm `gateAppRestart` và chạy trong `tool_call` ngay sau `gateSecretExposure` (chặn ở mọi mode kể cả `unset` / thiếu env, ghi audit row `code: "REFUSED_APP_RESTART"`). |
| `src/omp-hooks/leader-guard.ts` | `+5` | Import `planAppRestartBash`, `planAppRestartEval`, `readProtectedAntifanPids`; kiểm tra trước ở nhánh `bash` và `eval` trong `planLeaderToolCall`. |

### File ngoài danh sách hẹp ban đầu cần sửa & lý do (4 file)
| File | Thay đổi (+ / -) | Lý do cần sửa |
|---|---|---|
| `AGENTS.md` | `+5` | Thêm mục `## AntiFan app restart/kill guard` làm quy tắc mức repo cho worker `agy` (do OMP hook không chặn `agy` worker — mục 3 của đề bài). |
| `test/unit/edit-guard.test.mjs` | `+2 / -2` | Thêm `"app-restart-policy"` vào danh sách file copy sang thư mục tạm `.mts` và regex rewrite import vì `edit-guard.ts` nay import `./app-restart-policy`. |
| `test/unit/leader-guard.test.mjs` | `+1 / -1` | Thêm `"app-restart-policy"` vào mảng `UNIT` copy sang `.mts` vì `leader-guard.ts` nay import `./app-restart-policy`. |
| `test/unit/hook-false-positive-corpus.test.mjs` | `+1 / -1` | Thêm `"app-restart-policy"` vào mảng `UNIT` copy sang `.mts` vì test nạp `leader-guard.ts`. |

> **Xác nhận an toàn:** Không đụng `scripts/leader/agy-liveness.mjs` hay bất kỳ file dirty nào của session khác (`src/main/**`, `src/renderer/**`, `test/main/**`, `test/fixtures/visual-quality/**`, `test/unit/leader-agy-liveness.test.mjs`, `test/unit/leader-job-overlap.test.mjs`, `test/unit/leader-job-record-autoclose.test.mjs`, `plans/handoffs/*`). Không cài đè vào `~/.omp/agent/hooks` thật và không restart app AntiFan.

---

## 4. Lối thoát khi chủ đã đồng ý

- **Hiện trạng trong `theme-push-policy.ts` và `theme-push-approval.ts`:**
  - `src/omp-hooks/theme-push-policy.ts` **không** có cờ hay biến môi trường nào để agent tự bypass.
  - `src/omp-hooks/theme-push-approval.ts` dùng cơ chế bản ghi 1 lần (`leader-push-approval/1`, TTL 30 phút dưới `<dataRoot>/runtime/leader-push-approvals/<id>.json`) do **Leader** tạo qua CLI `leader-job.mjs approve-push` sau khi chủ đồng ý, kèm tamper check `REFUSED_THEME_APPROVAL_SELF` chặn worker tự tạo/sửa store.
- **Tại sao chưa tái sử dụng nguyên xi pattern `theme-push-approval`:** Với push theme live, Leader là thực thể được phép xác nhận và ghi approval cho worker; ngược lại với thao tác restart/kill AntiFan, **chính Leader OMP cũng bị cấm** tự duyệt hay tự chạy. Nếu dùng store do CLI agent/Leader ghi được thì Leader có thể tự cấp quyền cho mình.
- **Đề xuất (giữ đơn giản, không tự bịa cơ chế lớn trong W1):**
  1. **Phương án 1 — Chủ tự chạy trực tiếp (khuyến nghị, đơn giản nhất):** Giữ hard-block trong hook agent; khi có thay đổi cần restart, agent dừng và báo `NEEDS_INPUT` / `stop: destructive`. Chủ tự chạy `scripts/antifan-restart.ps1` trực tiếp trong shell người dùng (không đi qua `edit-guard` / `leader-guard`) hoặc bấm restart từ UI.
  2. **Phương án 2 — Token 1 lần tách khỏi Leader (nếu cần uỷ quyền lại cho agent sau khi chủ bấm "Đồng ý"):** Tạo store riêng `<dataRoot>/runtime/app-restart-approvals/<id>.json` (TTL ngắn 5–10 phút, consume ngay sang `.used.json` như `theme-push-approval.ts`), nhưng **chỉ Electron main process (từ nút UI do chủ xác nhận) hoặc script ngoài quyền agent mới được ghi**, đồng thời `edit-guard` và `leader-guard` chặn mọi lệnh agent chạm tới thư mục `app-restart-approvals`.

---

## 5. Giới hạn với worker `agy` (Antigravity) & phương án chặn

- **Giới hạn kỹ thuật:** OMP hook (`~/.omp/agent/hooks/pre/antifan-edit-guard.js`, `antifan-leader-guard.js`) chỉ chạy trong tiến trình OMP, **không tự động chạy cho worker `agy`**.
- **Thực trạng hook `agy` hiện có (`src/agy-hooks/antifan-leader-guard-agy.mjs` & `scripts/install-agy-hooks.mjs`):**
  - `antifan-leader-guard-agy.mjs` (được cài vào `~/.gemini/config/hooks.json` cho `PreToolUse` `*`) ánh xạ `run_command` sang `{ toolName: "bash", input: { command } }` và gọi `guard.planLeaderToolCall(params)` từ `OMP_LEADER_GUARD`.
  - Vì vậy **Agy Leader** (khi có `ANTIFAN_TERMINAL_SESSION_ID` trong registry leaders) **sẽ bị chặn `REFUSED_APP_RESTART`** sau khi cài lại OMP hooks (`install-omp-hooks.mjs --install`).
  - Ngược lại, **worker `agy`** (`leaderStatus === "not-leader"`, dòng 696–700) và **session Orca / standalone `agy`** không có `ANTIFAN_TERMINAL_SESSION_ID` (dòng 662–666) hiện trả về `{"decision":"allow"}` ở fast-path và bỏ qua guard.
- **Các biện pháp đã áp dụng ngay (mức văn bản trong repo):**
  - Thêm mục `## AntiFan app restart/kill guard` vào `E:/Work/apps/AntiFan/AGENTS.md` để mọi session `agy` trong repo đều nạp ngay luật cấm.
  - Thêm dòng luật cấm trực tiếp vào preamble dispatch trong `worker-header.md`, `worker-header-adhoc.md`, `agy-progress.md`, `close-followup.md`, `review-followup.md` và `skills/antifan-leader/**`.
- **Đề xuất chặn bằng code cho `agy` (follow-up ngoài phạm vi sửa `src/agy-hooks` / `src/main` của task này):**
  1. Bổ sung kiểm tra `app-restart-policy` cho `run_command` ngay đầu nhánh `PreToolUse` trong `src/agy-hooks/antifan-leader-guard-agy.mjs` — **trước** hai nhánh thoát sớm `!terminalId` (dòng 662–666) và `not-leader` (dòng 696–700), rồi cài lại qua `node scripts/install-agy-hooks.mjs --install`.
  2. Tùy chọn gắn thêm `planAppRestartBash` tại `src/main/tools/worker-terminal-input-gate.ts` (tương tự `gateThemeLine`) để chặn ngay tại lớp Manager `terminal.write`.
  3. Nếu muốn áp dụng cả cho session `agy` không mở trong workspace `AntiFan`, cân nhắc thêm 2–3 dòng rule vào `E:/Work/AGENTS.md` hoặc `C:/Users/Admin/.gemini/GEMINI.md` (do chủ/coordinator quyết định).

---

## 6. Bằng chứng kiểm chứng thực tế

Tất cả các lệnh dưới đây được chạy **sau lần sửa cuối cùng** trên workspace `E:/Work/apps/AntiFan`:

1. **Test policy mới + tích hợp hook + bundle `install-omp-hooks.mjs`:**
   ```powershell
   node --require ./scripts/test-file-roots.cjs --test --test-force-exit test/unit/app-restart-policy.test.mjs
   ```
   Kết quả: **exit 0 — `tests 93`, `pass 93`, `fail 0`** (88 corpus cases `block`/`pass` + `readProtectedAntifanPids` + `edit-guard tool_call` & audit log + `leader-guard planLeaderToolCall`/`leaderGuardHook` + bundle `install-omp-hooks.mjs` vào temp `PI_CODING_AGENT_DIR`, duration ~1579 ms).

2. **Kiểm tra TypeScript:**
   ```powershell
   node scripts/tsc-gate.mjs -p ./ --noEmit
   ```
   Kết quả: **exit 0** (không có lỗi type).

3. **Test corpus `theme-push-policy` và `install-omp-hooks` hiện có:**
   ```powershell
   node --require ./scripts/test-file-roots.cjs --test --test-force-exit test/unit/hook-false-positive-corpus.test.mjs test/unit/install-omp-hooks.test.mjs
   ```
   Kết quả: **exit 0 — `tests 179`, `pass 179`, `fail 0`** (duration ~11792 ms).

4. **Test `edit-guard` và `leader-guard` hiện có:**
   ```powershell
   node --require ./scripts/test-file-roots.cjs --test --test-force-exit test/unit/edit-guard.test.mjs test/unit/leader-guard.test.mjs
   ```
   Kết quả: **exit 0 — `tests 537`, `pass 537`, `fail 0`** (duration ~75471 ms).

5. **Test template dispatch & guard `agy` liên quan:**
   ```powershell
   node --require ./scripts/test-file-roots.cjs --test --test-force-exit test/unit/leader-job.test.mjs test/unit/leader-job-handover.test.mjs test/unit/leader-job-review.test.mjs test/unit/antifan-leader-guard-agy.test.mjs
   ```
   Kết quả: **exit 0 — `tests 95`, `suites 14`, `pass 95`, `fail 0`** (duration ~142443 ms).

---

## 7. Việc còn lại cho coordinator / chủ

- Review diff các file Task W1 và commit theo kế hoạch điều phối.
- Sau khi duyệt, chạy cài đặt OMP hooks vào thư mục live (nhiệm vụ này chỉ mới test bundle trên `PI_CODING_AGENT_DIR` tạm):
  ```powershell
  node scripts/install-omp-hooks.mjs --install --hook edit-guard
  node scripts/install-omp-hooks.mjs --install --hook leader-guard
  ```
  (hoặc `node scripts/install-omp-hooks.mjs --install`). Lưu ý các session OMP mở mới sau khi cài sẽ nạp bundle có `REFUSED_APP_RESTART`.

Status: DONE
