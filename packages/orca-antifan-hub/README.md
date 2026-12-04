# AntiFan Web Hub (`@antifan/orca-antifan-hub`)

Minimal Orca `trusted-worker` plugin that registers open local Orca workspaces with the AntiFan main-process HTTP project registry and unregisters them when closed.

## HTTP Registry Contract

- **Base URL:** `http://127.0.0.1:<port>`
- **Default port:** `20150`
- **Port override:** `ANTIFAN_REGISTRY_PORT` (integer `1..65535`)
- **Register (`POST /projects`):**
  - Triggered on plugin activation for open local workspaces (`workspace.list`), on `workspace.created`, and on `workspace.changed` when a local workspace is not yet tracked.
  - Skips remote (`hostId` other than `null`/`local`) and WSL (`\\wsl$\...`, `\\wsl.localhost\...`) paths.
  - Request JSON: `{ "name": string, "path": string, "orchestrationRunId"?: string }` (`orchestrationRunId` is included when `ORCA_ORCHESTRATION_RUN_ID` is set).
  - Extracts the assigned project id from `id`, `projectId`, or `project.id`.
- **Unregister (`DELETE /projects/<id>`):**
  - Triggered on `workspace.removed` and for all tracked projects on `deactivate()`.
  - `<id>` is URL-encoded (`encodeURIComponent`). `404` is treated as already unregistered.
- **Error handling:** Fail-open. Connection failures, timeouts (`3000ms`), and non-2xx responses are logged via `orca.log` and never throw into Orca. Failed registrations are not cached so subsequent workspace events can retry once AntiFan is listening.

## Manifest & Permissions

- `execution`: `trusted-worker`
- `main`: `worker.mjs` (pure ESM, zero third-party dependencies)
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

- **Open Web tab (`open` action) omitted:** The AntiFan HTTP intake on port `20150` does not exist yet on `wip/compile-base` and exposes no HTTP route to open/focus a project Web tab (`src/main/bridge/bridge-server.ts` only exposes WebSocket RPC `antifan.openTab`). Once an HTTP open-tab route is added to the intake, an `open` command/action can be wired cleanly.
- **Removed from earlier version:** WebSocket bridge/tab control panel, Element Picker target sync, tool-blocking browser guard, MCP server injection, and app process spawning.
