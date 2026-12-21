#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export PATH="$temp:$PATH"
export TRACE="$temp/trace"
export TMPDIR="$temp"
export GITHUB_ACTIONS=true GITHUB_REF=refs/heads/main
export GITHUB_SHA=0123456789abcdef0123456789abcdef01234567
export CLOUDFLARE_API_TOKEN=synthetic-token CLOUDFLARE_ACCOUNT_ID=synthetic-account
unset BRAND_EMAIL_SENDERS TRUSTED_PROXY_KEY_SHA256 TRUSTED_SECONDARY_PROXY_KEY_SHA256 EDD_LEGACY_PROXY_KEY_SHA256
unset ALERTS_EMAIL_TO ALERTS_CF_ANALYTICS_TOKEN
unset D1_BACKUP_API_TOKEN R2_DIRECT_UPLOAD_SIGNER
unset HOSTED_POLAR_CATALOG HOSTED_POLAR_TOKEN HOSTED_POLAR_WEBHOOK_SECRET
unset SENTRY_AUTH_TOKEN SENTRY_DSN SENTRY_WEB_DSN
export EDD_LEGACY_PROXY_KEY="$(printf 'ok_live_%032d' 0)"
export EDD_LEGACY_PRODUCTS='{"101":"prd_exampleone","102":"prd_exampletwo","103":"prd_examplethree"}'

cat > "$temp/mock" <<'BASH'
#!/usr/bin/env bash
set -euo pipefail
case "${0##*/} $*" in
  'git rev-parse HEAD') echo "${CHECKOUT_SHA:-$GITHUB_SHA}" ;;
  'git status --porcelain') ;;
  'git ls-remote --exit-code origin refs/heads/main')
    if [ "${STALE_MAIN:-}" = before ] ||
      { [ "${STALE_MAIN:-}" = after ] && grep -qx upload "$TRACE"; }; then
      printf '%040d\trefs/heads/main\n' 0
    else
      printf '%s\trefs/heads/main\n' "$GITHUB_SHA"
    fi
    ;;
  'curl '*'/subdomain')
    echo subdomain >> "$TRACE"
    printf '{"success":true,"result":{"enabled":%s,"previews_enabled":%s}}\n' "${WORKERS_DEV:-false}" "${PREVIEWS:-false}"
    ;;
  'curl '*'/health')
    if [ "${EXPECT_SENTRY_MAPS:-}" = true ]; then echo health >> "$TRACE"; fi
    printf '{"commit":"%s","env":"%s"}\n' "$GITHUB_SHA" "$DEPLOY_ENV"
    ;;
  'pnpm exec wrangler versions upload '*)
    echo upload >> "$TRACE"
    [ "$5 $6 $7" = '--config wrangler.edd-legacy.jsonc --secrets-file' ]
    [ -z "${EDD_LEGACY_PROXY_KEY+x}${EDD_LEGACY_PRODUCTS+x}" ]
    node -e 'const s = require("node:fs").statSync(process.argv[1]); if ((s.mode & 0o777) !== 0o600) process.exit(1)' "$8"
    jq -e --arg key "$(printf 'ok_live_%032d' 0)" '
      .EDD_LEGACY_PROXY_KEY == $key and
      (.EDD_LEGACY_PRODUCTS | fromjson) ==
        {"101":"prd_exampleone","102":"prd_exampletwo","103":"prd_examplethree"}
    ' "$8" >/dev/null
    shift 8
    [ "$*" = '--var EDD_LEGACY_ENABLED:true --var EDD_LEGACY_ORIGIN:https://nkdev.info --var EDD_LEGACY_API_ORIGIN:https://api.ownkey.dev' ]
    if [ "${UPLOAD_FAIL:-}" = true ]; then
      echo 'synthetic private diagnostic' >&2
      exit 1
    fi
    jq -cn --arg preview "${VERSION_PREVIEW:-}" '{
      type: "version-upload",
      worker_name: "ownkey-edd-legacy",
      version_id: "12345678-1234-1234-1234-123456789abc",
      preview_url: (if $preview == "" then null else $preview end)
    }' > "$WRANGLER_OUTPUT_FILE_PATH"
    ;;
  'pnpm exec wrangler versions deploy 12345678-1234-1234-1234-123456789abc@100% --config wrangler.edd-legacy.jsonc --yes')
    echo promote >> "$TRACE"
    ;;
  'pnpm --filter @ownkey/web build') echo build >> "$TRACE" ;;
  'pnpm exec wrangler d1 migrations apply '*)
    echo migrate >> "$TRACE"
    ;;
  'pnpm exec wrangler deploy '*)
    echo deploy >> "$TRACE"
    expected="exec wrangler deploy --env $DEPLOY_ENV --var COMMIT_SHA:$GITHUB_SHA"
    if [ "${EXPECT_BACKUP:-}" = true ]; then
      expected+=" --var D1_BACKUP_MODE:production-approved --triggers */10 * * * * 0 3 * * * 5 3 * * *"
      [ "$8" = '--var' ] && [ "${10}" = '--triggers' ]
      [ "${11}" = '*/10 * * * *' ] && [ "${12}" = '0 3 * * *' ] && [ "${13}" = '5 3 * * *' ]
      secrets_file=${15}
    else
      secrets_file=${9:-}
    fi
    if [ -n "${BRAND_EMAIL_SENDERS+x}${TRUSTED_SECONDARY_PROXY_KEY_SHA256+x}" ] || [ "${EXPECT_ALERTS:-}" = true ] || [ "${EXPECT_BACKUP:-}" = true ] || [ "${EXPECT_UPLOAD_SIGNER:-}" = true ] || [ "${EXPECT_HOSTED_POLAR:-}" = true ]; then
      expected+=" --secrets-file $secrets_file"
      node -e 'const s = require("node:fs").statSync(process.argv[1]); if ((s.mode & 0o777) !== 0o600) process.exit(1)' "$secrets_file"
      if [ "${EXPECT_BACKUP:-}" = true ]; then
        jq -e --arg token "$D1_BACKUP_API_TOKEN" --arg account "$CLOUDFLARE_ACCOUNT_ID" '
          .D1_BACKUP_API_TOKEN == $token and .D1_BACKUP_ACCOUNT_ID == $account
        ' "$secrets_file" >/dev/null
      else
        jq -e 'keys | all(startswith("D1_BACKUP_") | not)' "$secrets_file" >/dev/null
      fi
      if [ -n "${BRAND_EMAIL_SENDERS+x}" ]; then
        jq -e --arg hash "$TRUSTED_PROXY_KEY_SHA256" '
          .BRAND_EMAIL_SENDERS == "{}" and .TRUSTED_PROXY_KEY_SHA256 == $hash
        ' "$secrets_file" >/dev/null
      fi
      if [ -n "${TRUSTED_SECONDARY_PROXY_KEY_SHA256+x}" ]; then
        jq -e --arg hash "${TRUSTED_SECONDARY_PROXY_KEY_SHA256:-disabled}" '
          .TRUSTED_SECONDARY_PROXY_KEY_SHA256 == $hash
        ' "$secrets_file" >/dev/null
      fi
      if [ "${EXPECT_UPLOAD_SIGNER:-}" = true ]; then
        jq -e --arg signer "$R2_DIRECT_UPLOAD_SIGNER" \
          '(.R2_DIRECT_UPLOAD_SIGNER | fromjson) == ($signer | fromjson)' "$secrets_file" >/dev/null
      else
        jq -e 'has("R2_DIRECT_UPLOAD_SIGNER") | not' "$secrets_file" >/dev/null
      fi
      if [ "${EXPECT_HOSTED_POLAR:-}" = true ]; then
        jq -e '
          .HOSTED_POLAR_CATALOG == env.HOSTED_POLAR_CATALOG and
          .HOSTED_POLAR_TOKEN == env.HOSTED_POLAR_TOKEN and
          .HOSTED_POLAR_WEBHOOK_SECRET == env.HOSTED_POLAR_WEBHOOK_SECRET
        ' "$secrets_file" >/dev/null
      else
        jq -e 'keys | all(startswith("HOSTED_POLAR_") | not)' "$secrets_file" >/dev/null
      fi
      if [ "${EXPECT_ALERTS:-}" = true ]; then
        jq -e --arg inbox "$ALERTS_EMAIL_TO" --arg token "$ALERTS_CF_ANALYTICS_TOKEN" \
          --arg account "$CLOUDFLARE_ACCOUNT_ID" '
          .ALERTS_EMAIL_TO == $inbox and .ALERTS_CF_ANALYTICS_TOKEN == $token and
          .ALERTS_CF_ACCOUNT_ID == $account
        ' "$secrets_file" >/dev/null
      else
        jq -e 'keys | all(startswith("ALERTS_") | not)' "$secrets_file" >/dev/null
      fi
    fi
    expected+="${EXPECTED_FLAG:+ --var EDD_LEGACY_ENABLED:$EXPECTED_FLAG}"
    if [ "${EXPECT_SENTRY_MAPS:-}" = true ]; then
      [ "${*: -3:1}" = --outdir ] && [ "${*: -1}" = --upload-source-maps ]
      [ -d "${*: -2:1}" ]
      expected+=" --outdir ${*: -2:1} --upload-source-maps"
    fi
    [ "$*" = "$expected" ]
    ;;
  'pnpm exec sentry-cli sourcemaps upload '*)
    echo sourcemaps >> "$TRACE"
    if [ "$5" != devoice/ownkey-worker ] || [ ! -d "$6" ] ||
      [ "${*:7}" != "--release $GITHUB_SHA --no-rewrite --no-wait" ]; then
      echo bad-sentry-args >> "$TRACE"
      exit 1
    fi
    if [ "${SENTRY_UPLOAD_FAIL:-}" = true ]; then
      echo 'synthetic private diagnostic' >&2
      exit 1
    fi
    ;;
  *) echo "Unexpected deployment command." >&2; exit 1 ;;
esac
BASH
chmod +x "$temp/mock"
for cmd in git curl pnpm; do
  ln -s mock "$temp/$cmd"
done

check() {
  local label=$1 status=$2 expected_trace=$3
  shift 3
  : > "$TRACE"
  local actual=0
  "$@" > "$temp/output" 2>&1 || actual=$?
  if [ "$actual" != "$status" ] || [ "$(paste -sd ' ' "$TRACE")" != "$expected_trace" ] ||
    grep -Eq 'ok_live_|prd_example|synthetic private diagnostic|synthetic-backup-token|1{64}' "$temp/output" ||
    find "$temp" -name secrets.json -print | grep -q .; then
    printf 'FAIL %s (exit %s, expected %s, trace %s)\n' "$label" "$actual" "$status" "$(paste -sd ' ' "$TRACE")" >&2
    exit 1
  fi
  printf 'PASS %s\n' "$label"
}

edge=scripts/deploy-edd-legacy.sh
check 'edge installs only an enabled version with protected bindings' 0 'subdomain upload promote' "$edge"
check 'edge rejects a non-main dispatch' 1 '' env GITHUB_REF=refs/heads/other "$edge"
check 'edge rejects a stale dispatch' 1 '' env STALE_MAIN=before "$edge"
check 'edge rejects a different checkout' 1 '' env CHECKOUT_SHA="$(printf '%040d' 1)" "$edge"
check 'edge rechecks main before promotion' 1 'subdomain upload' env STALE_MAIN=after "$edge"
check 'edge rejects enabled workers.dev' 1 'subdomain' env WORKERS_DEV=true "$edge"
check 'edge rejects enabled previews' 1 'subdomain' env PREVIEWS=true "$edge"
check 'edge refuses to promote a version with a preview URL' 1 'subdomain upload' env VERSION_PREVIEW=https://preview.example.invalid "$edge"
check 'edge rejects a missing key' 1 '' env EDD_LEGACY_PROXY_KEY= "$edge"
check 'edge rejects malformed JSON' 1 '' env EDD_LEGACY_PRODUCTS='{' "$edge"
check 'edge rejects a map with fewer than three items' 1 '' env EDD_LEGACY_PRODUCTS='{"101":"prd_exampleone"}' "$edge"
check 'edge rejects a fourth item' 1 '' env EDD_LEGACY_PRODUCTS='{"101":"prd_exampleone","102":"prd_exampletwo","103":"prd_examplethree","104":"prd_examplefour"}' "$edge"
check 'edge rejects repeated Ownkey products' 1 '' env EDD_LEGACY_PRODUCTS='{"101":"prd_exampleone","102":"prd_exampleone","103":"prd_examplethree"}' "$edge"
check 'edge rejects a noncanonical item ID' 1 '' env EDD_LEGACY_PRODUCTS='{"0101":"prd_exampleone","102":"prd_exampletwo","103":"prd_examplethree"}' "$edge"
check 'edge rejects a noncanonical product ID' 1 '' env EDD_LEGACY_PRODUCTS='{"101":"prd_example-one","102":"prd_exampletwo","103":"prd_examplethree"}' "$edge"
check 'edge suppresses private upload diagnostics' 1 'subdomain upload' env UPLOAD_FAIL=true "$edge"

export DEPLOY_ENV=production
check 'API defaults to off' 0 'build migrate deploy' env -u EDD_LEGACY_ENABLED EXPECTED_FLAG=false scripts/deploy.sh production
check 'API keeps an empty flag off' 0 'build migrate deploy' env EDD_LEGACY_ENABLED= EXPECTED_FLAG=false scripts/deploy.sh production
check 'API accepts explicit off' 0 'build migrate deploy' env EDD_LEGACY_ENABLED=false EXPECTED_FLAG=false scripts/deploy.sh production
check 'API accepts explicit opt-in and passes existing secrets' 0 'build migrate deploy' env EDD_LEGACY_ENABLED=true EXPECTED_FLAG=true BRAND_EMAIL_SENDERS='{}' TRUSTED_PROXY_KEY_SHA256="$(printf '%064d' 1)" scripts/deploy.sh production
check 'API rejects an invalid flag before build or migration' 2 '' env EDD_LEGACY_ENABLED=TRUE scripts/deploy.sh production
check 'API staging ignores the production flag' 0 'build migrate deploy' env EDD_LEGACY_ENABLED=true DEPLOY_ENV=staging EXPECTED_FLAG= scripts/deploy.sh staging
check 'API provisions the secondary proxy in staging' 0 'build migrate deploy' env \
  DEPLOY_ENV=staging EXPECTED_FLAG= TRUSTED_SECONDARY_PROXY_KEY_SHA256="$(printf '%064d' 2)" scripts/deploy.sh staging
check 'API rejects an invalid secondary proxy before build or migration' 1 '' env \
  TRUSTED_SECONDARY_PROXY_KEY_SHA256=invalid scripts/deploy.sh production

check 'API hands alert inputs to Wrangler with existing secrets' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false EXPECT_ALERTS=true ALERTS_EMAIL_TO=operator@example.invalid \
  CLOUDFLARE_ACCOUNT_ID="$(printf '%032d' 1)" \
  ALERTS_CF_ANALYTICS_TOKEN=synthetic-analytics BRAND_EMAIL_SENDERS='{}' \
  TRUSTED_PROXY_KEY_SHA256="$(printf '%064d' 1)" scripts/deploy.sh production
check 'API keeps a partial alert configuration dormant' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false ALERTS_EMAIL_TO=operator@example.invalid ALERTS_CF_ANALYTICS_TOKEN= \
  BRAND_EMAIL_SENDERS='{}' TRUSTED_PROXY_KEY_SHA256="$(printf '%064d' 1)" scripts/deploy.sh production
check 'API ignores empty alert inputs from CI' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false ALERTS_EMAIL_TO= ALERTS_CF_ANALYTICS_TOKEN= scripts/deploy.sh production
check 'API rejects invalid complete alert inputs before deployment' 1 '' env \
  EXPECTED_FLAG=false ALERTS_EMAIL_TO=operator@example.invalid ALERTS_CF_ANALYTICS_TOKEN=synthetic-analytics \
  scripts/deploy.sh production

grep -Fq 'D1_BACKUP_API_TOKEN: ${{ secrets.D1_BACKUP_API_TOKEN }}' .github/workflows/deploy.yml
check 'API enables both crons and delivers backup and alert secrets together in production CI' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false EXPECT_ALERTS=true EXPECT_BACKUP=true ALERTS_EMAIL_TO=operator@example.invalid \
  ALERTS_CF_ANALYTICS_TOKEN=synthetic-analytics CLOUDFLARE_ACCOUNT_ID="$(printf '%032d' 1)" \
  D1_BACKUP_API_TOKEN=synthetic-backup-token scripts/deploy.sh production
check 'API keeps backups off for an empty CI secret' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false D1_BACKUP_API_TOKEN=' ' scripts/deploy.sh production
check 'API ignores the backup secret on a local deploy' 0 'build migrate deploy' env \
  -u GITHUB_ACTIONS EXPECTED_FLAG=false D1_BACKUP_API_TOKEN=synthetic-backup-token scripts/deploy.sh production
check 'API ignores the backup secret in staging' 0 'build migrate deploy' env \
  DEPLOY_ENV=staging EXPECTED_FLAG= D1_BACKUP_API_TOKEN=synthetic-backup-token scripts/deploy.sh staging
check 'API rejects an invalid backup account before deployment' 1 '' env \
  EXPECTED_FLAG=false D1_BACKUP_API_TOKEN=synthetic-backup-token scripts/deploy.sh production

grep -Fq 'R2_DIRECT_UPLOAD_SIGNER: ${{ secrets.R2_DIRECT_UPLOAD_SIGNER }}' .github/workflows/deploy.yml
signer_account=$(printf '%032d' 7)
staging_signer=$(jq -cn --arg account "$signer_account" --arg key "$(printf '%032d' 8)" \
  --arg secret "$(printf '1%.0s' {1..64})" \
  '{account:$account,bucket:"ownkey-staging",accessKeyId:$key,secretAccessKey:$secret}')
production_signer=$(jq -c '.bucket = "ownkey-production"' <<< "$staging_signer")
check 'API deploys the production upload signer with the Worker' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false EXPECT_UPLOAD_SIGNER=true CLOUDFLARE_ACCOUNT_ID="$signer_account" \
  R2_DIRECT_UPLOAD_SIGNER="$production_signer" scripts/deploy.sh production
check 'API rejects the staging upload signer for production' 1 '' env \
  EXPECTED_FLAG=false CLOUDFLARE_ACCOUNT_ID="$signer_account" \
  R2_DIRECT_UPLOAD_SIGNER="$staging_signer" scripts/deploy.sh production
check 'API ignores an empty upload signer' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false R2_DIRECT_UPLOAD_SIGNER=' ' scripts/deploy.sh production

check 'API deploys the complete hosted billing configuration with the Worker' 0 'build migrate deploy' env \
  EXPECTED_FLAG=false EXPECT_HOSTED_POLAR=true HOSTED_POLAR_CATALOG='{"fixture":true}' \
  HOSTED_POLAR_TOKEN=synthetic-polar-token HOSTED_POLAR_WEBHOOK_SECRET=synthetic-webhook-secret \
  scripts/deploy.sh production
check 'API rejects a partial hosted billing configuration' 1 '' env \
  EXPECTED_FLAG=false HOSTED_POLAR_TOKEN=synthetic-polar-token scripts/deploy.sh production

check 'API uploads Worker source maps to Sentry after the deploy' 0 'build migrate deploy sourcemaps health' \
  env EXPECTED_FLAG=false EXPECT_SENTRY_MAPS=true SENTRY_AUTH_TOKEN=synthetic-sentry-token \
  scripts/deploy.sh production
check 'API verifies health when Worker source maps fail to upload' 0 'build migrate deploy sourcemaps health' \
  env EXPECTED_FLAG=false EXPECT_SENTRY_MAPS=true SENTRY_AUTH_TOKEN=synthetic-sentry-token \
  SENTRY_UPLOAD_FAIL=true scripts/deploy.sh production
