#!/usr/bin/env bash
set -euo pipefail

pnpm check
# Control for `bun check`, which `pnpm typecheck` runs, until it has a track record here.
pnpm typecheck:tsc
bash scripts/test-deploy.sh
bash scripts/check-npm-packages.sh

pnpm --filter @ownkey/core db:generate
pnpm --filter @ownkey/worker types
pnpm openapi

changes=$(git status --porcelain)
if [ -n "$changes" ]; then
  printf '%s\n' 'CI checks require a clean worktree after regeneration.' "$changes" >&2
  exit 1
fi
