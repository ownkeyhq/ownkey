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

The 03:00 UTC cron queues renewal notices 30, 7, and 1 day before the paid period ends and 1 and 30 days after. A late provider cancellation queues its own notice in the provider event batch. The stale-email sweep republishes rows after a queue publication failure. The outbox deduplicates each step per license period and delivery allows one renewal notice per license on a UTC day. Delivery checks the current period, billing eligibility, recipient, and opt-out before it sends.
