// Runs automatically after `npm install` / `npm ci` (npm's `prepare` lifecycle).
//
// A fresh clone has no core.hooksPath, so the hooks in .githooks stay inert
// until someone wires them up. This script does that wiring.
//
// It exits 0 without touching anything when it is not running inside a full
// checkout of this repository — notably inside the Docker build, where the
// build context is only `frontend/` and there is no .git or .githooks.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hooksDir = join(repoRoot, '.githooks');

function isGitCheckout() {
  return existsSync(join(repoRoot, '.git')) && existsSync(hooksDir);
}

function isGitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

if (!isGitCheckout() || !isGitAvailable()) {
  console.log('prepare-hooks: not a full git checkout; skipping hook setup.');
  process.exit(0);
}

// Deliberately not wrapped in try/catch: if git is present and the checkout is
// real, a failure here is a real failure and must surface.
execFileSync('git', ['-C', repoRoot, 'config', 'core.hooksPath', '.githooks'], {
  stdio: 'inherit',
});

console.log('prepare-hooks: core.hooksPath -> .githooks');
