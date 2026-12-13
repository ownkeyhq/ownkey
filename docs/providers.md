# Adding a payment provider

Ownkey keeps keys, activations, customers and releases. A payment provider takes the money and
sends events. Everything Ownkey asks of a provider goes through one adapter, so adding Stripe,
Paddle Billing, Dodo or Creem means writing one adapter and its tests, not editing the callers.

This guide is the path from an empty adapter to a provider that sells, renews, cancels and
refunds in a sandbox. [SPEC.md](../SPEC.md) section 10 holds the contract and the capability table
per provider. Account-specific facts such as vendor ids and live webhook URLs stay in the tracker.

## The adapter

The interface is `ProviderAdapter` in
[`packages/core/src/providers/adapter.ts`](../packages/core/src/providers/adapter.ts). Callers get
one with `adapterFor(connection)`, which looks up `connection.provider`. Each provider's adapter
lives in `packages/core/src/providers/<provider>/adapter.ts` and is added to the registry table in
`adapter.ts`.

Every capability is optional. A provider that cannot do something leaves the member out, and the
type makes each caller handle its absence. Never branch on `connection.provider` where a capability is called.
A provider string with no adapter gets an adapter with no capability. The `edd` import source
has only `dashboardLinks.order`.

| Member | What it does | Called by |
|---|---|---|
| `webhook.path` | Route segment: `POST /webhooks/<path>/<connection_id>` | `apps/worker/src/app.ts` |
| `webhook.mediaType` | Optional required `Content-Type`, refused with 400 otherwise | `apps/worker/src/webhooks.ts` |
| `webhook.accept` | Checks the signature and parses the body; returns the event to record, an acknowledgement, or a refusal | `apps/worker/src/webhooks.ts` |
| `webhook.apply` | Applies one stored event in the queue consumer and marks it processed | `apps/worker/src/queues.ts` |
| `checkout.kinds` | Which checkouts the provider opens: `new`, `renewal` | `createPlanCheckout`, `createRenewalCheckout`, dashboard flags |
| `checkout.price` | Returns the amount and currency the checkout charges (SPEC section 5, `ensurePrice`) | `packages/core/src/billing/checkouts.ts` |
| `checkout.create` | Opens a hosted checkout and returns its id, URL and expiry | `packages/core/src/billing/checkouts.ts` |
| `cancelAtPeriodEnd` | Stops a subscription's future charges: an active, past-due or paused one | `cancelOtherSubscriptions` in `packages/core/src/billing/follow-up.ts` |
| `moveNextCharge` | Moves the next charge to the license's `paid_until` and stores the new snapshot | `afterOrder` in `packages/core/src/billing/follow-up.ts` |
| `manage.pages`, `manage.link` | The provider pages the account offers for a subscription (`portal`, `update_payment`, `cancel`; none hides Manage), and the URL of one | `account.get`, `account.manageSubscription` |
| `manage.resumePage` | The page whose payment resumes a paused subscription; the account's Renew opens it instead of a checkout | `account.get` (`subscription.renew_page`) |
| `receipt.available`, `receipt.fetch` | Whether a payment without a stored receipt URL can get one, and the request that gets it | `account.get`, `account.receiptLink` |
| `dashboardLinks` | `order`, `subscription` and `customer`: the provider's seller dashboard address of one record, or null | `dashboardUrls` in `packages/core/src/providers/dashboard-links.ts` |
| `priceKey` | Which `provider_prices` column maps a plan: `product` (`external_product_id`) or `price` (`external_price_id`) | checkout offers, plan mappings, dashboard |
| `sharedAcrossBrands` | One provider account serves every brand of the seller, so any brand's plan maps to it | `plans.mapProviderPrice` and the other mapping operations |
| `subscriptionRules` | Provider quirks renewability must know: a hold after cancellation, past-due ending at the connection's close | `packages/core/src/billing/checkouts.ts` |

The dashboard reads `capabilities` from `connections.list`: `new_payments` and `renewals` come
from `checkout.kinds`, `price_mapping` from `priceKey`. They are derived, so they cannot disagree
with what the server does.

### Dashboard links

`payments.get`, `payments.list`, the customer payment lists, `customers.get` and `licenses.get`
return `order_dashboard_url`, `subscription_dashboard_url` or `dashboard_url`. The dashboard shows
each as "Open in <provider>" beside the external ID. `dashboardUrls` builds them through
`adapterFor(connection).dashboardLinks` with the connection's mode, its stored dashboard identifier
(`connections.external_store_slug`). Every ID is URL-encoded.

| Provider | Order | Subscription | Customer |
|---|---|---|---|
| Polar (`polar.sh`, sandbox `sandbox.polar.sh`) | `/dashboard/{slug}/sales/{order_id}` | `/dashboard/{slug}/sales/subscriptions/{subscription_id}` | `/dashboard/{slug}/customers/{customer_id}` |
| Paddle Classic (`vendors.paddle.com`, sandbox `sandbox-vendors.paddle.com`) | `/orders/detail/{order_id}` | `/subscriptions/customers/manage/{subscription_id}` | none |
| EDD (imported payments) | `https://{store host}/wp-admin/edit.php?post_type=download&page=edd-payment-history&view=view-order-details&id={order_id}`, only when the EDD connection has a host | none | none |
| Lemon Squeezy | none | none | none |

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

## 1. Connection inputs and their verification

A connection is one provider account for one brand, created with `connections.create`. A brand's
checkout connection is set with `brands.setCheckoutConnection`, which refuses only the
`paddle_classic` and `edd` providers by name, so exclude a provider without `checkout` there too.
Inputs:

- `provider`, added to the `provider` enum in `packages/core/src/ops/connections.ts`.
- `mode`, `live` or `sandbox`. The adapter picks the provider's sandbox host from it.
- `store_id`, the provider's account id, checked against a per-provider pattern in `storeShape`.
- `api_key`, sealed with the seller's credential key and never returned.
- A verification key: `webhook_secret` for HMAC-style signatures, `public_key` for RSA
  signatures. Add the provider to the check that refuses the wrong kind.

`connections.test` makes one read call with the stored credentials and returns the store name.
It is not part of the adapter yet: add a branch there for the new provider, because a provider
it does not name falls through to the Lemon Squeezy client and fails. It must use a timeout of a few seconds and return
`ok: false` on any provider error rather than throw. A provider that reports its default tax
behavior stores it in `connections.tax_behavior` (see section 5 below).

## 2. Webhooks and normalized events

Register one webhook endpoint per connection at
`https://<api origin>/webhooks/<path>/<connection_id>`. The shared handler refuses, in this
order: a malformed or unknown or closed connection (404), a wrong media type (400), a body over
1 MB (413). `accept` then refuses a bad signature (401) and a body that is not the provider's
event (400). A signed event Ownkey does not use is either recorded and ignored by `apply`
(Polar, Lemon Squeezy) or answered with `{ kind: "acknowledge" }` and not stored (Paddle
Classic, whose alerts also carry one-off receipts).

`accept` returns `{ kind: "record", eventId, type, body }`. The handler stores it in
`provider_events` and enqueues it (SPEC section 10, webhook flow). `eventId` must be the same on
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

Write the mapping as a table in SPEC.md section 10 under the provider's heading.

## 3. The API each capability calls

Document each call under the provider's SPEC heading with its endpoint and the fields Ownkey
sends.

- `checkout.create` passes the Ownkey checkout id in the provider's metadata field
  (`ownkey_checkout_id`), the buyer's email and Ownkey customer id when known, and a success URL
  built by the caller. Webhooks find the checkout through that metadata.
- `checkout.price` returns the amount the checkout charges, passed inline. It works only for a
  provider that repeats an inline price on every renewal. A provider that needs a catalog price
  for a locked amount (SPEC section 5) first needs `checkout.price` to become an asynchronous step
  that receives the plan and interval and caches the price in `provider_prices` with kind
  `locked`.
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
2. In Paddle set a default HTTPS payment link serving Paddle.js for that account and environment. Use the transaction ID in `_ptxn`. Set `checkout.settings.allowLogout` to `false` in `Paddle.Initialize()` so a buyer already attached to an Ownkey renewal cannot change the payment email. [Pass a transaction to Paddle.js](https://developer.paddle.com/build/transactions/pass-transaction-checkout/). Turn off buyer discount codes and automatic currency conversion so the buyer sees the fixed quote. Paddle excludes transactions created through the API from checkout recovery. [Checkout recovery](https://developer.paddle.com/build/checkout/checkout-recovery/). The page can use `ownkey_return` as Paddle.js `successUrl` after checking HTTPS and comparing the URL's origin and path to the brand's configured Ownkey purchase and account destinations. Keep any other return values out of the redirect. In sandbox use `Paddle.Environment.set("sandbox")` before initialization. [Default payment link](https://developer.paddle.com/build/transactions/default-payment-link/), [success redirects](https://developer.paddle.com/build/checkout/handle-success-post-checkout/), [automatic currency conversion](https://developer.paddle.com/api-reference/settings/get-currency-conversions/).
3. In Ownkey add Paddle Billing, choose Test, enter the account ID and API key, then run Test. Use the displayed `/webhooks/paddle-billing/{connection_id}` URL as a Paddle notification destination for the events in SPEC section 10. Set its signing secret on the connection before taking payments. Map each Ownkey plan to its Paddle product ID (`pro_…`) and select the brand's checkout connection. [Signature verification](https://developer.paddle.com/webhooks/about/signature-verification/), [inline transaction prices](https://developer.paddle.com/build/transactions/bill-create-custom-items-prices-products/).
4. Run section 6. Start with one purchase, then let its subscription charge again and compare both pre-tax amounts and currencies against the locked price. Test an early renewal on the same key and verify the move to `paid_until` does not charge or create a credit. Open the portal and invoice links as the buyer. Refund the renewal, replay the paid and refund events, and verify that only the refunded period is voided. Test a partial refund before completing the rest, a declined payment, a pause and resume, and cancellation of a paused or past-due subscription. Check that the prior invoice or draft can no longer collect before a replacement takes payment. [Change billing dates](https://developer.paddle.com/build/subscriptions/change-billing-dates/), [portal sessions](https://developer.paddle.com/build/customers/integrate-customer-portal/), [transaction invoices](https://developer.paddle.com/api-reference/transactions/get-transaction-invoice/).

Paddle refunds and subscription cancellation are separate operations. Record and approve the refund first. Ownkey then cancels the subscription immediately for a full refund or confirmed chargeback. Paddle can schedule cancellation for the next period, and requires immediate cancellation for a paused subscription. Ownkey also cancels past-due subscriptions immediately so Paddle stops retrying them. A canceled subscription needs a new checkout. A paused subscription needs a seller or API resume, and a past-due buyer can update their payment method in the portal to recover the outstanding charge. Paddle keeps subscriptions and transactions in its own system. [Cancellation](https://developer.paddle.com/build/subscriptions/cancel-subscriptions/), [pause](https://developer.paddle.com/build/subscriptions/pause-subscriptions/), [payment details](https://developer.paddle.com/build/subscriptions/update-payment-details/).

Paddle sends lifecycle snapshots and transaction events independently. Treat `transaction.completed` as the paid fact, use the subscription's `updated_at` for snapshots, and wait for an approved adjustment before applying a refund. `GET /settings/tax` reports the account default. The checkout uses `external` on its inline price so tax is added on top. Reports and webhook reconciliation use total minus tax after discounts, with credits recorded as part of how Paddle settled that total. [Transaction events](https://developer.paddle.com/webhooks/transactions/transaction-completed/), [adjustments](https://developer.paddle.com/webhooks/adjustments/adjustment-created/), [tax settings](https://developer.paddle.com/api-reference/settings/get-tax-settings/).

The invoice endpoint returns an expiring PDF URL. In sandbox, Paddle can return a signed URL under `https://s3.us-east-1.amazonaws.com/paddle-sandbox-invoice-service-pdfs/invoices/`. Ownkey accepts that exact host and path prefix for sandbox connections. [Transaction invoices](https://developer.paddle.com/api-reference/transactions/get-transaction-invoice/).

### Paddle Classic

Paddle no longer opens Classic accounts, so Ownkey supports Classic for the subscriptions an
existing store already has. A Classic connection takes renewals of licenses it already billed and
manages their subscriptions. It takes no new purchases, and a brand cannot choose it as its
checkout connection.

Classic has no buyer portal. It gives each subscription its own update-payment and cancel pages.

Use the Classic Transactions report and verified subscription payment to import missing EDD
history with `connections.importPaddleClassicPayment`. The operation records Total minus Tax and
the reported Tax in minor units. It creates no paid period. Use
`connections.fillPaddleClassicPaymentTax` when the exact report order matches the EDD payment's
license and currency within two days and the payment has no tax recorded. Supply Total minus
Tax as the amount. If the payment stores Total and Tax is positive, the operation corrects the
stored amount to Total minus Tax. It returns `refunds_exceed_corrected_amount` if live refunds
and archived adjustments together exceed the corrected amount.
The order evidence retains the original gross amount for exact EDD import replays.
Archive verified refunds and chargebacks with `connections.importPaddleClassicAdjustment`.
Supply the EDD order ID for EDD payments and the exact Classic order ID for both payment sources.
The Refunds and Disputes reports name an adjustment of a subscription's first payment by the bare
checkout order number, while the Transactions report names the same order `<number>-<payment id>`.
Match such an adjustment to the transaction with that prefix and the same order date.
Skip refunds that only return the order tax. The archive leaves license access unchanged.

- `manage.link` posts `vendor_id`, `vendor_auth_code` and `subscription_id` to
  `/api/2.0/subscription/users` and returns the row's `update_url` or `cancel_url`. Without a
  `state` filter the call lists active, past-due, trialing and paused subscriptions, never
  deleted ones. Errors come back as HTTP 200 with `success: false`.
- `cancelAtPeriodEnd` posts the same three fields to `/api/2.0/subscription/users_cancel`.
  Classic has no scheduled cancel: the subscription turns `deleted` at once and Paddle charges
  nothing more. Its `subscription_cancelled` alert carries `cancellation_effective_date`, the
  end of the paid period, which Ownkey stores as `current_period_end`. When the call fails, a
  subscription that `subscription/users` lists with `state=deleted` counts as canceled.
- Updating the card on a subscription paused after failed payments makes Paddle charge it at
  once and reactivate it. `manage.resumePage` is `update_payment`, so Renew on a paused
  subscription opens that page and no pay link is offered.
- `checkout.create` (renewals only) posts `product_id` (the Classic subscription plan id from the
  plan's `external_price_id`), `prices[0]` and `recurring_prices[0]` as `USD:17.00`,
  `trial_days=0`, `quantity_variable=0`, `discountable=0`, `customer_email`, `passthrough`
  `{"ownkey_checkout_id":"chk_…"}`, `return_url` and `expires` (`YYYY-MM-DD`, two days ahead) to
  `/api/2.0/product/generate_pay_link`. The answer is `{ success: true, response: { url } }`;
  Classic returns no checkout id, so `checkouts.external_checkout_id` stays null and the expiry
  is midnight UTC of the `expires` date.
- The `subscription_created` and initial `subscription_payment_succeeded` alerts carry
  `passthrough`; the stored event keeps only the validated checkout id. A payment alert for a
  renewal checkout records the payment under its `order_id`, locks the checkout's price, and runs
  `afterOrder`, which cancels the license's other subscriptions and calls `moveNextCharge`.
- `moveNextCharge` lists the next unpaid payment with `/api/2.0/subscription/payments`
  (`is_paid=0`, rows carry `id` and `payout_date`) and moves it with
  `/api/2.0/subscription/payments_reschedule` (`payment_id`, `date`). Classic dates have no time,
  so the charge lands on the `paid_until` date. A `success: false` answer is logged and the move
  skipped; no answer, or no unpaid payment listed yet, retries.
- One vendor account serves every brand of the seller (`sharedAcrossBrands`).
- Tax. Ownkey stores Classic amounts before tax: `sale_gross` minus `payment_tax` from the alert,
  and EDD's order total minus its tax for imported history. The pay-link price follows the vendor
  account's sales tax setting (Paddle's "Do you support tax inclusive/exclusive pricing?" help
  article): with tax added on top, the buyer pays the price plus tax and the amount before tax
  equals the price; with tax included, tax comes out of the price. Ownkey locks the checkout's
  price, not the recorded amount, so an inclusive account does not lower the price at every
  renewal. Ownkey cannot read the setting through the API, so check it in the Classic dashboard
  before the first live renewal.

Sources: the Classic Subscription API reference (List Users, Cancel User, List Payments,
Reschedule Payment), the Product API reference (Generate Pay Link), the
`subscription_cancelled` alert reference and the payment failures guide on classic.paddle.com.

## 4. Idempotency keys

- Events: `(connection_id, external_event_id)` in `provider_events`. A processed duplicate is
  answered 200 and dropped.
- Payments: `(connection_id, external_payment_id)`. Refunds: `(connection_id,
  external_refund_id)`. A payment or refund applies once whatever the event order.
- Checkouts: the Ownkey checkout id in provider metadata. A license has at most one open renewal
  checkout, reused while it is fresh.
- Subscriptions: `(connection_id, external_subscription_id)`. Snapshots apply only when newer than
  `provider_updated_at`.
- Provider API writes that create something, such as a catalog price, use the provider's
  idempotency header when it has one, keyed by the Ownkey row id.

## 5. Money and tax

Amounts are integers in minor units with an ISO currency code (`minorUnits` and `currencyCode` in
`packages/core/src/providers/money.ts`). Convert a provider's decimal strings at the boundary and
refuse amounts that do not convert exactly. Record the payment's gross amount, tax and fee when
the provider reports them. A license's locked renewal price is the amount before tax.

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
   payment, one license, one period and the key email.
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
the sandbox, and record each answer in the provider's subsection under section 3:

- Does a refund cancel the subscription, or does the subscription keep charging until it is
  canceled on its own? Lemon Squeezy keeps it.
- Does a cancellation end the subscription at once or at the end of the paid period, and can
  the API choose? Paddle Classic deletes it at once.
- Can a canceled subscription be restarted, or does the buyer need a new checkout?
- Does updating the card on a paused or past-due subscription charge it at once?
- Is there a buyer portal, or only per-subscription pages?
- Are prices tax-inclusive or is tax added on top, and can the API read that setting?
- Which events arrive for each of these, and in which order?

Then run one live renewal in production for a small amount on a test license, refund it and
cancel the new subscription. Check the payment, the added period, the refund voiding it, and
the subscription's final state. Watch what the buyer sees when the checkout returns before the
webhook has landed.

Then add the provider to SPEC.md section 10, both its capability table row and its own heading,
and run `pnpm ci:local`.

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
product ID and its plan against the store's cutover records. Read the plan's current `new`
mapping and revision with `plans.list`. Then call `plans.rememberPolarProduct` as an admin
with the plan ID, the current mapping ID and revision, the earlier `external_product_id`,
and `dry_run: true`.

A dry run returns `would_add` or `already_mapped`. For `would_add`, repeat with
`dry_run: false` to add the link. Further calls return `already_mapped`. If the operation
reports a changed revision, read the current mapping again. If it reports a product mapped
to another plan, verify the earlier product and plan before proceeding.
