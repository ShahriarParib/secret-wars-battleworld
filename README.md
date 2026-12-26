# Secret Wars: Battleworld

A browser game set in a Battleworld stitched together from Marvel's Secret Wars.
Choose one of four heroes, clear the Barons' domains, complete hero-specific
task games, upgrade attacks, and break the seal on Doomstadt.

> **Non-commercial fan project.** Marvel, Secret Wars, and all character names
> and likenesses are trademarks and copyrights of Marvel Characters, Inc. This
> project is an unofficial, non-commercial fan work with no affiliation to or
> endorsement from Marvel or Disney. No Marvel assets are included; all art is
> original placeholder work. Do not sell, monetise, or redistribute this as a
> commercial product.

## Current game

The playable real-time game includes:

- online callsigns with cross-device profile recovery;
- four heroes and four Baron domains, followed by three-phase God Emperor Doom;
- deterministic, server-seeded real-time combat with attack selection, charges,
  reloads, body-part targeting, armor break, critical hits, shields, and
  projectile travel;
- attack levels, consumable tools, permanent hero upgrades, coins, and points;
- four hero-specific, server-verifiable task games;
- replay capture, server replay verification, rewards, and leaderboards;
- an offline fallback that remains playable but explicitly labels results and
  rewards as unverified.

Heroes:

- Iron Man (MK-85)
- Captain America
- Thor (Stormbreaker)
- Doctor Strange

Villains:

- Ultron-Prime
- Baron Mordo
- Baron Maestro
- Proxima Midnight
- God Emperor Doom

Doomstadt opens after all four Barons have been defeated. A development-only
server setting can open every domain, but production startup rejects it.

## Core design

The project is contract-first and deterministic:

1. `contracts/game_rules.v1.json` is the single source for balance, timing,
   scoring, progression, task rounds, attack levels, and rewards.
2. The TypeScript and Python engines implement the same fixed-tick rules.
3. The server issues every seed and signs each match or task-game session.
4. The client records inputs, not results.
5. The server decodes the replay, rebuilds the run, and derives the result.
6. Only a server-verified result can update an online profile, rank, or reward.

The client never decides an authoritative score, rank, completion, price, or
reward. An online task awards coins only when the server replay reaches the
contract's `completion_rank`, currently Rank B or better.

## Architecture

```mermaid
flowchart TD
  Contract["Gameplay contract"] --> RulesTS["TypeScript rules parser"]
  Contract --> RulesPy["Python rules loader"]

  subgraph Frontend["Frontend: React + TypeScript"]
    App["App shell and screen orchestration"]
    UI["React screens and DOM HUD"]
    Engine["Pure deterministic engine"]
    Presenter["Combat presenter and canvas stage"]
    Client["Typed API client"]
    Cache["Local progression cache"]

    App --> UI
    UI --> Presenter
    Presenter --> Engine
    App --> Client
    App --> Cache
    RulesTS --> Engine
    RulesTS --> App
  end

  subgraph Backend["Backend: FastAPI + SQLAlchemy"]
    API["Versioned HTTP API"]
    Verify["Anti-cheat and replay verification"]
    Domain["Progression and task services"]
    Repo["Repository protocols"]
    DB[("PostgreSQL")]

    API --> Verify
    API --> Domain
    Verify --> Domain
    API --> Repo
    Domain --> Repo
    Repo --> DB
    RulesPy --> Verify
    RulesPy --> Domain
  end

  Redis[("Redis")] --> API
  Client --> API
  API --> Redis
  API --> Client
  Client --> Cache
```

### Frontend

`frontend/` is Vite 6, React 19, and strict TypeScript 5.

| Area | Responsibility |
| --- | --- |
| `src/App.tsx` | Long-lived application state and coordination between screens, engines, API calls, and persistence |
| `src/engine/rules.ts` | Parses and validates the gameplay contract into typed rules |
| `src/engine/stateMachine.ts` | Pure screen-flow state machine and domain-gate logic |
| `src/engine/realtimeEngine.ts` | Deterministic fixed-tick combat simulation |
| `src/engine/rtReplay.ts` | Real-time replay encoding and decoding |
| `src/engine/progression.ts` | Pure progression, reward, purchase, level, and task-round operations |
| `src/engine/trialTaskGame.ts` | Deterministic task-game replay and tick protocol |
| `src/game/rtCombat.ts` | Presentation adapter between the real-time engine, input, effects, and replay recording |
| `src/game/rtStage.ts` | Canvas combat renderer and arena presentation |
| `src/game/trials/` | Four hero task-game modules |
| `src/game/vfx/` | Original vector rigs, palettes, glows, and combat effects |
| `src/ui/` | React screens, controls, result views, store, map, and CSS Modules |
| `src/api/client.ts` | Typed HTTP client, profile recovery, and offline-profile fallback |
| `src/api/progressStore.ts` | Non-authoritative local progression, revision, and campaign cache |

The `src/engine/` boundary is pure. It has no React, DOM, clock, or
`Math.random()` dependency. Randomness comes from Mulberry32, and simulation
advances only through fixed ticks. React and canvas code may read that state and
send inputs, but they do not alter engine rules.

The application flow is explicit:

```mermaid
stateDiagram-v2
  [*] --> TITLE
  TITLE --> BATTLEWORLD
  BATTLEWORLD --> HERO_SELECT
  HERO_SELECT --> HERO_CARD
  HERO_CARD --> BATTLE_INTRO
  BATTLE_INTRO --> FIGHT
  FIGHT --> RESULT
  RESULT --> REPLAY
  REPLAY --> RESULT
  RESULT --> BATTLEWORLD
  HERO_CARD --> TASK_GAME
  TASK_GAME --> HERO_CARD
  BATTLEWORLD --> STORE
  HERO_CARD --> STORE
  STORE --> BATTLEWORLD
  STORE --> HERO_CARD
  BATTLEWORLD --> LEADERBOARD
  TITLE --> LEADERBOARD
```

The normal play path is:

`TITLE → BATTLEWORLD → HERO_SELECT → HERO_CARD → BATTLE_INTRO → FIGHT → RESULT`

Task games, the store, leaderboards, and replay playback are supporting
branches. Illegal transitions are refused by the state machine rather than
being inferred by components.

### Backend

`backend/` is Python 3.12, FastAPI, Pydantic v2, and async SQLAlchemy 2.0.
Alembic owns the schema; application startup never calls `create_all()`.

| Area | Responsibility |
| --- | --- |
| `app/main.py` | FastAPI application factory, lifespan resources, middleware, and error handling |
| `app/api/v1/` | Versioned HTTP routes; performs transport and authorization work, not gameplay arithmetic |
| `app/services/rt_engine.py` | Authoritative Python mirror of the real-time combat engine |
| `app/services/rt_anti_cheat.py` | Ordered validation and replay verification for fights |
| `app/services/rt_replay_codec.py` | Strict real-time replay wire format |
| `app/services/rt_replay_runner.py` | Rebuilds a submitted fight tick by tick |
| `app/services/trial_task_game.py` | Authoritative task-game replay decoder and simulator |
| `app/services/progression.py` | Rewards, purchases, attack levels, task rounds, and profile transitions |
| `app/repositories/` | Protocol-based persistence boundary and SQLAlchemy implementations |
| `app/models/` | Player, match, replay, progression, and telemetry records |
| `app/security/` | Signed sessions, token hashing, and rate limiting |
| `app/cache/` | Redis-optional cache and real-time leaderboard stores |
| `app/observability/` | Health probes, request IDs, structured logging, and metrics |
| `migrations/` | Alembic revisions through `0003_player_profile` |
| `tests/` | Service, engine, API, persistence, and anti-cheat tests |

The API layer depends on repository protocols, not concrete SQLAlchemy classes.
Domain services remain independent of HTTP and persistence, which keeps the
rules testable and makes the verification path explicit.

### Persistence

PostgreSQL is the system of record. The main tables are:

| Table | Purpose |
| --- | --- |
| `players` | Callsign and SHA-256 bearer-token hash; the plaintext token is returned only at registration |
| `matches` | Match setup, server seed, claimed and recomputed results, status, and verification reasons |
| `match_replays` | Decoded replay JSON plus gzip-compressed original replay bytes |
| `player_progression` | One progression profile per player with an optimistic-concurrency revision |
| `telemetry_events` | Append-only, non-PII client events |

Profile writes are revision-guarded. A device must submit the revision it read;
if another device has already written, the server returns HTTP 409 instead of
silently overwriting coins, levels, tasks, or campaign state.

Redis is optional for core persistence. It accelerates rate limits, leaderboard
sorted sets, and Pub/Sub updates. When Redis is unavailable, ordinary reads and
writes degrade to their database path, while live leaderboard streaming may be
unavailable.

## Verified game flows

### Real-time fight

```mermaid
sequenceDiagram
  participant C as Browser
  participant A as Match API
  participant V as Verifier
  participant E as Python engine
  participant P as Progression
  participant D as PostgreSQL

  C->>A: Start with villain, difficulty, hero loadout
  A->>D: Validate profile and store in-progress match
  A-->>C: Match id, server seed, rules version, signed token
  C->>C: Simulate fixed ticks and record inputs
  C->>A: Finish with token, replay, and claims
  A->>V: Verify submission
  V->>E: Rebuild and score the replay
  E-->>V: Authoritative state, score, rank, turns
  V-->>A: Verified, flagged, or rejected
  A->>D: Persist result and replay
  A->>P: Apply verified progression
  A->>D: Save next revision atomically
  A-->>C: Verdict, reward, and authoritative profile
```

Verification deliberately runs inexpensive checks before simulation:

1. domain and contract gates;
2. signed-token validity;
3. token binding to player, match, seed, and rules version;
4. replay-size and strict-decoding limits;
5. equality between submitted setup and server context;
6. deterministic replay execution;
7. required win state;
8. recomputed score, rank, turns, and timing checks;
9. comparison with client claims and score ceilings.

A client claim is retained only to explain an anomaly. It is never treated as
the result.

### Hero task game

```mermaid
sequenceDiagram
  participant C as Browser
  participant T as Task-game API
  participant S as Task simulator
  participant P as Progression
  participant D as PostgreSQL

  C->>T: Start hero and task
  T->>D: Validate current task round
  T-->>C: Game id, server seed, signed token
  C->>C: Advance fixed ticks and record press ticks
  C->>T: Finish with token and replay
  T->>S: Decode and rebuild the run
  S-->>T: Score, rank, and game statistics
  T->>P: Derive completion and reward
  P-->>T: Next profile and reward
  T->>D: Save revision-guarded profile
  T-->>C: Completion, score, rank, reward, and profile
```

The replay binds contract version, game, task, hero, server seed, total ticks,
and sorted press ticks. Malformed, duplicate, descending, and out-of-range
presses are rejected. The backend derives completion from the contract rank;
finishing the timer alone does not award a task.

The four game mappings are:

| Hero | Game |
| --- | --- |
| Iron Man | Arc Calibration |
| Captain America | Vibranium Ricochet |
| Thor | Bifrost Forge Surge |
| Doctor Strange | Sanctum Sigil Trace |

### Online and offline behavior

An online profile sends its replay to the server and adopts only the returned
profile and revision. The UI says rewards were verified by the server only
after that response succeeds.

If the API cannot be reached, the game can create an offline profile and apply
local progression so play remains available. Those results are explicitly
labelled unverified and are never merged implicitly into a newer server profile.

## API overview

All gameplay endpoints are under `/api/v1`.

| Endpoint | Purpose |
| --- | --- |
| `GET /meta/rules` | Full gameplay contract |
| `POST /players/register` | Create a player and return its bearer token once |
| `GET /players/me` | Read the authenticated player |
| `GET /progression` | Read the authoritative progression profile and revision |
| `POST /progression/level-up` | Level up a hero |
| `POST /progression/buy-tool` | Buy a consumable tool |
| `POST /progression/buy-upgrade` | Buy a permanent hero upgrade |
| `POST /progression/buy-attack-level` | Raise one attack's level |
| `POST /task-games/start` | Open a signed, server-seeded task game |
| `POST /task-games/finish` | Verify a task replay and credit completion |
| `POST /rt/matches/start` | Open a signed, server-seeded real-time fight |
| `POST /rt/matches/{id}/finish` | Verify and persist a fight |
| `GET /replays/{match_id}` | Download a stored replay |
| `GET /leaderboard` | Read verified rankings |
| `GET /leaderboard/stream` | Subscribe to leaderboard updates |

Operational endpoints live at the root:

- `GET /healthz` — process health with no I/O;
- `GET /readyz` — dependency readiness;
- `GET /metrics` — Prometheus exposition, denied at the Nginx edge.

Interactive API documentation is available at `/docs` outside production.
Production disables `/docs`, `/redoc`, and `/openapi.json`.

## Security boundaries

- Bearer profile tokens are stored only as SHA-256 hashes.
- Match and task-game session tokens are HMAC-signed, expiring, and scoped to
  one player, seed, rules version, and game or match.
- Client-submitted scores, ranks, prices, rewards, and completion flags are not
  authoritative.
- Replay decoders reject unknown actions and malformed input instead of
  guessing.
- Progression writes use optimistic concurrency to prevent stale devices from
  overwriting newer state.
- Write endpoints use sliding-window rate limits.
- CORS is restricted to configured origins and `GET`/`POST` methods.
- Production rejects placeholder or short signing secrets.
- `.env`, keys, databases, logs, and local browser evidence are not committed.
- No signing secret is ever exposed through a `VITE_*` variable.

## Repository map

```text
.
├── contracts/
│   ├── game_rules.v1.json       single gameplay and progression contract
│   ├── game_rules.schema.json   JSON Schema for the contract
│   ├── parity_vectors.json      turn-based engine parity vectors
│   └── rt_parity_vectors.json   real-time engine parity vectors
├── frontend/
│   ├── src/api/                 typed HTTP and local persistence adapters
│   ├── src/engine/              pure rules, state, progression, engines, replays
│   ├── src/game/                presentation, canvas stages, trials, effects
│   ├── src/ui/                  React screens and CSS Modules
│   ├── src/styles/              shared design tokens
│   ├── nginx.conf               security headers, API proxy, unbuffered SSE
│   └── Dockerfile               Node build to non-root Nginx runtime
├── backend/
│   ├── app/                     application, API, domain, persistence, security
│   ├── migrations/              Alembic schema revisions
│   ├── tests/                   pytest suite; SQLite requires no containers
│   └── Dockerfile               uv build to non-root Python runtime
├── scripts/                     contract validation and parity generators
├── monitoring/                  Prometheus configuration
├── .githooks/                   Conventional Commit and protected-branch hooks
├── .github/                     CI, release, Dependabot, and PR template
├── docker-compose.yml           web, API, migration, Postgres, Redis, monitoring
├── Makefile                     install, lint, typecheck, test, build, run
└── puku.md                      mandatory repository instructions
```

## Requirements

- Node.js 22
- Python 3.12 managed with [uv](https://docs.astral.sh/uv/)
- Docker with Compose v2 for the complete container stack

If Node is installed through nvm and is not on `PATH`:

```bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh"
```

## Quick start

```bash
cp .env.example .env      # replace every change-me-* value
make hooks                # install repository hooks
make install              # npm ci + uv sync
make lint typecheck test build
make up                   # full stack on http://localhost:8080
```

`make up` starts PostgreSQL and Redis, runs the one-shot Alembic migration
service, and then starts the API and web containers.

Verify the stack:

```bash
curl http://localhost:8080/
curl http://localhost:8080/api/v1/meta/rules
curl http://localhost:8080/healthz
curl -i http://localhost:8080/metrics   # denied at the public edge
```

Optional monitoring:

```bash
docker compose --profile monitoring up -d
```

## Local development without containers

Start the backend:

```bash
cd backend
uv run alembic upgrade head
uv run uvicorn app.main:app --reload --port 8000
```

Start the frontend in another terminal:

```bash
cd frontend
npm run dev   # http://localhost:5173
```

The Vite development server proxies `/api` to `http://localhost:8000`.

For a local SQLite-backed backend, provide a valid SQLAlchemy async URL and run
Alembic before starting the application. SQLite is supported by the test suite;
PostgreSQL remains the production system of record.

## Environment

Important variables are documented in `.env.example`:

| Variable | Purpose |
| --- | --- |
| `APP_ENV` | `development`, `staging`, `production`, or `test` |
| `DATABASE_URL` | Async SQLAlchemy database connection |
| `REDIS_URL` | Redis connection for cache, limits, and live rankings |
| `MATCH_SIGNING_SECRET` | Server-only session-token signing secret |
| `CORS_ORIGINS` | Comma-separated allowed browser origins |
| `DEMO_UNLOCK_ALL_DOMAINS` | Development-only domain unlock; rejected in production |
| `MATCH_SESSION_TTL_SECONDS` | Lifetime of signed gameplay sessions |
| `MATCH_*_RATE_*` | Start and finish endpoint rate limits |

Generate secrets with `openssl rand -hex 32`. Never commit a populated `.env`.

## Checks

| Command | What it proves |
| --- | --- |
| `make lint` | ESLint with zero warnings; Ruff lint and format check |
| `make typecheck` | Strict TypeScript build and strict mypy |
| `make test` | Vitest and pytest with 80% coverage floors |
| `make contract-check` | Contract validates against its schema and invariants |
| `make parity` | Turn-based and real-time parity vectors regenerate byte-identically |
| `make build` | Vite production bundle and backend byte-compilation |
| `make docker-build` | Frontend and backend images build |

Focused commands:

```bash
cd frontend && npm run typecheck
cd frontend && npm run lint
cd frontend && npm run test:ci
cd frontend && npm run build
cd backend && uv run ruff check app tests ../scripts
cd backend && uv run mypy app tests
cd backend && uv run pytest
```

The TypeScript and Python engines are checked against shared parity vectors.
A balance or timing change must update the contract, both engines, tests, and
regenerated parity data together.

## Deployment

The Compose stack separates public and data networks:

- Nginx serves the frontend and proxies `/api` to FastAPI.
- PostgreSQL and Redis live on the internal data network.
- Alembic runs once before the API starts.
- Containers run as non-root users with `no-new-privileges`.
- Stateful data uses named Docker volumes, never host bind mounts.
- `/metrics` is internal-only and blocked at Nginx.
- SSE responses are configured with proxy buffering disabled.

The repository is designed for an NTFS mount with `core.filemode=false`; named
volumes avoid database bind-mount problems there.

## Git workflow

`feat/<slice>-<name>` → pull request into `dev` (squash) → release pull
request `dev` → `main` (merge commit).

Never commit or push directly to `main` or `dev`. The pre-push hook blocks
protected branches and force pushes. The commit-message hook enforces
Conventional Commits. Do not bypass hooks.

## Contributing

1. Read `puku.md` before changing the repository.
2. Keep gameplay numbers in `contracts/game_rules.v1.json` only.
3. Preserve deterministic fixed-tick behavior in both engines.
4. Add behavior-focused tests for rules, failure cases, and security boundaries.
5. Run contract, parity, lint, typecheck, test, and build checks.
6. Verify UI changes in a browser and review the complete diff before a pull
   request.

## Licence

Unlicensed. Non-commercial fan project — see the notice at the top.
