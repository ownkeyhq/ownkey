# Release file quota cutover

Use the private `ownkey-production` R2 bucket and the `ownkey-production` Worker. The pause covers
binary release uploads, dashboard uploads, the MCP upload tool, and Lemon Squeezy runs that request
the files part. Paused requests return HTTP 503 or a tool error with code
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
- Verify that the quota Worker uses the same R2 bucket and admission protocol. In the quota PR,
  select `"quota"` for both writer paths only after enforcing reservations on every file write.
  Legacy admission blocks on either control object. Quota admission blocks on `paused`.
- Finish or stop all in-flight writer requests accepted by software deployed before the gate.
  Confirm globally that those versions have stopped receiving requests and that their admitted
  writers have finished or terminated. Use provider confirmation if client-side completion records
  cannot account for every writer. The R2 registrations only cover gate-aware versions.
  The deployment control plane and samples from both origins identify deployed and sampled versions.
  They cannot certify worldwide propagation or completion of requests already executing.
  Signup being disabled does not close existing seller sessions. HTTP invocation wall time is
  unbounded while connected. Keep the quota rollout held if this evidence is unavailable.
  [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/#duration)
  and [version deployments](https://developers.cloudflare.com/workers/versions-and-deployments/).

```sh
wr() { pnpm --filter @ownkey/worker exec wrangler "$@" --env production; }
wr deployments status --json
wr r2 bucket info ownkey-production
wr r2 bucket lifecycle list ownkey-production
```

## Pause and drain

After the gate deploys, use `node --import tsx scripts/check-release-file-cutover.mjs accept` with `SERIES_COMMIT` set
to the gate merge commit. It checks both origins and the inactive controls without writing anything.
For the cutover, put the marker and use the same script with `drain`. It reports only whether the
marker is present and the active prefix is empty.

```sh
marker=ownkey-production/_ops/release-file-writes
printf '' | wr r2 object put "$marker/paused" --pipe --remote &&
  node --import tsx scripts/check-release-file-cutover.mjs drain
```

Leave `paused` present throughout drain and quota deployment. Each request registers before its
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
Keep the rollout held on read errors or ambiguous writer outcomes.

## Activate quotas and resume

After both drain prerequisites pass, release the quota PR through the normal CI deployment.
Confirm additive migrations are applied and the expected quota Worker deploys to 100%.
Run the quota stage's read-only probes. Set `SERIES_COMMIT` to the quota merge commit and
check that both origins serve it while the pause is still in place.

```sh
(
  set -eu
  : "${SERIES_COMMIT:?Set SERIES_COMMIT to the quota merge commit}"
  for origin in https://api.ownkey.dev https://app.ownkey.dev; do
    curl -fsS --max-time 10 "$origin/health" |
      jq -e --arg commit "$SERIES_COMMIT" '.env == "production" and .commit == $commit and .release_file_write_gate == 1'
  done
)
```

After the checks pass, create `quota-required` while `paused` still exists. Keep the fence in
place on subsequent releases. The fence keeps the pause-only version closed while requests reach
that version during propagation or arrive late at admission. After removing `paused`, run
`node --import tsx scripts/check-release-file-cutover.mjs resumed` with the same quota merge commit.

```sh
printf '' | wr r2 object put "$marker/quota-required" --pipe --remote &&
  wr r2 object delete "$marker/paused" --remote
```

## Failed deployment

Keep `paused` in place. Verify the active deployment, resolve the failure, and rerun the drain
and activation checks before retrying resume. If the pause-only Worker serves traffic again,
both it and the quota Worker honor `paused`. Keep any completed additive migration in place.
If a failure is detected after resume, re-create `paused` and drain again before switching code.
Before the quota fence is installed, deliberately abandoning the cutover is reversible by deleting
`paused` after confirming the pause-only version is the sole writer and quota accounting is not active.
After the fence is installed, recover by deploying a quota-capable Worker and resuming through the
normal sequence.
