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

See the [renewal reminder schedule and eligibility rules](../../../../docs/email.md#renewal-reminders).

## Delivery tracking

`emails.status = 'sent'` means Cloudflare took the email. What the recipient's server did with it arrives later as Email Sending events on the `ownkey-email-events-{env}` queue. The consumer folds them into `email_deliveries`, one row per Cloudflare message id, linked to the email once the send returns that id. An event can come first, repeat or arrive out of order and the row ends up the same. Events for mail without an `emails` row, such as signup links and operator alerts, keep a row with no `email_id`. The recipient, sender and subject of an event are never stored or logged, and addresses are removed from the stored reason.

Create the queues once, before the first deploy that consumes them:

```sh
scripts/provision.sh resources
```

Subscribe the production queue to every domain production sends from, the shared one and each first-party `updates.` subdomain. `wrangler email sending list` prints the domains, and the zone id is on the zone's overview page. A domain that is already subscribed is left alone.

```sh
scripts/provision.sh email-events updates.example.com <zone id>
```

Staging has no `send_email` binding and shares the sending domains with production, so its queue gets no subscription: production recipients must not reach staging. Cloudflare starts sending events a minute or two after a subscription is created. [Event reference](https://developers.cloudflare.com/email-service/reference/event-subscriptions/).
