---
name: pr-gate
description: Pre-PR gate for Secret Wars: Battleworld. Use before opening or updating a pull request, or when asked whether a branch is ready to merge, to check scope, puku.md compliance, verification evidence and the protected-branch workflow.
---

# PR gate

The gate a branch must pass before a pull request is opened. It is a checklist, not a
judgement call: every item is either satisfied with evidence or listed as a blocker.

## 1. Branch and history

- Branch is `feat/<slice>-<name>`, cut from the current `dev`.
- No commits were made directly on `main` or `dev`.
- No force push, no rewind, no `--no-verify`. The `.githooks/pre-push` hook enforces the
  first two; if it was bypassed, the branch is not ready.
- Commit subjects follow Conventional Commits and are 100 characters or fewer.

## 2. Scope

- The diff touches only what the slice declares. Out-of-scope edits — a drive-by rename, a
  reformat of an untouched file — are removed or split into their own branch.
- Nothing in the diff belongs to a later slice. Backend match-submission and leaderboard
  endpoints, for example, are not part of an engine slice.
- `git diff --stat` against the base is read before opening the PR, not after.

## 3. puku.md compliance

| Rule | Check |
| --- | --- |
| 2. Canonical roster | No new hero or villain id outside the contract. |
| 3. Single rules source | No gameplay number hardcoded outside `contracts/game_rules.v1.json`. |
| 4. Pure TS engine | `frontend/src/engine/` has no React import, no `document.`/`window.`, no ambient clock or random source. |
| 5. Backend | No `create_all()`; no client-trusted score; no secret in a `VITE_*` variable. |
| 6. Containers | Non-root, pinned tags, named volumes, `/metrics` internal-only, SSE unbuffered. |
| 7. Zero greenwashing | No `\|\| true`, `@ts-ignore`, `@ts-expect-error`, `# type: ignore`, `# noqa`, `any`. |

## 4. Verification evidence

Each check is recorded with what it actually printed. A check that was not run is written as
not run; it is never described as passing.

- Contract: `scripts/contract_check.py`, plus parity regeneration with a clean diff.
- Frontend: `npm run lint`, `npm run typecheck`, `npm run test:ci`, `npm run build`.
- Backend, when touched: ruff check, ruff format check, mypy, pytest with the coverage gate.
- Engine purity scan, exactly as CI runs it.
- UI milestones: a browser screenshot. If the browser tool is unavailable, the PR says so and
  the milestone is not claimed as visually verified.

## 5. The `review` pass

`puku.md` §8 requires the `review` skill before every PR. If the skill cannot be read in this
workspace, run the four sections above by hand and record in `docs/PUKU_SKILLS_LOG.md` that
`review` was **not** executed, with the reason. Do not describe a hand-run checklist as a
`review` run.

## Report

Lead with one of: **ready**, **blocked**, or **ready with known gaps**. Then list:

- What the branch delivers, in one line per area.
- Each check with its result.
- Each blocker with the file and the fix required.
- Each known gap, with what would close it.

## Never

- Never open a PR with a failing check described as passing, or with a check omitted.
- Never merge to `dev` by pushing. `dev` and `main` are protected; PRs only.
- Never treat "CI has not run yet" as green.
