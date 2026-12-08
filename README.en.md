<p align="left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/anything-agy-horizontal-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/anything-agy-horizontal-color.svg" />
    <img alt="Anything-AGY" src="assets/brand/anything-agy-horizontal-color.svg" height="56" />
  </picture>
</p>

# Anything-AGY (Isolated AGY Workbench)

English | [简体中文](README.md)

> **Development Status**: This project is currently in active `0.x` development (current version `0.1.0`), targeting single-user local usage and external multi-agent orchestration. Core isolation modules, the local daemon, and the Web workbench are implemented and covered by unit, API, UI, and E2E isolation tests.

**Anything-AGY** is a **multi-profile physically isolated local daemon** and **desktop-style Web workbench** for the Google Antigravity CLI (`agy acp`). Each profile lives in its own isolated directory (`~/.anything-agy/profiles/<profileId>/`) with dedicated rules (`AGENTS.md`), plugins and `plugin_data` memory stores, MCP configuration (`mcp_config.json`), CLI settings, and credentials, without touching the host `~/.gemini/` directory.

---

## Key Features

- **Strict Profile-Level Physical Isolation**
  - Launches `agy acp --gemini-dir .anything-agy/profiles/<profileId> --app-data-dir antigravity-cli --process-per-session --disable-telemetry`, shielding host `~/.gemini/` rules and plugins.
  - **Preserves `USERPROFILE` / `HOME` on ACP processes**: keeps host toolchains (`git`, `ssh`, `npm`, `uv`) and OS-stored Google OAuth credentials working seamlessly.
  - Supports per-profile `GEMINI_API_KEY` overrides stored write-only in `secrets.json` (never written to `settings.json` or returned to the UI).
- **Read-Only Host Plugin Discovery & Isolated Plugin Pipeline**
  - Discovers plugins in host `~/.gemini/config/plugins/` read-only and clones plugin code cleanly into profiles while **excluding `plugin-data` / `plugin_data`**.
  - Installs external plugins (local path, GitHub URL, or marketplace name) inside a disposable temporary `USERPROFILE` staging directory before moving artifacts into the target profile.
  - Preserves profile `plugin_data` on uninstall by default unless `purgeData=true` is explicitly specified.
- **Single Source of Truth & SQLite Session Recovery**
  - Profile directories are the sole source of truth for configuration; `settings.json` updates use allowlisted merges that preserve native keys such as `trustedWorkspaces`.
  - Persists session indexes, normalized event streams, and approval audits via built-in `node:sqlite` (`DatabaseSync` + WAL) with daemon startup orphan recovery and automatic `session/load` restoration.
- **Unified REST + SSE API & Real-Time Permission Broker**
  - `apps/server` (Fastify) binds exclusively to `127.0.0.1:4318`, enforces loopback `Host` checks, blocks `Sec-Fetch-Site: cross-site` and untrusted `Origin` writes, and supports optional static Bearer Token auth plus single-use 30s `sse-ticket` tokens.
  - Supports `interactive`, `auto_deny`, and `auto_allow` (strictly matching `allow_once` only, never `allow_always`) approval policies, synchronous `?wait=true` turns, and deduplicated SSE replay via `Last-Event-ID` or `?afterSeq=`.
- **Antigravity Desktop-Style Web Workbench**
  - Minimalist light theme with custom accessible `CustomSelect`, `CustomSwitch`, and `CustomRadioGroup` controls (zero native `<select>` / `checkbox` / `radio` controls).
  - Tool calls collapse by default and expand on click with parameters/diffs/output; thought blocks appear only after turn completion; full GFM Markdown tables and clickable `file:///` chips; inline and cross-session approval queue; and a 5-tab Profile Settings drawer.

---

## Architecture

```text
Web Console (apps/web, React + Vite + Tailwind + Zustand) ──┐
                                                             ├──► apps/server (Fastify, 127.0.0.1:4318)
External Orchestrators / Scripts (REST + SSE) ───────────────┘       │ Security · Auth · Static Web Hosting
                                                                    ▼
                                                              packages/core (Zero web framework deps)
                                                               ├── ProfileStore   (Files as SSOT: ~/.anything-agy/profiles/<id>/)
                                                               ├── PluginService  (Host discovery / clean clone / staged install)
                                                               ├── AcpManager     (Per-profile agy acp pool + JSON-RPC 2.0)
                                                               ├── ApprovalBroker (interactive / auto_allow / auto_deny)
                                                               └── SessionStore   (SQLite: ~/.anything-agy/app.db)
                                                                    ▲
                                                              packages/protocol (Shared Zod schemas, AppError, SSE frames)
```

---

## Requirements

- **Node.js**: `>= 22.12.0` (uses built-in `node:sqlite` and `node:crypto`, no native SQLite compilation required)
- **pnpm**: `12.x`
- **Antigravity CLI (`agy`)**: `>= 1.5.25` available in `PATH` (or configured via `AGY_BIN`)

---

## Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Build all workspace packages and the web frontend
pnpm run build

# 3. Start the local daemon (listens on http://127.0.0.1:4318 and serves the Web UI)
pnpm run start
```

Development mode (starts the daemon and Vite dev server concurrently):

```bash
pnpm run dev
```

---

## Configuration & Security

- **Isolated data root**: `~/.anything-agy/` (`profiles/`, `app.db`, `daemon.json`).
- **Daemon settings (`~/.anything-agy/daemon.json` or environment variables)**:
  - `AGY_WORKBENCH_PORT` / `port`: listening port (default `4318`, host fixed to `127.0.0.1`).
  - `AGY_WORKBENCH_TOKEN` / `authTokenHash` (`scrypt:<saltHex>:<hashHex>`): enables Bearer token auth on `/api/v1/*` (except `GET /api/v1/health`).
  - `AGY_BIN` / `agyBinPath`: overrides the `agy` binary path.
  - `idleTimeoutMs`: idle ACP process recycling timeout in ms (default `900000`).
  - `AGY_WORKBENCH_DEV_ORIGIN`: extra allowed origin during local frontend development.

---

## Hermes / External Orchestrator Integration

Anything-AGY provides ready-to-use adapters for Hermes and other external multi-bot orchestrators over the same local loopback REST + SSE daemon (`source: "api"` sessions and pending tool approvals remain observable and controllable in the Web workbench):

- **MCP Server + Hermes Skill (Recommended plugin-style integration)**:
  - Standard stdio MCP server: `packages/hermes-adapter/dist/mcp-server.js` (zero extra dependencies, exposes 12 tools covering isolated profile creation/cloning/`AGENTS.md` rules/allowlisted settings/clean host plugin cloning, task dispatch, cross-profile handoff, and approval resolution; intentionally omits secret reads and destructive profile deletion).
  - Bundled Hermes Skill: [integrations/hermes/skills/anything-agy/SKILL.md](integrations/hermes/skills/anything-agy/SKILL.md) and config template [integrations/hermes/mcp-config.example.yaml](integrations/hermes/mcp-config.example.yaml).
- **TypeScript Adapter (`packages/hermes-adapter` / `@anything-agy/hermes-adapter`)**:
  - `AnythingAgyClient`: zero-dependency typed HTTP + SSE client with direct Bearer SSE auth, `Last-Event-ID` / `afterSeq` replay resume, multimodal image prompts, profile management, `GET /api/v1/sessions?source=api`, and `GET /api/v1/events?profileId=...` filtering.
  - `HermesBridge`: high-level orchestration helper with `dispatch()` (`sessionKey` reuse and `interactive` approval callbacks), `handoff()` (cross-profile fork handoff such as `dev-bot -> review-bot`), and standard function-calling tool definitions (`getToolDefinitions()` / `invokeTool()`).
- **Zero-Dependency Python Client (`integrations/hermes/anything_agy_client.py`)**:
  - Uses only the Python 3.9+ standard library and exposes `AnythingAgyClient`, `HermesBridge` (`dispatch` / `handoff`), `encode_image_file`, and SSE event streaming.

---

## Development & Verification

```bash
pnpm run typecheck   # Strict TypeScript checks across all packages and apps
pnpm run build       # Build protocol, core, server, and web assets
pnpm run test        # Run all unit, API, UI, and E2E isolation tests
```

---

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Report security issues privately according to [SECURITY.md](SECURITY.md).
- Release history is tracked in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
