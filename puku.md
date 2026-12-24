# Puku Instructions — Secret Wars: Battleworld

These rules are mandatory for every agent and every change in this repository.

## 1. Git workflow

- Never commit or push directly to `main` or `dev`.
- Never use `--force` (or `--force-with-lease`) and never use `--no-verify`.
- Every slice is developed on `feat/<slice>-<name>`.
- Flow: `feat/<slice>-<name>` -> PR into `dev` (squash merge) -> Release PR `dev` -> `main` (merge commit).
- All commits and PR titles follow Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`, `ci:`, `build:`).

## 2. Canonical roster

Heroes (exactly four):

- Iron Man (MK-85)
- Captain America
- Thor (Stormbreaker)
- Doctor Strange

Villains:

- Ultron-Prime
- Baron Mordo
- Baron Maestro
- Proxima Midnight
- God Emperor Doom (3 phases)

Doomstadt is strictly locked until all 4 Barons have fallen.

## 3. Single rules source

All balance stats, cooldowns, phase gates, timing windows, and scoring live ONLY in
`contracts/game_rules.v1.json`. No duplicated numbers in TypeScript or Python.

## 4. Pure TS engine

`frontend/src/engine/` MUST contain:

- zero React imports
- zero DOM / `window` / `document` usage
- zero `Math.random()`
- zero `Date.now()`

Randomness comes from the Mulberry32 PRNG only. The engine must be deterministic and unit-testable in Node.

## 5. Backend

Stack: Python 3.12 + FastAPI + Pydantic v2 + SQLAlchemy 2.0 (async) + PostgreSQL 16 + Alembic.

- Never call `create_all()` in app startup; schema changes go through Alembic migrations only.
- Never trust a `claimed_score` from the client; scores are recomputed or validated server-side.
- Never put signing secrets (or any secret) in a `VITE_*` variable.

## 6. Containers & DevOps

- Multi-stage, non-root Alpine/slim images with pinned tags.
- Named Docker volumes only for stateful data. This repo is on an NTFS mount with `core.filemode=false`, so never bind-mount database data.
- Never commit a `.env` file; only `.env.example`.
- `/metrics` is internal-only and must be denied at the Nginx edge.
- SSE endpoints must be unbuffered (`proxy_buffering off`).

## 7. Zero greenwashing

Never add `|| true`, `@ts-ignore`, `@ts-expect-error`, `# type: ignore`, `# noqa`, or `any` to silence CI. Fix the root cause instead.

## 8. Verification

- After every UI milestone, verify visually with Puku's browser skill (`browser_take_screenshot`).
- Run the `review` skill before opening every PR.
