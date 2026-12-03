# AntiFan Leader vs AK `orchestrate` vs Orca `orchestration` — phân tích sâu 03/12/2026

Trạng thái: phân tích + thay đổi skill đã áp dụng ở cuối file.
Cây đo: `E:/Work/apps/AntiFan` @ `de3b5dc2`, `git rev-list --left-right --count origin/main...HEAD` = `0 0` (khớp origin/main tại thời điểm đo).
Tiền đề đã có, không lặp lại: `E:/Work/scratch/leader/261202-2135-orca-orchestration-research/orca-orchestration.findings.md` (bảng 36 tính năng + bảng so sánh Orca↔AntiFan) và mục "Orca: nên mượn gì" trong `E:/Work/scratch/leader/261202-2106-leader-agy-error/leader-agy-error.report.md`. File này bổ sung đúng phần còn thiếu: **AK `orchestrate`**, và **trạng thái thật của AntiFan sau đợt orca-gap** (nhiều điểm trong 2 tài liệu kia đã xong).

## 0. Ba bộ tài liệu, ba mục tiêu khác nhau

| Bộ | Kích thước đo được | Mục tiêu thật | Đơn vị điều phối |
|---|---|---|---|
| Orca `skills/orchestration` + `skill-guides/orchestration` | 75 + 193 + 438 (refs) = **706 dòng** | Coordinator trong app Orca bán được cho người lạ: worker là session của agent bất kỳ, UI là sản phẩm | Run → Task → Dispatch → worker |
| AK `ak-orchestrate` | SKILL + refs = **2222 dòng** | Coordinator *headless* đa runtime: chứng minh route, chứng minh quyền, chứng minh kết quả | job graph + attempt + receipt |
| AntiFan Leader | SKILL 128 + refs 1140 = **1268 dòng**, tooling `scripts/leader/*.mjs` **23.628 dòng** | Một chủ, một máy Windows, 4–7 worker pane, QA là của Leader | job ledger (`job.json`) + round + report |

Kết luận nền: AntiFan **không thiếu cơ chế**, thiếu **học thuyết** (doctrine). Orca/AK có ít lệnh hơn nhưng viết rõ *luật ra quyết định*; AntiFan có 23k dòng tooling và 1140 dòng refs nhưng các luật đó nằm rải trong code, hook và ký ức phiên. Đó là lý do đợt này thêm `references/orchestration-lane.md`.

## 1. Ma trận 3 chiều (chỉ nêu điểm khác biệt thật)

| Chiều | Orca | AK orchestrate | AntiFan Leader (đo trên `de3b5dc2`) | Kết luận |
|---|---|---|---|---|
| Đơn vị công việc | Task có `--deps` JSON, `task-list --ready` | job + `depends_on`, stages, attempt | job (feedback/adhoc) + `--after`, `deps`, `ready`, chặn dispatch tới khi dep **verified** | AntiFan chặt nhất (dep cần Leader verified, Orca chỉ cần succeeded) |
| Cấp phát worker | Coordinator tự start, Orca tạo worktree `new-child` | `runtime:` pin, session-first, `isolation: worktree` | `dispatch --worktree auto` (tạo `E:/Work/scratch/wt/<slug>` + nhánh, lưu `job.worktree`) | Ngang; AntiFan chỉ cho repo git (theme Haravan không phải git) |
| Chọn model | `--model` chỉ khi user nêu tên; còn lại agent tự chọn | **route authority** duy nhất: capability tier, risk tier, floor, fallback chain, "không nới ngầm" | `--tier mechanical/standard/deep`, `--model`, `--effort`; tự nâng 1 tier sau FAIL; paid model cần `--reason`; route `_ide` bị chặn | AntiFan ≥ AK ở floor/effort; AK hơn ở **tính minh bạch của route** (ghi evidence, nguồn, fallback reason) |
| Runtime scope | Một app, nhiều agent hook | **runtime scope gate**: mặc định runtime hiện tại, runtime khác chỉ khi opt-in; "unavailable is visible" | 2 CLI cố định (agy mặc định, omp fallback), fallback tự động có ghi `cliFallback` + cảnh báo stderr | AK đúng hơn về nguyên tắc: mọi thay đổi route phải hiện. AntiFan đã ghi nhưng **không kể lại cho chủ** trong report → sửa ở §5 |
| Chờ/thức | App đánh thức, cấm poll, cấm script watch | supervisor poll có cursor (`status`, `events --after`, `output --offset`), Darwin-only | `wait-any` + `leader-wake --watch` (gõ vào pane khi idle, throttle 60 s) + `fleet-watch --serve` | Ngang về hành vi; AK hơn ở **hợp đồng cursor**; AntiFan hơn ở chỗ không cần daemon phụ (dùng app sẵn có) |
| Đọc trạng thái worker | `worker-show observation.agentWait` ghi **nguồn bằng chứng**; `live/exited/unverifiable`; "silence/timeout/unverifiable alone never proves exit" | `observation.md`: liveness ≠ activity ≠ progress; diagnose bundle | `wait` đọc hook `*.agy.json` (`live/exited/unverifiable`), `LJ read`, CPU con, `stall` 2 lần xác nhận | AntiFan **thiếu đúng 1 thứ**: không có trường `evidence[]` nói *vì sao* nó kết luận như vậy, nên "unknown" dễ bị đọc thành "running" |
| Hỏi giữa chừng | `ask`/`reply`, thư đánh thức worker, mọi trạng thái | job hỏi coordinator; permission fallback có disclosure | `ask-leader.mjs` → `questions/q-N.json` → exit 10 → `LJ reply/answer` | Ngang |
| Worker báo xong | `worker_done` (succeeded/failed, files, report-path) | attempt settled + artifact + check | `LJ worker done` → `inbox.jsonl` + report `leader-report/1` có `notChecked`, `verify[]`, `lessons[]` | AntiFan hơn (schema + lint + verify rerunnable) |
| Review | worker agent khác, **không verdict** | arbiter session C3 riêng, phải công bố runtime/model, khác family nếu chứng minh được | `--kind review` với verdict PASS/CONCERNS/FAIL, tối đa 2 review, round ceilings | AntiFan hơn về cấu trúc; AK hơn về **tính độc lập** (arbiter tách phiên + công bố model) |
| Nghiệm thu | Coordinator tóm tắt, chạy lại check khi thấy hổng | `accept` receipt: artifact + check + error_class | `validate-report`, `verify-adhoc`, `verify-sheet`, `record --evidence <file/sha>`, Leader-QA tự đo | AntiFan mạnh nhất |
| Kẹt/lỗi | `--retry-of`, circuit breaker 3, `worker-stop` exit `stop_unknown`, `abandon` fence | failure classes + ladder: reattach → retry policy → new run → block | exit 3/5/6/7/8/9/10/11/12, nudge tối đa 2, `MAX_DEAD_ROUNDS=3`, nâng tier | Ngang; **AntiFan thiếu fence `retryOf`** (report của round bị bỏ vẫn có thể được nhận) |
| Tài nguyên | Không có cổng; mẹo "~4 start/nhóm" | `concurrency-admission.md`: suy từ usage window + host headroom, không số cứng | `LEADER_MAX_LIVE_WORKERS=4` + load gate RAM 1536 MB / CPU 90 % / disk / credential block | AntiFan hơn về đo; AK hơn về **cách suy số** (theo bằng chứng, không hằng số) |
| Nền tảng | App desktop đa nền tảng | **Darwin-only** cho CLI/supervisor; nêu rõ giới hạn | Windows-first, supervisor trong app | Với máy này AntiFan là bản duy nhất chạy được đầy đủ |

## 2. Bốn thứ AK có mà cả Orca lẫn AntiFan đều thiếu

1. **Runtime scope gate + "unavailable is visible".** Không bao giờ tự mở rộng phạm vi runtime; khi không có candidate đủ điều kiện thì job `blocked` kèm bằng chứng probe, không âm thầm hạ cấp. AntiFan có fallback agy→omp *hợp lệ* (chủ đã cho phép 02/12) nhưng phải **kể lại**.
2. **Ba tầng bằng chứng** (liveness / activity / progress) và luật "im lặng, timeout, `unverifiable` một mình không chứng minh đã chết". Đây là lỗi gốc của vụ "Worker lỗi mà không biết" (02/12).
3. **Arbiter độc lập có công bố.** Review phải là phiên khác, model khác family nếu chứng minh được, và report ghi *ai* đã phán. AntiFan đang cho phép review round trên cùng worker/agent → verdict có thể là tự khen.
4. **Metrics không được đổi policy.** Số đo (cost, cache, thời gian) là bằng chứng, không phải quyền tự sửa ngưỡng/route. AntiFan chưa có luật này; dễ xảy ra "thấy tốn tiền nên hạ tier job deep".

## 3. Bốn thứ AntiFan có mà hai bên kia không có (giữ, đừng "học" ngược)

- **Nghiệm thu hai lớp**: worker tự lint + Leader tự đo lại bằng probe/QA (`theme.qa_validate`, `anti.inspect.responsive_matrix`, sheet GViz) và lưu sha256.
- **Overlap theo file, đo từ transcript** chứ không tin khai báo (`file-overlap.mjs`, exit 8).
- **Gate có trích lời chủ** (`gate-create/resolve --owner-quote`) và hook chặn Leader hỏi lại việc đảo ngược được (`REFUSED_LEADER_ASK_REVERSIBLE`).
- **Bài học có duyệt** (Core candidate → adjudicate) thay cho `MEMORY.md` tự do — đã thấy fact sai tồn tại trong bot Orca.

## 4. Lỗ hổng còn lại, xếp theo giá trị/công

| # | Lỗ hổng | Bằng chứng | Sửa ở đâu | Công |
|---|---|---|---|---|
| P0 | **Không fence round bị bỏ**: dispatch lại sau `worker_dead`/timeout không gắn `retryOf`, report đến muộn vẫn qua `validate-report` | `rg retryOf scripts/leader/leader-job.mjs` = 0 hit (03/12) | `leader-job.mjs` (dispatch/validate-report/wait), `test/unit/leader-*` | S–M |
| P1 | **`LJ read` không có cursor**: mỗi lần đọc lấy lại cả tail, không nối tiếp; `leader-wake` đã có `--cursor-file` | `rg sinceSeq scripts/leader/*.mjs` = 0 hit | `leader-job.mjs read`, tái dùng cursor của `leader-wake` | S |
| P2 | **`worker-status` không có `evidence[]`**: có `registryState: alive/gone/unknown` nhưng không nói nguồn | `worker-status.mjs` §288, §364 | thêm `evidence: [{kind:'hook'\|'pane'\|'cpu'\|'run-file', value}]`, `unknown` không bao giờ map sang running | S |
| P3 | **Admission theo hằng số**: 4 worker + gate RAM, không suy từ usage window của các Leader khác | `LEADER_MAX_LIVE_WORKERS` | `status --all` + `anti.diagnostics_memory` → gợi ý N thay vì chặn cứng | M |
| P4 | **Arbiter độc lập**: review round có thể rơi vào cùng model/agent với worker | `dispatch --kind review` | từ chối review khi model trùng worker (trừ `--allow-same-model --reason`); report ghi model arbiter | S |
| P5 | **Route change không lên report**: `cliFallback` chỉ ở stderr + round | help `dispatch`, `round.worker.cliFallback` | `report`/`status` in dòng "route changed: agy→omp vì …" | S |

## 5. Đã áp dụng trong đợt này (không phải đề xuất)

- **Mới**: `skills/antifan-leader/references/orchestration-lane.md` (171 dòng) — 9 mục: dispatch-rồi-ngừng-nhìn; 4 tầng bằng chứng; shape của task spec; route/scope widening; ownership + worktree; gate thay vì hỏi tùy hứng; thang lỗi có giới hạn; **danh sách không copy** từ Orca/AK; sizing đa-Leader.
- **SKILL.md**: thêm pointer `orchestration-lane.md` (REQUIRED cho stage ≥2 worker và trước khi kết luận worker đứng) + 1 câu vào "Rules that never change": *"A quiet worker is a reason to look, never a verdict, and no stage of two or more workers is dispatched without `references/orchestration-lane.md`."*
- **Đồng bộ 3 bản**: `skills/antifan-leader`, `~/.omp/agent/managed-skills/antifan-leader`, `~/.claude/skills/antifan-leader` — SKILL.md cả ba cùng sha `2fe3560a0c6e4e26` (128 dòng), ref mới 87aa976e.

## 6. Thứ tự làm tiếp (đề xuất cho chủ)

P0 (fence retry) → P2 (evidence field) → P5 (route line trong report) → P1 (cursor) → P4 (arbiter) → P3 (admission). P0/P2/P5 đều S và cùng file `leader-job.mjs`/`worker-status.mjs`, nên gộp một round cho một worker, `--files` tách với mọi job khác đang mở.
