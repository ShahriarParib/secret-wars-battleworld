# Secret Wars: Battleworld — Frontend

Vite 6 + React 19 + TypeScript 5 (strict) + CSS Modules + Vitest.

## Layout

```
src/
  api/health.ts            typed fetch wrapper for /api/v1/healthz
  components/              presentational components + CSS Modules
  styles/global.css        design tokens and app shell styles
  test/setup.ts            Vitest + Testing Library setup
  App.tsx                  app shell
```

`src/engine/` does not exist yet. When it does it must stay pure: no React, no
DOM, no `Math.random()`, no `Date.now()` — Mulberry32 PRNG only.

## Local development

```bash
npm install
npm run dev            # http://localhost:5173, /api proxied to :8000
```

## Checks

```bash
npm run lint
npm run typecheck
npm run test:ci
npm run build
```

## Container

```bash
docker build -t swb-web .
docker run --rm -p 8080:8080 swb-web
```

Runs as UID 101 on `nginxinc/nginx-unprivileged`. `/metrics` returns 403 at the
edge, and `/api/v1/leaderboard/stream` is proxied with buffering disabled.
