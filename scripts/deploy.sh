#!/usr/bin/env bash
set -euo pipefail
env=${1:-}
case "$env" in
  staging) host=api-staging.ownkey.dev ;;
  production) host=api.ownkey.dev ;;
  *) echo "usage: scripts/deploy.sh staging|production" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/../apps/worker"

if [ -n "$(git status --porcelain)" ]; then
  echo "refusing to deploy: the working tree has uncommitted changes" >&2
  exit 1
fi
sha=$(git rev-parse HEAD)

pnpm --filter @ownkey/web build

pnpm exec wrangler d1 migrations apply "ownkey-$env" --remote --env "$env"
deploy_args=(--env "$env" --var "COMMIT_SHA:$sha")
if [ "${BRAND_EMAIL_SENDERS+x}" = x ]; then
  ownkey_brand_secrets_file=$(mktemp)
  trap 'rm -f "$ownkey_brand_secrets_file"' EXIT
  node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], JSON.stringify({BRAND_EMAIL_SENDERS: process.env.BRAND_EMAIL_SENDERS || "{}"}));' "$ownkey_brand_secrets_file"
  deploy_args+=(--secrets-file "$ownkey_brand_secrets_file")
fi
pnpm exec wrangler deploy "${deploy_args[@]}"

for _ in $(seq 1 60); do
  body=$(curl -fsS "https://$host/health" 2>/dev/null || true)
  if [ -n "$body" ] && python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("commit")==sys.argv[2] and d.get("env")==sys.argv[3] else 1)' "$body" "$sha" "$env"; then
    echo "$body"
    exit 0
  fi
  sleep 5
done
echo "https://$host/health never reported commit $sha" >&2
exit 1
