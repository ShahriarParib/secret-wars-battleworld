# Secret Wars: Battleworld

A browser game set in a Battleworld stitched together from Marvel's Secret Wars.
Fight through the Barons' domains with four heroes, break the gate, and face
God Emperor Doom.

> **Non-commercial fan project.** Marvel, Secret Wars, and all character names
> and likenesses are trademarks and copyrights of Marvel Characters, Inc. This
> project is an unofficial, non-commercial fan work with no affiliation to or
> endorsement from Marvel or Disney. No Marvel assets are included; all art is
> original placeholder work. Do not sell, monetise, or redistribute this as a
> commercial product.

## Status

The playable real-time slice is implemented: title and callsign, Battleworld,
one-hero selection, the hero card, a server-seeded real-time fight, replay
playback, verified results, persistent progression, and cross-device recovery.
Every result is re-run by the server before it is ranked or rewarded.

## Roster

Heroes: Iron Man (MK-85), Captain America, Thor (Stormbreaker), Doctor Strange.

Villains: Ultron-Prime, Baron Mordo, Baron Maestro, Proxima Midnight, and God
Emperor Doom (3 phases). Doomstadt stays sealed until all four Barons fall.

## Repository map

```
.
├── puku.md                      mandatory agent rules — read first
├── contracts/                   rules + schema + turn-based and real-time parity vectors
├── frontend/                    Vite 6 + React 19 + TypeScript 5 strict
│   ├── src/api/                 typed fetch wrappers
│   ├── src/components/          components + CSS Modules
│   ├── src/styles/              design tokens
│   ├── nginx.conf               gzip, security headers, /api proxy, SSE unbuffered
│   └── Dockerfile               node:22-alpine build -> nginx-unprivileged runtime
├── backend/                     Python 3.12 + FastAPI + SQLAlchemy 2.0 async
│   ├── app/                     config, db, models, repositories, cache, observability, api/v1
│   ├── migrations/              Alembic environment + revisions through 0003_player_profile
│   ├── tests/                   pytest suite (SQLite, no containers required)
│   └── Dockerfile               uv builder -> python:3.12-slim, UID 10001
├── scripts/                     contract and parity generators
├── monitoring/prometheus.yml    scrape config for the optional profile
├── .githooks/                   pre-push + commit-msg
├── .github/                     CI, release, Dependabot, PR template
├── docker-compose.yml           web, api, migrate, postgres, redis (+monitoring)
├── Makefile                     install / lint / typecheck / test / build / up
└── docs/PUKU_SKILLS_LOG.md      record of every Puku skill run
```

## Requirements

- Node 22 (via nvm is fine)
- Python 3.12 via [uv](https://docs.astral.sh/uv/)
- Docker with Compose v2

If `node`/`npm` is not on `PATH`:

```bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh"
```

## Quick start

```bash
cp .env.example .env      # then replace every change-me-* value
make hooks                # install the git hooks
make install              # npm ci + uv sync
make lint typecheck test build
make up                   # full stack on http://localhost:8080
```

`make up` starts Postgres and Redis, runs the one-shot `migrate` service, then
brings up `api` and `web`. Verify:

```bash
curl http://localhost:8080/                  # the app shell
curl http://localhost:8080/api/v1/meta/rules # the full gameplay contract
curl -i http://localhost:8080/metrics        # 403 — internal only
```

The API serves its own probes at the root: `GET /healthz` (no I/O) and
`GET /readyz` (503 when Postgres is down, `degraded` when only Redis is).

Optional monitoring:

```bash
docker compose --profile monitoring up -d    # Prometheus + Grafana
```

## Local development without containers

```bash
cd backend  && uv run uvicorn app.main:app --reload --port 8000
cd frontend && npm run dev                   # http://localhost:5173
```

The Vite dev server proxies `/api` to `http://localhost:8000`.

## Checks

| Command | What it proves |
| --- | --- |
| `make lint` | ESLint (flat config, zero warnings) and Ruff lint + format |
| `make typecheck` | `tsc --build` strict, `mypy --strict` |
| `make test` | Vitest and pytest, both with 80% coverage floors |
| `make contract-check` | Contract validates against its schema and invariants |
| `make parity` | Turn-based and real-time parity vectors regenerate byte-identically |
| `make build` | Vite production bundle, backend byte-compile |
| `make docker-build` | Both images build |

## Git workflow

`feat/<slice>-<name>` → PR into `dev` (squash) → release PR `dev` → `main` (merge
commit). Never commit or push directly to `main` or `dev`; the `pre-push` hook
enforces this and also blocks force pushes. Conventional Commits are enforced by
`commit-msg`.

## Notable constraints

- This repo lives on an NTFS mount (`core.filemode=false`). Postgres and Redis
  data live in **named volumes** (`pgdata`, `redisdata`) — never a bind mount.
- `/metrics` is denied at the Nginx edge and scraped only over the internal
  network.
- `backend` never calls `create_all()`; Alembic owns the schema.
- No `.env` is ever committed; only `.env.example`.
- All balance stats, cooldowns, phase gates, timing windows, and scoring live
  only in `contracts/game_rules.v1.json`. `contract-check` fails CI on drift.

## Licence

Unlicensed. Non-commercial fan project — see the notice at the top.
