# Báo cáo Task W2: Chẩn đoán `--antifan-quit-request` không được trả lời & sửa relaunch thoát Job Object

## 1. Phần A — Chẩn đoán `--antifan-quit-request` không được `pid 17480` trả lời (03/12/2026 ~11:53–11:56 VN / 04:53–04:56Z)

### Đích ghi log vòng đời & cơ chế handoff
- `recordLifecycleEvent` ([src/main/diagnostics/main-lifecycle-log.ts:38,63-79](file:///E:/Work/apps/AntiFan/src/main/diagnostics/main-lifecycle-log.ts#L38-L79)) ghi đồng bộ JSONL vào `E:\Work\.antifan-data\runtime\logs\main.log` (xoay 2 MB sang `main.log.1`).
- Boot identity (pid, ppid, `userData`, `dataRoot`, `argv`, `gotLock`) được ghi trước khi xin single-instance lock vào `E:\Work\.antifan-data\runtime\instance-boots.jsonl` ([src/main/config/boot-identity-journal.ts:13](file:///E:/Work/apps/AntiFan/src/main/config/boot-identity-journal.ts#L13), [src/main/index.ts:1134-1156](file:///E:/Work/apps/AntiFan/src/main/index.ts#L1134-L1156)).
- Handler `second-instance` ở [src/main/index.ts:1158-1175](file:///E:/Work/apps/AntiFan/src/main/index.ts#L1158-L1175) kiểm tra `quitRequestMode(commandLine)` / `isQuitRequestArgv(commandLine)` từ [src/main/browser/single-instance-lock.ts:30-44](file:///E:/Work/apps/AntiFan/src/main/browser/single-instance-lock.ts#L30-L44) rồi gọi `recordLifecycleEvent('second-instance.quit-request', ...)` và `requestApplicationQuit('second-instance-quit')` ([src/main/index.ts:2073](file:///E:/Work/apps/AntiFan/src/main/index.ts#L2073)).

### Bằng chứng thực tế & kiểm tra các giả thuyết

1. **Dòng transcript agy worker (brain `9d9932f0-0ba4-414b-a791-0b57c7737d32`)**:
   - **Lần 1** (step 121–124, `04:53:19Z`–`04:54:25Z`): chạy `powershell -NoProfile -ExecutionPolicy Bypass -File E:/Work/apps/AntiFan/scripts/antifan-restart.ps1`:
     - `sending --antifan-quit-request to main 17480 at 04:53:37.259Z`
     - `quit.outcome: no row from main 17480 after this request in E:\Work\.antifan-data\runtime\logs\main.log (not answered yet, or the log rotated)`
     - `QUIT_NOT_COMPLETED: main 17480 is still alive after 45s ...`
   - **Lần 2** (step 135–138, `04:55:34Z`–`04:56:30Z`): chạy `scripts/antifan-restart.ps1 -Force -QuitTimeoutSeconds 5`:
     - `sending --antifan-quit-request to main 17480 at 04:56:01.282Z`
     - `quit.outcome: no row from main 17480 after this request ...`
     - `QUIT_TIMEOUT: stopping main 17480 (-Force)` -> relaunch `main 48948`, sau đó `48948` chết lúc `04:56:32Z` khi `task-136` kết thúc và Job Object đóng (`daemon.log`: `[2026-12-03T04:56:32.252Z] client disconnected`).

2. **Dòng log trong `E:\Work\.antifan-data\runtime\instance-boots.jsonl` và `main.log.1`**:
   - Main `17480` và hai tiến trình gửi `--antifan-quit-request` (`31144` và `10104`) đều dùng **cùng tree**, **cùng `userData`**, **cùng `dataRoot`**, và mang **đúng flag**:
     ```json
     {"iso":"2026-12-03T04:07:34.605Z","pid":17480,"ppid":29688,"userData":"E:\\Work\\.antifan-data\\Profile","dataRoot":"E:\\Work\\.antifan-data","bridgePort":null,"argv":["E:\\Work\\apps\\AntiFan","--allow-eval"],"gotLock":null}
     {"iso":"2026-12-03T04:07:34.606Z","pid":17480,"gotLock":true}
     {"iso":"2026-12-03T04:53:42.405Z","pid":31144,"ppid":34168,"userData":"E:\\Work\\.antifan-data\\Profile","dataRoot":"E:\\Work\\.antifan-data","bridgePort":null,"argv":["E:\\Work\\apps\\AntiFan","--allow-eval","--antifan-quit-request"],"gotLock":null}
     {"iso":"2026-12-03T04:53:42.406Z","pid":31144,"gotLock":false}
     {"iso":"2026-12-03T04:56:02.405Z","pid":10104,"ppid":30940,"userData":"E:\\Work\\.antifan-data\\Profile","dataRoot":"E:\\Work\\.antifan-data","bridgePort":null,"argv":["E:\\Work\\apps\\AntiFan","--allow-eval","--antifan-quit-request"],"gotLock":null}
     {"iso":"2026-12-03T04:56:02.406Z","pid":10104,"gotLock":false}
     ```
   - `main.log.1` xác nhận `31144` và `10104` tự thoát ngay (`app.exit code=0` từ dòng `.compiled/src/main/index.js:1071:20`, tức `src/main/index.ts:1156`) mà **không có bất kỳ dòng `second-instance.quit-request`, `quit.requested`, `quit.outcome`, hay `close-refusal.presented` nào từ `17480`**:
     ```json
     {"iso":"2026-12-03T04:53:42.259Z","ts":1796273622259,"pid":31144,"uptimeMs":4848,"event":"boot.start","argv0":"set"}
     {"iso":"2026-12-03T04:53:42.408Z","ts":1796273622408,"pid":31144,"uptimeMs":4997,"event":"app.exit","code":0,"stack":"at target.exit (E:\\Work\\apps\\AntiFan\\.compiled\\src\\main\\diagnostics\\main-lifecycle-log.js:340:68) <- at Object.<anonymous> (E:\\Work\\apps\\AntiFan\\.compiled\\src\\main\\index.js:1071:20) ..."}
     {"iso":"2026-12-03T04:56:02.189Z","ts":1796273762189,"pid":10104,"uptimeMs":781,"event":"boot.start","argv0":"set"}
     {"iso":"2026-12-03T04:56:02.408Z","ts":1796273762408,"pid":10104,"uptimeMs":1000,"event":"app.exit","code":0,"stack":"at target.exit (E:\\Work\\apps\\AntiFan\\.compiled\\src\\main\\diagnostics\\main-lifecycle-log.js:340:68) <- at Object.<anonymous> (E:\\Work\\apps\\AntiFan\\.compiled\\src\\main\\index.js:1071:20) ..."}
     ```
   - `main.log.1` đồng thời ghi nhận `pid 17480` hoàn toàn tỉnh táo, `heartbeat` đều đặn mỗi 5 giây (`04:52:02Z`–`04:56:02Z`) với `beatLagMs` chỉ `0..15 ms` (vd `04:53:42.167Z beatLagMs=9`, `04:56:02.313Z beatLagMs=10`).

3. **Bảng kết luận các giả thuyết**:

| Giả thuyết | Kết quả | Bằng chứng |
|---|---|---|
| (a) Single-instance lock khác nhau (tree / `userData` / `app.name` / env) | **Bác bỏ** | `17480`, `31144`, `10104` cùng `E:\Work\apps\AntiFan`, cùng `userData = E:\Work\.antifan-data\Profile`, `gotLock = false` chứng minh lockfile bị đụng đúng khóa. |
| (b) Quit bị gate từ chối (`haltedBy` / `close-refusal`) | **Bác bỏ** | Không có bất kỳ `second-instance.quit-request`, `quit.requested`, `quit.outcome` hay `close-refusal.presented` nào trong `main.log*`. Sự kiện `second-instance` không hề bắn trên `17480`. |
| (c) Main bận/treo event loop | **Bác bỏ** | `heartbeat` của `17480` chạy đều mỗi 5s với `beatLagMs` `0..15ms` suốt 04:52Z–04:56Z. |
| **(d) Win32 Desktop Isolation (`WinSta0\exebox-*`) của AGY `run_command`** | **XÁC NHẬN (Nguyên nhân gốc)** | Xem bằng chứng đo đạc Win32 Desktop bên dưới. |

4. **Chứng minh cơ chế nguyên nhân gốc (d)**:
   - Mỗi lệnh `run_command` của AGY chạy trên một Win32 Desktop riêng biệt `WinSta0\exebox-<26 chars>` (đo được: `exebox-TJBBXPXGROR6YWWC2RHF575EQX`, `exebox-ZPBCGBGDLWO566B2IBAHBDHPF3` — mỗi lệnh một desktop khác nhau) và trong Job Object có `LimitFlags = 0x2000` (`KILL_ON_JOB_CLOSE`), `UIRestrictionsClass = 0x0`.
   - Chromium/Electron `ProcessSingleton` trên Windows dùng `E:\Work\.antifan-data\Profile\lockfile` (chia sẻ xuyên desktop → `gotLock = false`), rồi tìm cửa sổ message của instance chính bằng `FindWindowExW(HWND_MESSAGE, NULL, "Chrome_MessageWindow", userDataDir)` để gửi `WM_COPYDATA` chứa `commandLine`.
   - Trên Windows, không gian `HWND` / `HWND_MESSAGE` bị cô lập nghiêm ngặt theo **Win32 Desktop**:
     - Đứng từ desktop của `run_command` (`exebox-ZPBCGBGDLWO566B2IBAHBDHPF3`), `FindWindowExW(HWND_MESSAGE, 0, null, "E:\\Work\\.antifan-data\\Profile")` trả về `NULL` (toàn desktop chỉ thấy `TOP=1`, `HWND_MESSAGE=2`).
     - Khi dùng `SetThreadDesktop` chuyển đúng vào desktop chứa Electron app (`exebox-CDRKGYO2HMYOKA55EDRTZIR3HZ` — nơi `pid 15936` hiện đang chạy), `FindWindowExW(HWND_MESSAGE, 0, 'Chrome_MessageWindow', 'E:\\Work\\.antifan-data\\Profile')` tìm thấy ngay `hwnd=0x60868` (`pid=15936`).
     - Khi chạy qua CIM `Win32_Process.Create`, tiến trình mới chạy trên `SessionId = 1`, `WinSta0\Default` (`winstaFlags = 1`), và tìm thấy `Chrome_MessageWindow` của app trên desktop thật (vd tìm thấy `orcaMsgWindowFound: true, orcaPid: 1864`).
   - Do [scripts/antifan-restart.ps1:223](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1) trước đây dùng `Start-Process`, tiến trình `--antifan-quit-request` (`31144`, `10104`) thừa kế desktop `exebox-*` của AGY, **không thể thấy `Chrome_MessageWindow` của `pid 17480` trên `WinSta0\Default`**, không gửi được `WM_COPYDATA`, rồi thoát với code `0` (`app.exit(0)`).

### Khắc phục cho Phần A & cảnh báo hiện trạng live
- **Đã sửa**: `src/main/index.ts` không có lỗi ở vùng `second-instance`/quit nên giữ nguyên. Đã chuyển bước 2 (`--antifan-quit-request`) trong [scripts/antifan-restart.ps1](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1) sang gọi helper `Start-DetachedProcess` (`Invoke-CimMethod -Namespace 'root/cimv2' -ClassName 'Win32_Process' -MethodName 'Create'`) để tiến trình gửi quit luôn chạy trên `WinSta0\Default` với môi trường sạch, và cập nhật dòng chẩn đoán `Write-QuitDiagnostics` để nhắc thêm khả năng main đang chạy ở desktop khác `WinSta0\Default`.
- **Cảnh báo quan trọng về app live hiện tại (`pid 15936`)**: Kiểm tra lúc `14:03` xác nhận `pid 15936` (khởi chạy lúc `12:35` bởi worker `webhub-sync` từ trong AGY) hiện đang chạy trên desktop cô lập **`WinSta0\exebox-CDRKGYO2HMYOKA55EDRTZIR3HZ`** (34 cửa sổ trên desktop đó, 0 cửa sổ trên `WinSta0\Default`). Vì vậy, khi restart `15936` lần kế tiếp từ `WinSta0\Default`, `--antifan-quit-request` trên `WinSta0\Default` vẫn sẽ không thấy `Chrome_MessageWindow` của `15936` cho tới khi bản main mới được relaunch bằng `Start-DetachedProcess` lên lại `WinSta0\Default` (hoặc cần bổ sung một kênh quit không phụ thuộc `WM_COPYDATA` nếu chủ muốn hỗ trợ các instance bị kẹt trong desktop ẩn).

---

## 2. Phần B — Sửa relaunch thoát khỏi Job Object của AGY

### Thay đổi trong `scripts/antifan-restart.ps1`
- Thêm helper `Start-DetachedProcess` ([scripts/antifan-restart.ps1:226-244](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1#L226-L244)) gọi `Invoke-CimMethod -Namespace 'root/cimv2' -ClassName 'Win32_Process' -MethodName 'Create'`.
- Áp dụng `Start-DetachedProcess` cho cả:
  - Bước 2 gửi `--antifan-quit-request` ([scripts/antifan-restart.ps1:256-257](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1#L256-L257)) với `-ShowWindow 0`.
  - Bước 4 relaunch `wscript.exe "<repo>\run-antifan.vbs"` ([scripts/antifan-restart.ps1:288-289](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1#L288-L289)).
- Giữ nguyên cơ chế backup & xóa biến `ANTIFAN_*` / `ELECTRON_*` khỏi `$env:` của caller, bọc bước 2–4 trong `try { ... } finally { ... }` ([scripts/antifan-restart.ps1:252-302](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1#L252-L302)) để đảm bảo môi trường của caller luôn được khôi phục cả khi thoát sớm.
- **Kiểm tra kế thừa env của CIM `Create`**:
  - Đã kiểm tra Registry `User` và `Machine`: không có biến `ANTIFAN_*` hoặc `ELECTRON_*` nào.
  - Tiến trình tạo bởi `Win32_Process.Create` (cha `WmiPrvSE.exe`) nhận biến môi trường chuẩn của tài khoản từ WMI/SCM, **không kế thừa `ANTIFAN_*` / `ELECTRON_*` từ env của caller** (đã chứng minh trong cả probe trước sửa và thí nghiệm Job Object: `ANTIFAN_PROBE_LEAK` / `ANTIFAN_JOB_EXP_LEAK` / `ELECTRON_JOB_EXP_LEAK` đều ra `null`).
- **`scripts/antifan-restart-np.ps1`**: Đã kiểm tra cả 2 tree `E:\Work\apps\AntiFan` và `E:\Work\apps\AntiFan-WebHub` — file này **không tồn tại** trong repo (chỉ còn log ad-hoc cũ tại `C:\Users\Admin\AppData\Local\Temp\antifan-restart-np.log` lúc 10:50 AM).

### Thí nghiệm Job Object trong `$TEMP` (KHÔNG đụng app thật)
Chạy một tiến trình con PowerShell bị gán vào Job Object có `LimitFlags = 0x2000` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), bên trong set `ANTIFAN_JOB_EXP_LEAK = 'caller-secret'` và `ELECTRON_JOB_EXP_LEAK = 'caller-secret'`, rồi launch hai tiến trình con vô hại: một bằng `Start-Process` (cũ) và một bằng `Invoke-CimMethod Win32_Process Create` (mới). Sau đó đóng handle Job Object (`CloseHandle(hJob)`) và kiểm tra trạng thái sau 1.5s, cuối cùng kill đúng PID thí nghiệm tạo ra và xóa toàn bộ file tạm.

Output thực tế:
```text
jobLimitFlags=0x2000 okSet=true runnerPid=26356 okAssign=true
=== BEFORE CloseHandle(hJob) ===
oldLaunch(Start-Process): pid=30712 alive=true inExpJob=true
newLaunch(CIM Create):    pid=17240 alive=true inExpJob=false inAnyJob=false parent=29572:WmiPrvSE.exe:sid=1
=== AFTER CloseHandle(hJob) + 1.5s ===
oldLaunch(Start-Process): pid=30712 alive=false
newLaunch(CIM Create):    pid=17240 alive=true
newLaunch env check:      {"pid":17240,"antifan":null,"electron":null}
=== CLEANUP ===
oldPid=30712 stillAlive=false | newPid=17240 stillAlive=false
```

---

## 3. Ghi nhận thêm (chỉ báo cáo, không sửa)

1. **Bug lọc `$repo` không có path boundary tại [scripts/antifan-restart.ps1:127](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1#L127)**:
   - Dòng 127 lọc `$_.CommandLine -match [regex]::Escape($repo)`. Vì `E:\Work\apps\AntiFan` là tiền tố chuỗi của `E:\Work\apps\AntiFan-WebHub`, chạy `-DryRun` từ `E:\Work\apps\AntiFan` trong khi app thật (`pid 15936`) đang chạy từ `E:\Work\apps\AntiFan-WebHub` đã **match nhầm `15936`**:
     ```text
     candidates: 15936 | listener owner: 15936
     main 15936 started 2026-12-03 12:35:48
     DRY_RUN: nothing sent, nothing stopped
     ```
   - Hậu quả: chạy `antifan-restart.ps1` từ `E:\Work\apps\AntiFan` khi main thật thuộc `AntiFan-WebHub` sẽ **tắt nhầm `AntiFan-WebHub` rồi relaunch sang `E:\Work\apps\AntiFan`** (còn chiều ngược chạy từ `AntiFan-WebHub` khi app chạy ở `AntiFan` sẽ báo `MAIN_NOT_UNIQUE` do regex không match `$cands`).

2. **Thực trạng `run-antifan.vbs` ở cả 2 tree & Windows shortcut**:
   - Đã kiểm tra [E:/Work/apps/AntiFan/run-antifan.vbs](file:///E:/Work/apps/AntiFan/run-antifan.vbs) và `E:/Work/apps/AntiFan-WebHub/run-antifan.vbs`: **cả hai giống hệt nhau** và đã được sửa từ commit `4845d27a` (2026-12-02 23:37 +07) để lấy động `Root = Fso.GetParentFolderName(WScript.ScriptFullName)` (không còn hardcode `E:\Work\apps\AntiFan`):
     ```vbscript
     Root = Fso.GetParentFolderName(WScript.ScriptFullName)
     WshShell.CurrentDirectory = Root
     WshShell.Run """" & Root & "\node_modules\electron\dist\electron.exe"" """ & Root & """ --allow-eval", 0, False
     ```
   - Tuy nhiên, cả hai shortcut trên Windows (`Desktop\AntiFan Browser.lnk` và `Start Menu\Programs\AntiFan Browser.lnk`) hiện trỏ trực tiếp tới `E:\Work\apps\AntiFan-WebHub\node_modules\electron\dist\electron.exe` với args `"E:\Work\apps\AntiFan-WebHub" --allow-eval --no-terminal`, trong khi `run-antifan.vbs` không truyền `--no-terminal`.

3. **Đề xuất cho chủ dự án**:
   - **(1) Sửa path boundary ở dòng 127 `scripts/antifan-restart.ps1`**: thay `[regex]::Escape($repo)` bằng `[regex]::Escape($repo) + '(?=[\\"\s]|$)'` (hoặc kiểm tra exact repo path), đồng thời khi `$cands.Count -eq 0` mà `$owner` tồn tại thì in rõ `CommandLine` của `$owner` thay vì chỉ in `MAIN_NOT_UNIQUE`.
   - **(2) Xác nhận cờ `--no-terminal` khi relaunch**: quyết định có nên để `antifan-restart.ps1` đọc lại `--no-terminal` từ `CommandLine` của `$main[0]` khi relaunch (hoặc chuyển sang chạy trực tiếp `$electronExe` với cùng args thay vì qua `run-antifan.vbs`) để đồng bộ với shortcut desktop.
   - **(3) Restart `pid 15936` thủ công 1 lần**: vì `15936` đang kẹt trên desktop cô lập `exebox-CDRKGYO2HMYOKA55EDRTZIR3HZ`, sau khi duyệt sửa đổi cần quit/relaunch lại app để app trở về `WinSta0\Default`.

---

## 4. Kiểm chứng & tệp liên quan

| Hạng mục | Lệnh / Đường dẫn | Kết quả thực tế |
|---|---|---|
| Sửa script restart | [scripts/antifan-restart.ps1](file:///E:/Work/apps/AntiFan/scripts/antifan-restart.ps1) | Chuyển bước 2 & 4 sang `Start-DetachedProcess` (CIM `Win32_Process.Create`), cập nhật `.DESCRIPTION` & `Write-QuitDiagnostics`. |
| Thêm unit test | [test/unit/antifan-restart-detached-launch.test.mjs](file:///E:/Work/apps/AntiFan/test/unit/antifan-restart-detached-launch.test.mjs) | 2 test case mới kiểm tra PowerShell AST, dùng CIM không còn `Start-Process`, thoát `KILL_ON_JOB_CLOSE` Job Object & sạch env `ANTIFAN_*`/`ELECTRON_*`. |
| Kiểm tra DryRun (mặc định) | `powershell -NoProfile -ExecutionPolicy Bypass -File E:\Work\apps\AntiFan\scripts\antifan-restart.ps1 -DryRun` | Chạy sạch không lỗi cú pháp PowerShell; dừng ở `BUILD_STALE` (exit `1`) do tree có sửa `.ts` từ session khác (`src\main\session\audit-sink.ts` mới hơn `.compiled`). |
| Kiểm tra DryRun (`-AllowStale`) | `powershell -NoProfile -ExecutionPolicy Bypass -File E:\Work\apps\AntiFan\scripts\antifan-restart.ps1 -DryRun -AllowStale` | **Exit `0`**: `in-flight MCP calls: 2`, `candidates: 15936 \| listener owner: 15936`, `DRY_RUN: nothing sent, nothing stopped`. |
| Chạy unit test hẹp | `node --test E:\Work\apps\AntiFan\test\unit\antifan-restart-in-flight.test.mjs E:\Work\apps\AntiFan\test\unit\antifan-restart-detached-launch.test.mjs` | **6/6 PASS** (`2` suites, `0` fail, `0` skipped, `TEST_EXIT=0`). |
| Xác minh an toàn live app | `Get-Process -Id 15936, 14644` | `15936` (main, 12:35:48) và `14644` (daemon, 12:27:25) vẫn đang chạy nguyên vẹn; không còn process thí nghiệm hay thư mục tạm nào. |

Status: DONE
