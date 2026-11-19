# Email sender identity

`deliverEmail` loads the brand using the seller and brand IDs from the queued `emails` row. Branded license and sign-in messages use the deployment's `EMAIL_FROM` mailbox, the brand's `name` as the display name, and `from_email` as `Reply-To` when configured. A dashboard sign-in without a brand uses the Ownkey display name.

## First-party domains

The Worker supplies one `EMAIL_FROM` per environment through `mailOf`. The `EMAIL` binding in `wrangler.jsonc` has no sender allowlist. The seller-facing brand operations accept `domain`, `from_email`, and `from_name` as editable metadata. The repository has no verified first-party sender assignment.

Once Cloudflare confirms the sender domains, add an operator-managed configuration entry for each approved `(sellerId, brandId)` pair with its verified From mailbox. Resolve it after the seller-scoped brand lookup, before the shared mailbox fallback. Staging and production each need their own verified entries.

Onboard the shared domain and each approved first-party domain in the Cloudflare account that owns the binding. Check the Email Sending status and the sending DNS records for MX, SPF, DKIM, and DMARC. Restrict the binding with `allowed_sender_addresses` and keep first-party entries disabled until these checks pass. [Cloudflare domain verification](https://developers.cloudflare.com/email-service/configuration/domains/#verify-email-sending-records), [send binding restrictions](https://developers.cloudflare.com/email-service/configuration/send-bindings/).

## Renewal reminders

When OWNKEY-155 adds `renew_reminder`, enqueue an `emails` row with the license's seller and brand IDs and a dedupe key for the period. Add its content to `render` and send it through `deliverEmail` so the reminder inherits the same sender selection, reply address, and queue retry behavior.
