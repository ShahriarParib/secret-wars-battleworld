# Puku Skills Log

Every Puku skill invocation in this repository is recorded here: what ran, on
which branch, what it produced, and how the output was verified.

---

## Slice 01 — repo & DevOps skeleton

Branch: `feat/01-repo-devops-skeleton`

### `create-rule`

- **Purpose:** create the mandatory project instructions file.
- **Input:** eight rule groups (git workflow, canonical roster, single rules
  source, pure TS engine, backend constraints, containers & DevOps, zero
  greenwashing, verification).
- **Output:** `puku.md` at the workspace root.
- **Verification:** file read back after writing; every rule group present and
  numbered 1–8.

### `onboard`

- **Purpose:** verify the repository map against what is actually on disk before
  the first PR.
- **Output:** the structure described in `README.md` → "Repository map", plus the
  "Where things live" table below.
- **Verification:** every documented path was probed on disk; the only documented
  path that is absent is `contracts/`, which is intentionally deferred (see
  Notes). No undocumented directory was shipped.

### Where things live

| Path | Contents |
| --- | --- |
| `puku.md` | Mandatory agent rules. Read this first. |
| `contracts/game_rules.v1.json` | Not created in this slice. Will be the single source of balance, timing, phase gates, and scoring. |
| `frontend/src/engine/` | Not created in this slice. Must stay pure (no React, DOM, `Math.random()`, `Date.now()`). |
| `frontend/src/api/` | Typed fetch wrappers. |
| `frontend/src/components/` | Components + CSS Modules. |
| `frontend/security-headers.conf` | Shared security headers, `include`d by every Nginx location. |
| `backend/app/` | FastAPI app factory, config, DB session, routers. |
| `backend/migrations/` | Alembic environment. No revisions yet. |
| `.githooks/` | `pre-push` (blocks `main`/`dev` + force pushes), `commit-msg` (Conventional Commits). |
| `.github/workflows/` | `ci.yml`, `release.yml`. |

### `review`

- **Purpose:** check the staged slice against `puku.md` before opening the PR.
- **Result:**

| Rule | Outcome |
| --- | --- |
| 1. Git workflow | Branch `feat/01-repo-devops-skeleton` cut from `dev`; hooks installed and exercised (bad subject rejected, `dev` push blocked, rewind blocked, new branch allowed). |
| 2. Canonical roster | Recorded in `puku.md`; no code duplicates it yet. |
| 3. Single rules source | `contracts/` deferred, so nothing can drift. |
| 4. Pure TS engine | `frontend/src/engine/` does not exist; CI already greps it for `Math.random`, `Date.now`, React and DOM. |
| 5. Backend | No `create_all()` call in any source file — only comments stating the rule. A test asserts `Base.metadata.tables` is empty. |
| 6. Containers & DevOps | Four named volumes, zero bind mounts of DB data, no `.env` staged, `/metrics` returns 403 at the edge, SSE location sets `proxy_buffering off`. |
| 7. Zero greenwashing | Zero matches for `\|\| true`, `@ts-ignore`, `@ts-expect-error`, `# type: ignore`, `# noqa`, `any`. |
| 8. Verification | Frontend lint/typecheck/test/build, backend ruff/mypy/pytest, both images built and smoke-tested, Trivy clean, gitleaks clean. Browser screenshot was **not** possible: the browser tool is unavailable in this workspace. |

### Notes for the next slice

- `backend/app/db.py` and `backend/migrations/env.py` exist but no model or
  revision does. The first schema change needs
  `uv run alembic revision --autogenerate -m "..."` and an import of the models
  module in `migrations/env.py`.
- `frontend/nginx.conf` already proxies `/api/v1/leaderboard/stream` with
  buffering off, so the SSE slice only needs the backend endpoint.
- `contracts/game_rules.v1.json` was deliberately not created here: this slice is
  skeleton-only, and inventing balance numbers now would create a file the rules
  slice would have to fight with. The `contract-check` CI job no-ops until the
  file exists, then enforces the roster, the baron gate, and Doom's 3 phases.
- `frontend/package.json` pins `tinypool` to `2.2.0` via `overrides`. Vitest 3
  depends on `^1.1.1`, which carries a critical RCE advisory; `2.2.0` is the
  fixed release and works with Vitest 3. Drop the override once Vitest's own
  range moves forward.
- The Nginx base image tag has not been rebuilt since June 2025, so
  `frontend/Dockerfile` runs `apk upgrade` in the runtime stage to clear the OS
  CVEs Trivy reports against the pinned tag.
