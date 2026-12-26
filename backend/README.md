# Secret Wars: Battleworld — API

FastAPI service for Battleworld: contract metadata, player registration,
progression, and server-authoritative real-time match verification.

## Stack

Python 3.12 · FastAPI · Pydantic v2 · SQLAlchemy 2.0 (async) · PostgreSQL 16 ·
Alembic · uv

## Layout

```
app/
  main.py                  application factory (lifespan cache + session factory)
  core/
    config.py              typed settings; rejects weak MATCH_SIGNING_SECRET in production
    db.py                  async engine + session factory (never create_all)
    rules_math.py          integer-only damage, scoring and Mulberry32 reference math
  models/
    db.py                  players, matches, match_replays, player_progression, telemetry_events
    types.py               portable UUID / JSONB / timestamptz column types
  repositories/
    protocols.py           repository interfaces the API depends on
    sql.py                 SQLAlchemy implementations (Postgres in prod, SQLite in tests)
  cache/
    protocols.py           minimal async cache interface
    redis_adapter.py       Redis, degrades instead of raising
    memory_adapter.py      in-process cache with a real TTL
  observability/
    logging.py             JSON logs to stdout
    request_id.py          X-Request-ID ContextVar
    middleware.py          request-id + Prometheus request metrics
    health.py              GET /healthz (no I/O), GET /readyz (DB required)
  services/
    rules_loader.py        validates and caches contracts/game_rules.v1.json
    tokens.py              one-time bearer tokens, SHA-256 hashed at rest
    progression.py         pure profile validation, level-ups and fight rewards
    rt_engine.py           deterministic real-time combat engine
    rt_replay_codec.py     compact real-time replay decoding
    rt_replay_runner.py    replay execution
    rt_anti_cheat.py       setup, timing, claim and tier verification
  api/v1/
    meta.py                GET /api/v1/meta/rules (+ ETag)
    players.py             POST /api/v1/players/register, GET /api/v1/players/me
    progression.py         GET /api/v1/progression, POST /api/v1/progression/level-up
    rt_matches.py          real-time match start and verified finish
migrations/                Alembic environment + revisions through 0003_player_profile
tests/                     pytest suite (SQLite, no containers needed)
```

## Local development

```bash
uv sync --frozen --all-extras --dev
uv run uvicorn app.main:app --reload --port 8000
curl http://localhost:8000/healthz           # {"status":"ok"}
curl http://localhost:8000/readyz            # {"status":"ok","database":"ok","cache":"ok"}
curl http://localhost:8000/api/v1/meta/rules # the full contract
```

Probes live at the root, not under `/api/v1`, so container health checks do not
depend on the API version. `/readyz` returns 503 when the database is
unreachable and `degraded` (200) when only Redis is down.

## Checks

```bash
uv run ruff check .
uv run ruff format --check .
uv run mypy app tests
uv run pytest --cov=app --cov-report=term-missing --cov-fail-under=80
uv run python ../scripts/contract_check.py
```

`contract_check.py` validates the contract against its schema and its
invariants (roster, tier shape, relic ownership, Doom's 3900 HP across three
phases, rank cutoffs, difficulty multipliers). `../scripts/gen_parity_vectors.py`
regenerates `contracts/parity_vectors.json`; `../scripts/gen_rt_parity.py`
regenerates `contracts/rt_parity_vectors.json`. Both generated files are
committed and CI fails if regeneration changes them.

## Migrations

Alembic owns the schema. `create_all()` is never called at startup.

```bash
uv run alembic revision --autogenerate -m "describe the change"
uv run alembic upgrade head
uv run alembic downgrade -1
```

Column types are portable, so the same revisions apply on PostgreSQL 16 and on
`sqlite+aiosqlite` for unit tests. The leaderboard index is partial
(`WHERE verified`) on Postgres and plain elsewhere.

## Configuration

Environment variables are the upper-cased setting names:

| Variable | Notes |
| --- | --- |
| `APP_ENV` | `development` \| `staging` \| `production` \| `test` |
| `LOG_LEVEL` | `DEBUG` … `CRITICAL` |
| `DATABASE_URL` | async SQLAlchemy URL |
| `REDIS_URL` | optional; an outage degrades, it never fails a request |
| `MATCH_SIGNING_SECRET` | must be ≥ 32 chars and not a placeholder when `APP_ENV=production` |
| `CORS_ORIGINS` | comma-separated |
| `RULES_PATH` | defaults to `contracts/game_rules.v1.json`, resolved by walking up from the package |

No balance or timing value is configured here. Every gameplay number is read from
`contracts/game_rules.v1.json` at request time, including the presentation timing the
clear-time plausibility floor is derived from.

## Rules that apply here

See `../puku.md`. The most relevant: never trust `claimed_score`, never call
`create_all()` at startup, never put secrets in `VITE_*`, and never add
`# type: ignore` to silence mypy.
