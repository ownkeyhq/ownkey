#!/usr/bin/env bash
set -euo pipefail

# CI runs the Worker tests in jobs of their own.
if [ "${1:-}" = --without-worker-tests ]; then
  pnpm lint
  pnpm typecheck
  pnpm -r --filter '!@ownkey/worker' test
else
  pnpm check
fi
bash scripts/test-deploy.sh
node --test scripts/prepare-d1-restore.test.mjs scripts/local-worker.test.mjs
bash scripts/check-npm-packages.sh
bash scripts/check-sdk-licenses.sh

pnpm --filter @ownkey/core db:generate
pnpm --filter @ownkey/worker types
pnpm openapi

changes=$(git status --porcelain)
if [ -n "$changes" ]; then
  printf '%s\n' 'CI checks require a clean worktree after regeneration.' "$changes" >&2
  exit 1
fi
