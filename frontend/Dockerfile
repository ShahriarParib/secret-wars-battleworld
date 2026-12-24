# syntax=docker/dockerfile:1.7
# Stage 1: build the Vite bundle.
#
# Build context is the repository root, because the engine imports the gameplay
# contract directly (`frontend/src/engine/rules.ts` -> `contracts/game_rules.v1.json`)
# and TypeScript resolves that relative path during the build:
#   docker build -f frontend/Dockerfile .
#
# The layout inside the image mirrors the repository (`/app/frontend` next to
# `/app/contracts`) so those relative imports resolve exactly as they do locally.
FROM node:22.24.0-alpine3.24 AS build

WORKDIR /app/frontend

# Install dependencies first so the layer caches on source-only changes.
# scripts/ must be present: npm runs the `prepare` lifecycle script during
# `npm ci`, and it exits 0 here because the build context has no .git.
COPY frontend/package.json frontend/package-lock.json ./
COPY frontend/scripts/ ./scripts/
RUN npm ci

# The contract is the single source of truth for gameplay and is compiled into
# the bundle, so it must be present at the path the engine imports it from.
COPY contracts/ /app/contracts/

COPY frontend/ /app/frontend/

# Build-time public config only. Never put secrets in VITE_* variables.
ARG VITE_API_BASE_URL=/api
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}

RUN npm run build \
    && npm prune --omit=dev

# Stage 2: serve with an unprivileged Nginx (runs as UID 101 by default).
FROM nginxinc/nginx-unprivileged:1.27.5-alpine3.21-slim AS runtime

LABEL org.opencontainers.image.title="secret-wars-battleworld-web" \
      org.opencontainers.image.description="Secret Wars: Battleworld frontend (non-commercial fan project)" \
      org.opencontainers.image.licenses="UNLICENSED"

# The pinned base tag has not been rebuilt since June 2025, so its Alpine
# packages carry known HIGH/CRITICAL CVEs. Patch the OS layer here; the Nginx
# binary itself is unaffected.
USER root
RUN apk upgrade --no-cache \
    && rm -rf /var/cache/apk/*
USER 101

COPY --chown=101:101 frontend/nginx.conf /etc/nginx/nginx.conf
COPY --chown=101:101 frontend/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build --chown=101:101 /app/frontend/dist /usr/share/nginx/html

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["wget", "--quiet", "--tries=1", "--spider", "http://127.0.0.1:8080/"]

STOPSIGNAL SIGQUIT

CMD ["nginx", "-g", "daemon off;"]
