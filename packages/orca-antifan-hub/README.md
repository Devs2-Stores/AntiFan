# AntiFan Web Hub (`@antifan/orca-antifan-hub`)

Minimal Orca `trusted-worker` plugin that registers open local Orca workspaces with the AntiFan HTTP project registry (including parent/worker nesting) and unregisters them when closed.

## HTTP Registry Contract

- **Base URL:** `http://127.0.0.1:<port>` (`20150` default; override via `ANTIFAN_REGISTRY_PORT`)
- **Register (`POST /projects`):**
  - Body: `{ "name": string, "path": string, "parentPath"?: string, "parentProjectId"?: string, "role"?: "project" | "worker", "orchestrationRunId"?: string }`
  - Parent projects register before child worktrees with `role: "project"`; child worktrees register with `role: "worker"`, `parentPath` set to the parent workspace root, and `parentProjectId` when the parent has already registered.
  - Skips remote (`hostId` other than `null`/`local`) and WSL (`\\wsl$\...`, `\\wsl.localhost\...`) paths.
  - Extracts `projectId` (`projectId` / `project.id` / `id`) and `workspaceId` (`workspaceId` / `workspace.id`) from the JSON response.
- **Parent Resolution Order:**
  1. Direct parent link field (`parentId`, `parentWorkspaceId`, `parentWorktreeId`, `worktree.parentId`, `lineage.parentWorktreeId`) if present on a `workspace.list` item.
  2. `project.list` lookup via `projectId` / `project` (Orca Host API 1.7+).
  3. Sibling parent in `workspace.list` sharing `projectId` / `project` outside `orca/workspaces/`.
  4. Path convention fallback (`<...>/orca/workspaces/<ProjectFolder>/<name>`), matching `<ProjectFolder>` against `name`, `project`, or path basename. Unmatched child worktrees omit `parentPath` and log `orphan-worktree <path>` once.
- **Unregister:**
  - Worker workspace: `DELETE /projects/:projectId/workspaces/:workspaceId` (using IDs returned by `POST /projects`).
  - Parent project: `DELETE /projects/:projectId`.
  - Triggered on `workspace.removed` and on `deactivate()` (workers first, then projects). `404` is treated as already unregistered.
- **Resilience:** Fail-open. When the intake server is offline (`status: 0`), the plugin logs once and retries on the next workspace open/change event without crashing.

## Manifest & Permissions

- `execution`: `trusted-worker`, `main`: `worker.mjs` (pure ESM, zero dependencies)
- `capabilities`: `workspace:read` only
- `contributes.events`: `workspace.created`, `workspace.removed`, `workspace.changed`

## Verification

```sh
node --check packages/orca-antifan-hub/worker.mjs
node --check packages/orca-antifan-hub/src/registry-client.mjs
node --check packages/orca-antifan-hub/test/worker.test.mjs
node --test packages/orca-antifan-hub/test/worker.test.mjs
orca plugin validate packages/orca-antifan-hub --json
```

## Known Gaps

- **Open Web tab (`open` action) omitted:** The AntiFan HTTP intake on port `20150` does not exist yet on `wip/compile-base` and exposes no HTTP route to open a project Web tab (`src/main/bridge/bridge-server.ts` only exposes WebSocket RPC `antifan.openTab`).
- **Removed from earlier version:** WebSocket bridge/tab control panel, Element Picker target sync, tool-blocking browser guard, MCP server injection, and app process spawning.
