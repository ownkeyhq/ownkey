# Email sender identity

`deliverEmail` resolves the brand in the seller's account before selecting a sender. It uses the
brand's name as the From display name and `from_email` as Reply-To. Seller login and signup use the
shared `EMAIL_FROM` mailbox and the Ownkey display name.

## First-party domains

Set `BRAND_EMAIL_SENDERS` in the Worker environment after verifying the senders with Cloudflare.
The setting is a JSON object mapping each `sellerId/brandId` pair to its verified From mailbox,
such as `{"sel_example/brd_example":"downloads@example.com"}`. Use separate maps for staging
and production. In production the Deploy workflow takes the map from the GitHub Actions
`BRAND_EMAIL_SENDERS` secret. Removing that secret deploys an empty map. In staging, pass the
map as `BRAND_EMAIL_SENDERS` to `pnpm deploy:staging`. The shared `EMAIL_FROM` serves brands
without a configured address and remains the fallback if the map is unset or malformed.

Onboard the shared domain and each approved first-party domain in the Cloudflare account that owns the binding. Check the Email Sending status and the sending DNS records for MX, SPF, DKIM, and DMARC. Restrict the binding with `allowed_sender_addresses` and keep first-party entries disabled until these checks pass. [Cloudflare domain verification](https://developers.cloudflare.com/email-service/configuration/domains/#verify-email-sending-records), [send binding restrictions](https://developers.cloudflare.com/email-service/configuration/send-bindings/).

## Renewal reminders

The 03:00 UTC cron queues a `renew_reminder` 30 calendar days before the end of a renewable license and `license_expired` on the following UTC day. Each template gets one outbox row per license period. The stale-email sweep republishes rows if the initial queue publication fails. Delivery checks the current period, billing eligibility and recipient before it sends.
