# Operational alerts

## Configure delivery

Set `ALERTS_EMAIL_TO`, `ALERTS_CF_ACCOUNT_ID`, and `ALERTS_CF_ANALYTICS_TOKEN`
as encrypted Worker secrets in each environment. Give the analytics token Account
Analytics Read on the Worker account. Configure the Email Sending service for
the Worker’s existing `EMAIL_FROM` sender. Wrangler carries existing encrypted
secrets forward when CI deploys. Alerts start when all three secrets and the
configured bindings are valid. Remove the inbox secret to stop alerts.

## Verify a payment processing failure in a temporary staging Worker

1. Use a disposable Worker with a fresh D1 database and R2 bucket and isolated
   queues. Apply the Worker migrations. Bind `DB`, `FILES`, `EVENTS`,
   `EMAIL_QUEUE`, `ALERTS_PROVIDER_DLQ`, `ALERTS_EMAIL_DLQ`, and the hosted
   `EMAIL` service. Give the temporary Worker its own `CREDENTIALS_KEY`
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
