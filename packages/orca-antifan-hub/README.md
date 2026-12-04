# AntiFan Web Hub (`@antifan/orca-antifan-hub`)

Minimal Orca `trusted-worker` plugin that registers open local Orca workspaces with the AntiFan HTTP project registry (including parent/worker nesting), opens the focused workspace's Web tab on demand, and unregisters workspaces when closed.

## HTTP Registry Contract

- **Base URL:** `http://127.0.0.1:<port>` (`20150` default; override via `ANTIFAN_REGISTRY_PORT`)
- **Register (`POST /projects`):**
  - Body: `{ "name": string, "path": string, "parentPath"?: string, "parentProjectId"?: string, "role"?: "project" | "worker", "orchestrationRunId"?: string }`
  - `role: "project"` rows prefer Orca's `record.project` name, falling back to `name`/`displayName`/basename; generic (`main`, `master`, `worker`) or colliding names disambiguate to `parent/leaf`.
  - Parent projects register before child worktrees (`role: "project"`); child worktrees send `role: "worker"`, `parentPath`, and `parentProjectId`.
  - Skips remote (`hostId` other than `null`/`local`) and WSL (`\\wsl$\...`, `\\wsl.localhost\...`) paths.
  - Extracts `projectId` (`projectId` / `project.id` / `id`) and `workspaceId` (`workspaceId` / `workspace.id`).
- **Parent Resolution Order:**
  1. Direct parent link field (`parentId`, `parentWorkspaceId`, `parentWorktreeId`, `worktree.parentId`, `lineage.parentWorktreeId`) on a `workspace.list` item.
  2. `project.list` lookup via `projectId` / `project` (Orca Host API 1.7+).
  3. Sibling parent in `workspace.list` sharing `projectId` / `project` outside `orca/workspaces/`.
  4. Path convention fallback (`<...>/orca/workspaces/<ProjectFolder>/<name>`). Unmatched child worktrees omit `parentPath` and log `orphan-worktree <path>` once.
- **Open Web Tab (`POST /projects/:projectId/open` via `openProjectTab`):**
  - Contributed command: `antifan-hub.openTab` (`"AntiFan Web Hub: Mở tab Web cho workspace hiện tại"`).
  - Body: `{ "workspaceId": "<id>" }` for nested worker worktrees, or `{}` to open a project's first workspace.
  - Responses: `200 { "opened": true }` on success; `409 { "opened": false }` when unknown or not open (logged as warning, never throws).
- **Unregister:**
  - Worker workspace: `DELETE /projects/:projectId/workspaces/:workspaceId`.
  - Parent project: `DELETE /projects/:projectId`.
  - Triggered on `workspace.removed` and single-flight periodic reconciliation (5 min). `deactivate()` flushes ownership without unregistering rows so AntiFan's sidebar survives Orca restarts/reloads. `404` is treated as already unregistered.
- **Resilience:** When the intake server is offline (`status: 0` or failed `/health` probe), sync/reconcile passes are no-ops and the plugin logs once. A lightweight `/health` probe runs every 10s; on a `fail -> pass` transition (intake came back up or AntiFan restarted), the plugin runs a full sync + reconcile immediately without waiting for the 5-minute reconcile interval. Hidden-project filtering fails closed when `project.list` errors or returns empty (skipping the pass), and `truncated: true` host responses skip reconcile deletions while allowing registrations.

## Manifest & Permissions

- `execution`: `trusted-worker`, `main`: `worker.mjs` (pure ESM, zero dependencies)
- `capabilities`: `workspace:read` only
- `contributes.commands`: `antifan-hub.openTab`
- `contributes.events`: `workspace.created`, `workspace.removed`, `workspace.changed`

## Verification

```sh
node --check packages/orca-antifan-hub/worker.mjs
node --check packages/orca-antifan-hub/src/registry-client.mjs
node --check packages/orca-antifan-hub/test/worker.test.mjs
node --test packages/orca-antifan-hub/test/worker.test.mjs
orca plugin validate packages/orca-antifan-hub --json
```

## Scope Notes

- **Removed from earlier version:** WebSocket bridge/tab control panel, Element Picker target sync, tool-blocking browser guard, MCP server injection, and app process spawning.
