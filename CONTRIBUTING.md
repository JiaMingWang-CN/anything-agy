# Contributing

Thanks for contributing to Anything-AGY.

## Development environment

- Node.js `>= 22.12.0` (built-in `node:sqlite`)
- pnpm `12.x`
- Antigravity CLI (`agy >= 1.5.25`) in `PATH` for live ACP runtime usage

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm run test
```

## Required checks

Every change must pass typecheck, build, and tests before review:

- `pnpm run typecheck`
- `pnpm run build`
- `pnpm run test`

New behavior must include tests; bug fixes must include a test that fails without the fix. Never write tests that touch or modify the real host `~/.gemini/` directory; always use temporary directories via `os.tmpdir()`.

## Dependency policy

- `@anything-agy/protocol` intentionally pins `zod@^3.24.0` (v3). Do not upgrade `zod` to v4 without coordinating all schemas and Fastify/error formatting across the monorepo.
- Use Node.js built-in `node:sqlite` (`DatabaseSync`) instead of native C++ SQLite packages (`better-sqlite3`, `sqlite3`, etc.).
- Keep dependencies minimal and explain new additions clearly.

## Commit convention

Use Conventional Commits in English:

- `feat(scope): ...`
- `fix(scope): ...`
- `docs: ...`
- `test: ...`
- `chore: ...`

Keep each commit a coherent, reviewable unit. Do not commit `node_modules/`, `dist/`, coverage, `.codegraph/`, `.agents/`, `skills-lock.json`, or secrets.

## Pull requests

- Keep changes focused and explain user-visible behavior changes.
- Update `README.md`, `README.en.md`, and `CHANGELOG.md` when user-facing behavior changes.
- Do not relax isolation boundaries, host-zero-pollution rules, or local security middleware without maintainer approval.
