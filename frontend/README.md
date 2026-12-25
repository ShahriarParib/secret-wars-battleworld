# Secret Wars: Battleworld — Frontend

Vite 6 + React 19 + TypeScript 5 (strict) + CSS Modules + Vitest.

## Layout

```
src/
  api/health.ts            typed fetch wrapper for /api/v1/healthz
  api/client.ts            registration, progression and real-time match API
  api/progressStore.ts     revision-aware progression cache
  components/              presentational components + CSS Modules
  engine/                  deterministic turn-based, real-time and progression engines
  game/                    real-time presenter, stage and combat presentation
  ui/                      title, map, hero, fight, result and replay screens
  styles/global.css        design tokens and app shell styles
  test/setup.ts            Vitest + Testing Library setup
  App.tsx                  application flow and authoritative progression sync
```

`src/engine/` is pure: no React, no DOM, no clock and no ambient random source —
Mulberry32 PRNG only. `canvasViewport.ts` is the single exception that touches a
canvas, and even it takes the element and the frame clock as arguments. The
engine imports the gameplay contract from `contracts/game_rules.v1.json`, so that
file must be present when the bundle is built.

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

The build context is the repository root, because the engine imports the contract
from `contracts/`:

```bash
docker build -f frontend/Dockerfile -t swb-web .
docker run --rm -p 8080:8080 swb-web
```

Runs as UID 101 on `nginxinc/nginx-unprivileged`. `/metrics` returns 403 at the
edge, and `/api/v1/leaderboard/stream` is proxied with buffering disabled.
