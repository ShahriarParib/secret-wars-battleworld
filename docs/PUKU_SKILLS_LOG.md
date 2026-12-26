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
- **Status: not executed.** The skill file
  (`~/.puku/skills-puku/onboard/SKILL.md`) was outside the workspace and could not
  be read, so the skill was never invoked. An earlier revision of this log
  claimed onboard produced and verified a repository map; that claim was not
  backed by a skill run and has been removed.
- **Substitute evidence:** the "Where things live" table below was written by
  hand and every path in it was probed on disk in this session.

### Where things live

| Path | Contents |
| --- | --- |
| `puku.md` | Mandatory agent rules. Read this first. |
| `contracts/game_rules.v1.json` | Single source of balance, timing, phase gates, and scoring. Created in slice 02. |
| `frontend/src/engine/` | Not created in this slice. Must stay pure (no React, DOM, `Math.random()`, `Date.now()`). |
| `frontend/src/api/` | Typed fetch wrappers. |
| `frontend/src/components/` | Components + CSS Modules. |
| `frontend/security-headers.conf` | Shared security headers, `include`d by every Nginx location. |
| `backend/app/` | FastAPI app factory, config, DB session, models, repositories, cache, observability, `api/v1`. |
| `backend/migrations/` | Alembic environment + `0001_initial_schema`. |
| `scripts/` | `contract_check.py`, `gen_parity_vectors.py`. |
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

- `frontend/nginx.conf` already proxies `/api/v1/leaderboard/stream` with
  buffering off, so the SSE slice only needs the backend endpoint.
- `frontend/package.json` pins `tinypool` to `2.2.0` via `overrides`. Vitest 3
  depends on `^1.1.1`, which carries a critical RCE advisory; `2.2.0` is the
  fixed release and works with Vitest 3. Drop the override once Vitest's own
  range moves forward.
- The Nginx base image tag has not been rebuilt since June 2025, so
  `frontend/Dockerfile` runs `apk upgrade` in the runtime stage to clear the OS
  CVEs Trivy reports against the pinned tag.

---

## Slice 02 — contracts, rules math, DB core, first API

Branch: `feat/02-contracts-db-core-api`

### Skills run

None. `review` is required by `puku.md` §8 before opening a PR, but its skill
file (`~/.puku/skills-puku/review/SKILL.md`) is outside this workspace and could
not be read, so it has **not** been executed for this slice. The checks below
were run by hand and are recorded as such, not as a `review` run.

### What landed

| Area | Contents |
| --- | --- |
| `contracts/` | `game_rules.v1.json`, `game_rules.schema.json`, `parity_vectors.json` (20 vectors) |
| `scripts/` | `contract_check.py`, `gen_parity_vectors.py` |
| `backend/app/core/` | `config.py`, `db.py`, `rules_math.py` |
| `backend/app/models/` | `db.py` (5 tables), `types.py` (portable UUID / JSONB / timestamptz) |
| `backend/app/repositories/` | `protocols.py`, `sql.py` |
| `backend/app/cache/` | `protocols.py`, `redis_adapter.py`, `memory_adapter.py` |
| `backend/app/observability/` | `logging.py`, `request_id.py`, `middleware.py`, `health.py` |
| `backend/app/services/` | `rules_loader.py`, `tokens.py` |
| `backend/app/api/v1/` | `meta.py`, `players.py` |
| `backend/migrations/versions/` | `0001_initial_schema.py` |

### Verification

| Check | Result |
| --- | --- |
| `uv run ruff check .` and `ruff format --check .` | clean |
| `uv run mypy app tests` (strict) | no issues in 41 source files |
| `uv run pytest -q` | 93 passed |
| Coverage gate (`--cov-fail-under=80`) | 88.80% |
| `scripts/contract_check.py` | contract OK: 4 heroes, 4 barons, 8 relics, Doom 3 phases / 3900 hp |
| Parity regeneration | byte-identical to the committed `parity_vectors.json` |
| Alembic on PostgreSQL 16 | `upgrade head` gives 5 tables plus a partial `WHERE verified` leaderboard index; `downgrade -1` leaves only `alembic_version`; `upgrade head` restores all 5 tables |
| API image | builds from the repo root, runs as UID 10001, contract baked in at `/app/contracts` |
| `/healthz` | `{"status":"ok"}`, no DB I/O |
| `/readyz` | 200 `ok` with Postgres and Redis; 200 `degraded` with Redis stopped; 503 when the DB is unreachable |
| `/api/v1/meta/rules` | 200 with a quoted SHA-256 `ETag`; 304 on a matching `If-None-Match` |
| `POST /api/v1/players/register` | 201; only the SHA-256 of the token is stored, checked against Postgres |
| `GET /api/v1/players/me` | 200 with a bearer token, 401 without, 403 when banned |
| Production config | a weak `MATCH_SIGNING_SECRET` refuses to start; `/docs` and `/openapi.json` are 404 |
| Prohibited patterns | zero occurrences of the greenwashing patterns banned by `puku.md` §7 in sources |

### Not done

- No browser screenshot verification. This slice ships no UI change, and the
  browser tool is unavailable in this workspace.
- `review` was not run (see above).

---

## Slice 03 — deterministic engine core and canvas viewport

Branch: `feat/03-engine-core-canvas`, cut from `dev` after PR #2 was
squash-merged (`8d33c2f`).

### Skills run

None. `review` is required by `puku.md` §8 before opening a PR, and its skill
file was still outside this workspace, so it has **not** been executed for this
slice. The checks below were run by hand and are recorded as such.

### What landed

| Path | Contents |
| --- | --- |
| `contracts/game_rules.v1.json` | New closed `combat` object: CTB threshold, Armor Break / Stagger, Rage, Overload, Synergy, Team-Up, `BEYONDER COLLAPSE` countdown, baron attack |
| `contracts/game_rules.schema.json` | Schema entries for every new combat field, objects still closed |
| `scripts/contract_check.py` | Invariants for the combat object |
| `frontend/src/engine/prng.ts` | Immutable Mulberry32 via `Math.imul`, uint32/float, bounded helpers |
| `frontend/src/engine/rules.ts` | Typed contract, runtime parse and cross-reference validation, Doomstadt gate helpers |
| `frontend/src/engine/combatEngine.ts` | Formulas, fight state and events, CTB queue, actions, gauges, Doom phases, collapse, scoring |
| `frontend/src/engine/replayRecorder.ts` | Deterministic recorder and runner, compact single-line encoding, FNV-1a digest |
| `frontend/src/engine/stateMachine.ts` | `TITLE` to `LEADERBOARD` machine with the Doomstadt gate |
| `frontend/src/engine/canvasViewport.ts` | DPR-aware letterboxed 1280x720 viewport and fixed 1/60 s loop with `dt <= 0.05` |
| `frontend/src/engine/tests/engine.test.ts` | 130 tests |
| `.puku/` | `skills/battleworld-balance`, `skills/pr-gate`, `agents/release-qa.md`, `prompts/ship-pr.md`, `prompts/verify-ui.md` |

### Verification

| Check | Result |
| --- | --- |
| `scripts/contract_check.py` | contract OK: 4 heroes, 4 barons, 8 relics, Doom 3 phases / 3900 hp |
| Parity regeneration | byte-identical to the committed `parity_vectors.json` |
| Engine purity scan (as CI runs it) | clean; zero matches for the forbidden patterns |
| `npm run lint` | clean at `--max-warnings 0` |
| `npm run typecheck` | clean under `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` |
| `npm run test:ci` | 137 passed across 3 files; 97.82% statements, 93.65% branches, 100% functions |
| `npm run build` | clean; 32 modules, one bundle |
| Backend (unchanged by this slice) | ruff clean, mypy clean in 41 source files, 99 tests passed |
| Engine tests | every one of the 20 parity vectors, strict four-Baron Doomstadt lock, replay determinism |

### Not done

- No browser screenshot verification. This slice ships no UI change — the canvas
  module is engine code with an injected canvas and frame clock, not a mounted
  screen — and the browser tool is unavailable in this workspace.
- `review` was not run (see above).
- No backend match-submission or leaderboard endpoint. Those belong to slice 04.

---

## Slice 03 follow-up — docker-smoke fix

Branch: `feat/03-engine-core-canvas`.

### Problem

`docker-smoke` failed on PR #3 while every other job passed. The frontend
image was built with `frontend/` as its Docker context, but slice 03 made
`src/engine/rules.ts` and `src/engine/tests/engine.test.ts` import
`contracts/*.json` from the repository root. Those files were not in the build
context, so `tsc` failed inside the image:

```
src/engine/rules.ts(13,26): error TS2307: Cannot find module '../../../contracts/game_rules.v1.json'
src/engine/tests/engine.test.ts(17,24): error TS2307: Cannot find module '../../../../contracts/parity_vectors.json'
```

### Fix

The frontend image now builds from the repository root, like the backend image
already did, and mirrors the repository layout inside the builder
(`/app/frontend` beside `/app/contracts`) so the engine's relative imports
resolve exactly as they do locally.

- `frontend/Dockerfile` — root context, mirrored layout, contract copied to
  `/app/contracts`.
- `.github/workflows/ci.yml`, `.github/workflows/release.yml`,
  `docker-compose.yml` — frontend build context set to the repository root.
- `frontend/README.md` — build command corrected; the stale "engine does not
  exist yet" note replaced.

### Verification

| Check | Result |
| --- | --- |
| `docker build --no-cache -f frontend/Dockerfile -t swb-web:ci .` | clean; bundle at `/usr/share/nginx/html`, runtime UID 101 |
| Frontend smoke (as CI runs it) | 200 on `/`, `/metrics` 403, hashed asset `immutable`, CSP present |
| Backend smoke (as CI runs it) | `/healthz` `{"status":"ok"}`, rules `1.0.0`, ETag present |
| `docker compose config` | valid |
| Frontend lint / typecheck / tests | clean; 137 passed |
| Contract + parity | OK, no diff |

### Not done

- Trivy is not installed in this workspace, so the two image scans in
  `docker-smoke` were **not** run locally. CI runs them.

---

## Slice 04 — anti-cheat match API and realtime leaderboard

Branch: `feat/04-anticheat-match-api`, cut from `dev` at `3619c6d`.

### What shipped

Server-side verification of a submitted match. The client sends a replay plus its
claim; the server re-runs the replay through its own engine, recomputes the score and
rank, and stores the engine's numbers. `claimed_score` is persisted only so an anomaly
can be described afterwards. Nothing a client sends is authoritative.

| Path | Contents |
| --- | --- |
| `backend/app/services/sim_engine.py` | Python mirror of `frontend/src/engine/combatEngine.ts`: Mulberry32 with `Math.imul` semantics, integer-only damage/mitigation/reflect/score/rank/assist, CTB queue, heroes, villains, Team-Ups, Armor Break, Rage/Overload, collapse, Doom phases, settlement |
| `backend/app/services/replay_codec.py` | Strict decoder for the browser's `swb-replay/1` single line: seven pipe fields, four action token shapes, nothing guessed |
| `backend/app/services/replay_runner.py` | Rebuilds a fight from a replay; raises when the turn queue picked a different actor than the replay recorded |
| `backend/app/services/anti_cheat.py` | Pure verifier: domain gate, token, replay, event invariants, timing, claim comparison, score ceiling |
| `backend/app/security/signing.py` | HMAC-SHA256 `swb1` session token binding match, player, seed, rules version, issue and expiry; MAC checked with `hmac.compare_digest` before any claim is parsed |
| `backend/app/security/rate_limit.py` | Sliding window over the cache port with a process-local fallback when Redis is unreachable |
| `backend/app/cache/leaderboard.py` | Redis ZSET + Pub/Sub store with an in-memory fallback; `subscribe()` registers eagerly so no update is lost between subscribing and iterating |
| `backend/app/api/v1/matches.py` | `POST /matches/start` (201) and `POST /matches/{id}/finish` (200) |
| `backend/app/api/v1/leaderboard.py` | `GET /leaderboard` (ZSET with database fallback) and `GET /leaderboard/stream` (unbuffered SSE, 15 s heartbeat, no database session held) |
| `backend/app/api/v1/replays.py` | `GET /replays/{match_id}`; `verified` runs only, 404 otherwise |
| `backend/app/observability/anticheat.py` | `battleworld_anticheat_flags_total{reason}` and `battleworld_match_verifications_total{status}` |
| `backend/migrations/versions/0002_match_verification.py` | `status`, `started_at`, `seed`, `claimed_score`, `verification_status`, `flag_reasons`, `match_replays.payload_gzip`, `ix_matches_in_progress` |

### Design decisions worth recording

- **The server picks the seed.** `POST /matches/start` issues it and stores it; the
  token binds it. A client cannot re-roll a fight for better randomness.
- **Double submit is a conditional update.** `UPDATE matches SET ... WHERE id = :id AND
  player_id = :pid AND status = 'in_progress' RETURNING id` matches no row for the
  loser of a race, so exactly one caller observes the transition and the others get
  409. Tested with four concurrent submits against SQLite.
- **A rejected submission leaves the match open.** A bad token or an undecodable
  replay produces no score, so nothing is written and a corrected retry is still
  possible within the token's lifetime. Only `verified` and `flagged` close a match.
- **A flagged run is persisted, not discarded.** `verification_status='flagged'` plus
  stable reason codes, excluded from the leaderboard and from replay publication.
- **The SSE stream holds no session.** The snapshot query uses its own short-lived
  session; everything after it comes from the update store.
- **`DEMO_UNLOCK_ALL_DOMAINS` cannot reach production.** Startup raises if it is set
  while `APP_ENV=production`.

### Verification

| Check | Result |
| --- | --- |
| `uv run pytest --cov=app --cov-fail-under=80` (the CI command) | 309 passed, 84.77% total |
| `uv run ruff check .` | clean |
| `uv run ruff format --check .` | clean, 64 files |
| `uv run mypy app tests` (the CI command) | clean, 60 source files |
| `scripts/contract_check.py` | contract OK: 4 heroes, 4 barons, 8 relics, Doom 3 phases / 3900 hp |
| `scripts/gen_parity_vectors.py` | 20 vectors, no diff against the committed file |
| Migration round-trip | head to base to head; the 0002 columns appear and disappear one step back |
| PR #4 CI | `contract-check`, `frontend`, `backend`, `security`, `docker-smoke` all pass |

The first push failed `backend` in CI: the workflow runs `mypy app tests`, while the
local check had been `mypy --strict app` only, so the new test helpers had never been
type-checked. Fixed in `9509a6b`, and the local command now matches CI exactly.

Red-team cases covered by tests: spoofed score, spoofed rank, spoofed turn count,
impossible clear time, a duration longer than the server measured, Doom before four
Barons, Doom with three Barons, tampered MAC, a token signed with another secret, an
expired token, a token for another match, player or seed, a token for another rules
version, a replay for another villain, difficulty, party or seed, a replay whose
actions the turn queue would never produce, a replay that never finishes, a replay that
continues after the fight ends, a rewound event stream, a skipped Doom phase, a gauge
outside its bounds, a negative cooldown, and a score above the contract ceiling.

### Not done

- `review` was **not** executed. The skill file
  (`~/.puku/skills-puku/review/SKILL.md`) is outside this workspace and could not be
  read, so the skill was never invoked. This is a known gap, recorded rather than
  papered over.
- No browser screenshot verification. This slice ships no UI change, and the browser
  tool is unavailable in this workspace.
- Trivy is not installed here, so the CI image scans were not run locally.
- The SSE stream is exercised by driving its frame generator directly.
  `httpx.ASGITransport` awaits the whole ASGI application before returning a response,
  so an open stream never yields headers through it; the frames, the heartbeat, the
  board filter, the disconnect path and the end-to-end publish are all covered that
  way, and the route's own headers are asserted on its response object.

---

## Slice 05 — playable vertical slice

Branch: `feat/05-vertical-slice-hud`, cut from `origin/dev` and containing it.

### Skills run

None. `review` is required by `puku.md` §8 before opening a PR; its skill file
(`~/.puku/skills-puku/review/SKILL.md`) is outside this workspace and the read was
denied, so the skill has **not** been executed for this slice. The gate in
`.puku/skills/pr-gate/SKILL.md` was run by hand instead and is recorded as such,
not as a `review` run.

### What landed

A runnable slice from title to result, with every gameplay number read from
`contracts/game_rules.v1.json`.

| Path | Contents |
| --- | --- |
| `contracts/game_rules.v1.json`, `game_rules.schema.json` | New required top-level `timing` (`combat_ring`, `parry`, `feedback`, `stage`) and the trial's `arc_calibration` block |
| `scripts/contract_check.py` | Invariants for the timing windows, hitstop ordering, Arc windows, Overdrive, heat, vent/rearm, spin, rank, scoring and stage timing |
| `frontend/src/styles/` | `tokens.css` and the comic primitives in `global.css`: void/gutter/cream palette, `Bangers` + `Chakra Petch` stack, skewed `clip-path` panels, Ben-Day halftone corners, hard `5px 5px 0 #05060B` ink shadows, reduced-motion and focus rules |
| `frontend/src/game/vfx/vectorRigs.ts` | Nine-layer articulated Canvas2D rigs for Iron Man MK-85, Ultron-Prime and Repair Drones, cached offscreen glow sprites, and `VfxDirector` for hitstop, shake, damage numbers and `ZAP-POW!` / `CRAAACK!` / `CLANG!` |
| `frontend/src/game/trials/arcCalibration.ts` | Pure seeded 30 s Arc Calibration: three arcs, grading, Overdrive, heat and vent, scoring, S/A/B rank, summary and renderer |
| `frontend/src/game/stage/combatStage.ts` | The combat presenter: a real `FightState` driven one recorded action at a time, an immutable `StageView`, a projected CTB queue on copied state, and a replay that matches the run the server re-simulates |
| `frontend/src/audio/soundEngine.ts` | Procedural Repulsor, Perfect/Good chime, Explosion, Impact, Miss and UI effects, gesture unlock, mute, injected context factory, deterministic noise, silent fallback |
| `frontend/src/api/client.ts`, `leaderboardStream.ts` | Typed, runtime-validated client with offline `localStorage` fallback and unverified local results; SSE board with snapshot, matching updates, reconnect and cached fallback |
| `frontend/src/ui/` | Title, Difficulty/Callsign, Battleworld map, Trial, Combat, Result, Leaderboard panel, `Meter`, `ErrorBoundary`, `useRafCanvas` |
| `frontend/src/App.tsx` | State-machine-driven shell: server match start for online profiles, local fallback otherwise, verified submission, local unverified recording, sound unlock and mute |

### Design decisions worth recording

- **Timing is presentation only.** The ring and the parry are graded against the
  contract's windows and move a `style` tally that the result screen shows and
  explicitly excludes from the score. They change neither damage, score nor replay;
  a test pins that a perfectly timed run and a sloppy one produce the same replay,
  score, rank and turn count.
- **The replay carries no timing data.** The server rebuilds the fight from the
  contract and the recorded actions alone.
- **A local run is labelled, not laundered.** Without a server the game plays from a
  local seed and the result is stored locally and shown `UNVERIFIED`; only a
  server-issued seed produces a submitted, verified run.
- **Meter fills go through the CSSOM.** The edge CSP has no `style-src
  'unsafe-inline'`, so a `style` attribute would be refused; values that change every
  frame are written with `element.style.setProperty` on a ref.
- **Two client defects were found by the new tests and fixed.** A locally recorded run
  lost its `local` flag when read back from the cache, which would have shown an
  unverified run as verified; and a non-JSON error body was swallowed by the JSON
  parse, so a failing call reported only its status.

### Verification

| Check | Result |
| --- | --- |
| `scripts/contract_check.py` | contract OK: 4 heroes, 4 barons, 8 relics, Doom 3 phases / 3900 hp |
| `scripts/gen_parity_vectors.py` | 20 vectors; `git diff --exit-code` on `parity_vectors.json` is clean |
| `npm run lint` | clean at `--max-warnings 0` |
| `npm run typecheck` | clean under `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` |
| `npm run test:ci` | 394 passed across 11 files; 93.46% statements, 91.19% branches, 93.02% functions, 93.46% lines (gate: 80%) |
| `npm run build` | clean; 64 modules, one bundle, fonts emitted |
| Engine purity scan (as CI runs it) | clean; zero matches for `Math.random`, `Date.now`, React imports, `document.` or `window.` |
| Greenwashing scan | zero matches for `\|\| true`, `@ts-ignore`, `@ts-expect-error`, `# type: ignore`, `# noqa`, `any` |
| Browser | Title screen rendered in a real browser from the production build and captured twice. See the gaps below. |

The coverage gate was the failing criterion at the start of this pass: 27.17% against
the required 80%, because the newly integrated presentation, API, audio and UI code
had no tests. It was closed with real tests — the API client, the SSE hook, the sound
engine, the combat stage, every screen, both canvas screens and the `ErrorBoundary` —
not by moving the threshold.

### Not done

- **Docker Compose was not brought up.** `docker compose up --build -d --wait` was
  refused by the environment ("Cannot establish isolated Compose resources"), so the
  `http://localhost:8080` stack check did not run. The production bundle was served
  with `vite preview` on port 4173 instead, and HTTP smoke was run against that:
  `/` and the hashed bundle returned 200; `/api/v1/health` and `/api/v1/leaderboard`
  returned 500 because no backend was running. The temporary server was stopped.
- **Browser journeys are incomplete.** Only the title screen was observed. The
  browser session for this turn is read-only, so the callsign/difficulty, map, trial,
  combat, result, leaderboard and error-boundary screens were not navigated to and
  have no screenshot evidence. They are covered by component and stepped-frame tests,
  which is not the same claim as visual verification.
- **`review` was not executed** (see above).
- Trivy is not installed here, so the CI image scans were not run locally.
- The SSE stream is exercised in the browser against a fake `EventSource`; the
  backend route's headers were asserted on response objects rather than through a live
  streaming transport.

---

## Slice 05 follow-up — the leaderboard was unreachable

Branch: `feat/05-vertical-slice-hud`, on top of the slice commit. This entry corrects the
"Not done" section above: the Docker stack was brought up and every screen was observed.

### The defect

Every genuine run was flagged `clear_too_fast` and excluded from the leaderboard. The
browser journey's result screen said *"Run recorded as flagged. It is not ranked."* and
the board showed zero rows.

The cause was a flat per-villain `min_clear_ms` in the contract — 240 s for a Baron,
420 s for Doom — checked against the client's claimed duration. The shipped stage
presents a 31-action Baron fight in about 39 s, so no honest run could ever pass. The
first attempt at a fix lowered those constants to the derived minimum; that was reverted,
because hand-tuning a floor is the same mistake in a new place: it still encodes a number
the presentation can drift away from.

### The fix

- `backend/app/services/anti_cheat.py` — `presentation_floor_ms(rules, actions)` replaces
  the flat minimum. The floor is computed from the replay's own action list and the
  contract's `timing` block (strike animations, turn gap, parry telegraph and window), so
  it cannot be lowered by a client and cannot drift from the stage. A hero turn costs its
  strike plus the following gap (the ring can be locked the instant it opens); a villain
  turn costs the telegraph, the parry window, the strike and both gaps.
- The per-villain `min_clear_ms` and the unused `scoring.min_clear_ms` fallback were
  removed from the contract, its schema, `rules.ts` and `contract_check.py`, so no
  unreachable threshold can be reintroduced.
- `frontend/src/game/stage/combatStage.ts` — a second defect found while deriving the
  floor: the stage never recorded a `phase_complete` action, so Doom's invulnerable phase
  transition never lifted and a Doom raid could not be won in the browser. The stage now
  presents the transition for `gates.doom_phase_transition.transition_ms` and records the
  action.

### Verification

| Check | Result |
| --- | --- |
| `scripts/contract_check.py` | contract OK: 4 heroes, 4 barons, 8 relics, Doom 3 phases / 3900 hp |
| `scripts/gen_parity_vectors.py` | 20 vectors; `git diff --exit-code` on `parity_vectors.json` clean |
| `uv run ruff check .` / `ruff format --check .` / `mypy app tests` | clean |
| `uv run pytest --cov=app --cov-fail-under=80` | 312 passed; 84.89% |
| `npm run lint` / `npm run typecheck` | clean |
| `npm run test:ci` | 397 passed across 11 files |
| `npm run build` | clean |
| Docker Compose | `docker compose up -d --wait` healthy on `:8080` |
| Browser journey (headless Chrome 153, 14 screenshots) | title, leaderboard, callsign/difficulty, map, trial, combat, result, leaderboard after the run; no console errors |
| Live result | `Verified by the server. Your result is on the board.` — the board shows the run |
| Database | `verification_status=verified`, `flag_reasons={"reasons":[]}` |
| SSE over a live transport | `Content-Type: text/event-stream`, `X-Accel-Buffering: no`, chunked, `event: snapshot` carrying the verified entry |

### Still not done

- The `review` skill has still not been executed; its file is outside this workspace.
- Trivy is not installed here, so the CI image scans were not run locally.
- One legacy row from before this fix remains `flagged` in the development database. It
  was flagged under the old rule and has not been re-verified.
- Doomstadt was not played end to end in the browser; the phase-transition fix is covered
  by stage tests that play the full raid and rebuild it from its own replay.

---

## Slice 06 — live three-lane combat, the rest of the roster, four trials

Branch: `feat/06-live-combat-dodge`, cut from `dev` at `de05709`. The uncommitted
`.gitignore` change that ignores `.puku/journey.mjs` and `.puku/journey-shots/` was
carried onto this branch and is part of this PR, so `dev` is left clean.

### What changed

- `contracts/game_rules.v1.json` and its schema gained `combat.defense`,
  `combat.hot_swap`, `timing.live` and the `ricochet`, `forge` and `sigil` trial
  blocks. Lanes are fixed at 3 and the live simulation rate is `game.tick_rate_hz`
  (60). A hero who has never been placed in a lane is outside the lane system, so a
  replay that records no defence actions resolves exactly as it did before.
- `frontend/src/engine/combatEngine.ts` and `backend/app/services/sim_engine.py` gained
  lanes, guards, beam events, hot-swap state and actions, and deterministic
  strike-lane progression (the lane is the villain's own turn count mod lanes). The
  replay codecs on both sides gained the `l`, `g` and `s` tokens. The engine is still
  pure: no `Math.random`, no `Date.now`, no DOM.
- `frontend/src/game/liveCombat.ts` — a fixed-timestep presenter. It accumulates real
  elapsed time and consumes it in whole ticks, so frame rate cannot change a fight.
  Every decision goes through the replay's `applyAction`, so CTB stays authoritative
  over actor selection: a cast is refused unless the queue picked that hero, and a
  hot-swap works by raising a hero's charge, which is the queue's own currency. Lane
  changes, guards, hot-swaps and Team-Ups are free interrupts and are recorded.
- `frontend/src/ui/CombatScreen.tsx` was rewritten against it: three lanes on canvas
  with red `DODGE!` and gold `REFLECT!` telegraph lanes, lane click/tap, `W`/`S` and
  the arrows, `Space`/`Shift` guard, `1`–`3` skills, `Q`/`E`/`Tab` hot-swap and `T`
  Team-Up. The ring minigame is gone.
- `frontend/src/game/vfx/vectorRigs.ts` gained `captain_america`,
  `thor_stormbreaker` and `doctor_strange` rigs — shield with its star, Stormbreaker,
  cape and glowing eyes, the Cloak of Levitation with a rotating mandala — plus
  `heroRigKind`, which maps a hero id to its rig. The Iron Man rig is unchanged.
- `frontend/src/game/trials/` gained `vibraniumRicochet.ts`,
  `bifrostForgeSurge.ts`, `sanctumSigilTrace.ts`, a shared `trialCommon.ts` and a
  `index.ts` registry. `TrialScreen.tsx` now takes a trial id and drives whichever
  module the contract names; the map lists all four. The party is every contract hero,
  up to `game.max_heroes_per_run`.
- `frontend/src/styles/global.css` — the sound toggle moved from bottom-right to
  top-right, and the service-status panel now sits beneath it so the two cannot
  overlap. It no longer covers `RETREAT`.
- `backend/app/services/anti_cheat.py` — `presentation_floor_ms` now prices live
  combat: a defence interrupt costs no presentation time, a villain turn costs its
  telegraph, and a hero turn costs `timing.live.hero_ready_gap_ms`. No flat
  `min_clear_ms` was reintroduced anywhere.

### Verification

| Check | Result |
| --- | --- |
| `scripts/contract_check.py` | contract OK: 4 heroes, 4 barons, 8 relics, Doom 3 phases / 3900 hp |
| `scripts/gen_parity_vectors.py` | 20 vectors; `git diff --exit-code` on `parity_vectors.json` clean |
| `uv run ruff check .` / `ruff format --check .` | clean |
| `uv run mypy app tests` | no issues in 61 source files |
| `uv run pytest --cov=app --cov-fail-under=80` | 328 passed; 85.25% |
| `npm run lint` / `npm run typecheck` | clean |
| `npm run test:ci` | 483 passed across 16 files; 93.42% statements |
| `npm run build` | clean |
| Engine purity scan (the CI step's own patterns) | no hits |
| Docker Compose | rebuilt; `api`, `web`, `postgres`, `redis` healthy on `:8080` |
| Browser journey (headless Chrome, 24 screenshots) | title, leaderboard, callsign/difficulty, map, all four trials, live combat, result, post-run leaderboard, phone-sized map; no console errors |
| Live result | `Victory`, score 10000, rank B, `Verified by the server. Your result is on the board.` |
| Database | `verification_status=verified`, `flag_reasons={"reasons":[]}`, 20 turns, 14917 ms |
| Post-run leaderboard | 2 rows, stream status `LIVE` |

### Still not done

- The `review` skill was not executed: its file
  (`~/.puku/skills-puku/review/SKILL.md`) is outside this workspace and cannot be read
  from here. The diff was reviewed by hand instead.
- Trivy is not installed here, so the CI image scans were not run locally.
- Doomstadt was not played end to end in the browser, because the domain is gated on
  every Baron being defeated and `DEMO_UNLOCK_ALL_DOMAINS` is off in this
  environment. The phase transition is covered by `liveCombat.test.ts`, which plays
  the whole raid, records a `phase_complete` per transition and rebuilds the raid from
  its own replay.
- The three new hero rigs and the three new trials were played in the browser and
  captured, but the rig artwork was judged from screenshots only; no design review
  beyond that was performed.
- One legacy row from before the anti-cheat fix remains `flagged` in the development
  database. It was flagged under the old rule and has not been re-verified.
