# Advertised-schema enforcement on the MCP surface

No layer may fabricate a value the caller did not supply for a field that the layer's own advertised schema marks `required`.

Before this rule, omitting `tabId` on `tabs.activate`, `rebind_target`, or `set_automation_target` silently bound to ambient session state instead of refusing—masking caller errors behind an action on an unintended target.

## Boundary Enforcement Sites

| Boundary | File | Role |
|---|---|---|
| Published MCP schema surface | `scripts/antifan-omp-mcp.cjs` (`invoke`, before transport arg handling) | Enforces against the caller's literal arguments at the `tools/list` promise boundary before any ambient target injection. |
| Authenticated capability dispatch | `src/main/tools/capability-catalogue.ts` (`dispatchAuthenticated` + `src/main/tools/required-args.ts`) | Fails closed with `INVALID_ARGUMENT` for any authenticated caller omitting `required` or `oneOf`/`anyOf` fields. |
| Telemetry fallback recorder | `src/main/telemetry/fallback-recorder.ts` | Validates required fields before filesystem writes; refuses fabricated defaults (`unknown`, `browser_*`, `FAILED`). |

- `browser-action-registry.ts` keeps `params.tabId || tabHost.getActiveTabId()` only where `tabId` is explicitly advertised as optional (`navigate`, `reload`, `goBack`, `goForward`).
- `src/main/tools/browser-capabilities.ts` omits `required` on internal `rebind-target`, while the external MCP proxy marks `tabId` required on `anti.browser.rebind_target`.
- Validation checks presence and non-empty string values; callers still must ensure type/enum validity at handlers (`src/main/tools/required-args.ts` enforces `required` + `oneOf`/`anyOf`).

## Open Items
- The wedging operation that `targetOperationOwners` acquire bounds protect against has not been isolated deterministically outside app restarts.
- Deprecated alias parity for `anti.browser.set_viewport` (`browser.set-viewport`) remains unmeasured against live Electron app targets.
