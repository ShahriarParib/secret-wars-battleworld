# syntax=docker/dockerfile:1.7
# Stage 1: resolve and build the virtual environment with uv.
#
# The builder uses the same base image as the runtime so the compiled
# virtualenv never crosses a glibc boundary.
#
# Build context is the repository root so the gameplay contract can be baked in:
#   docker build -f backend/Dockerfile .
FROM python:3.12.16-slim-bookworm AS builder

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never \
    UV_PROJECT_ENVIRONMENT=/app/backend/.venv

RUN pip install --no-cache-dir --disable-pip-version-check uv==0.14.0

WORKDIR /app/backend

# Dependencies first so the layer caches on source-only changes.
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-install-project --no-dev

COPY backend/ ./
RUN uv sync --frozen --no-dev

# Stage 2: minimal runtime, non-root.
FROM python:3.12.16-slim-bookworm AS runtime

LABEL org.opencontainers.image.title="secret-wars-battleworld-api" \
      org.opencontainers.image.description="Secret Wars: Battleworld API (non-commercial fan project)" \
      org.opencontainers.image.licenses="UNLICENSED"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONFAULTHANDLER=1 \
    PATH="/app/backend/.venv/bin:${PATH}" \
    RULES_PATH=/app/contracts/game_rules.v1.json

# Fixed non-root UID/GID.
RUN groupadd --gid 10001 app \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin app

WORKDIR /app/backend

COPY --from=builder --chown=10001:10001 /app/backend/.venv /app/backend/.venv
COPY --from=builder --chown=10001:10001 /app/backend/app /app/backend/app
COPY --from=builder --chown=10001:10001 /app/backend/alembic.ini /app/backend/alembic.ini
COPY --from=builder --chown=10001:10001 /app/backend/migrations /app/backend/migrations

# The contract is the single source of truth for gameplay. It ships with the
# image so the API never depends on a bind mount that could drift from the code.
COPY --chown=10001:10001 contracts/ /app/contracts/

USER 10001:10001

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=2).status == 200 else 1)"]

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
