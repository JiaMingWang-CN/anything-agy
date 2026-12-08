# Security Policy

## Reporting a vulnerability

Please do **not** open a public issue for a security vulnerability. Report it privately to the maintainers via GitHub Security Advisories or the maintainer contact listed in the repository profile.

Please include:

- affected version and Node.js / `agy` CLI versions;
- minimal reproduction steps;
- security impact (for example: cross-profile leakage, host `~/.gemini/` modification, CSRF/Origin bypass, or secret exposure);
- a proposed fix, if available.

## Security model

- **Loopback-only binding**: `apps/server` binds strictly to `127.0.0.1` (default port `4318`) and rejects non-loopback `Host` headers.
- **CSRF / DNS-Rebinding protection**: requests carrying `Sec-Fetch-Site: cross-site` are rejected (`403`), and state-changing requests with an `Origin` header are restricted to same-origin (or an explicitly configured `devOrigin`).
- **Optional authentication**: when `AGY_WORKBENCH_TOKEN` or `daemon.json` `authTokenHash` (`scrypt`) is set, all `/api/v1/*` routes (except `/api/v1/health`) require Bearer auth, and browser SSE connections use single-use, short-lived tickets (`30s` TTL).
- **Credential isolation**: per-profile `GEMINI_API_KEY` values live solely in `secrets.json` (`0o600` on POSIX), are injected only into the corresponding `agy acp` child process environment, and are never returned to the frontend.
- **Host zero-pollution**: profile creation, plugin cloning/installation, settings updates, and test runs never modify the host `~/.gemini/` directory.
