# Payment and import integrations

This reference describes what existing integrations accept and how they apply payments and
subscription changes. Start with the [provider guide](providers.md) for adapter development and
sandbox setup.

## Changing provider

* A brand has one connection for new payments (`brands.checkout_connection_id`). Switching it changes
  where new purchases and renewals go. Nothing else moves.
* An old connection becomes `legacy`: it keeps receiving events for the subscriptions it still bills.
* When a provider connection is scheduled to close, the seller sets the connection's `closes_at`. The cutoff is part of [renewal eligibility](licensing.md#when-a-license-can-be-renewed) for subscriptions on that connection, regardless of payment method. These licenses enter the renewal reminder sequence in [the email guide](email.md#renewal-reminders).
* When a provider moves subscriptions in itself, Ownkey links them without the customer doing anything. Polar sends `subscription.migrated` with `provider` and `provider_subscription_id` (and no `subscription.created` or `subscription.active` for this path): Ownkey finds the old `subscriptions` row by that id, creates the new row with `migrated_from_id`, and keeps the same license. Automatic matching applies the same subscription eligibility rules as manual matching and excludes the predecessor that the migration replaces. Missing, ambiguous or conflicting matches go to `match_queue` with their candidates for a person to resolve. Email and product are only a suggestion there, never an automatic match.
* A person resolves an item by linking it to any license of the seller, a candidate or one found by key
  or email. The subscription then renews that license, linked to the old subscription when that one
  belonged to the same license. Linking the same item to the same license again changes nothing; linking
  it to another license, or to a license that another subscription will charge, is refused.

### Lemon Squeezy to Polar

* Polar's Lemon Squeezy migrator stops the Lemon Squeezy subscription first. Its `subscription_cancelled` starts the cancellation hold below. Polar activates its imported subscription and sends `subscription.updated` and `subscription.migrated`. The migration event carries `provider: "lemon_squeezy"` and the original subscription ID. The migration event links the license in either arrival order. After that link, canceled or expired Lemon Squeezy snapshots for the predecessor subscription and expired or disabled updates for its key leave the Ownkey license status, term and activations intact. The imported Polar product may be archived to keep it out of new sales while its existing subscriptions renew. On a linked Lemon Squeezy import, updates for unmapped Polar products keep the license on its Ownkey plan. When the seller points a Polar plan at the imported product, subscription updates and renewals preserve the linked license's terms if the mapped plan is equivalent under [Upgrades](licensing.md#upgrades). Updates to a different tier still apply the mapped plan. Cancellations, past-due events and `subscription_cycle` payments continue to apply to the linked license.

* During a Lemon Squeezy subscription migration, a cancellation with paid time remaining blocks renewal checkout and the account Renew action for 24 hours from the provider update, or until the paid period ends, whichever comes first. Once Polar links a charging subscription, it blocks renewal under the normal rules. Ownkey holds a queued cancellation notice for at least 24 hours from the Lemon Squeezy provider update. At delivery it checks all subscriptions on the license again. If any will charge, it suppresses the notice. Otherwise it can send the notice even if the original paid period elapsed during the hold, subject to the UTC daily notice limit in [Renewal reminders](email.md#renewal-reminders).

### Migration tools

- `imports.lemonsqueezy.readiness` reports counts for one Lemon Squeezy connection. It counts active and
  past-due subscriptions without scheduled cancellation, subscriptions without a license, subscriptions
  with a Polar successor, open match items across the seller's Polar connections, and distinct licenses
  with a canceled Lemon subscription without a successor.
- `imports.polar.linkCustomers` previews a customer's exact normalized email match in one Polar
  organization. Apply sets a missing `external_id` only for an unambiguous match and confirms it with
  Polar before recording the Ownkey customer account. Existing external IDs that name a customer of the
  seller can restore a missing account link. Conflicts are reported and existing links are preserved.

## Renewal checkout

1. The customer presses Renew on a renewable key.
2. Ownkey reuses the license's `open` checkout if one exists, otherwise creates one: the plan's provider product, the locked price, quantity 1, the customer's email, and metadata `ownkey_checkout_id`. If a renewable Lemon Squeezy key's original plan has no new-price mapping on the brand's active Polar connection, Ownkey accepts one mapped equivalent plan under [Upgrades](licensing.md#upgrades). The mapped price must also have the original billing interval and count. Ownkey uses the equivalent's Polar product and the key's locked price and currency. Missing or ambiguous equivalents and missing locked prices prevent checkout. Ownkey reserves the equivalent-plan checkout before requesting the link. If the buyer retries while it is being prepared or a different quote is still open, they receive a conflict. After expiry, Polar must confirm that the previous session failed or expired before Ownkey issues a replacement.
3. The provider's webhook returns `ownkey_checkout_id` (in Paddle Classic's `passthrough`). Ownkey records the payment, adds a period by the date rule, attaches the new subscription to the same license, and marks the checkout paid.
4. When the new subscription starts, Ownkey cancels every other subscription on that license at period
   end through its own adapter, if that provider is still reachable. Paddle Classic has no period-end
   cancel and stops its subscription at once, which leaves the license's `paid_until` as it is ([Paddle
   Classic](#paddle-classic)).
5. If a provider sends the id on some events only, Ownkey also stores the provider's checkout or order
   id and matches on it.

When a provider's subscription moves the license to another plan, Ownkey closes the license's unpaid
renewal checkout: it expires an open Stripe session and cancels a `draft` or `ready` Paddle Billing
transaction. Polar, Lemon Squeezy and Paddle Classic have no such request, so the provider's page stays
open until it expires. A checkout that is already paid or processing stays, and its payment adds its
period as usual. When the provider does not answer, the plan still changes, and the next renewal request
closes the old checkout, also when it opens no new one.

The link a seller sends is `share_url`, `/renew/{checkout}` on the API host. It opens the payment page
while the checkout is open and sells the license's current plan, and the license in the buyer's account
after that, where Renew starts a new checkout. Stripe's back button on a renewal opens the same page.

[Renewal confirmation](customer-account.md#renewal-confirmation) describes the buyer's return from
checkout.

## Imported history

Imports do not go through the date rule. For each imported license the importer writes:

* one period that ends at the source's current end date: the Lemon Squeezy subscription's `renews_at` or `ends_at`, or the license's `expires_at`, or the EDD expiration date;
* past orders and invoices as `payments` with their real dates and no new periods.

A payment that already exists by `(connection_id, external_payment_id)` never adds a period, so a
webhook for a payment the import already saw changes nothing.

The first Lemon Squeezy import claims the store number for that seller across live and sandbox
connections. Further imports can resume or rerun through that connection. Import status marks
Files as skipped when the import deliberately selected all five record and catalog parts without
Files, including older imports with those five parts complete and no Files run. A run reports
whether its current part advanced, needs a provider wait, or stalled. The seller dashboard stops
after a stall and lets the seller continue.

## Lemon Squeezy

* Signature: header `X-Signature`, hex HMAC-SHA256 of the raw body with the webhook secret. Read the event type from `meta.event_name` in the body, not from the header.
* Events:

| Lemon Squeezy event | Action |
|---|---|
| `order_created` | `new` payment keyed by the order id, customer, first period |
| `license_key_created`, `license_key_updated` | license with the Lemon Squeezy key, limit, status |
| `subscription_created`, `subscription_updated` | subscription, `current_period_end`, cancel at period end, amount |
| `subscription_payment_success`, `subscription_payment_recovered` | `renewal` payment keyed by the subscription invoice id (both events for one invoice are one payment), new period |
| `subscription_cancelled`, `subscription_resumed` | `cancel_at_period_end` |
| `subscription_expired` | subscription `ended`. The license is not touched: it stays valid until its own `paid_until`, which another provider may have extended |
| `subscription_payment_failed` | subscription `past_due`, the key keeps working through any applicable grace period |
| `order_refunded`, `subscription_payment_refunded` | refund of that payment: void its period ([refund rules](licensing.md#refunds-and-chargebacks)) |

* Import through the Lemon Squeezy REST API: stores, products, variants, variant files (with their version) → `releases` and zips in R2. Then customers, orders and `subscription-invoices` (→ `payments` with their real dates), subscriptions (current item price → locked price; payment method), license keys (`license-keys`: one period ending at the subscription's `renews_at`/`ends_at` or the key's `expires_at`, see [Imported history](#imported-history)), activations (`license-key-instances`: `name` → `site_url` and each `identifier` → an external instance ID). Import stores every Lemon Squeezy instance ID for the activation that represents its license and normalized site. A rerun creates nothing twice. Lemon Squeezy file URLs expire in 1 hour, download them at once.
* A daily Cron compares each open Lemon Squeezy connection's keys, subscriptions, and active instances
  with Ownkey. For a site with recorded Lemon IDs, it counts only active Lemon IDs. An active site
  without recorded IDs counts once until reconciliation can classify it. It skips licenses linked to a
  Polar successor, their predecessor subscriptions and their Lemon Squeezy instances, including when a
  key or subscription is missing from the Lemon Squeezy listing. It saves the differences and resumes at
  the saved page after a rate limit. The job writes reports and progress and may add a missing Lemon
  Squeezy instance ID when an active Ownkey activation already matches the license and normalized site.
  It does not create, change or end activations or change statuses. All other differences are
  report-only.
* Existing `/v1` validation accepts each active external instance ID. Deactivating by a recorded Lemon
  Squeezy ID releases that ID. The last release ends the site activation when the original site ID is
  also a recorded Lemon Squeezy ID. A site with an Ownkey ID or an original ID whose source is still
  unknown keeps that original ID active. A registered WordPress proxy can also release IDs longer than
  100 characters through `/v1` deactivation.
* The reconciliation treats key status and paid-through date differences as explained when a fully
  refunded first payment disabled the Ownkey license. A recorded explanation applies to one connection,
  resource, record, field, and exact pair of values. A change to either value is a new difference.
* The connection's reconciliation report is available in the Imports drawer and through `lemonReconciliation.list`. The clean-day streak counts complete, consecutive UTC days with zero unexplained differences. Partial or stale coverage clears the reported streak.

* Lemon Squeezy: [webhook event types](https://docs.lemonsqueezy.com/help/webhooks/event-types), [signing requests](https://docs.lemonsqueezy.com/help/webhooks/signing-requests), [create checkout](https://docs.lemonsqueezy.com/api/checkouts/create-checkout)

Before switching license checks to Ownkey, compare keys, paid-through dates and active
instances with the provider. Complete the [receipt archive check](runbooks/receipt-backfill.md)
before closing a connection.

## Polar

* One Polar organization per brand, one connection per brand.
* When the seller changes a Polar new-price mapping to a different product, Ownkey retains the earlier
  product as a renewal mapping for the same plan. For an existing subscription, that mapping can confirm
  the license's current plan. A change to another plan requires a new-price mapping. Checkout uses the
  plan's new-price mapping.
* Signature: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`).
* API version: Ownkey sends `Polar-Version: 2026-10` on every request. The seller creates the webhook
  endpoint in Polar and sets its version there; use 2026-10 so payloads match the requests. Polar
  removes 2026-10 when it releases the version after 2027-01, in early April 2027.
* Events: `order.paid` → customer, payment keyed by the order id, license (new, or a period on an existing one by `ownkey_checkout_id` or `subscription_id`), key email. `subscription.active`, `subscription.updated`, `subscription.canceled`, `subscription.uncanceled`, `subscription.past_due`, `subscription.revoked` → subscription row, applied only if newer than `provider_updated_at`. `subscription.migrated` → link to the old subscription ([migration rules](#lemon-squeezy-to-polar)). `order.refunded` → refund of that payment.
* A free trial starts with a paid order for zero. The license is then valid until the trial ends, follows its end when the seller moves it in Polar, and gets its full term from the first charge. A trial set after a charge has a later `trial_start` and changes no paid time. While the subscription is active and due to renew, the plan's grace covers a late first charge. Revoking the subscription in Polar leaves the end of the trial as it is, like paid time. Checkouts opened by Ownkey allow no trial.
* New purchases: the brand's Buy button opens Polar's hosted checkout, where the buyer enters email and
  payment details. The seller's authenticated `checkouts.createForPlan` operation can create the session
  for the selected plan without a buyer email. Ownkey sends `metadata.ownkey_checkout_id` and leaves the
  customer unset until the signed `order.paid` event binds the buyer and issues the key. Ownkey supplies
  downloads and manages licenses and activations. If Polar omits the buyer's email from the paid event,
  Ownkey uses a linked customer or looks up the Polar customer profile. If neither provides a recipient,
  the event fails and the checkout stays open for recovery.
* An order belongs to the customer whose license or checkout it pays for. Polar has one customer per email
  and gives it to everyone who types that email, so the external ID of a Polar customer says only who
  opened the checkout that created it. An order from such a customer belongs to the customer with its
  email, and the first such purchase moves the link to the Polar customer there. Until then the buyer who
  opened the checkout has the link and can manage the subscription. After that only the owner of the
  email can, because the Polar page shows everything that Polar customer bought. An order without an
  email follows the link. The link does not move again when the buyer changes the email in Polar.
* The path plan is selected by default. Optional `alternate_plan_ids` lists other plans of the same
  product in display order. Every offered plan needs one new-price mapping on the brand's active Polar
  connection and a distinct Polar product. Ownkey sends a fixed price for each product with the Polar
  2026-10 checkout API. Optional `discount_id` applies a Polar discount to a new checkout. The listed
  and locked recurring prices stay at the configured base. Optional `return_url` enables Polar's Back
  button and must use HTTPS on the brand domain or an origin configured for that brand, with no URL
  credentials.
* Ownkey saves the offered products, plans, amounts and currencies with the checkout in one transaction.
  A first `order.paid` for a multi-plan checkout must identify the checkout and the selected Polar
  product. The Ownkey id and Polar id must resolve to the same checkout when both are present. The
  signed product and currency must match a saved offer. A paid event that arrives before its marked
  checkout or snapshot is available retries. The paid checkout, payment and license commit together with
  the selected plan. The license locks its recurring base from the saved offer, independent of coupons,
  tax and later price mapping edits. Legacy single-product sessions keep their existing fulfillment
  path.
* Apply the checkout-offer migration before enabling storefront selection. Disabling storefront
  selection stops new multi-plan sessions. Before downgrading the Worker to a version without selection
  support, let existing multi-plan sessions pay or expire and finish processing any pending paid events
  for them.
* Mailing opt-in: `connections.setMailingOptIn` links a live Polar connection to a Poise project with a
  Poise purchase key, the slug of an optional Polar checkbox field and the version of its label. An
  `order.paid` with billing reason `purchase` or `subscription_create` and the box ticked records a
  `mailing.opt_in` event in the same batch as the payment. `subscription_cycle` orders are skipped,
  because Polar copies the first answer onto them. The 10-minute cron sends the stored request to Poise,
  outside the event queue, and repeats it after 429, 5xx and timeouts until Poise answers. Any other
  refusal leaves a failed event to replay. Removing the opt-in drops the requests still waiting, also
  when another one is set later. Give a changed label a new field slug, because an order that is still
  being processed gets the version set at that moment. Renaming the field in Polar stops new opt-ins
  until the slug is set again. Sandbox connections cannot have an opt-in. After a rollback to a Worker
  without mailing opt-in, replay the `mailing.opt_in` events it marked failed.
* Prefilled purchases and renewals include the buyer's email and the Ownkey customer id as `external_customer_id`. See [locked renewal prices](licensing.md#locked-renewal-price).
* After a renewal payment, patch `current_billing_period_end` to the new `paid_until` ([key and billing
  rules](licensing.md#renewals)).
* Polar products carry a Custom benefit with text and a link to the brand's account page. The License
  Key and File Downloads benefits are not used.
* Manage-subscription link: `POST /v1/customer-sessions/` → `customer_portal_url`.

### Sales-only products

A product with `sales_only` records what Polar sells and issues no license, so one organization can
sell licensed and license-free products side by side. The Polar product of the order decides which
kind it is, through the plan's new-price mapping. An order for an unmapped product stays a failed event,
also when a sales-only subscription moves to that product. An Ownkey checkout delivers the plan it was
opened for, even if its Polar product was mapped to a sales-only plan before the buyer paid.

* A sale writes the customer and the payment with its plan in `payments.plan_id`, and notifies the
  seller. It counts in revenue and product statistics but not in new licenses. The buyer gets no email.
* `subscription_meter_cycle` orders are recorded as renewals. They stay an error for a licensed product.
* `products.importPolarSales` records past orders page by page, with their refunds and subscriptions and
  without notifications. It can be repeated. It skips orders younger than 10 minutes, because their
  event may still be on its way and carries the notification. It leaves out a Polar product that another
  product sells now, and renewals of keys. The Polar token needs `orders:read`.
* An `order.refunded` for an order Ownkey does not have is recorded with its sale, as imported, when the
  order is older than the connection or more than a day old. A younger one retries until `order.paid` arrives.
* A refund or chargeback never cancels the Polar subscription.
* When a subscription moves to a licensed product, its next paid order issues the key. A prorated
  `subscription_update` order gives a key valid to the end of the subscription's current period. When it
  moves from a licensed product to a sales-only one, the key keeps the time already paid and is not renewed.
  Returning to the plan of that key renews it again.
  `subscriptions.plan_id` holds the sales-only plan of the newest snapshot, so an older event that arrives
  late cannot tie the key to the subscription again.
* When a licensed plan gives its Polar product to a sales-only plan, keys it sold before keep renewing.
* A product with licenses cannot become sales-only. A sales-only product cannot share a bundle, be mapped
  to another provider or be sold through an Ownkey checkout. The Lemon Squeezy and EDD imports skip it.
* Before downgrading the Worker to a version without sales-only products, remove their Polar mappings.
  That version would issue keys for their orders. It also cancels the Polar subscription of a sales-only
  order after a full refund.

### Disputes

Polar disputes are polled per connection. The first run sets the cutoff for existing disputes. An
observed warning that becomes a dispute is processed when the dispute is first seen. A dispute first
seen as won is recorded as a provider event and leaves the license unchanged.

* Polar: [webhook events](https://polar.sh/docs/integrate/webhooks/events), [create checkout session](https://polar.sh/docs/api-reference/2026-10/checkouts/create-checkout-session), [order.paid](https://polar.sh/docs/api-reference/2026-10/order_paid), [update subscription](https://polar.sh/docs/api-reference/subscriptions/update), [customer sessions](https://polar.sh/docs/api-reference/customer-sessions/create-customer-session), [Custom benefit](https://polar.sh/docs/features/benefits/custom)

## Paddle Classic

An EDD import preserves Paddle Classic billing and lets Ownkey apply the subscription alerts.
A Classic connection manages and renews existing subscriptions. New sales use the brand's
checkout connection, which cannot be Classic.

* Signature: `p_signature`, RSA-SHA1 over the PHP-serialized, sorted alert fields, verified with the vendor public key.
* Alerts: `subscription_created`, `subscription_updated`, `subscription_cancelled`, `subscription_payment_succeeded` (new period), `subscription_payment_failed`, `subscription_payment_refunded`, `payment_refunded`, `payment_dispute_created`.
* `external_event_id` = `alert_id`. A payment is keyed by `subscription_payment_id` (renewals) or `order_id` (first payment). A `subscription_payment_succeeded` with `initial_payment = 1` that the import already holds adds nothing.
* The first alerts of a subscription that name an Ownkey checkout must be for a Classic plan mapped to that
  checkout's plan. Otherwise the event fails and the license stays as it is. A seller who changed or
  removed the mapping while the link was open restores it and replays the event.
* A `subscription_updated` alert with different old and new plan IDs applies the mapped plan to the
  existing license without extending it. Classic's documented payment alerts have no reliable way to
  identify an immediate charge for changing plans. Ownkey treats a `subscription_payment_succeeded`
  alert with `initial_payment = 0` as a renewal, even if the payment came from a plan change.
* Before enabling alerts, an admin uses `connections.bindPaddleClassicSubscription` with the verified
  Classic subscription and initial paid order, plus its exact imported EDD license and payment. The
  default `anchor_mode: initial_purchase` requires an imported EDD purchase (`kind: new`).
* Use `anchor_mode: replacement_renewal` or `anchor_mode: replacement_upgrade` when the verified first paid order on the current Classic profile was imported on the existing license with `kind: renewal` or `kind: upgrade`, respectively. Both replacement modes require the payment to match the seller, customer and license. The live EDD source must match the product's brand and hold the license's EDD reference and the single immutable verified order-to-license reference for that exact payment. Ownkey records the mode on the Classic initial-order reference. One Classic profile may bind to a license. Hold competing active profiles, payments or references, missing initial payments and ambiguous matches for reconciliation.
* In all modes, supply both `recurring_amount` in minor units and `currency` when the current recurring
  price before tax is verified. Omit both when the price is unknown, including when Paddle Classic
  supplies only the next gross amount. A new binding without a price leaves the subscription amount and
  currency null and preserves the license's existing locked price.
* Bind a verified paused profile with `status: paused` and `current_period_end: null`. A strictly newer signed Classic snapshot can pause or resume the stored subscription. A pause clears the scheduled date and preserves the license's paid period. A status update can resume billing without adding a paid period. A renewal alert updates the snapshot only after Ownkey records or matches its payment.
* Binding and processing the initial paid alert for the bound subscription and order preserve the
  imported payment, paid period, customer, plan, key and activations. A later signed renewal extends the
  same license and applies the amount and tax from the alert once. Use
  `connections.bindPaddleClassicPayment` to match later imported renewals by their verified Classic
  order and subscription payment IDs, so retries and adjustments find the same history.
* Use `connections.bindPaddleClassicOneOffOrder` on the live, open Classic connection to bind a verified standalone order with a positive decimal ID to its exact imported EDD payment and license. The live EDD source must match the product's brand and hold the license reference and the single immutable order-to-license reference for that payment. The default `order_mode: purchase` requires `kind: new`. Explicit `order_mode: manual_renewal` requires a verified standalone renewal imported with `kind: renewal`. One-off, subscription and native payment identities cannot claim the same Classic order. A license may have several distinct standalone orders with distinct payments.
* A signed `payment_refunded` or `payment_dispute_created` for a bound standalone order settles against
  its imported payment using the shared ledger. The binding and alerts create no subscription or paid
  period for the imported payment. A `subscription_payment_refunded` alert requires subscription payment
  evidence.
* Renewal checkout: `POST /2.0/product/generate_pay_link` with the plan's mapped Classic subscription plan as `product_id` (a `provider_prices` row of kind `new` whose `external_price_id` is the Classic plan id), the price as both `prices[0]` and `recurring_prices[0]` (`USD:17.00`), `trial_days=0`, `quantity_variable=0`, `discountable=0`, `customer_email`, `passthrough` `{"ownkey_checkout_id": "chk_…"}`, `return_url`, and `expires` two days ahead. Ownkey keeps the link as the checkout URL with no provider checkout id and never logs it. Classic takes no new purchases.
* One Classic vendor account serves every brand of the seller, so a plan of any brand can map to the
  seller's Classic connection, and an EDD license with only imported EDD payments and no subscription
  renews through it ([renewal rules](licensing.md#renewals)).
* A `subscription_created` or initial `subscription_payment_succeeded` whose `passthrough` names an Ownkey renewal checkout on this connection creates the subscription on that checkout's license, in either order. The payment alert records one `renewal` payment keyed by `order_id`, adds a period by the date rule, locks the license at the checkout's price, and marks the checkout paid. It then cancels the license's other subscriptions and moves the new subscription's next payment to the license's `paid_until` date: `POST /2.0/subscription/payments` with `is_paid=0` finds the next payment, and `POST /2.0/subscription/payments_reschedule` with `payment_id` and `date` moves it. A move Paddle refuses is logged and skipped; a next payment Paddle has not listed yet retries. A redelivered or reordered alert changes nothing. Ownkey stores only the checkout id from `passthrough`.
* Tax: Ownkey stores Classic amounts before tax (`sale_gross` minus `payment_tax`). Whether the pay-link price includes tax follows the vendor account's sales tax setting: added on top, the buyer pays the price plus tax; included, tax comes out of the price and the seller receives less. The locked price is the checkout's price either way, so it never drops from one renewal to the next.
* Accept other correctly signed alert types with HTTP 200 without storing them. Malformed alerts for a
  supported type still fail validation.
* Manage pages: an active or paused subscription offers `update_payment` and `cancel`, a past-due one offers `update_payment`. Each click reads `update_url` or `cancel_url` for the subscription from `POST /2.0/subscription/users`, so a link that changed after an update is never stale. Ownkey stores and logs neither URL and accepts only HTTPS URLs on a `paddle.com` host. A canceled subscription is `deleted` at Paddle, which lists no URLs for it, so it offers no page. Updating the card on a paused subscription makes Paddle charge it at once.
* Cancellation: `POST /2.0/subscription/users_cancel` with the subscription id. Paddle sets the subscription to `deleted` at once, charges nothing more, and sends `subscription_cancelled` with `cancellation_effective_date`, the end of the paid period. The license keeps its own `paid_until`. When a renewal through another connection cancels the license's other subscriptions ([renewal rules](licensing.md#renewals)), a paused Classic subscription is included, since resuming it would charge. When `users_cancel` fails, Ownkey treats a subscription that `subscription/users` lists with `state=deleted` as canceled, and otherwise retries.
* When moving a Classic alert destination from EDD to Ownkey, stop EDD from applying new renewals and drain its accepted work. Hold Classic ingestion and processing in Ownkey while taking and applying the final EDD snapshot. Keep intervening Classic deliveries available for verified replay. Resume ingestion after the import, catch-up and binding checks in the [EDD import runbook](../scripts/edd/README.md). Keep existing reporting destinations separate from billing.

### Historical payments and adjustments

An EDD cutover can set a verified inclusive payment coverage timestamp on the imported period. Paddle
Classic and the shared ledger use that timestamp as the payment cutoff, with the period's original
`created_at` as the fallback for imports without explicit coverage.

A seller admin can import a verified Paddle Classic subscription payment on an EDD license with `connections.importPaddleClassicPayment`. Paddle's exact order and subscription payment IDs identify the payment. The Transactions report supplies the amount before tax as Total minus Tax and supplies the tax separately. The payment has an import timestamp and grants no license period or change to `paid_until`. An exact retry returns the original payment. Conflicting identifiers or amounts are rejected.

`connections.fillPaddleClassicPaymentTax` fills a null tax amount on an imported EDD payment using the
verified exact Paddle order. The license and currency must match, and the order and payment timestamps
must be at most two days apart. The input amount is the order Total minus Tax. The stored amount must
equal that input or, when Tax is positive, the order Total. In the latter case the operation corrects
the stored amount to Total minus Tax. It refuses the correction with `refunds_exceed_corrected_amount`
when live refunds and archived adjustments together exceed the corrected amount. If live refunds fully
cover the corrected amount, the normal refund settlement rules apply. The operation records the order
evidence for exact retries and leaves payments with an existing tax amount intact.

A seller admin can record a verified Paddle Classic refund or confirmed chargeback against a live EDD payment or an imported Classic history payment with `connections.importPaddleClassicAdjustment`. The provider report type, adjustment ID and order ID come from independent provider evidence. The payment must belong to an existing buyer. An EDD payment may cover multiple licenses. A refund that only returns tax is skipped. The recorded pre-tax amount uses the payment currency and falls on or after the payment date and on or before its import date. Exact retries return the existing adjustment. Conflicting evidence, live refunds on the same payment, and amounts above the remaining historical balance are rejected.

Historical adjustments appear in payment and refund reads. They are stored outside the live refund
ledger and do not enter license settlement. The payment view caps the total of archive and live refunds
at the amount originally paid before tax. An archived provider order cannot be bound to a different
payment. A signed adjustment at or before the payment import date on that order requires historical
reconciliation before it can be applied. After records are archived, roll back only to a release that
retains the archive check for the queued alerts and their replays. Missing original payments, unverified
pre-tax amounts, and unresolved disputes remain outside the archive.

* Paddle Classic: [subscription alerts](https://classic.paddle.com/webhooks/subscription-alerts/subscription-created/), [verifying webhooks](https://classic.paddle.com/webhooks/verifying-webhooks/)

## Easy Digital Downloads import

* An admin registers an EDD source for a brand and reserves a seller-owned job. A seller read key can
  list source handles. The admin uploads one private UTF-8 JSON envelope containing the version 1
  WordPress export and explicit mappings through the CLI or REST. The binary body has a 10 MiB limit. It
  stays immutable for the job. MCP can reserve a job and use its ID for status, preflight and
  continuation.
* A signed-in owner or admin downloads the version 1 exporter from the dashboard's EDD import drawer, with the WP-CLI command and the advice to keep the script and the export outside the web root. The build copies `scripts/edd/export.php` unchanged, and the Worker serves it only on that session route, as a `private, no-store` attachment typed `application/octet-stream`.
* An admin can opt in to buyer provisioning by selecting source customer IDs in the private envelope.
  Each selected customer needs a valid normalized email unique across the entire export. Selection
  cannot overlap an explicit customer mapping. Before writing licenses, run resolves the selected buyers
  in bounded slices. It creates a seller customer with the normalized email and the trimmed
  `customers.name` when present. For an existing customer of that seller with the same email, it fills a
  missing or whitespace-only name and sets `updated_at` to the job's reservation time only when it fills
  the name. The existing email, country, creation time, and any nonblank name are preserved. Explicit
  mappings continue to use the specified customer ID and leave the mapped profile intact.
* Version 1 exports may include `customers.created_on`, the original `YYYY-MM-DD` calendar date from EDD's customer record. Run records valid dates on selected buyers, including existing buyers on reimport, using the registered source and source customer ID. A date after the job's UTC reservation day or evidence that conflicts with an existing reference is held and counted in the receipt. Explicit mappings alone leave date evidence untouched. `customers.get` returns `edd_created_on` when the customer's dated references from the seller's EDD sources agree and `null` otherwise. The dashboard uses this field for “EDD customer since”.
* Status and preflight are read-only. Status reports the saved phase and counts. Preflight reports only
  counts and diagnostic codes. Each run call advances one bounded slice, with entitlements before
  history. The caller repeats run until the job is done or expired. The resume window starts at
  reservation and lasts 24 hours. Completion and expiry close the job and clean up its exact private
  snapshot while retaining a safe receipt.
* Importing leaves recurring billing with its current provider. Moving the Paddle Classic alerts requires a separate cutover. See the [EDD import runbook](../scripts/edd/README.md).
* Import licenses with their keys, status, expiration, activation limit, customer, and the Paddle
  Classic subscription id where EDD has one. Write one period ending on the EDD expiration date and
  import past orders as payments without new periods ([imported history](#imported-history)). Re-running
  the import reaches the same state.
* `imports.edd.catchUp` is an admin operation for one previously imported EDD license. Use the verified final snapshot, exact unchanged source and entitlement identity, expected Ownkey state, and a proven payment cutoff. A newer observation can extend a finite expiry or advance coverage on the original period. The operation updates the period and `paid_until` in one compare-and-set batch. It preserves period identity and `created_at`, activations, and payment history. A conflicting period, payment, checkout, disable, or mapping requires reconciliation before cutover.
* `imports.edd.reconcileActivation` is an admin operation for one exact EDD Software Licensing site on a
  previously imported license. After EDD activation writes stop, supply the verified source, license,
  product, site and observation time with the expected Ownkey row or its absence. Ownkey can insert the
  `edd-{site_id}` row, including an inactive audit row, or change the active state of that exact row.
  Changed or ambiguous identities, another active row for the same license, product and normalized site,
  and stale observations conflict. Replays of the same observation are idempotent. Activation timestamps
  record the cutover observation. The operation preserves existing instance IDs, other activations and
  the license and its history.
* Import EDD Software Licensing sites as activations and generate an `instance_id` for each imported site. The public deactivation operation also accepts a key and site URL for clients without an `instance_id`.
* The EDD source binding keeps renewal reminders off. Renewal checkout for an EDD-bound license goes
  through its renewal route ([Licensing](licensing.md#when-a-license-can-be-renewed)) and stays on hold
  without one. A subscription that charges, is paused, or is past due reports its own reason.

## Paddle Billing

* A Paddle Billing connection uses a Paddle account ID (`slr_…`), an API key for the same environment, and a notification destination secret. `GET /account` verifies the account and `GET /settings/tax` reads its default tax mode when available. Sandbox uses `sandbox-api.paddle.com`; live uses `api.paddle.com`. Classic keeps its own credentials, webhook and subscription IDs.
* `POST /transactions` creates an automatically collected transaction for one mapped Paddle product (`pro_…`). It requires a notification signing secret before taking payments. It sends an inline price, quantity fixed at one, the quoted interval without a trial, and `tax_mode: external`. The first paid period uses the quoted cadence even when the seller edits the plan before payment. It uses the checkout's amount and currency, including a renewing key's locked price. Ownkey reads the default payment link, discount settings and currency conversions before checkout. The seller's Paddle.js page uses the returned `_ptxn` link and the Ownkey `ownkey_return` success destination. It sets `allowLogout: false` so a buyer already attached to a renewal cannot change the payment email. When a buyer is known, Ownkey sends its Paddle `customer_id`, looked up by the connection or through `GET /customers?email=…` and `POST /customers`, plus `custom_data.ownkey_customer_id`. The transaction also carries `custom_data.ownkey_checkout_id` and the purchase attribution fields.
* An unpaid renewal link is reusable for one day while Paddle still accepts the transaction. Before replacing it, Ownkey reads the transaction and cancels it with `PATCH /transactions/{id}` if it is still `draft` or `ready`. Ownkey waits for a canceled transaction before it offers another payment link.
* `/webhooks/paddle-billing/{connection_id}` verifies `Paddle-Signature` as HMAC-SHA256 of `ts:raw-body` within five seconds. Deduplication uses `event_id`, and only the fields needed to apply each event are stored.

| Paddle Billing event | Action |
|---|---|
| `transaction.completed` | The Ownkey checkout reference and transaction ID identify the first payment. Later recurring payments use the linked subscription and keep the same key. Payment IDs are the transaction IDs. The amount is the total after discounts, minus tax, before applying credits. Ownkey records tax separately. |
| `subscription.created`, `activated`, `updated`, `canceled`, `past_due`, `paused`, `resumed`, `trialing` | Apply a known subscription's newer `updated_at` snapshot. Scheduled cancellation keeps the end date. A canceled Paddle subscription becomes ended in Ownkey. |
| `subscription.imported` | Use `import_meta.external_id` from a Paddle Classic import to find the predecessor under the same seller and environment. Link one eligible predecessor to its existing key, or queue the subscription for matching. While an unresolved match can still charge, its candidate licenses cannot start another renewal. Linking creates no new paid period. |
| `adjustment.created`, `adjustment.updated` | An approved refund or chargeback applies the individual adjustment's pre-tax subtotal once. Pending refunds and warnings leave the paid period untouched. A full refund or chargeback uses the [refund rules](licensing.md#refunds-and-chargebacks). |
| `address.created`, `address.updated` | Fill a linked buyer's missing country from `country_code`. |

* `POST /subscriptions/{id}/cancel` schedules cancellation for the next billing period. It cancels
  immediately for paused or past-due subscriptions to stop further charges, and after a full refund or
  chargeback. `PATCH /subscriptions/{id}` sends a later `next_billed_at` with
  `proration_billing_mode: do_not_bill` and stores Paddle's returned snapshot.
* `POST /customers/{id}/portal-sessions` sends `subscription_ids` for the connected buyer's subscription
  and opens its Paddle portal page. `GET /transactions/{id}/invoice` fetches the PDF link when
  requested. Portal and PDF links are checked against the provider hosts and fetched anew.

* Paddle Billing: [custom prices](https://developer.paddle.com/build/transactions/bill-create-custom-items-prices-products), [custom data](https://developer.paddle.com/build/transactions/custom-data), [change billing dates](https://developer.paddle.com/build/subscriptions/change-billing-dates)

## Stripe Billing and Managed Payments

* One Stripe connection per account and environment uses an account ID (`acct_…`), a restricted key, an endpoint signing secret and `stripe_mode`. Ownkey verifies the key with `GET /v1/account`. Stripe Billing can collect tax through Stripe Tax when `GET /v1/tax/settings` confirms it is active. The seller retains tax responsibility. Managed Payments records `location` tax behavior and Stripe handles tax for eligible transactions. Ownkey leaves existing Stripe subscriptions in their original Stripe mode.
* `POST /v1/checkout/sessions` creates a hosted session for one plan, with `managed_payments[enabled]`, `metadata[ownkey_checkout_id]`, the return URLs and `customer` or `customer_email` when known. Subscription mode also passes the checkout ID in `subscription_data[metadata]`. Stripe Billing uses `line_items[0][price_data]` referencing the product from `GET /v1/prices/{price}`. Managed Payments takes an eligible catalog price from the mapping or creates and caches the exact price through `GET /v1/prices` and `POST /v1/prices` with a stable lookup key. Renewals use the license's locked amount and leave promotion codes off. Checkout omits an existing Stripe customer with a customer-level discount so Stripe cannot carry it into the new subscription.
* The webhook URL is `/webhooks/stripe/{connection_id}`. Configure Stripe snapshot events at `2026-11-18.endive`. Ownkey verifies `Stripe-Signature` over the timestamp and raw body with a five-minute tolerance, checks test versus live mode, and uses the event ID for delivery deduplication. It retains only the event fields it uses.

| Stripe event | Action |
|---|---|
| `checkout.session.completed`, `checkout.session.async_payment_succeeded` | Fulfill a paid one-time Checkout Session using its payment intent ID. A pending payment waits for success. |
| `invoice.paid` | Use the invoice ID for the first charge and every paid renewal. The first charge uses the Ownkey checkout reference, including the first charge after a confirmed free trial. Later invoices use the linked subscription. A zero-value trial invoice adds no period. A paid subscription update records an adjustment without adding time. |
| `customer.subscription.created`, `updated`, `deleted`, `paused`, `resumed`, `invoice.payment_failed` | Refresh the known subscription from Stripe, using the item-level billing period. Older events cannot overwrite a newer snapshot. |
| `customer.updated` | Fill a missing country for a linked customer. |
| `charge.refunded` | Apply the cumulative refunded amount to its Ownkey payment. Use Stripe Invoice Payments to match the charge to the subscription invoice. Prorate against the full invoice when customer credit covered part of it. Flag an invoice funded by multiple Stripe charges for review before changing access. |
| `charge.dispute.created`, `charge.dispute.funds_withdrawn` | Apply a Stripe dispute by dispute ID, including a warning that later becomes a debit. |

* `POST /v1/subscriptions/{id}` schedules cancellation with `cancel_at_period_end`. A full refund or chargeback queues `DELETE /v1/subscriptions/{id}` through the refund cancellation queue. For a single-item classic-billing subscription Ownkey shifts a later paid-through date with `trial_end` and `proration_behavior=none` and saves the returned date. Other Stripe billing modes keep the provider's charge date.
* `POST /v1/billing_portal/sessions` opens the linked Stripe customer's portal. Ownkey fetches a hosted invoice or the payment intent's latest charge receipt from Stripe when the buyer asks for it. Stripe keeps the original invoices, payment details and addresses.

### Subscriptions migrated from Lemon Squeezy

1. Finish importing the Lemon Squeezy keys, activations, subscriptions and payments in Ownkey
   before running the provider's [Migration Toolkit](https://docs.lemonsqueezy.com/migration/guide/subscriptions).
   Keep the source Lemon Squeezy connection open or legacy. Add `subscription_migrated` to the webhook
   events delivered to its existing Ownkey endpoint. Keep its endpoint and signing secret registered
   while you need to process older Lemon Squeezy transactions.
2. Connect the destination Stripe account to the same Ownkey brand in the same live or sandbox
   environment and register its Stripe webhook as above. Use the toolkit's product mapping report to
   map the migrated Stripe price or product on that connection to the same Ownkey plan as the
   originating Lemon Squeezy variant. An exact Stripe price mapping takes precedence. Without an
   exact match, the Stripe product ID must be mapped to just that plan. Include that ID as
   `external_product_id` when you configure the connection's plan price. Each migrated subscription
   must have one recurring item with the plan's interval and interval count.
3. Run the migration in the provider's toolkit. Ownkey authenticates the
   [Lemon Squeezy event](https://docs.lemonsqueezy.com/help/webhooks/example-payloads#subscription_migrated),
   reads the destination Stripe account and subscription, and checks their IDs and customer
   against the imported subscription before connecting them. Lemon Squeezy reports its side as
   expired. The existing key, activations, locked renewal terms and paid-through date are
   preserved. Stripe processes future renewals and refunds for its own payments. Historical
   Lemon Squeezy refunds still apply to their original payments.

If the migration event is missing, resend the original `subscription_migrated` from the Lemon
Squeezy webhook delivery log. If Ownkey recorded it as failed, correct the connection, plan mapping
or subscription conflict shown in its error, then replay it from Events or by calling
`POST /v1/provider-events/{event}/replay` with an admin key. Check that the migration event is
processed first. For Stripe events that arrived before the link, list events for the Stripe
connection in the affected period with `GET /v1/provider-events?connection=<stripe-connection>`.
Replay recorded `invoice.paid` events first, followed by subscription updates and refunds. Include
events already marked processed. Ownkey deduplicates ledger entries by the provider payment and
refund IDs. If Stripe delivery was missing, resend the original Stripe event from Stripe Workbench.

Lemon Squeezy's simulated migration has null Stripe IDs and leaves the license unchanged. The
provider only moves real subscriptions in live mode. Use signed synthetic events to exercise
the full handoff in local development.
