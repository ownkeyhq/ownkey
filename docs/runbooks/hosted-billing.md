# Hosted seller billing

Ownkey sells its hosted plans through its own Polar organization. The credentials here belong to that organization. Store connections that sellers create for their buyers have their own credentials and webhook URLs.

## Configuration

Use `SELLER_SIGNUP_ENABLED` to control registration in each deployment. Creating a hosted checkout needs both the flag and the billing configuration. Owners can still check an existing payment, and the billing portal, webhooks and tier advancement continue when registration closes.

Supply these three values together through the environment's release pipeline. Use the Polar sandbox organization for staging and the deployment's live Polar organization for production.

| Binding | Value |
| --- | --- |
| `HOSTED_POLAR_CATALOG` | JSON with `organization` set to the organization UUID and `products` keyed by `start`, `indie`, `grow`, `studio`, `pro`, `business`, `scale` and `scale_100k`. Each tier has a `month` and `year` product UUID. All 16 UUIDs must be distinct. |
| `HOSTED_POLAR_TOKEN` | Organization token with `products:read`, `checkouts:read`, `checkouts:write`, `subscriptions:read`, `subscriptions:write` and `customer_sessions:write`. |
| `HOSTED_POLAR_WEBHOOK_SECRET` | Standard Webhooks signing secret for the endpoint at `https://<api-origin>/webhooks/hosted-polar`. Use the 2026-10 payload version and send subscription created, updated, active, past due, canceled, uncanceled and revoked events. |

In Polar, give each product one active fixed USD price at the matching [hosted tier price](../../packages/core/src/billing/tiers.ts) and the configured cadence. The Worker reads the catalog price and cadence before creating a checkout or changing a subscription. Keep the products private and leave customer plan changes off in Polar. Self-service billing uses the portal for payment details, invoices and cancellation.

## Sandbox acceptance

1. Deploy staging from a clean tree with the sandbox configuration and enable registration only in the approved test environment. Create a synthetic seller and check that the 14-day trial starts without opening Polar or requesting a card.
2. Use a running synthetic trial. In Settings → Plan and usage, check that the owner sees the trial's end date, the price, and that payment is taken today, and that an admin sees no Subscribe button. Open checkout and confirm that Polar asks for the full price today and shows no trial. Leave it unpaid, and check that the trial and its date stay and that Resume checkout opens the same session.
3. Use an expired synthetic trial. In Settings → Plan and usage, open checkout. Verify both periods for the tier that covers the seller's valid keys. Open it again from another tab and confirm it returns the same quote until Polar expires that session.
4. Complete the checkout with Polar sandbox payment details. Wait for the signed subscription event and confirm that Plan and usage shows the paid storage quota, also when the trial has not ended yet. Repeat with webhook delivery paused and use Check payment to recover the subscription from Polar. Open Manage billing and verify that it opens the same account.
5. Use synthetic usage above the paid tier and run the daily job with a usage notice sent 30 or more days earlier. Check for one step up in the same billing period. In Polar, verify that the prorated adjustment is on the next invoice. Run the same daily job again and confirm that the adjustment appears once.
6. Exercise cancellation at the end of the sandbox period and verify that new release uploads stop when Polar revokes the subscription. Existing release downloads still follow their license rules. Revoke another subscription before its seller's trial date, and check that the seller is back in the trial until that date.
7. Restore the test environment's registration setting after the check.

[Polar checkout API](https://polar.sh/docs/api-reference/checkouts/create-session) · [Polar subscription API](https://polar.sh/docs/api-reference/subscriptions/update)
