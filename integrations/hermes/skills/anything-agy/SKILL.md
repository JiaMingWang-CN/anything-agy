---
name: anything-agy
description: Manage physically isolated Anything-AGY Profiles (create, clone, configure AGENTS.md rules, settings, and clean host plugins) and orchestrate multi-bot tasks, cross-profile handoffs, and approvals via the anything-agy MCP server.
---

# Anything-AGY Isolated Profile & Multi-Bot Orchestration

Use the `anything-agy` MCP server whenever you need to run `agy` (Antigravity CLI) under a **physically isolated Profile** (isolated `AGENTS.md`, plugins, `plugin_data` memory, MCP config, and CLI permissions) without polluting the host `~/.gemini/` directory.

## 1. Profile Selection & Creation Workflow

Always inspect existing profiles first before creating a new one:

1. **Discover existing profiles**: Call `agy_list_profiles`.
   - Reuse an existing profile if its role, rules, and permission posture match the task.
2. **Create or clone a new isolated profile** when a distinct role is needed (for example `dev-bot`, `review-bot`, `doc-bot`):
   - **ID format**: lowercase ASCII matching `^[a-z0-9][a-z0-9_-]{0,63}$`.
   - **Fresh profile**: Call `agy_create_profile` with `id`, `name`, `description`, and `defaultApprovalPolicy` (default `"interactive"`; use `"auto_deny"` for strict read-only audit/review profiles).
   - **Clone from template**: Call `agy_clone_profile` (`sourceProfileId`, `newId`, `name`). Cloning copies rules, plugins, MCP, and settings while **excluding secrets and `plugin_data` memory** so the new bot starts clean.
3. **Configure isolated rules (`AGENTS.md`)**:
   - Call `agy_put_profile_rules` with concise, role-specific instructions (responsibilities, allowed actions, output format).
4. **Configure CLI settings & defaults**:
   - Call `agy_update_profile_settings` to set allowlisted fields (`agentMode`, `toolPermission`, `enableTerminalSandbox`, `allowNonWorkspaceAccess`, `defaultApprovalPolicy`, `defaultModelId`, `defaultThoughtLevel`).
   - Suggested presets:
     - **Development profile (`dev-bot`)**: `agentMode: "auto"`, `defaultApprovalPolicy: "interactive"` (human reviews sensitive commands in the Web workbench).
     - **Audit / review profile (`review-bot`)**: `agentMode: "plan"`, `toolPermission: "strict"`, `defaultApprovalPolicy: "auto_deny"`.
5. **Optional — Clone clean host plugins**:
   - Call `agy_list_host_plugins` (optionally with `profileId`) to inspect available host plugins.
   - Call `agy_clone_host_plugin` to copy only plugin code into the isolated profile (never copies host `plugin_data`).

## 2. Running Tasks & Multi-Bot Handoff

- **Run a task**: Call `agy_run_task` with `profileId`, `workspacePath` (absolute directory path), and `prompt`.
  - Pass a stable `sessionKey` (e.g. `"my-repo:dev"`) when you want multiple turns to reuse the same isolated session.
  - Set `closeAfterRun: true` for one-shot jobs (soft-closes the worker while preserving full history and audit logs).
- **Inspect workspace context**: Call `agy_session_context` with `kind: "files"` or `kind: "commands"` to discover workspace files or available slash commands/skills for a session.
- **Cross-profile handoff (e.g. Dev -> Review)**:
  - Call `agy_handoff_profile` with `sessionId`, `targetProfileId`, and a follow-up `prompt`.
  - Anything-AGY keeps the original session intact, forks into the target profile, and automatically injects prior conversation context without mixing isolated profile directories.

## 3. Approvals, Timeouts & Safety Guardrails

- **Interactive approvals & `202` timeouts**:
  - If `agy_run_task` returns `timedOut: true` with non-empty `pendingApprovals`, the background turn is still running and waiting for approval.
  - Either ask the user to approve/deny directly in the Anything-AGY Web workbench (`http://127.0.0.1:4318`) or resolve explicitly via `agy_list_approvals` + `agy_resolve_approval` after user confirmation.
- **Security boundaries**:
  - Never pass raw API keys through MCP tool calls; configure per-profile `GEMINI_API_KEY` overrides only in the Anything-AGY Web UI.
  - Destructive profile deletion is intentionally omitted from MCP tools; direct the user to the Anything-AGY Web UI when deleting profiles or purging plugin memory.
