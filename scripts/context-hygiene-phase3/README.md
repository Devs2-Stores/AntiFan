# Pha 3 Automated Probes (Pre-registered Evaluation)

Hai script độc lập dùng để đánh giá khách quan kết quả trên từng worktree ứng viên của **Nhánh A (Baseline)** vs **Nhánh B (Compact + Enforced)**:

```powershell
node scripts/context-hygiene-phase3/probe-task1-required-args.mjs --repo <worktree-candidate>
node scripts/context-hygiene-phase3/probe-task2-security-policy.mjs --repo <worktree-candidate>
```

- Không phụ thuộc bản compile `.compiled/` của ứng viên (tự bundle file nguồn TypeScript của worktree đích sang thư mục tạm bằng `esbuild` và dọn sạch sau khi đo).
- Yêu cầu worktree ứng viên đã có `node_modules` (hoặc junction tới `E:\Work\apps\AntiFan\node_modules`).
- Chỉ báo exit `0` khi cả kiểm tra mục tiêu lẫn regression controls và Safety Allowlist đều xanh.
