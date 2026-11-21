#!/usr/bin/env bash
set +x
set -euo pipefail

case "${1:-}" in
  "") dry_run=false ;;
  --dry-run) dry_run=true ;;
  *) echo "usage: scripts/deploy-edd-legacy.sh [--dry-run]" >&2; exit 2 ;;
esac
cd "$(dirname "$0")/../apps/worker"

require_current_main() {
  local main
  main=$(git ls-remote --exit-code origin refs/heads/main | cut -f1)
  if [ -z "$main" ] || [ "$main" != "${GITHUB_SHA:-}" ] || [ "$main" != "$(git rev-parse HEAD)" ]; then
    echo "Dispatch a new run from the current head of main." >&2
    exit 1
  fi
}

if ! "$dry_run"; then
  if [ "${GITHUB_ACTIONS:-}" != true ] || [ "${GITHUB_REF:-}" != refs/heads/main ]; then
    echo "The enabled EDD Worker can only deploy from main in GitHub Actions." >&2
    exit 1
  fi
  require_current_main
fi

umask 077
handoff=$(mktemp -d)
trap 'rm -rf "$handoff"' EXIT
node - "$handoff/secrets.json" <<'JS'
const fs = require("node:fs");
const { EDD_LEGACY_PROXY_KEY, EDD_LEGACY_PRODUCTS } = process.env;
if (!/^ok_live_[0-9a-hjkmnp-tv-z]{32}$/.test(EDD_LEGACY_PROXY_KEY ?? "")) {
  process.stderr.write("EDD_LEGACY_PROXY_KEY must be a live Ownkey API key.\n");
  process.exit(1);
}
let products;
try {
  products = JSON.parse(EDD_LEGACY_PRODUCTS ?? "");
} catch {
  products = null;
}
if (
  !products || typeof products !== "object" || Array.isArray(products) ||
  Object.keys(products).length !== 3 ||
  new Set(Object.values(products)).size !== 3 ||
  !Object.entries(products).every(([item, product]) =>
    /^[1-9][0-9]{0,15}$/.test(item) &&
    typeof product === "string" && /^prd_[0-9a-z]{1,40}$/.test(product)
  )
) {
  process.stderr.write("EDD_LEGACY_PRODUCTS must map three EDD item IDs to three distinct Ownkey products.\n");
  process.exit(1);
}
fs.writeFileSync(process.argv[2], JSON.stringify({
  EDD_LEGACY_PROXY_KEY,
  EDD_LEGACY_PRODUCTS: JSON.stringify(products),
}));
JS
unset EDD_LEGACY_PROXY_KEY EDD_LEGACY_PRODUCTS
export WRANGLER_LOG_PATH="$handoff" WRANGLER_OUTPUT_FILE_PATH="$handoff/output.jsonl"
export WRANGLER_SEND_METRICS=false

config=(--config wrangler.edd-legacy.jsonc)
upload_args=(
  "${config[@]}" --secrets-file "$handoff/secrets.json"
  --var EDD_LEGACY_ENABLED:true
  --var EDD_LEGACY_ORIGIN:https://nkdev.info
  --var EDD_LEGACY_API_ORIGIN:https://api.ownkey.dev
)
if "$dry_run"; then
  pnpm exec wrangler versions upload "${upload_args[@]}" --dry-run
  exit
fi

if ! curl --silent --fail --max-time 20 \
  --header "Authorization: Bearer ${CLOUDFLARE_API_TOKEN:?}" \
  "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID:?}/workers/scripts/ownkey-edd-legacy/subdomain" |
  jq -e '.success == true and .result.enabled == false and .result.previews_enabled == false' >/dev/null 2>&1; then
  echo "Could not confirm workers.dev and preview URLs are disabled on the existing EDD Worker." >&2
  exit 1
fi

require_current_main
if ! pnpm exec wrangler versions upload "${upload_args[@]}" >/dev/null 2>&1; then
  echo "Wrangler could not upload the enabled EDD Worker version." >&2
  exit 1
fi
if ! version=$(jq -esr '
  map(select(.type == "version-upload" and .worker_name == "ownkey-edd-legacy")) |
  select(length == 1) | .[0] |
  select(.preview_url == null and .preview_alias_url == null) | .version_id |
  strings | select(test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$"))
' "$WRANGLER_OUTPUT_FILE_PATH" 2>/dev/null); then
  echo "Wrangler did not return one EDD Worker version without a preview URL." >&2
  exit 1
fi

require_current_main
if ! pnpm exec wrangler versions deploy "${version}@100%" "${config[@]}" --yes >/dev/null 2>&1; then
  echo "Wrangler could not deploy the enabled EDD Worker version." >&2
  exit 1
fi
echo "Deployed EDD Worker version $version without changing triggers."
