# Release file write pause and recovery

Use the private `ownkey-production` R2 bucket and the `ownkey-production` Worker. The pause covers
new release file writes and direct upload confirmations, including the files part of a Lemon
Squeezy import. Paused requests return HTTP 503 or a tool error with code
`release_uploads_paused`. Retry the original request after resume. A mixed import can be run
without the files part during the pause. Buyer downloads and dry runs stay available.

## Prerequisites

- From a production-authorized terminal, confirm that Wrangler can read the active deployment and
  target bucket. The operator needs permission to put and delete the two control objects. Use a
  Cloudflare API token with R2 read permission for the coordinator's read-only probe. Load it from the
  credential store as `UPLOAD_PAUSE_READ_TOKEN` alongside `CLOUDFLARE_ACCOUNT_ID`.
- Confirm any R2 lifecycle policy preserves the entire `_ops/release-file-writes/` prefix,
  including writer registrations and the permanent quota fence. Use one operator for control
  changes. Keep marker data empty and credentials out of command arguments and terminal traces.
- Verify that the current and target Workers use the same bucket and admission protocol.
  Preserve `quota-required`. It keeps older pause-aware versions without quota enforcement from
  admitting writes after resume.
- R2 registrations cover only versions that participate in the write gate. If any older version
  could have admitted an unregistered write, confirm it no longer receives requests and that
  its writers finished or terminated. Use provider confirmation if client-side records cannot
  account for every writer. Deployment status and samples from both origins identify deployed
  and sampled versions. They cannot certify global propagation or completion of admitted writes.
  [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/#duration)
  and [version deployments](https://developers.cloudflare.com/workers/versions-and-deployments/).

```sh
wr() { pnpm --filter @ownkey/worker exec wrangler "$@" --env production; }
wr deployments status --json
wr r2 bucket info ownkey-production
wr r2 bucket lifecycle list ownkey-production
```

## Pause and drain

Put the pause marker and run the read-only drain probe. It checks that the marker is present
and that no active writer registrations remain.

```sh
marker=ownkey-production/_ops/release-file-writes
printf '' | wr r2 object put "$marker/paused" --pipe --remote &&
  node --import tsx scripts/check-release-file-cutover.mjs drain
```

Leave `paused` present throughout drain and recovery. Each request registers before its
final admission check and holds its registration until its writes settle. Once the pause is present,
a consistent empty listing proves that no admitted gate-aware writer is registered. A request
between its preliminary check and registration can still briefly appear and then reject.
Cloudflare R2 provides strongly consistent object operations and listing.
[R2 consistency](https://developers.cloudflare.com/r2/reference/consistency/).

Direct R2 grants hold an active registration until confirmation or the reservation sweep.
See [Direct release uploads](direct-release-upload.md#pause-and-expiry) for their drain behavior.

If a registration remains, keep the pause. A crashed invocation or failed cleanup can leave a
registration behind. Its age alone gives no proof of completion. Remove that exact registration
only with independent confirmation that the invocation and its storage operations have terminated.
Keep the pause in place on read errors or ambiguous writer outcomes.

<a id="activate-quotas-and-resume"></a>

## Resume writes

After drain, apply any recovery deployment through CI. Confirm the expected quota-capable Worker
serves 100% of traffic and its migrations have applied. Run the required read-only checks for
the target release. Set `SERIES_COMMIT` to the deployed commit and check both origins while the
pause is still in place.

```sh
(
  set -eu
  : "${SERIES_COMMIT:?Set SERIES_COMMIT to the deployed commit}"
  for origin in https://api.ownkey.dev https://app.ownkey.dev; do
    curl -fsS --max-time 10 "$origin/health" |
      jq -e --arg commit "$SERIES_COMMIT" '.env == "production" and .commit == $commit and .release_file_write_gate == 1'
  done
)
```

After the checks pass, ensure that `quota-required` is present while `paused` still exists.
Keep the quota fence in place on subsequent releases.

```sh
printf '' | wr r2 object put "$marker/quota-required" --pipe --remote &&
  wr r2 object delete "$marker/paused" --remote &&
  node --import tsx scripts/check-release-file-cutover.mjs resumed
```

## Failed deployment

Keep `paused`, `quota-required` and completed additive migrations in place. Resolve the failure
with a quota-capable Worker, then rerun the drain and resume checks. If a failure is detected
after resuming, recreate `paused` and drain again before switching code.
