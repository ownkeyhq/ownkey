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

deploy_args=(--env "$env" --var "COMMIT_SHA:$sha")
if [ "$env" = production ] && [ "${GITHUB_ACTIONS:-}" = true ] &&
  [ "${GITHUB_REF:-}" = refs/heads/main ] && [[ ${D1_BACKUP_API_TOKEN:-} =~ [^[:space:]] ]]; then
  backup_enabled=true
  deploy_args+=(--var D1_BACKUP_MODE:production-approved --triggers '*/10 * * * *' '0 3 * * *' '5 3 * * *')
else
  backup_enabled=false
fi

if [ "${BRAND_EMAIL_SENDERS+x}" = x ] || [ "${TRUSTED_PROXY_KEY_SHA256+x}" = x ] ||
  [ "${TRUSTED_SECONDARY_PROXY_KEY_SHA256+x}" = x ] ||
  [ "${EDD_LEGACY_PROXY_KEY_SHA256+x}" = x ] || [ "$backup_enabled" = true ] ||
  [[ ${R2_DIRECT_UPLOAD_SIGNER:-} =~ [^[:space:]] ]] ||
  [[ ${HOSTED_POLAR_CATALOG:-}${HOSTED_POLAR_TOKEN:-}${HOSTED_POLAR_WEBHOOK_SECRET:-} =~ [^[:space:]] ]] ||
  { [ -n "${ALERTS_EMAIL_TO:-}" ] && [ -n "${ALERTS_CF_ANALYTICS_TOKEN:-}" ] &&
    [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]; }; then
  ownkey_secrets_file=$(mktemp)
  trap 'rm -f "$ownkey_secrets_file"' EXIT
  node - "$ownkey_secrets_file" "$backup_enabled" "$env" <<'JS'
const fs = require("node:fs");
const { z } = require("zod");
const {
  ALERTS_EMAIL_TO,
  ALERTS_CF_ANALYTICS_TOKEN,
  BRAND_EMAIL_SENDERS,
  CLOUDFLARE_ACCOUNT_ID,
  D1_BACKUP_API_TOKEN,
  HOSTED_POLAR_CATALOG,
  HOSTED_POLAR_TOKEN,
  HOSTED_POLAR_WEBHOOK_SECRET,
  R2_DIRECT_UPLOAD_SIGNER,
} = process.env;
const secrets = {};
const hostedPolar = [HOSTED_POLAR_CATALOG, HOSTED_POLAR_TOKEN, HOSTED_POLAR_WEBHOOK_SECRET];
if (hostedPolar.some((value) => value?.trim())) {
  if (!hostedPolar.every((value) => value?.trim())) {
    process.stderr.write("Hosted Polar billing requires its catalog, token, and webhook secret.\n");
    process.exit(1);
  }
  Object.assign(secrets, { HOSTED_POLAR_CATALOG, HOSTED_POLAR_TOKEN, HOSTED_POLAR_WEBHOOK_SECRET });
}
if (process.argv[3] === "true") {
  const account = CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!account || !/^[a-f0-9]{32}$/i.test(account)) {
    process.stderr.write("Invalid D1 backup account configuration.\n");
    process.exit(1);
  }
  secrets.D1_BACKUP_ACCOUNT_ID = account;
  secrets.D1_BACKUP_API_TOKEN = D1_BACKUP_API_TOKEN.trim();
}
if (BRAND_EMAIL_SENDERS !== undefined) {
  secrets.BRAND_EMAIL_SENDERS = BRAND_EMAIL_SENDERS || "{}";
}
for (const [name, label] of [
  ["TRUSTED_PROXY_KEY_SHA256", "trusted proxy key hash"],
  ["TRUSTED_SECONDARY_PROXY_KEY_SHA256", "trusted secondary proxy key hash"],
  ["EDD_LEGACY_PROXY_KEY_SHA256", "EDD legacy proxy key hash"],
]) {
  const hash = process.env[name];
  if (hash === undefined) continue;
  if (hash && !/^[0-9a-f]{64}$/.test(hash)) {
    process.stderr.write(`Invalid ${label}. Expected lowercase SHA-256 hex.\n`);
    process.exit(1);
  }
  secrets[name] = hash || "disabled";
}
if (ALERTS_EMAIL_TO?.trim() && ALERTS_CF_ANALYTICS_TOKEN?.trim() && CLOUDFLARE_ACCOUNT_ID) {
  const inbox = ALERTS_EMAIL_TO.trim();
  const account = CLOUDFLARE_ACCOUNT_ID.trim();
  if (!z.email().safeParse(inbox).success || !/^[a-f0-9]{32}$/i.test(account)) {
    process.stderr.write("Invalid operational alert inbox or account configuration.\n");
    process.exit(1);
  }
  Object.assign(secrets, {
    ALERTS_EMAIL_TO: inbox,
    ALERTS_CF_ACCOUNT_ID: account,
    ALERTS_CF_ANALYTICS_TOKEN: ALERTS_CF_ANALYTICS_TOKEN.trim(),
  });
}
if (R2_DIRECT_UPLOAD_SIGNER?.trim()) {
  try {
    const signer = JSON.parse(R2_DIRECT_UPLOAD_SIGNER);
    if (
      !/^[a-f0-9]{32}$/.test(signer?.account ?? "") ||
      signer.account !== CLOUDFLARE_ACCOUNT_ID?.trim() ||
      signer.bucket !== `ownkey-${process.argv[4]}` ||
      !/^[a-f0-9]{32}$/.test(signer.accessKeyId ?? "") ||
      !/^[a-f0-9]{64}$/.test(signer.secretAccessKey ?? "")
    ) throw new Error();
    secrets.R2_DIRECT_UPLOAD_SIGNER = JSON.stringify(signer);
  } catch {
    process.stderr.write("Invalid or wrong-environment R2 release upload signer.\n");
    process.exit(1);
  }
}
fs.writeFileSync(process.argv[2], JSON.stringify(secrets));
JS
  deploy_args+=(--secrets-file "$ownkey_secrets_file")
fi

if [ "$env" = production ]; then
  edd_legacy_enabled=${EDD_LEGACY_ENABLED:-false}
  case "$edd_legacy_enabled" in
    true|false) deploy_args+=(--var "EDD_LEGACY_ENABLED:$edd_legacy_enabled") ;;
    *) echo "EDD_LEGACY_ENABLED must be true or false." >&2; exit 2 ;;
  esac
fi

if [ -n "${SENTRY_DSN:-}" ]; then
  deploy_args+=(--var "SENTRY_DSN:$SENTRY_DSN")
fi
if [ -n "${SENTRY_WEB_DSN:-}" ]; then
  deploy_args+=(--var "SENTRY_WEB_DSN:$SENTRY_WEB_DSN")
fi
if [ -n "${SENTRY_AUTH_TOKEN:-}" ]; then
  worker_maps=$(mktemp -d)
  trap 'rm -f "${ownkey_secrets_file:-}"; rm -rf "$worker_maps"' EXIT
  deploy_args+=(--outdir "$worker_maps" --upload-source-maps)
fi

VITE_SENTRY_DSN="${SENTRY_WEB_DSN:-}" VITE_SENTRY_ENVIRONMENT="$env" VITE_SENTRY_RELEASE="$sha" \
  pnpm --filter @ownkey/web build
pnpm exec wrangler d1 migrations apply "ownkey-$env" --remote --env "$env"
pnpm exec wrangler deploy "${deploy_args[@]}"
if [ -n "${SENTRY_AUTH_TOKEN:-}" ]; then
  if pnpm exec sentry-cli sourcemaps upload devoice/ownkey-worker "$worker_maps" \
    --release "$sha" --no-rewrite --no-wait > "$worker_maps/upload.log" 2>&1; then
    echo "Uploaded OwnKey Worker source maps to Sentry."
  else
    echo "::warning::OwnKey Worker source maps could not be uploaded to Sentry."
  fi
fi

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
