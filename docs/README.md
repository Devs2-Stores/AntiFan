# AntiFan Documentation Hub

Index of active engineering specifications, security boundaries, and operational contracts for AntiFan Browser Desktop.

## Active Specifications & Runbooks

| Document | Purpose |
|---|---|
| [`ui-architecture.md`](ui-architecture.md) | Authoritative layout hierarchy, per-owner project window model, Multi-WebContentsView surface model, split-review sync, close/quit admission, and cutover contracts. |
| [`security-model.md`](security-model.md) | Trust boundaries, process isolation, profile partitions, lease authorization, MCP capability gating, and Safety Allowlist invariants. |
| [`operations.md`](operations.md) | Control plane operations, Theme QA verification gates, Disk/RAM spawn gates, Super Core provenance, MCP dispatch accounting, Semantic Ref invariants, and real-device adapter contracts. |
| [`mcp-advertised-schema-enforcement.md`](mcp-advertised-schema-enforcement.md) | Fail-closed enforcement of advertised `required` schema fields at the MCP proxy and authenticated capability dispatch boundaries. |
| [`passkeys.md`](passkeys.md) | Owner guide (Vietnamese): AntiFan passkey vault, moving a Shopify login to an AntiFan passkey, managing passkeys, limits. |

## Archived & External Knowledge
- Historical design specs (`docs/superpowers/specs/*`), dated research spikes (`docs/research-*`), and old root/CI audit reports (`reports/*.md`) are preserved in `git log`.
- Haravan platform/Liquid/CLI/settings knowledge is owned by the live `haravan*` skills catalog (`haravan`, `haravan-theme`, `haravan-settings-schema`, `haravan-demo-kit`, `haravan-login-via-otp`).
