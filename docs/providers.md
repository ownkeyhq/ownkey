# Adding a payment provider

Use the [payment integration reference](provider-reference.md) for existing provider behavior.
Use this guide to implement a new adapter and verify it in the provider's sandbox. See the [provider setup guide](https://ownkey.dev/docs/payment-providers-kzxty)
for seller-facing instructions.

## The adapter

The interface is `ProviderAdapter` in
[`packages/core/src/providers/adapter.ts`](../packages/core/src/providers/adapter.ts). Callers get
one with `adapterFor(connection)`, which looks up `connection.provider`. Each provider's adapter
lives in `packages/core/src/providers/<provider>/adapter.ts` and is added to the registry table in
`adapter.ts`. Webhook intake and apply, checkout, cancellation, next-charge changes,
management links and receipts go through the adapter. Credential setup, connection tests,
imports, reconciliation, and provider switch tools use the provider client directly.

Every capability is optional. A provider that cannot do something leaves the member out, and the
type makes each caller handle its absence. Never branch on `connection.provider` where a capability is called.
A provider string with no adapter gets an adapter with no capability. The `edd` import source
has only `dashboardLinks.order`.

The adapter type lists the available members. The dashboard reads `connections.list`, which
gets `new_payments` and `renewals` from `checkout.kinds` and `price_mapping` from `priceKey`.
The latter chooses whether a mapping uses `external_product_id` or `external_price_id`.
Use `sharedAcrossBrands` when one provider account can serve every brand of the seller.

### Dashboard links

`payments.get`, `payments.list`, the customer payment lists, `customers.get` and `licenses.get`
return `order_dashboard_url`, `subscription_dashboard_url` or `dashboard_url`. The dashboard shows
each as "Open in <provider>" beside the external ID. `dashboardUrls` builds them through
`adapterFor(connection).dashboardLinks` with the connection's mode, its stored dashboard identifier
(`connections.external_store_slug`). Every ID is URL-encoded.

Polar's slug is read from `GET /v1/organizations/{id}` when the connection is created and each
time it is tested, so a renamed organization is picked up by a test. A Polar connection made
before the column existed gets it on the first read that needs it (`dashboardLinks.needsStoreSlug`),
retried at most every 10 minutes per Worker isolate. Without a slug there is no Polar link and the
read still succeeds. In the payment drawer the Provider value links to the order.

Use `connections.setEddDashboardHost` with a connection ID and a hostname to set the
EDD store host. An imported EDD payment with a Paddle Classic order reference uses
Paddle Classic as its provider and links to that order. Its payment detail identifies
EDD as the import source and retains the imported identifiers.

To add links for a provider, open one record of each kind in its seller dashboard, confirm the
address holds only the record's ID and values the connection already stores, and add the
`dashboardLinks` members with a unit test that asserts one literal URL per template, sandbox
included. Leave a member out when the provider has no stable address for that record. Never
guess a template.

## Capability reference

| Capability | Polar | Paddle Billing | Stripe | Lemon Squeezy | Paddle Classic |
|---|---|---|---|---|---|
| Checkout metadata | `metadata` | `custom_data` | `metadata` | `custom_data` on supported events | `passthrough` |
| Inline recurring price | `prices` on a product | yes | Billing uses inline prices. Managed Payments uses catalog prices | `custom_price` | pay link |
| Move next charge | `current_billing_period_end` | `next_billed_at` | `trial_end` for classic billing | unavailable | `payments_reschedule` |
| Cancel at period end | yes | yes | yes | yes | immediate only |
| Link known customer | `external_customer_id` | `customer_id` | `customer` | email | email |

## 1. Connection inputs and their verification

A connection is one provider account for one brand, created with `connections.create`. A brand's
checkout connection is set with `brands.setCheckoutConnection`. Ensure it refuses a provider
without new-checkout support.
Inputs:

- `provider`, added to the `provider` enum in `packages/core/src/ops/connections.ts`.
- `mode`, `live` or `sandbox`. The adapter picks the provider's sandbox host from it.
- `store_id`, the provider's account id, checked against a per-provider pattern in `storeShape`.
- `api_key`, sealed with the seller's credential key and never returned.
- A verification key: `webhook_secret` for HMAC-style signatures, `public_key` for RSA
  signatures. Add the provider to the check that refuses the wrong kind.

`connections.test` makes one read call with the stored credentials and returns the store name.
Add the credential check for the new provider in `connections.test`. Use a timeout of a few
seconds and return `ok: false` on provider errors. Store a reported default tax behavior in
`connections.tax_behavior` (section 5).

## 2. Webhooks and normalized events

Register one webhook endpoint per connection at
`https://<api origin>/webhooks/<path>/<connection_id>`. The shared handler refuses, in this
order: a malformed or unknown or closed connection (404), a wrong media type (400), a body over
1 MB (413). `accept` then refuses a bad signature (401) and a body that is not the provider's
event (400). A signed event Ownkey does not use is either recorded and ignored by `apply`
(Polar, Lemon Squeezy) or answered with `{ kind: "acknowledge" }` and not stored (Paddle
Classic, whose alerts also carry one-off receipts).

`accept` returns `{ kind: "record", eventId, type, body }`. The handler stores it in
`provider_events` and enqueues it using the queue flow below. `eventId` must be the same on
every redelivery: the provider's event id when it sends one (Polar `webhook-id`, Paddle Classic
`alert_id`), otherwise a hash of the raw body (Lemon Squeezy). Strip anything from `body` that
must not be stored, such as signed account links.

`apply` maps provider events to Ownkey's normalized events: `payment.succeeded` (kind `new`,
`renewal` or `upgrade`), `refund.created`, `chargeback.created`, `subscription.updated`,
`subscription.migrated`, `customer.updated`. It returns nothing. It writes in one D1 batch that
ends with `marks.processed()`, or `marks.failed(reason)` for an event that can never apply. Throw
`PermanentError` for a body that will never parse; any other error retries with backoff. Map
every event the provider sends for:

- a paid order and a paid renewal, with the provider's payment id;
- a refund and a chargeback of a payment;
- a subscription created, updated, canceled, resumed, paused, past due and ended, with the
  provider's update time so an older snapshot never overwrites a newer one.

After signature verification, intake inserts the event as `pending`. A duplicate of a
`processed` event is acknowledged. A duplicate of a `pending` or `failed` event is
enqueued again. Intake sends the event ID to the queue before replying HTTP 200. If the
send fails, intake returns HTTP 500 for the provider to retry. The consumer applies the
event and marks it processed in the same D1 batch. After the last retry, the dead-letter
consumer marks the event failed. The ten-minute scheduler re-enqueues events still
pending after ten minutes. The dashboard lists failed events with Replay.

Record each provider's supported events and their effects in the
[integration reference](provider-reference.md).

A seller with [trial limits](billing.md#trial-limits) can get HTTP 429 with `Retry-After: 600` for an
event that does not fit its allowance. Nothing is stored then. Stripe retries for three days, Paddle
Billing for two, and Paddle Classic for three. Polar waits for `Retry-After` between its ten attempts,
and the allowance takes about 170 events in that time. Lemon Squeezy stops after about 30 seconds;
resend the event from its webhook settings.

## 3. The API each capability calls

Record checkout, renewal, and recovery constraints in the [integration reference](provider-reference.md).

- `checkout.create` passes the Ownkey checkout id in the provider's metadata field
  (`ownkey_checkout_id`), the buyer's email and Ownkey customer id when known, and a success URL
  built by the caller. Webhooks find the checkout through that metadata.
- `checkout.price` returns a quote that preserves the license's locked base amount and currency.
  Verify that the provider repeats the amount on subsequent charges. See [locked renewal prices](licensing.md#locked-renewal-price) for providers
  that require a catalog price.
- `cancelAtPeriodEnd` stops every future charge without a refund and without touching the
  license's `paid_until`. Prefer the provider's cancel at period end. It receives active,
  past-due and paused subscriptions, because a paused one charges again when it resumes; map a
  provider's own pause to `paused` only when the provider can cancel a paused subscription.
  The call must succeed when it runs again after a cancellation the provider already applied,
  because the queue retries the whole follow-up.
- `moveNextCharge` stores the snapshot the provider returns, so the account shows the new date.
- `manage.link` returns a URL the buyer opens at click time for the requested page. Read it
  from the provider on each request, because portal and update links expire. Accept only an
  HTTPS URL on the provider's own host.
- `receipt.fetch` throws `Refusal("receipt_pending", ..., 409)` while the provider prepares a
  receipt and `Refusal("not_found", ..., 404)` when there will be none.

Provider URLs, keys, auth codes and signed links never reach `log()` arguments (rule 14).

### Paddle Billing

1. Use an isolated Paddle Billing sandbox. The account ID starts with `slr_`. The server key needs `account.read`, `checkout_settings.read`, `currency_conversion.read`, `customer.read`, `customer.write`, `address.read`, `transaction.read`, `transaction.write`, `subscription.read`, `subscription.write` and `customer_portal_session.write`. `tax_settings.read` lets Ownkey display the account's default tax mode. Use a separate public Paddle.js client token for the checkout page. [Authentication and permissions](https://developer.paddle.com/api-reference/about/permissions/), [sandbox](https://developer.paddle.com/sdks/sandbox/).
2. In Paddle set a default HTTPS payment link serving Paddle.js for that account and environment. Use the transaction ID in `_ptxn`. Set `checkout.settings.allowLogout` to `false` in `Paddle.Initialize()` so a buyer already attached to an Ownkey renewal cannot change the payment email. [Pass a transaction to Paddle.js](https://developer.paddle.com/build/transactions/pass-transaction-checkout/). Turn off buyer discount codes and automatic currency conversion so the buyer sees the fixed quote. Paddle excludes transactions created through the API from checkout recovery. [Checkout recovery](https://developer.paddle.com/build/checkout/checkout-recovery/). The page can use `ownkey_return` as Paddle.js `successUrl` after checking HTTPS and comparing the URL's origin and path to the brand's configured Ownkey purchase and account destinations. Keep any other return values out of the redirect. When Paddle.js reports `checkout.error`, link the buyer to the same URL: the transaction of a renewal is canceled once its license changes plan, and the account offers a new one. In sandbox use `Paddle.Environment.set("sandbox")` before initialization. [Default payment link](https://developer.paddle.com/build/transactions/default-payment-link/), [success redirects](https://developer.paddle.com/build/checkout/handle-success-post-checkout/), [automatic currency conversion](https://developer.paddle.com/api-reference/settings/get-currency-conversions/).
3. In Ownkey add Paddle Billing, choose Test, enter the account ID and API key, then run Test. Use the displayed `/webhooks/paddle-billing/{connection_id}` URL as a Paddle notification destination for the [supported Paddle Billing events](provider-reference.md#paddle-billing). Set its signing secret on the connection before taking payments. Map each Ownkey plan to its Paddle product ID (`pro_…`) and select the brand's checkout connection. [Signature verification](https://developer.paddle.com/webhooks/about/signature-verification/), [inline transaction prices](https://developer.paddle.com/build/transactions/bill-create-custom-items-prices-products/).
4. Run section 6. Start with one purchase, then let its subscription charge again and compare both pre-tax amounts and currencies against the locked price. Test an early renewal on the same key and verify the move to `paid_until` does not charge or create a credit. Open the portal and invoice links as the buyer. Refund the renewal, replay the paid and refund events, and verify that only the refunded period is voided. Test a partial refund before completing the rest, a declined payment, a pause and resume, and cancellation of a paused or past-due subscription. Check that the prior invoice or draft can no longer collect before a replacement takes payment. [Change billing dates](https://developer.paddle.com/build/subscriptions/change-billing-dates/), [portal sessions](https://developer.paddle.com/build/customers/integrate-customer-portal/), [transaction invoices](https://developer.paddle.com/api-reference/transactions/get-transaction-invoice/).

The invoice endpoint returns an expiring PDF URL. The exact host `s3.us-east-1.amazonaws.com`
and path prefix `/paddle-sandbox-invoice-service-pdfs/invoices/` are allowed only for sandbox
connections. [Transaction invoices](https://developer.paddle.com/api-reference/transactions/get-transaction-invoice/).

### Stripe

1. In a Stripe sandbox create a restricted key for the account. Grant account, customer, charge, payment intent and invoice reads, Checkout Session and customer portal writes, and subscription reads and writes. Grant price reads and, for Managed Payments, price writes so Ownkey can create a locked price. Stripe Tax settings read access lets Ownkey detect active Stripe Tax on a Billing connection. Verify the permissions through the sandbox before reusing them in live mode.
2. In Ownkey open Settings → Connections, add Stripe, choose Test and enter the Stripe account ID and restricted key. Choose Stripe Billing if you handle taxes, or Managed Payments if you activated it for this account and want Stripe to handle eligible taxes. Billing enables Stripe Tax when the connection can verify that the account has activated it. Save the connection and use Test connection to verify the account. [Stripe setup](https://docs.stripe.com/payments/managed-payments/set-up), [tax coverage](https://docs.stripe.com/payments/managed-payments/tax-compliance).
3. In Stripe Workbench add the connection's Webhook URL as a snapshot event destination for the account. Set the API version to `2026-11-18.endive` and select the [supported Stripe events](provider-reference.md#stripe-billing-and-managed-payments). Add the signing secret in the connection's Credentials section. Configure Stripe's Customer Portal for subscription management and payment methods. Use Stripe's default hosted domains for Checkout, the portal and receipts. Leave portal plan changes off when Ownkey is responsible for controlling entitlements. [Stripe webhooks](https://docs.stripe.com/webhooks), [portal configuration](https://docs.stripe.com/customer-management/configure-portal).
4. In the product's Plans section, add a provider price for each plan using its Stripe price ID (`price_…`). For Managed Payments, use a price on a product with an eligible tax code. In Settings → Brands choose this Stripe connection for checkout.
5. In each sandbox run the checkout, renewal and refund path in section 6. For Managed Payments, verify the hosted checkout identifies Stripe as the merchant of record, confirm the invoice carries the subscription's Ownkey metadata, and use an early renewal to check that the next charge reaches `paid_until` without a proration or duplicate charge. Use a mapped price that differs from the license's locked amount to exercise the cached catalog price. Confirm the next invoice uses that locked price. [Checkout Session API](https://docs.stripe.com/api/checkout/sessions/create), [invoice payments](https://docs.stripe.com/api/invoice-payment/list), [subscription update API](https://docs.stripe.com/api/subscriptions/update).

Stripe Billing uses inline prices on the product behind the mapped price. Managed Payments
uses the catalog path so the seller's existing product and tax code stay attached to the sale.
Its adaptive pricing can show a buyer a local currency at
Checkout. Ownkey locks the plan currency and amount when issuing the key. It records payment
and tax in the currency Stripe reports on the payment or invoice. An existing subscription
keeps its Stripe service when the seller adopts Managed Payments for new checkouts.
[Managed Payments Checkout changes](https://docs.stripe.com/payments/managed-payments/update-checkout).

Use one Stripe charge per subscription invoice. Ownkey accounts for any credit that was also
applied to the invoice when refunding that charge. Ownkey flags invoices funded by multiple
Stripe charges in Activity for review and leaves the license's paid period intact.
[Partial invoice payments](https://docs.stripe.com/invoicing/partial-payments).

If the first paid invoice after a trial never reached Ownkey, resend its event from Stripe
Workbench before replaying a later invoice in Ownkey's Activity. Stripe limits the window for
resending stored events. [Stripe webhook retries](https://docs.stripe.com/webhooks#manual-retries).

Stripe can reset a classic-billing subscription's anchor via a future `trial_end`. Existing
flexible subscriptions keep their Stripe charge schedule. Both still keep the full paid term in
Ownkey's ledger. Complete the sandbox early-renewal check before enabling either mode for
live payments. [Subscription billing cycle](https://docs.stripe.com/billing/subscriptions/billing-cycle).

### Paddle Classic

See [Paddle Classic](provider-reference.md#paddle-classic) for webhooks, checkout,
management and cancellation, and [historical payments and adjustments](provider-reference.md#historical-payments-and-adjustments)
for the backfill operations. Order evidence retains the original gross amount for exact EDD
import replays. Supply the EDD order ID when archiving an adjustment against an EDD payment and
the exact Classic order ID for either payment source.
The Refunds and Disputes reports name an adjustment of a subscription's first payment by the bare
checkout order number, while the Transactions report names the same order `<number>-<payment id>`.
Match such an adjustment to the transaction with that prefix and the same order date.

Classic does not expose its tax setting through the API. Check the vendor account's setting
before the first live renewal. See the Classic Subscription API, Product API and alert
references on [classic.paddle.com](https://classic.paddle.com/).

## 4. Idempotency keys

Apply each payment and refund once using the connection and external payment or refund ID,
independently of the webhook event ID. See [data uniqueness](architecture.md#data). For provider API writes that create
something, such as a catalog price, send the Ownkey row ID in the provider's idempotency header
when available.

## 5. Money and tax

Amounts are integers in minor units with an ISO currency code (`minorUnits` and `currencyCode` in
`packages/core/src/providers/money.ts`). Convert a provider's decimal strings at the boundary and
refuse amounts that do not convert exactly. Record the pre-tax amount and the payment's tax, fee and net proceeds when verified. A license's locked renewal price is the amount before tax.

A change that rewrites a stored payment amount can turn a partial refund into a full one, which
voids the payment's period and can disable the license. Test both orders of writing the refund
and the amount change, and the payment becoming fully refunded.

Record whether the connection's prices include tax. When they do, warn the seller where the
checkout price can lose tax, as Polar does through `connections.listPriceWarnings`.

## 6. Sandbox test path

Run every step against the provider's sandbox before a live connection, and cover each with a
worker test in `apps/worker/test` that fakes the provider API through `ctx.fetch` (see
`fakeProviders` in `apps/worker/test/polar.ts`) and signs webhooks as the provider does.

1. Connection. Create a sandbox connection, run `connections.test`, and register the webhook
   endpoint in the provider's sandbox dashboard.
2. Signature. A signed test event is recorded once; a tampered, unsigned or replayed one is
   refused or deduplicated.
3. Purchase. Map a plan, open `checkouts.createForPlan`, pay with a sandbox card, and check one
   payment, one license, one period and the key email. In production the key works, but a sandbox
   purchase opens no release files ([rule-12](../SPEC.md#rule-12)). Check downloads and updates on
   staging. On a plan with an interval, a manual period also opens them in production.
4. Renewal. Let the sandbox renew the subscription, or open `account.renew` on an expired
   license. Check one `renewal` payment, one added period on the same key, and the next charge
   at `paid_until`.
5. Cancellation. Renew the license through another connection and check that the old
   subscription is canceled at period end. Open the manage link from the account.
6. Refund. Refund the renewal in the sandbox and check that its period is voided and the payment
   shows the refund.
7. Replay. Deliver every event of steps 3 to 6 again and in a different order, and check that
   nothing changes.

Before the first live connection, answer these questions about the provider from its docs and
the sandbox, and record each answer in the provider's section in the [integration reference](provider-reference.md):

- Does a refund cancel the subscription, or does the subscription keep charging until it is
  canceled on its own? Lemon Squeezy keeps it.
- Does a cancellation end the subscription at once or at the end of the paid period, and can
  the API choose? Paddle Classic deletes it at once.
- Can a canceled subscription be restarted, or does the buyer need a new checkout?
- Does updating the card on a paused or past-due subscription charge it at once?
- Is there a buyer portal, or only per-subscription pages?
- Are prices tax-inclusive or is tax added on top, and can the API read that setting?
- Which events arrive for each of these, and in which order?

Before relying on a new integration for live renewals, run an authorized live renewal on a
test license, refund it, and cancel the new subscription. Check the payment, the added period, the refund voiding it, and
the subscription's final state. Watch what the buyer sees when the checkout returns before the
webhook has landed.

Update the capability table below and the provider's section in the [integration reference](provider-reference.md). Run `pnpm ci:local` from
a committed worktree.

## 7. Migrating a store onto Ownkey

A seller who switches to Ownkey brings licenses, payments and live subscriptions from another
system, such as Easy Digital Downloads with Paddle Classic. The import is not done until the
provider's own records agree with Ownkey.

1. Reconcile with the provider, not only with the old store. List every subscription in every
   state and every paid payment through the provider's API or its reports, and compare them
   with Ownkey per license: matched, amount differs, missing in Ownkey, present only in Ownkey.
   An importer that keeps only the payments it can verify from the old store's records drops
   real payments silently.
2. Map provider subscriptions to licenses through the old store's order and subscription
   references, not by email. Buyers change emails between the store and the provider, and one
   buyer can hold several licenses of the same product. Hold every ambiguous match.
3. Keep one amount rule across every path that writes a payment: live webhooks, the importer,
   and any backfill. Ownkey stores the amount before tax and the tax beside it. Check what each
   source reports (gross, subtotal, total minus tax) and test that the renewal price taken from
   an imported payment equals what the buyer agreed to pay before tax.
4. Store at import what later decisions need. A renewal-routing rule that asks which provider
   took the last payment fails when the importer read the gateway and dropped it.
5. Map every renewable plan to the provider's plan or price before renewals open. Read the
   provider's ids from its API or dashboard; old stores often created one provider plan per
   price, so pick one per Ownkey plan and override the price at checkout.
6. Before opening Renew on imported licenses, list the provider's subscriptions that can still
   charge (active, past due, paused) and have no Ownkey subscription row. Renewing such a
   license elsewhere charges the buyer twice.
7. Show the imported license's real subscription state in the account from the start, and order
   any import hold after the subscription checks, so a hold never hides a subscription that will
   renew by itself.
8. Read provider reports with care: check each report's default date range, and how it names an
   order in different reports (see the Paddle Classic subsection).
9. Write backfills as admin operations with exact provider evidence, idempotent on the
   provider's ids, with a dry run and a one-buyer canary before the full run, and rerun the
   reconciliation afterwards.

### Move Paddle Classic subscriptions to Paddle Billing

Follow section 7 using Paddle Classic's subscription and transaction exports and Paddle Billing's subscriptions, transactions and adjustments reports. Include every state and the full relevant date range. Join Paddle Billing's `subscription.import_meta.external_id` to the exact Paddle Classic subscription ID that Ownkey already linked to the license. Check seller, environment, customer and product references across the brands that share the Classic vendor. Email can help investigate a mismatch. When Paddle ports a subscription, check the new subscription on the same Ownkey key with its locked price and paid-through date before leaving the Classic connection. Reconcile unmatched, ambiguous and conflicting entries in the match queue, and verify the before-tax renewal amount and currency against the provider reports. Keep Renew closed on affected licenses until every subscription that can still collect is accounted for. The port carries subscriptions into Paddle Billing. Reconcile older Classic payments and adjustments against Classic's reports. [Paddle porting guide](https://developer.paddle.com/migrate/paddle-classic/start/port-data/), [Paddle reports](https://developer.paddle.com/build/reports/).

### Restore an earlier Polar product mapping

For a Polar product replaced before Ownkey kept the link automatically, verify the earlier
product ID and its plan against the store's verified migration records. Read the plan's current `new`
mapping and revision with `plans.list`. Then call `plans.rememberPolarProduct` as an admin
with the plan ID, the current mapping ID and revision, the earlier `external_product_id`,
and `dry_run: true`.

A dry run returns `would_add` or `already_mapped`. For `would_add`, repeat with
`dry_run: false` to add the link. Further calls return `already_mapped`. If the operation
reports a changed revision, read the current mapping again. If it reports a product mapped
to another plan, verify the earlier product and plan before proceeding.
