# Secret Wars: Battleworld — API

FastAPI service for the Battleworld leaderboard and run validation.

## Stack

Python 3.12 · FastAPI · Pydantic v2 · SQLAlchemy 2.0 (async) · PostgreSQL 16 · Alembic · uv

## Layout

```
app/
  config.py           typed settings (SWB_* env vars, secrets masked)
  db.py               async engine + session factory (no create_all)
  logging_config.py   JSON logs to stdout
  main.py             app factory
  routers/health.py   GET /api/v1/healthz -> {"status":"ok"}
migrations/           Alembic environment (no revisions yet)
tests/                pytest suite
```

## Local development

```bash
uv sync --all-extras --dev
uv run uvicorn app.main:app --reload --port 8000
curl http://localhost:8000/api/v1/healthz     # {"status":"ok"}
```

## Checks

```bash
uv run ruff check .
uv run ruff format --check .
uv run mypy app tests
uv run pytest --cov=app --cov-report=term-missing --cov-fail-under=80
```

## Migrations

Alembic owns the schema. `create_all()` is never called at startup.

```bash
uv run alembic revision --autogenerate -m "add initial tables"
uv run alembic upgrade head
```

## Rules that apply here

See `../puku.md`. The most relevant: never trust `claimed_score`, never call
`create_all()` at startup, never put secrets in `VITE_*`, and never add
`# type: ignore` to silence mypy.
