# Operational alerts

## Signals and delivery

* Operator alerts: the ten-minute Cron checks failed provider events, provider and email dead-letter queues, and aggregate Worker runtime errors. It alerts on at least five runtime errors and an error rate of at least 5% in the 30-minute window ending five minutes before the Cron tick. DLQ consumers record arrivals so the Cron can detect a queue that has already drained.
* The same Cron checks the [shared sending budget](../docs/email.md#shared-sending-budget). It reports crossings of 1,400 and 1,800 reservations in 24 hours (70% and 90%) and 100 in ten minutes. Check the account's Email Sending usage and the sending Workers before resuming bulk mail. Operator mail uses its own reserve and cannot trigger these signals.
* A new Ownkey checkout with confirmed Polar payment evidence raises an operator alert if no license is available after 15 minutes. The check uses recorded payments and signed paid events awaiting fulfillment. A repeat opening follows the one-hour cooldown. A recovery notice goes out when no checkout is still waiting past the grace period.
* All alert checks and DLQ observations stay off until the environment has both queue bindings, the Worker name, a valid sender and operator inbox, the owning Cloudflare account ID and a dedicated read-only Account Analytics token. Production CI supplies the inbox, account ID and token as Worker secrets. Staging uses its own Worker secrets. Invocation logs and Logpush stay off.
* Operator email uses fixed text and aggregate counts, logged through `log()`. Private R2 checkpoints under `ops/alerts/` group repeats by signal with a one-hour cooldown. After three consecutive delivery failures for a signal, the Cron waits one hour, then two, then four between attempts. Runtime errors retry after 30 minutes to match the analytics window. Other signals keep their own schedule. The Cron looks back at most 24 hours for failed provider events and DLQ arrivals. See the [email guide](../docs/email.md) for seller and customer email.

## Configure delivery

For production, set the GitHub Actions secrets `ALERTS_EMAIL_TO` and
`ALERTS_CF_ANALYTICS_TOKEN`. Give the analytics token Account Analytics Read on
the Worker account. The CI deploy uses its existing `CLOUDFLARE_ACCOUNT_ID` to
set the encrypted Worker binding `ALERTS_CF_ACCOUNT_ID`. All three values go
through Wrangler’s protected secrets file when the inputs are present. CI
validates the inbox and account ID before deploying.
Wrangler carries existing encrypted bindings forward on later deploys.
Configure Email Sending for the Worker’s existing `EMAIL_FROM` sender.
To stop production alerts, remove the inbox secret from GitHub Actions and
delete the corresponding Worker secret.

For an isolated staging Worker, provide the three alert inputs as encrypted
Worker secrets outside Git.

## Verify a payment processing failure in a temporary staging Worker

1. Use a disposable Worker with a fresh D1 database and R2 bucket and isolated
   queues. Apply the Worker migrations. Bind `DB`, `FILES`, `EVENTS`,
   `EMAIL_QUEUE`, `ALERTS_PROVIDER_DLQ`, `ALERTS_EMAIL_DLQ`, and the hosted
   `EMAIL` service. Export `EmailQuota` and bind `EMAIL_QUOTA` to a fresh SQLite Durable Object
   namespace as in the staging configuration. Give the temporary Worker its own `CREDENTIALS_KEY`
   (32 random bytes encoded as base64) and `DOWNLOAD_HMAC_KEY` (at least 32
   characters). Supply these and the alert secrets outside Git. Set `EMAIL_FROM`
   to the authorized sender, set `ENVIRONMENT=staging`, and set
   `ALERTS_CF_WORKER_NAME` to the temporary Worker’s name. Keep invocation
   logs and Logpush off.
2. Export the real `queue` and `scheduled` handlers from
   `apps/worker/src/queues.ts` in the disposable entry point. Give it the same
   ten-minute Cron. For a uniquely named physical provider queue, call the
   real handler with the delivery’s messages and its `queue` set to
   `ownkey-events-staging`. Forward acknowledgement and retry methods to
   the original batch. The entry point needs no HTTP diagnostic route.
3. In the temporary D1 database, create a synthetic seller, brand and Polar
   sandbox connection. Insert a `pending` provider event with that connection,
   `type = 'order.paid'` and `body = 'null'`. Send `{ eventId }` to the isolated
   provider queue. The real handler should change the row to `failed` with one
   attempt. Check this state before the next Cron tick.
4. After the next Cron tick, confirm one email with subject
   `Ownkey staging alert` and body
   `Found 1 failed provider event. Review Events in Ownkey.`
   Record delivery and the synthetic failure result without mailbox or
   credential values. Remove the temporary Worker and its isolated resources.

## Check production after CI deployment

Confirm the deployment commit through the existing public health check.
Run `node --import tsx scripts/check-production-alerts.mjs` with
`CLOUDFLARE_ACCOUNT_ID` and a separate read-only Worker metadata token in
`CLOUDFLARE_API_TOKEN`. The command retrieves Worker settings and prints
only a verdict for each check. A passing result confirms binding names and
types and disabled log collection. Verify inbox delivery in the temporary
staging Worker above.
