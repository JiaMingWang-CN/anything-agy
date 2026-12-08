# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The project is currently in `0.x` development and has not published a stable release.

## [Unreleased]

### Added

- Hermes / external orchestrator integration:
  - Added `@anything-agy/hermes-adapter` (`packages/hermes-adapter`) with zero-dependency typed `AnythingAgyClient` (loopback REST + direct Bearer SSE streaming with `Last-Event-ID` resume), `HermesBridge` (`dispatch` with `sessionKey` reuse and `interactive` approval callbacks, cross-profile `handoff`, and 12 standard function-calling tool definitions covering isolated profile creation/configuration and task orchestration), and a zero-dependency stdio MCP server (`packages/hermes-adapter/dist/mcp-server.js`).
  - Added bundled Hermes Skill (`integrations/hermes/skills/anything-agy/SKILL.md`), MCP configuration template (`integrations/hermes/mcp-config.example.yaml`), and zero-dependency Python 3.9+ standard-library client & bridge (`integrations/hermes/anything_agy_client.py`).
  - Shared `SessionSourceSchema`, `PromptAsyncResult`, and `PromptSyncResult` in `@anything-agy/protocol`.
  - Extended `GET /api/v1/sessions` with optional `source=web|api` filtering and `GET /api/v1/events` with optional `profileId` / `sessionId` scoping.

## [0.1.0] - 2026-12-07

### Added

- Shared protocol package (`packages/protocol`) defining `AppError`, validation regexes (`PROFILE_ID_REGEX`, `PLUGIN_NAME_REGEX`), domain interfaces, `formatSseFrame`, and Zod schemas for all API endpoints.
- Isolated core engine (`packages/core`):
  - `ProfileStore` managing `~/.anything-agy/profiles/<id>/` as the single source of truth (`AGENTS.md`, `mcp_config.json`, allowlisted `settings.json`, write-only `0o600` `secrets.json`, and safe profile cloning).
  - `PluginService` providing read-only host plugin discovery with ID normalization, clean code cloning (excluding `plugin-data` / `plugin_data`), temporary-`USERPROFILE` staged `agy plugin install`, toggle, and `purgeData`-guarded uninstall.
  - `SessionStore` built on Node.js native `node:sqlite` (`DatabaseSync`, WAL mode, `ON DELETE CASCADE`) with startup orphaned-state recovery and atomic approval resolution.
  - `ApprovalBroker` supporting `interactive` (timeout-guarded), `auto_deny`, and `auto_allow` (strictly `allow_once`-only) permission decisions.
  - `AcpClient` & `AcpManager` implementing NDJSON framing, ACP JSON-RPC 2.0 wire contracts (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/set_config_option`, `session/request_permission`), per-profile process pooling, model discovery caching, and graceful `stdin.end()` → `taskkill /T /F` shutdown.
  - `WorkbenchEventBus` & `WorkbenchEngine` orchestrating multi-session concurrency, `model → thought_level → mode` config sequencing, synchronous `?wait=true` turns, and automatic `session/load` recovery.
- Local daemon server (`apps/server`) built with Fastify, enforcing loopback `Host` checks, `Sec-Fetch-Site: cross-site` blocking, strict `Origin` validation, optional Bearer token + single-use 30s SSE ticket authentication, `/api/v1/*` REST + deduplicated SSE replay streams, and same-origin static Web UI hosting.
- Antigravity Desktop-style light Web workbench (`apps/web`) built with React 19, Vite 6, Tailwind CSS v4, and Zustand 5:
  - Custom accessible `CustomSelect`, `CustomSwitch`, and `CustomRadioGroup` controls replacing native browser select/checkbox/radio elements.
  - Collapsible tool-call rows (collapsed by default, expand on click with JSON inputs, file diffs, and outputs), post-turn thought blocks, GFM Markdown + clickable `file:///` reference chips via `react-markdown` + `remark-gfm`, inline and cross-session approval queue, floating composer card, directory picker, auth gate, and 5-tab Profile Settings drawer.
