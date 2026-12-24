# Ship a pull request for the current slice

Run the gate, then ship. Do not reorder these steps: the PR is opened last, so the report
reflects the final tree.

## 1. Confirm where you are

```bash
git status --short --branch
git fetch origin
git log --oneline origin/dev..HEAD
```

The branch must be `feat/<slice>-<name>` and must contain `origin/dev` in its history. If it
does not, stop and report it. Never rebase a pushed branch to make this true.

## 2. Run the gate

Follow `.puku/skills/pr-gate/SKILL.md`. Run every applicable check and keep the output:

```bash
cd backend
uv run python ../scripts/contract_check.py
uv run python ../scripts/gen_parity_vectors.py
git diff --exit-code -- ../contracts/parity_vectors.json
```

```bash
cd frontend
npm run lint
npm run typecheck
npm run test:ci
npm run build
```

Then run the engine purity scan exactly as `.github/workflows/ci.yml` runs it.

## 3. Inspect the diff

```bash
git diff --stat origin/dev...HEAD
git diff origin/dev...HEAD -- contracts scripts
```

Read the stat before opening anything. Anything outside the slice's declared scope is removed
or moved to its own branch. Report anything you cannot remove without breaking the slice.

## 4. Record the skills log

Append the slice to `docs/PUKU_SKILLS_LOG.md`: which skills ran, on which branch, what they
produced, and how each result was verified. If `review` could not be executed, say so with
the reason. An earlier entry that overstated a skill run is corrected in the same change.

## 5. Commit

Conventional Commits, 100 characters or fewer:

```bash
git add <the slice's paths>
git commit -m "feat(<scope>): <what landed>"
```

Stage the slice's paths explicitly. Do not stage unrelated work that happens to be in the
tree. Never pass `--no-verify`.

## 6. Push

```bash
git push -u origin HEAD
```

No force, no force-with-lease. The pre-push hook blocks pushes to `main` and `dev` and any
rewind; if it refuses, the fix is a new commit, not a bypass.

## 7. Open the pull request

```bash
gh pr create --base dev --title "feat(<scope>): <what landed>" --body-file <body>
```

The body states: what landed, the checks with their results, the known gaps, and — when a UI
milestone is involved — whether a browser screenshot exists. `main` is not a target for a
feature branch; `dev` reaches `main` only through a release PR.

## Report

State whether the PR is open, its URL, its base, and any gap that remains open in it.
