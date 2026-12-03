# Báo cáo Task W4 — POC Giai đoạn 1: OMP chạy trong Orca + AntiFan MCP

- **Ngày thực hiện:** 2026-12-03 (UTC+7)
- **Người thực hiện:** Worker `orca_session_id:fee5dce7-6181-4ce6-8692-3e8b91ac545f` (`task_4378a46002c4`, `ctx_e07cd375ae9d`)
- **Môi trường đo (chỉ đọc + probe stdio read-only, không restart app/process):**
  - Orca `1.4.285` (`C:/Users/Admin/AppData/Local/Programs/orca/resources/bin/orca.exe`, main PID `1864`)
  - OMP `v19.4.1` (`C:\Users\Admin\AppData\Local\omp\omp.exe`)
  - AntiFan Desktop chạy thật từ checkout `E:/Work/apps/AntiFan-WebHub` (main PID `15936`)
  - Repo làm việc: `E:/Work/apps/AntiFan` (HEAD `1e28a411`)

---

## 1. Tóm tắt điều hành & Hiện trạng plugin sau commit revert `5639041d`

Mô hình phối hợp mục tiêu (**Orca = workbench, OMP = agent, AntiFan = control plane + Visual QA qua MCP**) đã vận hành thực tế ở mức nền tảng trong POC Giai đoạn 1: **8/10 mục checklist đạt `PASS`**, **1/10 mục `FAIL` về cấu hình an toàn (`Agent Permissions` đang để `full-access` cho native chat)** và **1/10 mục `CHƯA KIỂM` (Restart/Restore — giữ nguyên để chủ tự kiểm theo quy trình)**.

### Phát hiện quan trọng về plugin Orca sau commit revert `5639041d`
- Commit `5639041d79f8295f8a3155b49d8452d822db205a` (`2026-12-02 12:06:01 +0700`, `revert: remove Orca Web Hub integration`) đã xoá 58 file (-21.796 dòng), gồm `packages/orca-antifan-hub` và `packages/orca-theme-guard` khỏi repo `E:/Work/apps/AntiFan`.
- Tuy nhiên lệnh `orca plugin list` và `orca plugin list --json` cho thấy **cả 2 plugin vẫn đang được cài và ở trạng thái `running` (`trusted-worker`)** trong `C:\Users\Admin\AppData\Roaming\orca\plugins\` (chạy trên 2 tiến trình `Orca.exe ... plugin-host-entry.js` PID `15404`, `7836`, với `pluginSystemEnabled: true` trong `profile-state.db`):
  1. `local.antifan-web-hub 0.1.0` — nguồn `C:\Users\Admin\orca\workspaces\AntiFan\orca-integration\packages\orca-antifan-hub` (`contentHash: 6d4579eb...`), vẫn đang khai báo MCP server `antifan-web-hub` (`node E:/Work/apps/AntiFan/scripts/antifan-omp-mcp.cjs --safe-tool-names`) và 3 hook `agent.launch.before`, `agent.tool.before`, `agent.tool.after`.
  2. `local.antifan-theme-guard 0.1.0` — nguồn `E:\Work\apps\orca-plugins\orca-theme-guard` (`contentHash: 7abc5042...`), vẫn chạy 2 hook `agent.tool.before`, `agent.tool.after`.
- **Hệ quả thực tế quan sát qua `Win32_Process`:** các worker `agy.exe` trong Orca hiện bị khởi chạy **2 tiến trình `antifan-omp-mcp.cjs` song song** (1 bản từ `E:\Work\apps\AntiFan-WebHub\scripts\antifan-omp-mcp.cjs`, 1 bản từ `E:/Work/apps/AntiFan/scripts/antifan-omp-mcp.cjs --safe-tool-names` do plugin `local.antifan-web-hub` bơm vào), đồng thời hook của plugin đã revert vẫn tiếp tục can thiệp ngầm. Chủ dự án nên gỡ chủ động bằng `orca plugin uninstall local.antifan-web-hub` và `orca plugin uninstall local.antifan-theme-guard` khi sẵn sàng.

---

## 2. Bảng Checklist kiểm chứng POC Giai đoạn 1

| # | Hạng mục kiểm tra | Trạng thái | Tóm tắt bằng chứng |
|---|---|---|---|
| 1 | Khởi chạy OMP qua Orca | **PASS** | Agent ID `omp` (`OMP (default)`). 4 tiến trình `omp.exe acp --plugin-dir .../native-chat-visuals` chạy dưới `Orca.exe` (PID `1864`); truyền `PI_CODING_AGENT_DIR` + các biến `ORCA_*`. |
| 2 | Resume session OMP trong Orca | **PASS** | OMP hỗ trợ `-c`, `-r`, `--restore`; `orca search` đã index 2.867 session `omp` và sinh `resumeCommand`; `agent-session-domain.db` ghi nhận 28 lượt `resumed` trên 20 session OMP. |
| 3 | Skills được nạp đúng | **PASS** | Orca trỏ `PI_CODING_AGENT_DIR=C:\Users\Admin\.omp\agent`; giữ nguyên 380 skills + 368 managed-skills + 126 `~/.agents/skills`; 28/42 phiên OMP-in-Orca đọc skill `skill://...` thành công. |
| 4 | MCP AntiFan từ OMP trong Orca | **PASS** | `mcp.json` cấu hình `antifan-browser`; `omp.exe` PID `17008`/`22900` đang chạy `antifan-omp-mcp.cjs --safe-tool-names`; stdio JSON-RPC trả 183 tools & gọi live `core_stats` OK; 3/42 phiên gọi 88 lượt `mcp__antifan_*`. |
| 5 | Hooks OMP (`src/omp-hooks`) trong Orca | **PASS** | 6 hook biên dịch ở `~/.omp/agent/hooks/` qua `.antifan-hooks.json`, chạy in-process qua `pi.on(...)` độc lập terminal host. Có log chặn thật với `terminalSessionId: null` (`REFUSED_THEME_COMPLEX`, `REFUSED_SECRET_EXPOSURE`). |
| 6 | Trạng thái session/agent status | **PASS** | `orca agent list`, `orca worktree ps`, `orca orchestration worker-list` cập nhật đủ `working`/`done`/`blocked` và 122 Dispatches; extension `orca-agent-status.ts` phủ cả chế độ terminal/PTY. |
| 7 | Quyền (`Agent Permissions`) | **FAIL** | Orca không chèn cờ `--yolo` vào argv OMP, nhưng `nativeChatPermissionMode` & `agentPermissionDefault` đang là `"full-access"` khiến **35/54** phiên OMP chạy `full-access`. Cần chuyển sang **Manual** cho production. |
| 8 | Browser Orca vs AntiFan MCP | **PASS** | Orca chỉ có 1 partition `Partitions/orca-browser` & profile `default`, không tự tách cookie theo worktree nếu chưa tạo profile `isolated`. AntiFan MCP nối Bridge AntiFan Desktop (`127.0.0.1:20129`), không trỏ browser Orca. |
| 9 | Restart / Restore | **CHƯA KIỂM** | Không tự thử theo luật bắt buộc. Đã lập quy trình 2 kịch bản (restart Orca + restart AntiFan) và bảng tiêu chí đạt để chủ tự chạy. |
| 10 | Nested worktree (OMP vs Orca) | **PASS** | `nestWorkspaces: true`, `nestedWorkerMaxDepth: 10`, `task.maxConcurrency: 10`; 9/42 phiên OMP-in-Orca gọi `task` (4 phiên có ngữ cảnh worktree). Đã ghi nhận 5 rủi ro xung đột & khuyến nghị tách vai trò. |

---

## 3. Chi tiết bằng chứng từng mục

### Mục 1: Khởi chạy OMP qua Orca (`PASS`)
- **Agent ID trong Orca:** `orca agent installed` liệt kê `omp   OMP (default)`. Trong `C:\Users\Admin\AppData\Roaming\orca\profiles\local-default\profile-state.db` (domain `settings`, cập nhật `2026-12-03T06:46:38.164Z`):
  - `defaultTuiAgent`: `"omp"`
  - `agentDefaultSurface`: `"chat"`
  - `nativeChatSessionOptions.omp`: `{"model": "anthropic/claude-opus-5-5", "valuesByModel": {"anthropic/claude-opus-5-5": {"effort": "high"}}}`
- **Argv thực tế (từ `Get-CimInstance Win32_Process`):** dưới `Orca.exe` (PID `1864`) đang có 4 tiến trình `omp.exe` chạy ở chế độ **ACP (Agent Client Protocol)**:
  - PID `21652` (session coordinator `4ce5f24d`): `"C:\Users\Admin\AppData\Local\omp\omp.exe acp --plugin-dir C:\Users\Admin\AppData\Local\Programs\orca\resources\native-chat-visuals --model anthropic/claude-opus-5-5"`
  - PID `5268`, `17008`, `22900`: `"C:\Users\Admin\AppData\Local\omp\omp.exe acp --plugin-dir C:\Users\Admin\AppData\Local\Programs\orca\resources\native-chat-visuals"`
- **Biến môi trường Orca truyền cho agent:**
  - `agent-session-domain.db` (bản ghi `4ce5f24d`) ghi nhận `accountHome: { variable: "PI_CODING_AGENT_DIR", path: "C:\\Users\\Admin\\.omp\\agent" }`.
  - Môi trường tiến trình chạy trong Orca nhận: `ORCA_CLI_COMMAND=C:\Users\Admin\AppData\Local\Programs\orca\resources\bin\orca.exe`, `ORCA_AGENT_SESSION_ID`, `ORCA_AGENT_SESSION_SPAWN_TOKEN`, `ORCA_STRUCTURED_SESSION=1`, `ORCA_TERMINAL_HANDLE`, `ORCA_APP_VERSION=1.4.285`, `ORCA_USER_DATA_PATH=C:\Users\Admin\AppData\Roaming\orca`, `ORCA_CHAT_SCRATCH_DIR`, `ORCA_WSL_HOSTS_GATE_STATE=open`.
  - Riêng chế độ terminal/PTY còn truyền `ORCA_PANE_KEY`, `ORCA_AGENT_HOOK_PORT`, `ORCA_AGENT_HOOK_TOKEN`, `ORCA_AGENT_HOOK_ENDPOINT`, `ORCA_WORKTREE_ID`, `ORCA_TAB_ID`, `ORCA_AGENT_LAUNCH_TOKEN` (xác minh từ `C:\Users\Admin\.omp\agent\extensions\orca-agent-status.ts:199-243,308-320`).
- **Lưu ý hạ tầng:** `orca status` đang cảnh báo `degraded: New terminals on this host run inside the server process and will not survive a server restart: the terminal daemon is not running or cannot take new terminals.` (log `C:\Users\Admin\AppData\Roaming\orca\logs\daemon.log` cho thấy daemon tự tắt với `reason: "idle"`). Điều này không chặn `omp acp` nhưng làm terminal surface không sống qua server restart.

### Mục 2: Resume session OMP trong Orca (`PASS` — có lưu ý auto-resume)
- **Hỗ trợ từ OMP CLI (`omp v19.4.1`, `omp --help`):** hỗ trợ `-c, --continue`, `-r, --resume=<value>`, `--restore=<value>`, `--session-dir=<value>`.
- **Hỗ trợ từ Orca (`orca search` + `agent-session-domain.db`):**
  - `orca search --index-status --json`: `enabled: true`, `phase: "current"`, `supportedAgents` có `"omp"`, đã index **2.867 session `omp`** (trong tổng 4.854 file / 574.201 tin nhắn).
  - `orca search "antifan-omp-mcp" --agent omp --limit 3 --json`: với session OMP độc lập trả sẵn `resumeCommand` dạng `cmd /d /s /c "cd /d \"\"<cwd>\"\" && omp --resume \"\"<path>.jsonl\"\""`; với session OMP native chat của Orca gắn `structuredSession: { sessionId, workspaceId }` + `accountHome`.
  - `agent-session-domain.db` (`54` bản ghi `provider="omp"`): trường `providerHandleChain` ghi nhận `created: 37`, `adopted: 5`, **`resumed: 28`** trải trên **20 session OMP** (vd `ce71fb53`, `21449c1e`, `28bd0f2d`, `7fa6d890`, `7541f914`), chứng minh resume phiên ACP theo `handle.nativeId` hoạt động thực tế.
- **Lưu ý độ ổn định resume tự động sau crash/restart:** `profile-state.db` đặt `nativeChatResumeWorkOnRestart: false`; file `C:\Users\Admin\AppData\Roaming\orca\agent-session-recovery.json` ghi nhận 1 ca thất bại (`7fa6d890`, `outcome: "refused"`, lý do `"Orca couldn't prepare OMP to start on the computer running this chat. Send your message to try again."`) và bảng `journal_submission_attempts` ghi nhận **12/12** lần thử `recovered = 1` của `omp` đều có `dispatch_state: "rejected"`.

### Mục 3: Skills được nạp đúng (`PASS`)
- Orca đặt `PI_CODING_AGENT_DIR=C:\Users\Admin\.omp\agent` nên OMP đọc đúng cấu hình `C:\Users\Admin\.omp\agent\config.yml:48-117` (`enableClaudeUser: false`, `ignoredSkills: [ak:*]`, `manualSkills: [...]`).
- Kiểm đếm thư mục thực tế:
  - `C:\Users\Admin\.omp\agent\skills`: **380** mục
  - `C:\Users\Admin\.omp\agent\managed-skills`: **368** mục
  - `C:\Users\Admin\.agents\skills`: **126** mục
- Cờ `--plugin-dir C:\Users\Admin\AppData\Local\Programs\orca\resources\native-chat-visuals` chỉ bổ sung tính năng inline visuals của Orca, không che khuất hoặc ghi đè thư mục skills của OMP.
- **Bằng chứng thực nghiệm:** trong 42 file transcript `~/.omp/agent/sessions/**/*.jsonl` khớp `nativeId` với `agent-session-domain.db`, có **28/42 session** đã đọc skill qua `skill://...` (vd `skill://antifan-loss-triage`, `skill://orca-antifan-webhub`, `skill://antifan-leader`) hoặc đường dẫn trực tiếp trong `~/.omp/agent/skills/...`.

### Mục 4: MCP AntiFan hoạt động từ OMP trong Orca (`PASS`)
- **Cấu hình MCP của OMP:** `C:\Users\Admin\.omp\agent\mcp.json:4-13` định nghĩa server `"antifan-browser"`:
  ```json
  "antifan-browser": {
    "type": "stdio",
    "command": "node",
    "args": ["E:/Work/apps/AntiFan/scripts/antifan-omp-mcp.cjs", "--safe-tool-names"],
    "timeout": 300000,
    "requestIdFormat": "string"
  }
  ```
- **3 lớp bằng chứng độc lập:**
  1. *Tiến trình thực đang chạy dưới Orca (`Win32_Process`):* `omp.exe` PID `17008` (con của `Orca.exe` PID `1864`) đang nuôi `node.exe` PID `25516`, và `omp.exe` PID `22900` đang nuôi `node.exe` PID `22964` — cả hai đều chạy `E:/Work/apps/AntiFan/scripts/antifan-omp-mcp.cjs --safe-tool-names`.
  2. *Kiểm chứng stdio JSON-RPC trực tiếp (không có biến `ANTIFAN_TERMINAL_*`):* chạy `node E:/Work/apps/AntiFan/scripts/antifan-omp-mcp.cjs --safe-tool-names`:
     - `initialize` → trả `serverInfo: {"name":"antifan-omp","version":"1.0.0"}`, `protocolVersion: "2024-11-05"`.
     - `tools/list` → trả **183 tools** (`anti_browser_tabs_list`, `anti_inspect_dom`, `theme_qa_validate`, `core_stats`, ...).
     - `tools/call` read-only (`anti_browser_tabs_list` và `core_stats`) → trả kết quả thật từ AntiFan Desktop đang chạy (tab `884235af-8e07-42b3-ba5a-6e48d0d86bdc` và `{"artifacts":184835,"claims":21200,"evidence":45080,...}`, exit code `0`).
  3. *Lịch sử sử dụng thực tế trong transcript OMP-in-Orca:* `3/42` phiên OMP trong Orca đã gọi tổng cộng **88 lượt `mcp__antifan_browser_*`** (gồm `anti_browser_evaluate`: 13, `anti_browser_tabs_list`: 2, `anti_browser_navigate`: 2, `anti_browser_tabs_create`: 1, `core_context_pack_v2`: 1, `core_record_anti_pattern`: 1, v.v.).

### Mục 5: Hooks OMP (`src/omp-hooks`) chạy khi OMP ở trong Orca (`PASS`)
- **Cơ chế đăng ký:** file `C:\Users\Admin\.omp\agent\hooks\.antifan-hooks.json` (`schema: 1`, `installedAt: "2026-12-03T01:16:42.402Z"`, `repoRoot: "E:\\Work\\apps\\AntiFan"`) đăng ký 6 hook biên dịch sẵn (đặt dưới `~/.omp/agent/hooks/pre/` và `post/`):
  - `pre/antifan-edit-guard.js` (biên dịch từ `src/omp-hooks/edit-guard.ts`, `theme-push-policy.ts`, `edit-guard-policy.ts`, `edit-mode.ts`, `theme-draft-probe.ts`, `theme-paths.ts`, `theme-push-approval.ts`)
  - `pre/antifan-playwright-gate.js` (`src/omp-hooks/playwright-gate.ts`)
  - `pre/antifan-spawn-ram-gate.js` (`src/omp-hooks/spawn-ram-gate.ts`)
  - `pre/antifan-run-state.js` (`src/omp-hooks/run-state.ts`)
  - `pre/antifan-leader-guard.js` (`src/omp-hooks/leader-guard.ts`)
  - `post/antifan-theme-qa-gate.js` (`src/omp-hooks/theme-qa-gate.ts`)
- **Chứng minh độc lập với terminal host:**
  - Theo mã nguồn `src/omp-hooks/edit-guard.ts:511-534,679-760`, hook đăng ký thẳng vào event loop nội bộ của OMP (`pi.on("session_start"|"before_agent_start"|"tool_call"|"tool_result"|"session_shutdown")`), không phụ thuộc PTY hay Terminal Manager của AntiFan. Khi thiếu `ANTIFAN_TERMINAL_SESSION_ID`, `gateThemeCommand` vẫn chạy `gateThemeLine(...)` (chỉ bỏ qua đường `approval` của Leader → fail-closed chặt hơn).
  - `src/omp-hooks/playwright-gate.ts:18` áp dụng khi ở trong terminal AntiFan **hoặc** khi OMP cấu hình server MCP AntiFan (`mcp.json`).
  - `src/omp-hooks/run-state.ts:8` và `src/omp-hooks/leader-guard.ts:1704` chủ động tắt (inert) nếu thiếu `ANTIFAN_TERMINAL_SESSION_ID`, phù hợp định hướng đóng băng hệ Leader/Terminal Manager của AntiFan.
- **Bằng chứng log chạy thật khi OMP chạy trong Orca:**
  - `E:/Work/themes/f1genz/.antifan/edit-guard/01a23a6e-9b98-76f4-8e36-45ac5a89daa1.jsonl:1` (`2026-12-03T06:51:50.476Z`): `decision: "block"`, `code: "REFUSED_THEME_COMPLEX"`, **`terminalSessionId: null`**, `ompSessionId: "01a23a6e-9b98-76f4-8e36-45ac5a89daa1"` (phiên coordinator Orca `7758ffc0-...`).
  - `E:/Work/themes/devs2/.antifan/edit-guard/01a23a6f-6eb5-7672-a99a-13e840087f89.jsonl:1` (`2026-12-03T05:47:34.787Z`): `decision: "block"`, `code: "REFUSED_SECRET_EXPOSURE"`, **`terminalSessionId: null`**.
  - Tổng hợp 42 transcript OMP-in-Orca: **16/42 phiên** ghi nhận **132 lần** mã chặn `REFUSED_*` trong tool result.
- **Bug nhỏ phát hiện:** trong log `01a23a6e` ở trên, lệnh `orca orchestration send --to dispatch:ctx_11db1bf7a82d --body "..."` bị `REFUSED_THEME_COMPLEX` chặn nhầm vì nội dung chuỗi `--body` nhắc từ khóa CLI theme kết hợp biến shell `$O`.

### Mục 6: Trạng thái session/agent status của Orca với OMP (`PASS`)
- `orca agent list` hiển thị đầy đủ phiên OMP theo trạng thái thực: `done` (`4ce5f24d`, `9f112f2b`, `7758ffc0`, ...), `blocked` (`0dd03702`), `working`.
- `orca worktree ps` hiển thị chính xác `agent omp working, 0m ago` / `agent omp idle, 1h ago` cùng trích đoạn `last asked` và `last said`.
- `orca orchestration worker-list` theo dõi đủ 122 Dispatches (`active: 5`, `reclaimable: 4`, `released: 65`, `retained: 23`). `orca terminal list` báo `No terminals listed.` do hiện tại tất cả phiên OMP mở bằng surface `chat` (ACP) chứ không mở PTY terminal.
- Với surface terminal/PTY (khi dùng `--surface terminal`), `orca agent hooks status` báo `agentStatusHooksEnabled: true` và Orca quản lý sẵn extension `C:\Users\Admin\.omp\agent\extensions\orca-agent-status.ts` (`@orca-managed-pi-extension`, `CONFIGURED_HOOK_PATH = '/hook/omp'`) để POST trạng thái `before_agent_start`, `agent_start`, `tool_execution_start`, `tool_approval_requested`, `plan_review_requested`, `message_end`, `agent_end` về `http://127.0.0.1:${ORCA_AGENT_HOOK_PORT}/hook/omp`.

### Mục 7: Quyền (`Orca Settings → Agents → Agent Permissions`) (`FAIL`)
- **Cấu hình thực tế trong `profile-state.db` (domain `settings`):**
  - `agentPermissionDefault`: `"full-access"`
  - `nativeChatPermissionMode`: `"full-access"`
  - `agentPermissionOverrides`: `{"omp": "own", ...}`
  - `agentDefaultArgs`: không có khóa riêng cho `omp` (các agent khác đều rỗng `""`, trừ `kimi: "--yolo"`).
- **Kiểm tra argv (`Win32_Process`):** Orca **KHÔNG** tự chèn cờ bỏ qua permission (`--yolo`, `--dangerously-skip-permissions`) vào lệnh `omp.exe acp`.
- **Thực trạng trên session đã chạy (`agent-session-domain.db`, 54 bản ghi OMP):** **35/54 phiên OMP** (bao gồm coordinator `4ce5f24d`) đang có `permissionMode: "full-access"` và chỉ **19/54 phiên** ở `"own"`, vì chế độ native chat đang kế thừa `nativeChatPermissionMode: "full-access"`.
- **Đề xuất:** Đổi **Orca Settings → Agents → Agent Permissions** (và `Native Chat Permission Mode`) về **Manual** cho toàn bộ project production (shop khách, theme live, Worker production); giữ `antifan-edit-guard.js` làm tường bảo vệ thứ hai độc lập.

### Mục 8: Browser Orca per-worktree vs đích của AntiFan MCP (`PASS`)
- **Browser per-worktree của Orca có tự tách cookie/profile không? KHÔNG mặc định:**
  - `orca tab profile list` chỉ có 1 profile duy nhất: `* default  Default  default  source:chrome` (`browser-session-meta.json`: `defaultSource: chrome / "Tài"`, `profiles: []`).
  - Thư mục `C:\Users\Admin\AppData\Roaming\orca\Partitions\` chỉ có **1 partition duy nhất** là `orca-browser` (chứa `Network/Cookies`, `Local Storage`, `IndexedDB`). Trong `profile-state.db`, **0/60** repo được gắn `browserProfile` riêng.
  - Theo tài liệu `orca skills get orca-cli --reference references/browser.md` và `orca repo set --help`, worktree chỉ mặc định phạm vi của lệnh `tab list`, **không tách cookie/profile**. Muốn tách cookie, phải chủ động tạo profile `isolated` (`orca tab profile create --label <name> --scope isolated`) rồi gán qua `orca repo set --repo <sel> --browser-profile <id>` hoặc `orca tab profile set`.
- **AntiFan MCP trỏ vào browser nào? Browser riêng của AntiFan Desktop (KHÔNG phải Orca):**
  - Mã nguồn `scripts/antifan-omp-mcp.cjs:418-505` và `scripts/antifan-agent.cjs:53-158` chứng minh proxy chỉ kết nối tới Bridge WebSocket/HTTP của **AntiFan Desktop** (`127.0.0.1:${port}`, mặc định `20129`, tìm từ env `ANTIFAN_MCP_BOOTSTRAP` hoặc `E:\Work\.antifan-data\config\bridge.json` / `bridge-dev.json`).
  - Đối chứng live: `anti_browser_tabs_list` trả tab `https://shopee.vn/...` của AntiFan Desktop (PID `15936`), hoàn toàn khác `orca tab list --worktree all` (trả 2 tab `http://127.0.0.1:9292/`).

### Mục 9: Restart / Restore (`CHƯA KIỂM` — quy trình để chủ tự chạy)
Do luật bắt buộc không được restart/quit Orca hoặc AntiFan trong phiên này, mục này giữ trạng thái `CHƯA KIỂM`. Điều kiện nền cần chú ý trước khi test: `nativeChatResumeWorkOnRestart: false`, `orca status` báo terminal daemon `degraded`, lịch sử có 1 ca `agent-session-recovery.json` `outcome: "refused"` và 12/12 `recovered=1` của OMP bị `rejected`.

#### Quy trình chủ tự chạy
- **Kịch bản A — Restart Orca có kiểm soát (kiểm tra phục hồi session OMP + MCP):**
  1. Chọn 1 worktree thử nghiệm (không phải repo sản xuất đang chạy worker khác), mở 1 chat OMP mới, gửi 1 prompt đọc `core_stats` qua AntiFan MCP và 1 biến nhận dạng ngắn (ví dụ nhớ mã phiên).
  2. Ghi lại `orca_session_id` và `nativeId` (xem qua `orca agent list` + `orca status`).
  3. Thoát Orca bình thường từ menu/khay hệ thống (KHÔNG kill cưỡng bức), đợi hết tiến trình `Orca.exe` (~5s), rồi mở lại Orca (thử trước với cấu hình hiện tại, sau đó lặp lại với `nativeChatResumeWorkOnRestart = true` nếu cần kiểm tra tự tiếp tục turn dở).
  4. Mở lại đúng tab chat OMP ở bước 1, gửi tin nhắn tiếp theo yêu cầu nhắc lại ngữ cảnh trước restart và gọi lại `core_stats` + `anti_browser_tabs_list`.
  5. Chạy `orca status` và kiểm tra `Win32_Process` xem có tiến trình `omp.exe` / `node.exe` mồ côi sót lại không.
- **Kịch bản B — Restart AntiFan Desktop trong khi Orca + OMP giữ nguyên:**
  1. Trong phiên OMP đang mở ở Kịch bản A, ghi lại PID của AntiFan Desktop (`tasklist` / Task Manager) và gọi `core_stats` thành công.
  2. Đóng và mở lại AntiFan Desktop thủ công (không đụng Orca hay OMP).
  3. Quay lại **cùng phiên OMP đang mở** (không tạo phiên mới), gọi ngay `anti_browser_tabs_list` và `core_stats` để kiểm chứng cơ chế failover/re-handshake của `scripts/antifan-omp-mcp.cjs`.

#### Tiêu chí đạt (Pass Criteria)
1. **Bảo toàn ngữ cảnh:** OMP trong Orca giữ nguyên hội thoại cũ, `providerHandleChain` thêm link `resumed` cùng `nativeId`, không rơi vào lỗi `"Orca couldn't prepare OMP to start"` (`outcome: "refused"`).
2. **Tự nối lại AntiFan MCP (Kịch bản A & B):** Lệnh gọi `core_stats` và `anti_browser_tabs_list` sau khi app khởi động xong thành công ngay ở lần gọi đầu tiên (hoặc tự re-handshake <= 10 giây, không kẹt `401 Unauthorized` / `MCP_BRIDGE_OFFLINE`).
3. **Không rò rỉ tiến trình:** Sau khi restart Orca, số lượng `omp.exe` và `antifan-omp-mcp.cjs` khớp đúng số tab chat đang mở, không có tiến trình mồ côi giữ lock file.
4. **Tính lặp lại:** Đạt **>= 4/5** lần thử liên tiếp ở cả Kịch bản A và Kịch bản B trước khi bật cho project thật.

### Mục 10: Nested worktree — OMP `task` tool vs Orca worktree (`PASS` — đã khảo sát rủi ro)
- **Thực tế cấu hình & sử dụng:**
  - Orca bật `nestWorkspaces: true` và `nestedWorkerMaxDepth: 10` (`profile-state.db`), tạo worktree tại `C:\Users\Admin\orca\workspaces\<repo>\<name>`.
  - Song song, `git -C E:/Work/apps/AntiFan worktree list` cho thấy có 4 worktree tồn tại ngoài cây `C:\Users\Admin\orca\workspaces\` (`E:/Work/apps/AntiFan`, `E:/Work/apps/AntiFan-nohl`, `E:/Work/scratch/wt/antifan-qa-frame-starvation`, `E:/Work/scratch/wt/notify-spurious`).
  - Ở phía OMP: `C:\Users\Admin\.omp\agent\config.yml:127-128` đặt `task.maxConcurrency: 10`; trong 42 transcript OMP-in-Orca, có **9 phiên** gọi tool `task` của OMP (4 phiên có ngữ cảnh liên quan worktree).
- **Các rủi ro khi lồng ghép 2 hệ worktree:**
  1. **Worktree mồ côi ngoài tầm kiểm soát của Orca:** worktree do `task` hoặc script ngoài tạo ra không nằm trong `orca worktree list` hay `workspace cleanup`, dễ khóa nhánh Git hoặc làm `orca worktree rm` thất bại.
  2. **Lồng thư mục `.git` / `EBUSY` / vượt `MAX_PATH` Windows:** đặc biệt khi tên repo dài (nhiều repo nằm sâu dưới `E:\Work\themes\...` hoặc `C:\Users\Admin\orca\workspaces\...`).
  3. **Bùng nổ RAM trên máy 16 GB:** `nestedWorkerMaxDepth: 10` của Orca nhân chéo với `task.maxConcurrency: 10` của OMP tạo hàng chục process Node/OMP/`tsc` cùng lúc.
  4. **Mất file binding bị `.gitignore`:** `.sapo-cli_local.json` và `.haravan-cli_local.json` thường không được track trong Git; worktree mới tạo sẽ thiếu file này → `edit-guard` rơi vào `SETTINGS_DATA_UNBOUND` (không fetch `settings_data.json` từ shop trước khi sửa) hoặc AntiFan MCP nhận nhầm project.
- **Khuyến nghị kiểm soát:** Quy ước rõ **chỉ dùng Orca (`worktree create` / `orchestration worker-start`)** khi cần tách nhánh sửa code; chỉ cho phép OMP `task` chạy subagent read-only trong cùng thư mục (không tạo worktree riêng); hạ `nestedWorkerMaxDepth` từ `10` xuống `1` hoặc `2` và `task.maxConcurrency` xuống `3–4`.

---

## 4. Tổng hợp Rủi ro (Risk Register)

| ID | Rủi ro | Mức độ | Bằng chứng hiện trạng | Hướng giảm thiểu |
|---|---|---|---|---|
| R1 | Plugin Orca đã revert ở `5639041d` vẫn đang `running` | **Cao** | `orca plugin list --json` báo `local.antifan-web-hub` & `local.antifan-theme-guard` đang `running`; worker AGY bị chạy 2 bản `antifan-omp-mcp.cjs`. | Chủ chạy `orca plugin uninstall` cho cả 2 plugin cũ trước Giai đoạn 2. |
| R2 | Quyền mặc định `full-access` cho native chat OMP | **Cao** | `profile-state.db` đặt `nativeChatPermissionMode: "full-access"`; `35/54` phiên OMP ghi nhận `full-access`. | Chuyển **Agent Permissions** & **Native Chat Permission Mode** sang **Manual** cho project production. |
| R3 | Auto-recovery OMP chưa đạt độ tin cậy | **Cao** | `12/12` lượt `recovered=1` của OMP `rejected`; 1 ca `outcome: "refused"`; `orca status` báo terminal daemon `degraded`. | Chủ chạy nghiệm thu Mục 9 (>= 4/5 pass) trước khi chạy unattended. |
| R4 | Dùng chung 1 cookie jar trên Orca browser | **Trung bình** | Chỉ có 1 partition `Partitions/orca-browser` và profile `default`; `0/60` repo đặt profile riêng. | Với QA storefront/admin shop thật, ưu tiên AntiFan MCP (có `cookieJar`) hoặc tạo `orca tab profile create --scope isolated`. |
| R5 | Bùng nổ tiến trình & xung đột nested worktree | **Trung bình** | `nestedWorkerMaxDepth: 10` × `task.maxConcurrency: 10`; tồn tại worktree ngoài Orca; thiếu file `.sapo-cli_local.json` trong worktree mới. | Cấm OMP `task` tạo worktree; đồng bộ/copy `.sapo-cli_local.json` an toàn vào worktree pilot; hạ `nestedWorkerMaxDepth` xuống `1–2`. |
| R6 | False positive của `theme-push-policy` với `orca orchestration send` | **Trung bình** | `01a23a6e...jsonl:1` chặn `REFUSED_THEME_COMPLEX` khi `--body` của lệnh gửi mail có nhắc từ khóa theme CLI + `$O`. | Khi gửi mail điều phối, tránh trích nguyên văn cú pháp shell phức tạp hoặc đưa nội dung vào file/flag an toàn; cân nhắc whitelist `orca orchestration send` về sau. |

---

## 5. Bảng Metric Baseline (đo từ dữ liệu thực trên máy)

| Metric | Giá trị baseline đo được | Nguồn dữ liệu & cỡ mẫu | Cách đo chuẩn để đối chiếu ở Giai đoạn 2 |
|---|---|---|---|
| **Time-to-first-action (TTFA)** | **p50 = 5,04 s** · p90 = 41,63 s · min = 3,10 s · max = 85,23 s *(riêng coordinator `01a23a6b`: 3,31 s)* | `agent-session-domain.db` khớp `~/.omp/agent/sessions/**/*.jsonl` (n = 37 phiên OMP-in-Orca mới từ 01–03/12/2026, đo `firstToolTs - firstUserTs`). | Trích từ file `.jsonl` của phiên pilot: hiệu timestamp `toolCall` đầu tiên trừ `user` message đầu tiên của mỗi task. |
| **Task completion time** | - Orca `orchestration.db` (`succeeded`): `antigravity` **p50 = 30,5 phút** (p90 = 51,0 phút, min 5,6 phút, max 114,2 phút, n = 81); `omp` = **23,6 phút** (`1416 s`, **n = 1 — chưa đủ mẫu thống kê**); `unknown` p50 = 15,7 phút (n = 7).<br>- Phiên chat OMP-in-Orca nhiều lượt (`.jsonl`): **p50 = 65,8 phút** (p90 = 12,2 giờ, min 21 s, n = 41). | Bảng `dispatch_contexts` + `worker_dispatches` (`completed_at - dispatched_at`) và transcript `.jsonl` của OMP (`lastTs - firstUserTs`). | Với pilot Giai đoạn 2, đo cả 2 mốc: thời gian 1 dispatch hoàn tất trong `orchestration.db` và tổng thời gian từ prompt đầu tới lúc pass Visual QA + push theme. |
| **Human intervention count** | - **p50 = 3 tin nhắn user/phiên** (p90 = 30, min = 1, max = 75, n = 41 phiên OMP-in-Orca).<br>- Trong `orchestration.db` (122 Dispatches): **4 `question_threads`** (~3,3%), **0 `decision_gates`**, **11 `escalation`** (chủ yếu worker tắt/mất giữa chừng). | Đếm `message.role == "user"` trong 41 `.jsonl` mới; đếm `question_threads`, `decision_gates`, `messages.type='escalation'` trong `orchestration.db`. | Đếm tổng số lượt user nhắn/phê duyệt tay (approval + sửa sai + trả lời `ask`) trên mỗi ticket Sapo trong Giai đoạn 2. |
| **Wrong-context incidents** | **1 ca được ghi nhận rõ ràng** trong `orchestration.db` (`run_27f84011c16a` / `task_3ede54a28cd4`, `2026-12-02`: *"Điều tra AntiFan PROJECT_MISMATCH cho bot"*). Chưa có bộ đếm tự động toàn diện trên máy. | Truy vấn `orchestration.db` (`runs`, `tasks`); audit log `.antifan/edit-guard/*.jsonl` (truy mã `REFUSED_*` / `SETTINGS_DATA_UNBOUND`). | Theo dõi mỗi ca `PROJECT_MISMATCH`, `TARGET_STALE`, `SETTINGS_DATA_UNBOUND` hoặc sửa nhầm theme/shop trong checklist pilot Giai đoạn 2. |
| **Agent recovery time** | - Ca crash OMP `7fa6d890`: **`14,97 s`** từ `deathEvidence.observedAt` đến `failedAt`, kết quả **`refused`**.<br>- `journal_submission_attempts`: **12/12** lượt `recovered = 1` của OMP bị `rejected` (chưa có mẫu hồi phục tự động thành công để lấy p50).<br>- `worker_terminal_resources`: 34/97 resource từng chạy recovery (36 lượt). | `agent-session-recovery.json`, `agent-session-domain.db` (`providerHandleChain`, `journal_submission_attempts`), `orchestration.db`. | Chủ đo bằng đồng hồ/log khi thực hiện Kịch bản A & B ở Mục 9: thời gian từ lúc mở lại app tới khi tool call đầu tiên (`core_stats`) trả về kết quả hợp lệ. |
| **Setup / restart reliability** | - Tỉ lệ dispatch `succeeded`: **89/122 (73,0%)** (`antigravity` 81/95 = 85,3%; `omp` 1/2 = 50% [n=2]; `unknown` 7/25 = 28% do 18 stopped).<br>- Tỉ lệ `lastTurn.outcome = success` của OMP chat: **36/42 (85,7%)** (4 `cancellation`, 2 `failure`).<br>- Restart reliability hiện tại: **chưa đạt** (`orca status` báo terminal daemon `degraded`; 12/12 auto-recover OMP `rejected`; riêng AntiFan Desktop ngày 03/12 chết **6 lần** do agent restart/kill theo `common.md`). | `orchestration.db`, `agent-session-domain.db`, `orca status`, `E:/Work/scratch/orca-kaizen-261203/common.md`. | Đếm số lần khởi tạo workspace + `sapo theme fetch/dev` + kiểm thử `>= 5` chu kỳ restart có kiểm soát (Mục 9) đạt `>= 4/5` thành công sạch. |

---

## 6. Đề xuất bước tiếp (Giai đoạn 2: 1 Project Sapo thật)

### Bảng ứng viên Sapo đã khảo sát trong `E:/Work`
*(Ghi chú: `E:\Work\customizes\ChalamesVN` tuy có đuôi `.bwt` trong assets nhưng `.haravan-cli_local.json` cho thấy là project Haravan; `Aqua/Sapo` và `NauAtelier/Sapo` có `0` file `.bwt`; `F1GENZ_Review_Sapo` là app chứ không phải theme.)*

| Ứng viên | Đường dẫn | Số file `.bwt` | Cập nhật gần nhất | Binding Sapo (`.sapo-cli_local.json` / Context) | Git | Đánh giá chọn cho Giai đoạn 2 |
|---|---|---|---|---|---|---|
| **1. Lux Shoes (Sapo)** *(Khuyến nghị #1)* | `E:\Work\themes\f1genz\Lux Shoes\Sapo` | **298** | `2026-12-02` | `f1genz-lux-shoes.mysapo.net` · `theme_id: 1174399` · **`theme_role: "unpublished"`** | Chưa có `.git` | **PHÙ HỢP NHẤT**: theme mẫu F1GENZ vừa hoạt động ngày 02/12, có sẵn `AGENTS.md`, `DESIGN.md`, `REVIEW.md`, `specs/`, `.antifan/`, và `theme_role` là `unpublished` nên an toàn tuyệt đối khi thử nghiệm MCP + push. |
| 2. Hestia (Sapo) | `E:\Work\themes\f1genz\Hestia\Sapo` | 269 | `2026-11-02` | `f1genz-hestia-vopggj5y.mysapo.net` · `theme_id: 1177034` · `theme_role: "main"` | Chưa có `.git` | Rủi ro cao hơn Lux Shoes vì `theme_role: "main"` (live trên store demo). |
| 3. Purity (Sapo) | `E:\Work\themes\f1genz\Purity\Sapo` | 134 | `2026-10-29` | `f1genz-purity.mysapo.net` · `theme_id: 1175351` · `theme_role: "main"` | Chưa có `.git` | Theme `main`, quy mô vừa, cũng đang mở trong nhóm f1genz. |
| 4. GenZ (Sapo) | `E:\Work\themes\f1genz\GenZ\Sapo` | 94 | `2026-09-17` | `f1genz-genz.mysapo.net` · `theme_id: 1151547` · `theme_role: "main"` | Chưa có `.git` | Cũ hơn (tháng 9/2026), ít cấu trúc kiểm thử đi kèm hơn. |
| 5. S2 Spa (Sapo) | `E:\Work\themes\devs2\S2 Spa\Sapo` | 79 | `2026-10-09` | Chưa có `.sapo-cli_local.json` (chỉ có `.workspace-context.json`) | Chưa có `.git` | Thiếu binding store/theme sẵn để test vòng khép kín CLI + MCP. |
| 6. Điện tử Linh Anh *(Giai đoạn 2b)* | `E:\Work\customizes\Dientulinhanh` | >500 (607 file trong `theme-1182261`) | `2026-12-02` | Dự án khách thật (`dientulinhanh.com`, draft `1182261` / live `1101175`, không dùng `.sapo-cli_local.json`) | Chưa có `.git` ở gốc | **Không dùng làm pilot đầu tiên** vì là site production của khách thật; chỉ đưa vào sau khi `Lux Shoes/Sapo` pass 100% và quyền đã siết về **Manual**. |

### Lộ trình triển khai Giai đoạn 2 đề xuất trên `E:\Work\themes\f1genz\Lux Shoes\Sapo`
1. **Tiền kiểm & dọn môi trường (Trước khi mở pilot):**
   - Gỡ 2 plugin Orca đã revert (`local.antifan-web-hub`, `local.antifan-theme-guard`).
   - Chuyển **Agent Permissions** và **Native Chat Permission Mode** sang **Manual**; hạ `nestedWorkerMaxDepth` xuống `1–2`.
   - Chủ tự chạy xong Mục 9 (Restart/Restore >= 4/5 pass).
2. **Chuẩn bị Git & đăng ký workspace:**
   - Khởi tạo/xác nhận repo Git cho `Lux Shoes/Sapo` (giữ `.sapo-cli_local.json` trong `.gitignore` nhưng sao lưu template/bảo đảm worktree pilot có binding hợp lệ).
   - Đăng ký `E:\Work\themes\f1genz\Lux Shoes\Sapo` vào Orca (`orca repo add`) và mở tab storefront preview `https://f1genz-lux-shoes.mysapo.net/?preview_theme_id=1174399` trên AntiFan Desktop.
3. **Chạy 1 task thực tế end-to-end bằng OMP trong Orca:**
   - Giao 1 task sửa UI/CSS có phạm vi hẹp (vd chỉnh 1 section/snippet và `configs/settings_data.json` trên theme unpublished `1174399`).
   - Xác minh đủ chuỗi: `antifan-edit-guard.js` chạy fetch trước khi sửa `settings_data.json` → `sapo theme push` được policy kiểm soát → AntiFan MCP chạy `theme_qa_validate` / `anti_qa_visual_quality` / `anti_screenshot_viewport` kiểm chứng trên preview URL.
4. **Đo lại 6 metric và đối chiếu baseline:**
   - Ghi nhận đủ TTFA, completion time, số lần can thiệp tay (kỳ vọng tăng ở bước Manual approval nhưng 0 wrong-context), số sự cố lệch project/worktree và kết quả restart/recovery.
5. **Cổng Go/No-Go:**
   - Chỉ mở rộng sang theme live hoặc dự án khách thật (như `Dientulinhanh`) khi đạt: 0 sự cố wrong-context/mất binding, `edit-guard` chặn/cho phép chính xác 100% ở chế độ Manual, và Restart/Restore đạt tiêu chí Mục 9.

---

Status: DONE
