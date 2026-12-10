#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../apps/worker"

wrangler() { pnpm exec wrangler "$@"; }

step=${1:-all}
shift || true

email_events() {
  local domain=$1 zone=$2 queue=ownkey-email-events-production have
  have=$(wrangler queues subscription list "$queue" --json |
    python3 -c 'import json,sys; t=sys.stdin.read(); print("\n".join(s["source"].get("domain","") for s in (json.loads(t) if t.lstrip().startswith("[") else [])))')
  if ! grep -qxF "$domain" <<<"$have"; then
    wrangler queues subscription create "$queue" --source email.sending \
      --zone-id "$zone" --domain "$domain" --name "email-events-${domain//./-}" \
      --events message.delivered,message.deferred,message.bounced,message.failed,message.rejected,message.complained >/dev/null
    echo "subscribed $queue to $domain"
  fi
}

if [ "$step" = email-events ]; then
  if [ $# -ne 2 ]; then
    echo "usage: scripts/provision.sh email-events <sending domain> <zone id>" >&2
    exit 2
  fi
  email_events "$1" "$2"
  exit 0
fi

envs=("$@")
[ ${#envs[@]} -eq 0 ] && envs=(staging production)

resources() {
  local env=$1
  local d1 r2
  d1=$(wrangler d1 list --json | python3 -c 'import json,sys; print("\n".join(d["name"] for d in json.load(sys.stdin)))')
  if ! grep -qx "ownkey-$env" <<<"$d1"; then
    wrangler d1 create "ownkey-$env" >/dev/null
    echo "created D1 ownkey-$env: $(wrangler d1 info "ownkey-$env" --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["uuid"])')"
  fi

  r2=$(wrangler r2 bucket list 2>/dev/null | sed -n 's/^name:[[:space:]]*//p')
  if ! grep -qx "ownkey-$env" <<<"$r2"; then
    wrangler r2 bucket create "ownkey-$env" >/dev/null
    echo "created R2 ownkey-$env"
  fi

  for q in "ownkey-events-$env" "ownkey-events-dlq-$env" "ownkey-email-$env" "ownkey-email-dlq-$env" "ownkey-email-events-$env"; do
    if ! wrangler queues info "$q" >/dev/null 2>&1; then
      wrangler queues create "$q" >/dev/null
      echo "created queue $q"
    fi
  done
}

secrets() {
  local env=$1 have error
  error=$(mktemp)
  if ! have=$(wrangler secret list --env "$env" --format json 2>"$error"); then
    if grep -qF "Worker \"ownkey-$env\" (env: $env) not found" "$error"; then
      rm -f "$error"
      echo "skip secrets for $env: worker ownkey-$env is not deployed yet"
      return
    fi
    cat "$error" >&2
    rm -f "$error"
    exit 1
  fi
  rm -f "$error"
  have=$(python3 -c 'import json,sys; print("\n".join(s["name"] for s in json.load(sys.stdin)))' <<<"$have")
  for name in CREDENTIALS_KEY DOWNLOAD_HMAC_KEY; do
    if ! grep -qx "$name" <<<"$have"; then
      openssl rand -base64 32 | tr -d '\n' | wrangler secret put "$name" --env "$env" >/dev/null
      echo "created secret $name for $env"
    fi
  done
  if ! grep -qx VAPID_PRIVATE_KEY <<<"$have"; then
    openssl ecparam -name prime256v1 -genkey -noout |
      openssl pkcs8 -topk8 -nocrypt -outform DER | base64 | tr -d '\n' |
      wrangler secret put VAPID_PRIVATE_KEY --env "$env" >/dev/null
    echo "created secret VAPID_PRIVATE_KEY for $env"
  fi
}

for env in "${envs[@]}"; do
  case "$env" in staging | production) ;; *) echo "unknown env: $env" >&2; exit 2 ;; esac
  case "$step" in
    all) resources "$env"; secrets "$env" ;;
    resources) resources "$env" ;;
    secrets) secrets "$env" ;;
    *) echo "usage: scripts/provision.sh [all|resources|secrets] [staging|production]..." >&2; exit 2 ;;
  esac
done
