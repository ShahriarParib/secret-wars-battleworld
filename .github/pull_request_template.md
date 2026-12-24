## What

<!-- One or two sentences. Link the slice/issue. -->

Closes #

## Why

<!-- The player-facing or engineering reason. -->

## How

<!-- Key decisions, trade-offs, anything a reviewer should look at first. -->

## Checks

- [ ] Branch is `feat/<slice>-<name>` and targets `dev` (never `main` directly)
- [ ] Commits follow Conventional Commits
- [ ] `contracts/game_rules.v1.json` is the only source of balance/timing/scoring values (if it exists yet)
- [ ] `frontend/src/engine/` has no React, DOM, `Math.random()`, or `Date.now()`
- [ ] No `|| true`, `@ts-ignore`, `# type: ignore`, or `any` added to silence CI
- [ ] No `.env`, secrets, or `VITE_*` secrets committed
- [ ] Frontend lint + typecheck + test + build pass
- [ ] Backend ruff + mypy + pytest pass
- [ ] Docker images build and run as non-root
- [ ] UI milestone only: verified visually with `browser_take_screenshot` (attach or link)
- [ ] `review` skill run before opening this PR

## Screenshots

<!-- Required for UI changes. -->

## Risk & rollback

<!-- What breaks if this is wrong, and how to undo it. -->
