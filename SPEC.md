# Ownkey product spec

Ownkey keeps a seller's license keys, activations, customers, orders, releases and update delivery. A payment provider takes the money and sends events. When the seller changes provider, only the adapter changes: keys, activations and files stay where they are.

The first seller is nK, the team building Ownkey: brands Ghost Kit, Lazy Blocks, Visual Portfolio and Priority Vision. We move our own products and files into Ownkey the way a future customer would: through the CLI, the MCP server and the Lemon Squeezy importer, never by copying files into R2 by hand.

Checkout, tax, invoices, recurring charges and affiliates stay outside Ownkey. A merchant of record handles tax and invoicing. Ownkey does not do marketing email. Its revenue view is a minimal summary: sums and a daily series per currency for a period, filterable by brand and provider, with no MRR, churn or cohorts. The public beta serves sellers of any software, including WordPress, web apps, SaaS and desktop apps. Desktop support starts with online machine activations and updates. Offline licensing and signed license files are later work.

The code is licensed under AGPL-3.0-only, except the TypeScript SDK and the CLI, which are MIT ([LICENSING.md](LICENSING.md)). Outside contributors sign the [CLA](CLA.md) on their pull request. The repository is private until Ownkey opens to other sellers.

## 1. Terms

| Term | Meaning |
|---|---|
| seller | an Ownkey account. Every row belongs to a seller (`seller_id` on every table except the global ones in section 3) |
| user | a person who signs in to the seller dashboard |
| brand | a seller's brand: its own domain, account page, email sender, look, and its own provider connections |
| product | a plugin, theme or app of a brand |
| plan | a variant of a product: activation limit, billing interval, prices, mapping to provider prices |
| customer | a buyer of the seller: name, email, country |
| license | a key: product, plan, customer, paid-until date, locked renewal price, disabled flag |
| period | one paid stretch of a license: start, end, the payment that paid for it |
| activation | a site or machine where the key is active |
| subscription | a subscription at a provider that pays for a license |
| payment | a ledger entry for money received: new purchase, renewal, upgrade. Refunds and chargebacks are separate entries that point at a payment |
| checkout | an Ownkey-side request to pay for something (new purchase, renewal, upgrade) at a provider |
| release | a version of a product: zip in R2, sha256, channel |
| connection | a brand's link to one provider account (Lemon Squeezy, Polar, Paddle Classic, Paddle Billing, later Stripe, Dodo and Creem) |

## 2. Stack and layout

* TypeScript, pnpm monorepo, Biome, Vitest with `@cloudflare/vitest-pool-workers`.
* One Cloudflare Worker on Hono: API, public endpoints, webhooks, Cron Triggers, Queue consumers, MCP, static assets for the web apps.
* D1 through Drizzle ORM, migrations with Drizzle Kit. R2 for zips, exports and backups. Queues for incoming provider events and outgoing webhooks. Cron Triggers for reconciliation, backups and usage counts. Email through the Email Service `send_email` binding.
* Web apps (seller dashboard and customer account) in React with Vite, built into the Worker's static assets.
* Environments: `staging` and `production`, each with its own D1 and R2. API at `api.ownkey.dev`, dashboard at `app.ownkey.dev`.
* The marketing site at `ownkey.dev` lives in a separate repository.
* The CLI (`@ownkeyhq/cli`) and TypeScript SDK (`@ownkeyhq/sdk`) are published to npm from version tags in CI, with a changelog. The SDK covers the seller API and the public license and update operations. A clean machine can start with `npx @ownkeyhq/cli login`.

```
apps/worker      Hono: /v1, /download, /webhooks, /mcp, /account, cron, queues
apps/web         React: seller dashboard and customer account
packages/core    operations, D1 schema, license rules, provider adapters
packages/embed   ownkey.js: overlay and <ownkey-account>
packages/sdk     TypeScript client generated from OpenAPI
packages/cli     the ownkey command
```

The Worker also serves the transitional `/wp/v1` routes until their removal in M9b (section 8).

### One operation, three entry points

Every action is defined once: name, Zod input and output schemas, permission check, handler. The REST API (`/v1`), the OpenAPI document, the MCP tools and the CLI commands (through the SDK) are all generated from that registry. REST, MCP and CLI hold no logic of their own. Seller signup operations use the same registry machinery on the dashboard origin.

## 3. Data

Every table has `id` (text with a type prefix: `cus_`, `lic_`, …), `seller_id`, `created_at`, `updated_at` (ISO 8601 UTC). The global tables are `sellers`, `users`, `seller_signup_links`, and `email_deliveries`. A user can work for several sellers through `seller_users`. A signup link exists before the seller. Money is an integer in minor units with a currency. Prices and payment amounts are before tax.

| Table | Columns |
|---|---|
| `sellers` | name, plan, trial_ends_at |
| `users` | email, name |
| `seller_users` | seller_id, user_id, role (`owner`, `admin`, `support`), notify_sales, notify_renewals, notify_refunds, notify_subscriptions (push per event, on by default) |
| `seller_signup_links` | email, seller_name, hash, expires_at, used_at, sending_at, sent_at |
| `brands` | slug, name, domain, account_url, from_email, from_name, logo_url, colors, embed_origins (list), checkout_connection_id (the provider used for new payments) |
| `connections` | brand_id, provider, mode (`live`, `sandbox`), state (`active`, `legacy`, `closed`), closes_at (the date the provider stops charging, if known), credentials (encrypted), webhook_secret (encrypted), external_store_id, tax_behavior (`location`, `inclusive`, `exclusive`, or null) |
| `products` | brand_id, slug, name, key_prefix, key_visible (default true), logo_url (nullable), install_instructions, activate_instructions (nullable Markdown, max 2,000 characters each) |
| `plans` | product_id, name, kind (`single`, `bundle`), activation_limit (null = unlimited, applied per granted product), free_sites (default 10), grace_days (default 14), interval (`month`, `year`, null = lifetime), interval_count, downloads (`while_paid`, `lifetime`), support_interval, support_interval_count (null = no support period), price_amount, renewal_amount, currency |
| `plan_grants` | plan_id, product_id. Every plan grants its own product; a bundle plan grants several |
| `provider_prices` | connection_id, plan_id, kind (`new`, `renewal`, `locked`), amount, currency, interval, interval_count, external_product_id, external_price_id |
| `customers` | email (unique per seller), name, country |
| `customer_accounts` | customer_id, connection_id, external_customer_id |
| `licenses` | key, key_normalized (unique per seller), product_id, plan_id, customer_id, disabled_at, disabled_reason (`chargeback`, `refund`, `manual`), reminders_opted_out_at (nullable), paid_until (null = lifetime), support_until, activation_limit (null = unlimited), locked_renewal_amount, locked_renewal_currency, source (`lemonsqueezy`, `edd`, `polar`, `manual`, …), external_license_id |
| `license_periods` | license_id, payment_id, starts_at, ends_at, interval, interval_count, voided_at |
| `payments` | customer_id, license_id, connection_id, checkout_id, external_payment_id (unique per connection: Lemon Squeezy order or subscription invoice id, Polar order id, Paddle Classic `subscription_payment_id` or order id), kind (`new`, `renewal`, `upgrade`), amount, currency, tax_amount, fee_amount, net_amount, tax_behavior (`exclusive`, `inclusive`), paid_at (the provider's payment time), receipt_url (nullable HTTPS link) |
| `refunds` | payment_id, connection_id, external_refund_id (unique per connection), kind (`refund`, `chargeback`), amount, currency, tax_amount, fee_amount, net_amount, tax_behavior (`exclusive`, `inclusive`), refunded_at |
| `subscriptions` | license_id, connection_id, external_subscription_id, migrated_from_id (an older `subscriptions` row), status (`active`, `past_due`, `canceled`, `ended`, `paused`), grace_blocked, grace_snapshot_at, grace_invoice_floor_at, cancel_at_period_end, amount, currency, current_period_end, provider_updated_at |
| `checkouts` | brand_id, connection_id, customer_id, license_id (null for a new purchase), plan_id, kind (`new`, `renewal`, `upgrade`), amount, currency, external_checkout_id, url, status (`open`, `paid`, `expired`), expires_at |
| `checkout_offers` | id matches the checkout id, ordered snapshot of Polar product id, Ownkey plan id, fixed base amount and currency for each offer |
| `match_queue` | connection_id, external_subscription_id, payload, reason, candidates, resolved_license_id, resolved_at |
| `activations` | license_id, product_id, instance_id, site_url, site_url_normalized, kind (`production`, `staging`, `local`, `machine`), fingerprint_hash (nullable), reported_environment, first_seen_at, last_seen_at, deactivated_at |
| `lemon_instance_ids` | license_id, instance_id (unique per license), activation_id, release_id (null while active) |
| `releases` | product_id, version, channel (`stable`, `beta`), notes, released_at, yanked_at |
| `release_assets` | release_id, filename, r2_key, sha256, size, plan_ids (null = every plan that grants the product), platform, arch |
| `provider_events` | connection_id, external_event_id, type, status (`pending`, `processed`, `failed`), attempts, received_at, processed_at, error, body (kept 90 days) |
| `emails` | customer_id, template, to, status, error, sent_at |
| `email_deliveries` | message_id (Cloudflare's, unique), email_id (null until the send is recorded, or for mail without an `emails` row), attempt (the send attempt that produced the message), status (`deferred`, `delivered`, `bounced`, `failed`, `rejected`, `complained`), status_at, delivered_at, error, error_at. No `seller_id`: it is read only through its email |
| `notifications` | user_id, kind (`sale`, `renewal`, `refund`, `chargeback`, `subscription_canceled`, `renewal_failed`), subject_id (the payment, refund or subscription), amount, currency, dedupe_key (unique per user), read_at, pushed_at |
| `push_subscriptions` | user_id, endpoint (unique per seller), p256dh, auth, user_agent |
| `api_keys` | name, prefix, hash (SHA-256), scope (`admin`, `read`, and `proxy` from M2), last_used_at |
| `sessions` | kind (`user`, `customer`, `embed`, `signin_code`), subject_id, hash, expires_at, used_at |
| `webhook_endpoints` | url, secret, events |
| `webhook_deliveries` | endpoint_id, event, status, attempts, next_attempt_at |
| `usage_daily` | date, valid_licenses |
| `storage_reservations` | product, private R2 key, size, expiry, cleanup state |

Unique indexes: `(seller_id, key_normalized)`; `(license_id, product_id, site_url_normalized)` among active site activations; `(connection_id, external_event_id)`; `(connection_id, external_payment_id)`; `(connection_id, external_refund_id)`; `(license_periods.payment_id)`; `(connection_id, external_subscription_id)`; `(seller_id, email)` on customers; one `open` checkout per license.

Machine activations use the same table with `kind = machine` and a SHA-256 hash scoped to the license and granted product. Site rows have a null `fingerprint_hash`. Machine rows have a blank `site_url` and a reserved value based on `instance_id` in `site_url_normalized` for the legacy unique index. The partial machine index enforces one active row per license, granted product and fingerprint hash.

`licenses.paid_until` is the latest `ends_at` among periods that are not voided (null when a lifetime period exists). It is written in the same D1 batch that adds or voids a period, with one SQL expression, never computed in JavaScript from an earlier read.

A license is **valid** when `disabled_at` is null and `paid_until` is null, in the future, or within the plan’s grace period. Grace lasts until `paid_until` plus `grace_days` (14 days by default). It applies while a subscription is past due and eligible to retry, or is active and eligible to renew. A license without an eligible subscription expires at `paid_until`. A canceled or ended subscription, a pause in billing, and exhausted retries grant no grace. A refund-triggered cancellation blocks grace until a newer provider snapshot confirms that the subscription can renew or retry. Invoice events do not change the recorded grace eligibility of a subscription snapshot. Grace changes access only. The paid term, including the basis for computing the next paid period, follows the ledger.

Connection creation records the tax behavior when Polar supplies a recognized setting. A failed read or an unknown setting leaves the policy null. `connections.test` verifies the provider account and refreshes the policy after a successful read. Lemon Squeezy does not expose a store tax policy through its API.

Payment tax, fee and net amounts use the payment currency. Tax, fee, net and tax behavior are
nullable and use evidence for the specific payment. Refund evidence fields are reserved for
individual refunds. Cumulative provider snapshots still inform entitlement changes. Addresses,
tax identifiers, cards and invoices stay with the provider.

The ten-minute schedule revisits Polar payments with missing proceeds, including historical
records with an active or legacy connection. It fills the amounts from the paid order when the
order, pre-tax amount and currency match and the fee has settled.

## 4. Keys

* A new Ownkey key is `{PREFIX}-{UUIDv4}` in uppercase. The product sets the prefix (`LZB`, `GK`, `VP`), with `OK` as the default. Existing Crockford Base32 keys and imported provider keys keep their original values.
* Lookup normalizes the key: upper case, no spaces. Imported keys (Lemon Squeezy UUIDs, 32-hex EDD keys) are stored as they are and matched case-insensitively.
* The database row says which provider a key came from. The key's format never does.
* A key never changes. A new provider, a renewal or a plan change keeps the same key.
* An agency has one key with many site activations, not many keys.

### 4.1 Catalog: products, plans, bundles, files

Lemon Squeezy made us upload the same zip to every variant (Personal, Freelancer, Agency) and again to the bundle. Ownkey does not.

* **Files belong to the product.** A release is one version of a product with one or more assets. An asset with `plan_ids` null goes to every plan that grants the product. Uploading a version once is enough.
* **Plan-specific files are optional.** An asset can be limited to some plans (for example an extra add-on zip only for Agency). A plan sees every unrestricted asset plus the assets restricted to it.
* **Plans grant products.** `plan_grants` lists the products a plan gives access to. A normal plan grants its own product. A bundle plan grants several, so one bundle key downloads, activates and updates every product in it, and a product added to the bundle later is granted at once.
* **A bundle opens its products, it is not an archive.** A bundle license downloads each granted product's own latest file. Ownkey never builds a combined archive of the included products. A file the seller uploads to a release of the bundle's own product is the bundle's own file and is listed apart from the included products. A file an import created there is never listed, because Lemon Squeezy held a combined archive on the bundle.
* **One key for a bundle.** The public endpoints accept a key for product P when the key's plan grants P. A bundle key with a limit of 1 has one counted slot for each granted product (rule 2).
* **Key delivery.** Each purchase keeps its key. A license delivers the key to a buyer if any product its plan grants, including the bundle itself, has key delivery enabled. Changing delivery affects existing purchases and does not change keys, grants or activations. Seller tools continue to show the key. Legacy seller REST responses keep their fields. The dashboard includes the effective setting, and REST clients can request `key_visible` on products and licenses with the `X-Ownkey-Key-Visibility: 1` header. Product mutations that set `key_visible` also return it.
* **Access and support are separate.** `downloads = while_paid`: downloads and updates stop when the license expires, after any applicable grace period (the plugins). `downloads = lifetime`: downloads and updates never stop (the Ghost themes and their lifetime bundle). `support_interval` sets `support_until` from the purchase date, shown in the account page and the dashboard (the themes sell one year of support).
* **Imports dedupe files.** The Lemon Squeezy importer groups the files of all variants of a product by version and sha256 into one release. A file that exists in only some variants with a different checksum becomes a plan-specific asset. Files on a variant mapped to a bundle plan are skipped and counted on every run.
* **Our catalog decisions:** Ghost Kit Pro Freelancer allows 10 sites (Lemon Squeezy said 5 by mistake): an imported license gets the larger of its source limit and its plan's limit. Priority Vision themes and the Ghost Themes Bundle have lifetime downloads and one year of support.

## 5. Renewals and provider changes

This is the part that must survive every provider change without hurting the customer.

### A license outlives its subscriptions

A license is Ownkey's. A subscription is only a source of payment attached to it. Over its life one license can be paid by Lemon Squeezy, then Polar, then something else. Each payment adds a row to `license_periods`, so the customer's history reads "2025 Lemon Squeezy, 2026 Polar" on the same key. An event from a provider changes only that provider's `subscriptions` row and its own payments. It never sets the license's status directly.

### Renewal date rule (the same for every provider)

* A new live payment adds one plan interval (calendar months or years, not a day count) to the later of the payment's `paid_at` and the current `paid_until`. The interval is copied onto the period, so a later plan change does not alter old periods.
* Renewing early loses nothing: the customer pays earlier, the new period starts at the old `paid_until`.
* A lapsed license renews from the payment date. The customer does not pay for the time they had no updates.
* The payment is charged at checkout. There is no trial and no delayed first charge.
* After the payment, where the provider allows it, Ownkey moves the subscription's next charge to the new `paid_until` (Polar `current_billing_period_end`, Dodo `next_billing_date`, Paddle Billing `next_billed_at`, Stripe `billing_cycle_anchor`). Where it does not (Creem, Lemon Squeezy), the provider charges again one interval after the payment, and that payment again extends from `paid_until`: the customer keeps paying a little early but never loses time.
* An upgrade payment does not add time (section "Upgrades").

### Imported history

Imports do not go through the date rule. For each imported license the importer writes:

* one period that ends at the source's current end date: the Lemon Squeezy subscription's `renews_at` or `ends_at`, or the license's `expires_at`, or the EDD expiration date;
* past orders and invoices as `payments` with their real dates and no new periods.

A payment that already exists by `(connection_id, external_payment_id)` never adds a period, so a webhook for a payment the import already saw changes nothing.

The first Lemon Squeezy import claims the store number for that seller across live and sandbox
connections. Further imports can resume or rerun through that connection. Import status marks
Files as skipped when the import deliberately selected all five record and catalog parts without
Files, including older imports with those five parts complete and no Files run. A run reports
whether its current part advanced, needs a provider wait, or stalled. The seller dashboard stops
after a stall and lets the seller continue.

An EDD cutover can set a verified inclusive payment coverage timestamp on the imported period. Paddle Classic and the shared ledger use that timestamp as the payment cutoff, with the period's original `created_at` as the fallback for imports without explicit coverage.

A seller admin can import a verified Paddle Classic subscription payment on an EDD license with `connections.importPaddleClassicPayment`. Paddle's exact order and subscription payment IDs identify the payment. The Transactions report supplies the amount before tax as Total minus Tax and supplies the tax separately. The payment has an import timestamp and grants no license period or change to `paid_until`. An exact retry returns the original payment. Conflicting identifiers or amounts are rejected.

`connections.fillPaddleClassicPaymentTax` fills a null tax amount on an imported EDD payment using the verified exact Paddle order. The license and currency must match, and the order and payment timestamps must be at most two days apart. The input amount is the order Total minus Tax. The stored amount must equal that input or, when Tax is positive, the order Total. In the latter case the operation corrects the stored amount to Total minus Tax. It refuses the correction with `refunds_exceed_corrected_amount` when live refunds and archived adjustments together exceed the corrected amount. If live refunds fully cover the corrected amount, the normal refund settlement rules apply. The operation records the order evidence for exact retries and leaves payments with an existing tax amount intact.

A seller admin can record a verified Paddle Classic refund or confirmed chargeback against a live EDD payment or an imported Classic history payment with `connections.importPaddleClassicAdjustment`. The provider report type, adjustment ID and order ID come from independent provider evidence. The payment must belong to an existing buyer. An EDD payment may cover multiple licenses. A refund that only returns tax is skipped. The recorded pre-tax amount uses the payment currency and falls on or after the payment date and on or before its import date. Exact retries return the existing adjustment. Conflicting evidence, live refunds on the same payment, and amounts above the remaining historical balance are rejected.

Historical adjustments appear in payment and refund reads. They are stored outside the live refund ledger and do not enter license settlement. The payment view caps the total of archive and live refunds at the amount originally paid before tax. An archived provider order cannot be bound to a different payment. A signed adjustment at or before the payment import date on that order requires historical reconciliation before it can be applied. After records are archived, roll back only to a release that retains the archive check for the queued alerts and their replays. Missing original payments, unverified pre-tax amounts, and unresolved disputes remain outside the archive.

### Locked renewal price

* Every license carries `locked_renewal_amount` and `locked_renewal_currency` for the recurring base price before provider-managed discounts and tax. For a new purchase it is the plan's `renewal_amount` at the time of purchase. For an import it is the Lemon Squeezy subscription's current item price or the verified Paddle Classic recurring base price when available. A Paddle Classic pay-link renewal locks the price its checkout charged.
* A price change on the plan applies to new customers only. Existing keys renew at their locked price for as long as the license exists.
* An upgrade sets the locked price to the new plan's current `renewal_amount`.
* When Ownkey needs a checkout at a locked amount, the adapter's `ensurePrice(plan, amount, currency, interval)` returns a provider price. If the provider keeps an inline (ad-hoc) checkout price on every renewal, it uses that. Otherwise it creates a catalog price for that amount through the provider's API once and caches it in `provider_prices` (kind `locked`). Whether Polar renews an ad-hoc price at the same amount is unproven: check it in the Polar sandbox before M4, and use a cached catalog price if it does not.
* When an active Polar connection has a recorded inclusive account default, the seller dashboard and price preparation warn that tax may reduce what the seller receives if inclusive tax applies. The recorded default is an account observation. A checkout may use different tax treatment. A null or location-based observation leaves the checkout's tax treatment unknown. The warning preserves the locked amount and currency and sends the existing provider price unchanged.
* Only new-purchase Polar checkouts accept discount codes configured in Polar. Polar applies a coupon to invoices according to its configured duration.
* A new-purchase checkout for a plan accepts up to 5 attribution values, such as an analytics visitor id, and copies them to the provider checkout metadata unchanged. Keys starting with `ownkey_` are reserved, so a storefront cannot replace the values Ownkey matches payments by.
* A migrated subscription whose amount differs from the locked price is listed in the dashboard before its next charge, with three actions: keep it, change it through the provider where the provider allows it, or cancel it at period end and send Renew at the locked price.

### When a license can be renewed

The account page shows Renew, and the API accepts a renewal checkout, only when the license has no subscription that will charge again:

* no subscription at all, or
* its subscription is `canceled`, `ended`, or set to cancel at period end, or
* its subscription's connection has a `closes_at` before the subscription's `current_period_end`.

A `past_due` subscription is not renewable while the provider may still retry the payment. The account page shows the provider's "update payment method" link when available. After the Lemon Squeezy cutoff has passed and the seller has closed the connection, a last `past_due` snapshot no longer blocks a subscription that otherwise qualifies under the cutoff rule. For an imported license with a subscription Ownkey does not track, confirm the external subscription will not charge again before offering renewal. An import on its own does not confirm this.

A `paused` Paddle Classic subscription has no scheduled next charge and blocks a new renewal checkout while the provider can resume it. The account shows the subscription as paused and continues to show the license's own status and paid-through date. Updating the card on it makes Paddle charge at once and resume it, so the account's Renew opens that subscription's update-payment page and says the card is charged at once (`subscription.renew_page`). Its signed payment alert extends the same key like any renewal.

A disabled license, a lifetime license, and the subscription rules in this section, the Lemon Squeezy cutover hold included, are checked first, in that order, and their reason is the one reported. An EDD-bound license that would otherwise be renewable renews only through its renewal route below, and without one it is held with `edd_billing_unverified`. So an EDD license whose Paddle Classic subscription is active shows "Renews on" like any other subscription, and a paused or past-due one shows that state.

An EDD-bound license's renewal route:

* Connection: the one that took the license's last payment. An imported EDD payment counts as the Paddle Classic connection when a Classic reference names that payment or a Classic subscription is bound to the license. A license whose payments are all imported EDD payments and that has no subscription row counts as billed by the seller's live Paddle Classic connection that serves its brand; with two or more such connections the license stays on hold. The owner states that every EDD sale went through EDD with Paddle Classic (2026-11-26), and that statement is the confirmation the rule above asks for. Any other license without Classic evidence stays on hold, because an import alone does not show that an external subscription stopped charging. When the connection is not `active`, is past its `closes_at`, or takes no renewal checkout, the brand's checkout connection takes the renewal. A plan with no provider price on the chosen connection holds the license; it does not fall back.
* Price, before tax in its currency: the license's locked price when set, else the amount of its latest subscription with a known amount, else its last renewal payment, else its purchase payment. Upgrade payments do not count.
* With no payment, no mapped plan, no usable connection, or no `paid_until` (an imported lifetime entitlement), the hold stays.

### Renewing from the account page

1. The customer presses Renew on a renewable key.
2. Ownkey reuses the license's `open` checkout if one exists, otherwise creates one: the plan's provider product, the locked price, quantity 1, the customer's email, and metadata `ownkey_checkout_id`. If a renewable Lemon Squeezy key's original plan has no new-price mapping on the brand's active Polar connection, Ownkey accepts one mapped equivalent plan under "Upgrades" below. The mapped price must also have the original billing interval and count. Ownkey uses the equivalent's Polar product and the key's locked price and currency. Missing or ambiguous equivalents and missing locked prices prevent checkout. Ownkey reserves the equivalent-plan checkout before requesting the link. If the buyer retries while it is being prepared or a different quote is still open, they receive a conflict. After expiry, Polar must confirm that the previous session failed or expired before Ownkey issues a replacement.
3. The provider's webhook returns `ownkey_checkout_id` (in Paddle Classic's `passthrough`). Ownkey records the payment, adds a period by the date rule, attaches the new subscription to the same license, and marks the checkout paid.
4. When the new subscription starts, Ownkey cancels every other subscription on that license at period end through its own adapter, if that provider is still reachable. Paddle Classic has no period-end cancel and stops its subscription at once, which leaves the license's `paid_until` as it is (section 10).
5. If a provider sends the id on some events only, Ownkey also stores the provider's checkout or order id and matches on it.
6. The checkout returns the customer to the account with `license` and `checkout` query parameters: the storefront's `/account/` for the four brands with a branded `/purchase/`, otherwise the brand's account URL. The account opens that license and reads `GET /app/account/{brand}/checkout/status?checkout={reference}`, which answers for every brand. While the state is `processing`, the license shows "Payment received, confirming…" in place of Renew and the account checks again every 2 seconds. On `paid` it reloads the license, shows "Renewed until <date>" and fires the payment celebration once (section 13), unless the license shows a failed payment or is disabled, which shows instead with its action. A reload that fails is retried on the next check, past the 10 minutes below. After 60 seconds without `paid` it says the payment was received and the license will update within a few minutes, keeps Renew hidden, and checks every 10 seconds for up to 10 minutes. The hosted sign-in link keeps a well-formed `checkout` beside `license`, so a buyer signed out by the checkout returns to the confirmation. The return URL sent to a provider's subscription pages leaves `checkout` out. An unknown, expired or other-brand reference shows the license as usual. The hosted account drops `checkout` from its address once the state settles; the embedding page keeps its address.

### Changing provider

* A brand has one connection for new payments (`brands.checkout_connection_id`). Switching it changes where new purchases and renewals go. Nothing else moves.
* An old connection becomes `legacy`: it keeps receiving events for the subscriptions it still bills.
* When a provider announces its shutdown, the seller sets the connection's `closes_at` (for Lemon Squeezy: 2027-03-31). From that moment every subscription on it that renews after `closes_at` is renewable regardless of payment method. These licenses enter the renewal reminder sequence in section 12. This is the built-in version of the campaign we run for Lemon Squeezy now.
* When a provider moves subscriptions in itself, Ownkey links them without the customer doing anything. Polar sends `subscription.migrated` with `provider` and `provider_subscription_id` (and no `subscription.created` or `subscription.active` for this path): Ownkey finds the old `subscriptions` row by that id, creates the new row with `migrated_from_id`, and keeps the same license. Automatic matching applies the same subscription eligibility rules as manual matching and excludes the predecessor that the migration replaces. Missing, ambiguous or conflicting matches go to `match_queue` with their candidates for a person to resolve. Email and product are only a suggestion there, never an automatic match.
* During a Lemon Squeezy cutover, a cancellation with paid time remaining blocks renewal checkout and the account Renew action for 24 hours from the provider update, or until the paid period ends, whichever comes first. Once Polar links a charging subscription, it blocks renewal under the normal rules. Ownkey holds a queued cancellation notice for at least 24 hours from the Lemon Squeezy provider update. At delivery it checks all subscriptions on the license again. If any will charge, it suppresses the notice. Otherwise it can send the notice even if the original paid period elapsed during the hold, subject to the UTC daily notice limit in section 12.
* A person resolves an item by linking it to any license of the seller, a candidate or one found by key or email. The subscription then renews that license, linked to the old subscription when that one belonged to the same license. Linking the same item to the same license again changes nothing; linking it to another license, or to a license that another subscription will charge, is refused.

### Upgrades

An upgrade (for example Personal to Agency) changes the plan on the same key. The provider's subscription changes product with proration where the provider supports it, otherwise the customer pays the prorated difference as a one-time `upgrade` checkout. An upgrade payment adds no time: `paid_until` stays, the new activation limit applies at once, and the locked price becomes the new plan's `renewal_amount`.

A Polar product switch that resolves to the license's current plan keeps the license's terms. For a Polar subscription linked to its Lemon Squeezy predecessor, an equivalent plan also keeps the existing plan, activation limit and locked renewal amount and currency. Plans are equivalent here when they belong to the same Ownkey product and have the same plan name (ignoring ASCII letter case and surrounding spaces), kind and billing interval including its count. A Polar renewal checkout using an equivalent saves its offered product with the original plan. Payments and subscription snapshots for that product keep the original plan and license terms. A subsequent switch to a different Polar product follows the usual plan-change rules.

### Refunds and chargebacks

| Reversal | License key | Paid period | Provider subscription |
|---|---|---|---|
| Full refund of the first payment | Disabled with reason `refund` | Void the period paid by that payment | Cancel immediately |
| Chargeback | Disabled with reason `chargeback` | Void the period paid by that payment | Cancel immediately |
| Full refund of a renewal | Unchanged | Void the period paid by that payment | Cancel immediately |
| Partial refund | Unchanged | Unchanged | Unchanged |

Each reversal is recorded in `refunds`. Voiding a period recomputes `paid_until` from the remaining periods. For Polar, Paddle Billing and Lemon Squeezy, the provider cancellation is queued after the refund is recorded. Polar and Paddle Billing end the subscription. Lemon Squeezy cancels future charges immediately and retains the subscription through `ends_at`. A seller can see a failed cancellation and replay it in the provider event list.

Polar disputes are polled per connection. The first run sets the cutoff for existing disputes. An observed warning that becomes a dispute is processed when the dispute is first seen. A dispute first seen as won is recorded as a provider event and leaves the license unchanged.

A new purchase by the same customer creates a new valid key. A seller can re-enable a disabled license from the dashboard.

## 6. Rules, each one a test

1. Activating the same site or machine again returns the same `instance_id` and takes no extra slot. A deactivated site or machine that comes back gets its old row reactivated. When an imported site's original Lemon Squeezy ID has been released, activation returns a remaining active Lemon Squeezy ID or assigns an Ownkey ID when reactivating the old row.
2. Two concurrent requests for the last slot: exactly one succeeds. The count per granted product covers active `production` sites and, in the beta, active `machine` rows. A license with `activation_limit` null skips the count. The check and the insert are one statement, backed by the unique index.
3. Local and staging sites take no slot, by the host rules in section 6.1, up to the license's free-site cap.
4. Site URL normalization: drop the scheme and `www.`, lower-case the host, keep the path (multisite subdirectories), drop a trailing `/`.
5. Refunds and chargebacks follow the table in section 5. A voided period belongs to the reversed payment. Replaying a refund adds no second reversal or cancellation. Cancelling a subscription on its own keeps the license valid until `paid_until`.
6. A replayed or out-of-order event never lowers `paid_until`, never revives a disabled license, and never applies a subscription snapshot older than the stored `provider_updated_at`. A terminal status (`ended`) is not overwritten by an older update.
7. A new live payment adds one plan interval to the later of its `paid_at` and `paid_until`. A payment already recorded under `(connection_id, external_payment_id)` adds nothing. Lemon Squeezy's `subscription_payment_success` and `subscription_payment_recovered` for the same invoice are one payment.
8. A license renews from its locked base price, whatever the plan's current price.
9. A provider change never changes a key, its activations or its `paid_until`.
10. A license never has two subscriptions that will both charge for the same period.
11. Update checks and license checks do not write to the database on every request. `last_seen_at` is updated at most once a day.
12. The public update operation returns `download_link` only for a release that is not yanked and a license that grants the product, is not disabled, and either is valid under section 3, including subscription grace, or has a plan with `downloads = lifetime`. `/download` checks the same conditions again for a license-bound link before it streams. A regular download link lives 1 hour. A legacy EDD package URL is a sealed grant for one asset, one license, and one site activation. It can be reused while that site is active and the license grants access to the asset. Ownkey checks both conditions before serving the file.
13. `plugins-api` preserves the exact requests, responses and error text used by existing Pro WordPress plugins. It translates Ownkey `/v1` responses after the compatibility cutover. The `rule-13` test and its contract fixtures move to `plugins-api` with the compatibility layer (section 8).
14. Keys, tokens, secrets, machine fingerprints and their hashes never reach logs, including request URLs.
15. A seller's secret key never reaches the customer browser or the embedded account. The seller dashboard shows it once, in the creation response with `Cache-Control: no-store`. Dashboard creation requires an owner or admin session less than 15 minutes old. Lists contain only key metadata, and logs never contain the full key. An embed token lives 1 hour, is issued for one customer, and is held in memory by the iframe, not in a cookie. The account iframe loads only on the brand's `embed_origins` (`Content-Security-Policy: frame-ancestors`), and `postMessage` is accepted only from those origins.
16. Overlay: Esc closes it, focus is trapped inside and returns to the element that opened it, and below 640 px it fills the screen.
17. A sign-in link is single-use, lives one hour, carries its code in the URL fragment, and the response is the same whether the email exists or not.
18. Imports and webhooks are idempotent: running one again reaches the same state.
19. A payment, an imported period and its `paid_until` are written in one D1 batch.

### 6.1 Site kinds

Every site activation is stored with `kind` = `local`, `staging` or `production` and shown in the customer's account. Of these site kinds, `production` counts toward the limit. This matches what EDD Software Licensing, ACF PRO, Freemius, Elementor, Gravity Forms and WP Rocket customers already expect. Lemon Squeezy has no exemption, so Lemon Squeezy customers gain from it.

A site's `kind` is decided by the host only, recomputed from the stored host on every check, never from the path (so `example.com/staging` is production):

1. Normalize: lower case, strip the port and a trailing dot, convert IDN to punycode.
2. **local:** a single-label host; `localhost`, `*.localhost`; IPv4 `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`; IPv6 `::1`, `fc00::/7`, `fe80::/10`; TLDs `.test`, `.local`, `.localhost`, `.example`, `.invalid`, `.loc`; `*.ddev.site`, `*.lndo.site`.
3. **staging by label:** any whole label left of the registrable domain (Public Suffix List) equal to `dev`, `local`, `test`, `testing`, `stage`, `staging`, `staging` followed by digits, `stg`, `sandbox`. Whole labels only: `shop.developer.com` is production.
4. **staging by host:** `*.wpengine.com`, `*.wpenginepowered.com`, `*.cloudwaysapps.com`, `*.flywheelstaging.com`, `*.flywheelsites.com`, `*.wpcomstaging.com`, `*.mystagingwebsite.com`, `*.myftpupload.com`, `*.tempurl.host`, `*.wpmudev.host`, `dev-*` and `test-*` on `pantheonsite.io`, `stg-*`, `staging-*` and `env-*` on `kinsta.cloud` and `kinsta.com`, `*.instawp.xyz`, `*.instawp.co`, `*.instawp.link`, `*.instawp.app`, `*.tastewp.com`, `playground.wordpress.net`, `*.ngrok.io`, `*.ngrok-free.app`. WP Engine and Cloudways also serve production from these domains; they are exempt anyway because every major vendor exempts them, and the free-site cap limits abuse.
5. The `.dev` TLD is a real public TLD and is **production** (ACF and Gravity Forms agree).
6. The environment a client reports (`wp_get_environment_type()`) is stored and shown, but never makes a site free on its own. EDD trusts it, which lets anyone mark production as `staging`.
7. **Free-site cap:** a license may hold at most 10 `local` plus `staging` activations at once (`plans.free_sites`, default 10, with a per-license override). Past the cap, a new local or staging site is refused with the same error as a full limit. Unlimited licenses have no cap.
8. Support can turn the exemption off for one license, and add custom host patterns for one seller.
9. The pattern lists live in one file with a test per pattern, including the false positives above.

Sources: [EDD Software Licensing `is_local_url`](https://github.com/pronamic/edd-software-licensing/blob/409dd3b9c76b784aff473c97a2433fb2e51c78e1/includes/classes/class-edd-software-licensing.php#L2872-L2948), [ACF PRO license activations](https://www.advancedcustomfields.com/resources/license-activations/), [Freemius `is_localhost_by_address`](https://github.com/Freemius/wordpress-sdk/blob/0875c4ee3c941572f44d60cb2a687c54295db3d7/includes/entities/class-fs-site.php#L143-L245), [Elementor](https://elementor.com/help/staging-site-license-activation/), [Gravity Forms](https://docs.gravityforms.com/urls-ignored-for-gravity-forms-license-site-limits/), [WP Rocket](https://docs.wp-rocket.me/article/109-can-i-run-wp-rocket-on-localhost), [Lemon Squeezy activate](https://docs.lemonsqueezy.com/api/license-api/activate-license-key), [`wp_get_environment_type`](https://developer.wordpress.org/reference/functions/wp_get_environment_type/).

## 7. Access

* **Seller dashboard:** sign-in link by email, session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`).
* **Seller signup (OWNKEY-140):** the dashboard requests a signup link with the seller name and email. The response is the same for a new or existing email. The link lives 15 minutes and otherwise follows rule 17. Confirming the link creates the seller, its first owner and a dashboard session in one D1 batch. The 14-day trial starts at confirmation. Existing users sign in with their usual link. The dashboard owner can call the existing seller operations to set up the catalog. Dashboard API key issuance follows OWNKEY-177.
* **Signup link limits (OWNKEY-194):** requesting a link uses separate buckets for the connection IP and the trimmed, lowercase email. The provisional Cloudflare binding defaults are 10 requests per IP and 3 per email per 60 seconds, with dedicated namespaces in staging and production. Counts are approximate and local to each Cloudflare location. Both environments keep signup disabled. OWNKEY-198 owns review of these settings before opening signup. Confirmation continues to use its existing IP bucket and can create at most one trial per canonical email.
* **API, CLI, MCP:** a secret key `ok_live_…` or `ok_test_…`, stored as a hash. `ownkey login` saves the key in the user's config.
* **Customer account:** a sign-in link by email whose single-use code sits in the URL fragment (never sent to a server, never in a Referer). The page exchanges the code for a session with a `POST`. Or an embed token the seller's server gets from `POST /v1/customers/{id}/sessions` and passes to the iframe by `postMessage`.
* **Public license and update operations** in `/v1` work without a seller key. They are rate-limited per license key and per IP. The same limits apply to the transitional `/wp/v1` routes. Ownkey uses the connection IP unless `plugins-api` sends `X-Ownkey-Client-IP` with a valid `proxy` key registered by the Worker operator. Each environment registers the SHA-256 hash of its primary proxy key as `TRUSTED_PROXY_KEY_SHA256` and can register a second key as `TRUSTED_SECONDARY_PROXY_KEY_SHA256`. Keys outside these registrations cannot authorize a forwarded address. The foreground proxy limit runs before the key lookup. Proxied requests also keep the client IP and license key limits (OWNKEY-178).

* **Legacy release access:** either registered plugin proxy key can call `releases.latest` and `releases.downloadLink` over REST within its own seller. It can request a download link with an omitted or null `license_id`. These calls share the proxy admission limit and the IP limit with public forwarding. A missing or invalid forwarded IP uses the connection IP.


* **Legacy EDD updater bridge (OWNKEY-222):** `licenses.eddLegacy` accepts the shared `TRUSTED_PROXY_KEY_SHA256` registration. The API Worker can also register `EDD_LEGACY_PROXY_KEY_SHA256` for this operation alone. Each digest is lowercase SHA-256 hex. A match still requires a non-revoked D1 key with `proxy` scope in the environment's live or test mode. The product must belong to the key's seller. The bridge shares the public license-key limit and applies the proxy limit to the matching digest before key lookup and the client IP limit after authentication. It remains disabled unless the API Worker sets `EDD_LEGACY_ENABLED=true`.

## 8. Public endpoints

### Common API

Ownkey's public API for software clients is `/v1`. The `product_id` identifies the seller and product. The operation registry defines the public license and update operations exposed through REST, OpenAPI and the TypeScript SDK.

* `POST /v1/products/{product_id}/licenses/validate`, `/activate`, `/deactivate`: check a license or manage a site activation. Site activation uses a URL.
* `POST /v1/products/{product_id}/licenses/machines/activate`, `/machines/validate`, `/machines/deactivate`: manage online machine activations (rules 1 and 2). Activation requires a case-sensitive, opaque `fingerprint` of 1 to 500 characters and returns `instance_id`, `kind: machine` and `created`. Validation reports the license state in `valid` and `status`. The client checks `activation` for a matching active machine. Validation and deactivation require a fingerprint or machine `instance_id`. Both must match when supplied together. Responses and logs omit the fingerprint and its hash. A Worker awaiting the machine migration returns `503 machine_activations_unavailable` from these operations. The existing seller and signed-in customer activation lists and removal operations cover sites. A license key holder can release a machine using the dedicated deactivation operation.
* The public update operation accepts a `product_id` and an optional license key for any product. It returns the latest stable version and release notes from a release that has not been yanked. Asset selection takes `platform` and `arch` into account. It returns `download_link` only for an eligible license and matching asset under rule 12. Missing or ineligible keys receive version metadata without a link. The operation uses the public rate limits in section 7.
* `GET /download/{token}`: verifies the HMAC signature and expiry, rechecks the release and the license for license-bound links under rule 12, and streams the R2 object with `Content-Disposition`. Signed and EDD links also serve a single byte range with `206`, or return `416` for an unsatisfiable range after authorization. Section 11 describes the transitional links for legacy keys.

### WordPress compatibility for existing Pro plugins

Existing builds keep their `plugins-api` addresses, request and response shapes, and Lemon Squeezy and EDD error text. `plugins-api` keeps its WordPress.org description and changelog lookup. For EDD-era deactivation requests that omit `instance_id`, it uses the key and normalized site URL.

For transitional WordPress activation and update requests, the registered shared proxy receives HTTP 400 with `This license key is for a different product.` when the requested product and the Lemon Squeezy license belong to its seller, and the license grants no access to that product. The compatibility layer adds the legacy invalid license status and null expiry. Public license validation and unauthenticated WordPress requests continue to give the same reply for a mismatched or unknown key. For a Lemon Squeezy license owned by the proxy seller, WordPress activation returns the supplied active instance ID if it belongs to the same normalized site. Deactivation reports whether the instance was released so the compatibility layer can omit license status on an already released or unknown instance.

For the cutover, `plugins-api` can send `X-Ownkey-Legacy-Plugin: 1` on common site activation and update requests with a Lemon Squeezy key. Either registered shared proxy can use the header for its own seller from a server request. Activation and update report `license_wrong_product` under the same conditions as the transitional route. In this mode, update checks download eligibility even when no archive exists and picks the newest stable release with an archive available to the license's plan. Download links are bound to the license under rule 12.

For builds that still send EDD form requests directly to the old store, a separate Worker adapter can forward root POSTs for configured item IDs and the actions `activate_license`, `deactivate_license`, `check_license`, and `get_version`. The adapter ships disabled and without routes. Existing package GETs and requests outside the bridge continue to the legacy origin. During cutover, the old WordPress origin must reject remote EDD license operations to keep Ownkey authoritative. Activation returns HTTP 200 with an EDD boolean success and a familiar refusal code when applicable. Deactivation returns HTTP 200 for a site it deactivated and a non-200 status on failure. License checks return the EDD status and expiration for a recognized key. A valid key returns `site_inactive` when the supplied site has no active row. Update replies contain `new_version`, `sections: {}`, and identical `package` and `download_link` fields. Those fields are empty unless an eligible license has a real active site row for the normalized URL and the chosen asset is available to its plan. A populated link uses the sealed grant in rule 12.

In M2, `plugins-api` keeps checking Lemon Squeezy and EDD keys with the existing backends and gets the download link from Ownkey. In M5 it sends new Ownkey keys to the common license and update operations, translates the responses, and can roll back that routing with an environment flag. Existing Lemon Squeezy key checks stay on their current backend until the M3 switch. EDD key checks stay on their current backend until the EDD cutover in M7.

The contract fixtures follow the compatibility logic to `plugins-api` and must pass there with the same expectations and synthetic data. Remove Ownkey's transitional `/wp/v1` routes before opening the repository, after the `plugins-api` cutover and seven days without production requests to those routes.

### Service endpoints

* `POST /webhooks/{path}/{connection_id}`: provider events, where `path` is the provider adapter's webhook path (`polar`, `lemonsqueezy`, `paddle-classic`). Each connection's `webhook_url` gives the full URL on this deployment's API origin, and the connection drawer shows it with Copy. It is null when the route refuses the connection's events: the connection is closed, or it is live on a deployment that serves sandbox connections only.
* `GET /account/*`: customer account. `GET /embed.js`: embed script.
* `/mcp`: MCP server (Streamable HTTP), authorized with a secret key.

## 9. Operations (REST = MCP = CLI)

| Group | Operations |
|---|---|
| brands | list, get, create, update, set checkout connection |
| products | list, get, create, update, upload or remove a product logo |
| plans | list, create, update, set granted products, map provider price, correct its external IDs, replace its plan, remove its mapping |
| releases | create, add asset (upload, sha256 computed on the server, optional plan restriction), prepare, confirm and cancel a direct upload, publish a confirmed release, list, latest, set channel, yank, remove an obsolete asset with confirmation, issue a seller-scoped download link, read seller storage usage |
| connections | list, create with provider-specific credentials (for example, Lemon Squeezy API key and store id, Polar organization token and webhook secret, or Paddle Classic vendor id, auth code and public key), test, set state, delete |
| imports | `lemonsqueezy` plan (dry run with a report) and run (resumable, in parts: `files`, `catalog`, `customers`, `payments`, `subscriptions`, `licenses`); `edd` register and list sources, reserve, upload, status, plan and run; connection import status, Lemon Squeezy switch readiness and Polar customer linking |
| customers | list, get, find by email, search by part of an email, a name or a license key (at least 3 characters, up to 20 customers), update, export |
| licenses | find by key, list (the seller's licenses, newest first by default, with counts of valid, expiring in 30 days, past due and disabled. Search by customer email, name or license key. Filter by brand, states or products. Sort by oldest first, earliest expiration or most active production sites), list by customer, get (with whether it can be renewed and why not), create manual, add period, set limit, set locked price, disable, enable, transfer to another customer |
| activations | list by license, deactivate |
| payments | list (the seller's payments, newest first by default, with refunds, tax, fee and net. Search by customer email, name or order ID. Filter by brand, paid time, providers, products or payment types. Sort by oldest first or largest amount, with a currency required for amount sorting), get, list by customer, list refunds |
| checkouts | create renewal checkout for a license (refused unless renewable), create upgrade checkout, create checkout for a plan |
| match queue | list, resolve |
| emails | resend license, send sign-in link |
| sessions | create embed session for a customer |
| provider events | list, get, replay |
| overview | summary (revenue per currency and new licenses for a period with a daily series and the previous period, filtered by brand and provider; valid licenses with the seller's tier; production sites; top products), attention (failed and stuck events, open match items, connections closing soon, brands without a checkout connection, connections without a webhook secret, past-due licenses) |
| webhooks | endpoints CRUD, deliveries list, redeliver |
| export | run (admin only, JSON and a ZIP of CSV tables in R2, authenticated download links) |
| api keys | list, create, revoke |

The CLI mirrors the groups: `ownkey brands create …`, `ownkey releases push lazy-blocks-pro 4.2.0 ./lazy-blocks-pro.zip`, `ownkey import lemonsqueezy --only files`, `ownkey licenses find LZB-…`. Output is a table by default, JSON with `--json`.

The table includes planned operations. Manual license creation and transfer and customer creation
and update are tracked in OWNKEY-252. Outgoing webhook management is tracked in OWNKEY-144.
A standalone customer export and a seller-initiated
upgrade checkout still need a contract. Provider-initiated plan changes already apply to eligible
licenses through incoming events (see section 10).

Seller transports share a registry and apply the following transport rules.

- Customer-session operations use the account REST endpoints. Seller MCP and CLI omit them.
- Release assets use binary REST uploads or inline base64 over MCP. The direct-upload flow moves
  bytes separately and shares prepare, confirm, cancel and publish operations. The CLI uses
  `releases push` for binary and direct uploads.
- EDD snapshot upload uses the binary REST endpoint and `imports edd upload` in the CLI. EDD
  license catch-up and activation reconciliation use REST and CLI. MCP omits these operations
  and the EDD legacy lookup used by the compatibility proxy.
- API key creation via MCP accepts seller key scopes. REST and CLI also support the compatibility
  proxy scope. REST also admits registered proxies for release lookup and download links.

- `imports.lemonsqueezy.readiness` reports counts for one Lemon Squeezy connection. It counts active and past-due subscriptions without scheduled cancellation, subscriptions without a license, subscriptions with a Polar successor, open match items across the seller's Polar connections, and distinct licenses with a canceled Lemon subscription without a successor.
- `imports.polar.linkCustomers` previews a customer's exact normalized email match in one Polar organization. Apply sets a missing `external_id` only for an unambiguous match and confirms it with Polar before recording the Ownkey customer account. Existing external IDs that name a customer of the seller can restore a missing account link. Conflicts are reported and existing links are preserved.

## 10. Providers

Each provider has one adapter (`ProviderAdapter` in `packages/core/src/providers/adapter.ts`), looked up from the connection with `adapterFor`. It can verify the signature and parse the body into normalized events, apply a stored event, create a checkout, ensure a price, stop a subscription's future charges, move the next charge, list the provider pages that manage a subscription and return a link to one, and fetch a receipt. A capability a provider lacks is absent from its adapter, and callers handle the absence instead of naming providers. The dashboard reads the connection's `capabilities` (`new_payments`, `renewals`, `price_mapping`), derived from the adapter. [docs/providers.md](docs/providers.md) is the path to add a provider.

Normalized events: `payment.succeeded` (with kind `new`, `renewal` or `upgrade`, `external_payment_id`, `paid_at`), `refund.created`, `chargeback.created`, `subscription.updated` (a full snapshot with `provider_updated_at`), `subscription.migrated`, `customer.updated`. Payments and refunds are facts applied once; subscription snapshots are state applied only when newer.

Webhook flow:

1. Verify the signature.
2. Insert into `provider_events` with status `pending`. A duplicate `external_event_id` whose row is `processed` is acknowledged and dropped; one that is still `pending` or `failed` is enqueued again.
3. `queue.send` the event id, then respond 200. If the send fails, respond 500 so the provider retries.
4. The consumer applies the event in one D1 batch and sets `processed`. Retries go to a dead-letter queue after the last attempt, and the row becomes `failed` with its error.
5. A Cron every 10 minutes re-enqueues rows still `pending` after 10 minutes. The dashboard lists `failed` rows with Replay.

Payment idempotency does not rely on the event id: a payment is keyed by `(connection_id, external_payment_id)`, a refund by `(connection_id, external_refund_id)`.

Capabilities differ by provider (checked against vendor docs on 2026-11-18):

| Capability | Polar | Paddle Billing | Stripe (deferred) | Dodo | Creem | Lemon Squeezy | Paddle Classic |
|---|---|---|---|---|---|---|---|
| Metadata echoed in webhooks | `metadata` | `custom_data` | `metadata` | `metadata` | `metadata` (some events) | `custom_data` (some events) | `passthrough` |
| Inline price for a subscription | yes (`prices`, product required) | yes | yes | no, one-time only | no, one-time only | yes (`custom_price`) | yes (pay link) |
| Move the next charge date via API | `current_billing_period_end` (unproven, check in sandbox) | `next_billed_at` | `billing_cycle_anchor` / `trial_end` | `next_billing_date` | no | no | `payments_reschedule` |
| Cancel at period end via API | yes | yes | yes | yes | yes | yes | no, `users_cancel` deletes at once and charges nothing more |
| Link to an existing customer | `external_customer_id` | `customer_id` | `customer` | `customer_id` | `customer.id` | email only | email |

### Lemon Squeezy (until 2027-03-31)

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
| `order_refunded`, `subscription_payment_refunded` | refund of that payment: void its period (section 5) |

* Import through the Lemon Squeezy REST API: stores, products, variants, variant files (with their version) → `releases` and zips in R2. Then customers, orders and `subscription-invoices` (→ `payments` with their real dates), subscriptions (current item price → locked price; payment method), license keys (`license-keys`: one period ending at the subscription's `renews_at`/`ends_at` or the key's `expires_at`, per section 5 "Imported history"), activations (`license-key-instances`: `name` → `site_url` and each `identifier` → an external instance ID). Import stores every Lemon Squeezy instance ID for the activation that represents its license and normalized site. A rerun creates nothing twice. Lemon Squeezy file URLs expire in 1 hour, download them at once.
* A daily Cron compares each open Lemon Squeezy connection's keys, subscriptions, and active instances with Ownkey. For a site with recorded Lemon IDs, it counts only active Lemon IDs. An active site without recorded IDs counts once until reconciliation can classify it. It skips licenses linked to a Polar successor, their predecessor subscriptions and their Lemon Squeezy instances, including when a key or subscription is missing from the Lemon Squeezy listing. It saves the differences and resumes at the saved page after a rate limit. The job writes reports and progress and may add a missing Lemon Squeezy instance ID when an active Ownkey activation already matches the license and normalized site. It does not create, change or end activations or change statuses. All other differences are report-only.
* Existing `/v1` validation accepts each active external instance ID. Deactivating by a recorded Lemon Squeezy ID releases that ID. The last release ends the site activation when the original site ID is also a recorded Lemon Squeezy ID. A site with an Ownkey ID or an original ID whose source is still unknown keeps that original ID active. `/wp/v1` deactivation accepts these IDs for Lemon Squeezy clients.
* The reconciliation treats key status and paid-through date differences as explained when a fully refunded first payment disabled the Ownkey license. A recorded explanation applies to one connection, resource, record, field, and exact pair of values. A change to either value is a new difference.
* The connection's reconciliation report is available in the Imports drawer and through `lemonReconciliation.list`. The clean-day streak counts complete, consecutive UTC days with zero unexplained differences. Partial or stale coverage clears the reported streak.

### Polar

* One Polar organization per brand, one connection per brand.
* When the seller changes a Polar new-price mapping to a different product, Ownkey retains the earlier product as a renewal mapping for the same plan. For an existing subscription, that mapping can confirm the license's current plan. A change to another plan requires a new-price mapping. Checkout uses the plan's new-price mapping.
* Signature: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`).
* Events: `order.paid` → customer, payment keyed by the order id, license (new, or a period on an existing one by `ownkey_checkout_id` or `subscription_id`), key email. `subscription.active`, `subscription.updated`, `subscription.canceled`, `subscription.uncanceled`, `subscription.past_due`, `subscription.revoked` → subscription row, applied only if newer than `provider_updated_at`. `subscription.migrated` → link to the old subscription (section 5). `order.refunded` → refund of that payment.
* Polar's Lemon Squeezy migrator stops the Lemon Squeezy subscription first. Its `subscription_cancelled` starts the hold described in section 5. Polar activates its imported subscription and sends `subscription.updated` and `subscription.migrated`. The migration event carries `provider: "lemon_squeezy"` and the original subscription ID. The migration event links the license in either arrival order. After that link, canceled or expired Lemon Squeezy snapshots for the predecessor subscription and expired or disabled updates for its key leave the Ownkey license status, term and activations intact. The imported Polar product may be archived to keep it out of new sales while its existing subscriptions renew. On a linked Lemon Squeezy import, updates for unmapped Polar products keep the license on its Ownkey plan. When the seller points a Polar plan at the imported product, subscription updates and renewals preserve the linked license's terms if the mapped plan is equivalent under section 5. Updates to a different tier still apply the mapped plan. Cancellations, past-due events and `subscription_cycle` payments continue to apply to the linked license.
* New purchases: the brand's Buy button opens Polar's hosted checkout, where the buyer enters email and payment details. The seller's authenticated `checkouts.createForPlan` operation can create the session for the selected plan without a buyer email. Ownkey sends `metadata.ownkey_checkout_id` and leaves the customer unset until the signed `order.paid` event binds the buyer and issues the key. Ownkey supplies downloads and manages licenses and activations. If Polar omits the buyer's email from the paid event, Ownkey uses a linked customer or looks up the Polar customer profile. If neither provides a recipient, the event fails and the checkout stays open for recovery.
* The path plan is selected by default. Optional `alternate_plan_ids` lists other plans of the same product in display order. Every offered plan needs one new-price mapping on the brand's active Polar connection and a distinct Polar product. Ownkey sends a fixed price for each product with the Polar 2026-04 checkout API. Optional `discount_id` applies a Polar discount to a new checkout. The listed and locked recurring prices stay at the configured base. Optional `return_url` enables Polar's Back button and must use HTTPS on the brand domain or an origin configured for that brand, with no URL credentials.
* New checkouts for Ghost Kit, Lazy Blocks, Visual Portfolio and Priority Vision, Polar and Paddle Classic alike, return to their configured branded `/purchase/` with an opaque Ownkey checkout reference. New checkouts of other brands keep their existing account success URL. Renewal checkouts of every brand return to the license in the account, per section 5. The purchase frame reads `GET /app/account/{brand}/checkout/status?checkout={reference}`, which returns `state` by default, plus `license_id` with `state: "paid"` when the checkout has a license. The optional `signal=purchase-completed` query also returns `purchase_completed: true` for a paid new purchase. An applied verified payment is `paid`. An open checkout within its payment window is `processing`. Missing, unknown, expired and other-brand references are `unavailable`. A return page opened with no `checkout` parameter, no purchase link and no sign-in link sends the buyer to the brand's account page instead. The return page shows one centered status: a mark, a title, one muted line and its actions. It checks every 2 seconds while the state is `processing` ("Confirming your payment" / "This usually takes under a minute."), offers Check again as a quiet text action after 20 seconds, and after 30 seconds without an answer stops and shows "Taking a little longer" / "We'll email your download link when it's ready." with Check again, which checks for another 30 seconds. On `paid` the spinner closes into a check and the page shows "You're all set" / "We've emailed you the download link." with "Open your account", the brand's account URL with `license` set when the status names one. A status that does not load shows "We couldn't check your payment" / "Give it a moment and try again." with a Check again button. An `unavailable` reference shows "We can't find this payment yet" / "It may still go through in a few minutes.". These two show Contact support when the brand has a support URL; processing and paid show neither Contact support nor All purchases. Each time the page shows `paid`, it fires the payment celebration once (section 13). The reference grants no account or download access. A storefront can opt in through `data-purchase-events="1"` on the account script. The embed removes the checkout parameter from the address bar, retains the reference in history for reload, and emits `ownkey:purchase-completed` only after payment of a new purchase is verified by the registered frame.
* Ownkey saves the offered products, plans, amounts and currencies with the checkout in one transaction. A first `order.paid` for a multi-plan checkout must identify the checkout and the selected Polar product. The Ownkey id and Polar id must resolve to the same checkout when both are present. The signed product and currency must match a saved offer. A paid event that arrives before its marked checkout or snapshot is available retries. The paid checkout, payment and license commit together with the selected plan. The license locks its recurring base from the saved offer, independent of coupons, tax and later price mapping edits. Legacy single-product sessions keep their existing fulfillment path.
* Apply the checkout-offer migration before enabling storefront selection. Disabling storefront selection stops new multi-plan sessions. Before downgrading the Worker to a version without selection support, let existing multi-plan sessions pay or expire and finish processing any pending paid events for them.
* Prefilled purchases and renewals include the buyer's email and the Ownkey customer id as `external_customer_id`. Locked prices go through `ensurePrice` (section 5); check in the sandbox whether an inline `prices` amount repeats on renewal.
* After a renewal payment, patch `current_billing_period_end` to the new `paid_until` (section 5).
* Polar products carry a Custom benefit with text and a link to the brand's account page. The License Key and File Downloads benefits are not used.
* Manage-subscription link: `POST /v1/customer-sessions/` → `customer_portal_url`.
* Lemon Squeezy subscriptions moved by Polar's migrator are matched as described in section 5.

### Paddle Classic (EDD subscriptions stay here)

Our EDD customers keep paying through Paddle Classic. EDD itself goes away: Ownkey imports EDD's licenses and activations and takes over Paddle Classic's subscription alerts. A Classic connection takes renewals and manages subscriptions of the licenses it bills. It takes no new purchases, and a brand cannot choose it as its checkout connection.

* Signature: `p_signature`, RSA-SHA1 over the PHP-serialized, sorted alert fields, verified with the vendor public key.
* Alerts: `subscription_created`, `subscription_updated`, `subscription_cancelled`, `subscription_payment_succeeded` (new period), `subscription_payment_failed`, `subscription_payment_refunded`, `payment_refunded`, `payment_dispute_created`.
* `external_event_id` = `alert_id`. A payment is keyed by `subscription_payment_id` (renewals) or `order_id` (first payment). A `subscription_payment_succeeded` with `initial_payment = 1` that the import already holds adds nothing.
* A `subscription_updated` alert with different old and new plan IDs applies the mapped plan to the existing license without extending it. Classic's documented payment alerts have no reliable way to identify an immediate charge for changing plans. Ownkey treats a `subscription_payment_succeeded` alert with `initial_payment = 0` as a renewal, even if the payment came from a plan change.
* Before enabling alerts, an admin uses `connections.bindPaddleClassicSubscription` with the verified Classic subscription and initial paid order, plus its exact imported EDD license and payment. The default `anchor_mode: initial_purchase` requires an imported EDD purchase (`kind: new`).
* Use `anchor_mode: replacement_renewal` or `anchor_mode: replacement_upgrade` when the verified first paid order on the current Classic profile was imported on the existing license with `kind: renewal` or `kind: upgrade`, respectively. Both replacement modes require the payment to match the seller, customer and license. The live EDD source must match the product's brand and hold the license's EDD reference and the single immutable verified order-to-license reference for that exact payment. Ownkey records the mode on the Classic initial-order reference. One Classic profile may bind to a license. Hold competing active profiles, payments or references, missing initial payments and ambiguous matches for reconciliation.
* In all modes, supply both `recurring_amount` in minor units and `currency` when the current recurring price before tax is verified. Omit both when the price is unknown, including when Paddle Classic supplies only the next gross amount. A new binding without a price leaves the subscription amount and currency null and preserves the license's existing locked price.
* Bind a verified paused profile with `status: paused` and `current_period_end: null`. A strictly newer signed Classic snapshot can pause or resume the stored subscription. A pause clears the scheduled date and preserves the license's paid period. A status update can resume billing without adding a paid period. A renewal alert updates the snapshot only after Ownkey records or matches its payment.
* Binding and processing the initial paid alert for the bound subscription and order preserve the imported payment, paid period, customer, plan, key and activations. A later signed renewal extends the same license and applies the amount and tax from the alert once. Use `connections.bindPaddleClassicPayment` to match later imported renewals by their verified Classic order and subscription payment IDs, so retries and adjustments find the same history.
* Use `connections.bindPaddleClassicOneOffOrder` on the live, open Classic connection to bind a verified standalone order with a positive decimal ID to its exact imported EDD payment and license. The live EDD source must match the product's brand and hold the license reference and the single immutable order-to-license reference for that payment. The default `order_mode: purchase` requires `kind: new`. Explicit `order_mode: manual_renewal` requires a verified standalone renewal imported with `kind: renewal`. One-off, subscription and native payment identities cannot claim the same Classic order. A license may have several distinct standalone orders with distinct payments.
* A signed `payment_refunded` or `payment_dispute_created` for a bound standalone order settles against its imported payment using the shared ledger. The binding and alerts create no subscription or paid period for the imported payment. A `subscription_payment_refunded` alert requires subscription payment evidence.
* Renewal checkout: `POST /2.0/product/generate_pay_link` with the plan's mapped Classic subscription plan as `product_id` (a `provider_prices` row of kind `new` whose `external_price_id` is the Classic plan id), the price as both `prices[0]` and `recurring_prices[0]` (`USD:17.00`), `trial_days=0`, `quantity_variable=0`, `discountable=0`, `customer_email`, `passthrough` `{"ownkey_checkout_id": "chk_…"}`, `return_url`, and `expires` two days ahead. Ownkey keeps the link as the checkout URL with no provider checkout id and never logs it. Classic takes no new purchases.
* One Classic vendor account serves every brand of the seller, so a plan of any brand can map to the seller's Classic connection, and an EDD license with only imported EDD payments and no subscription renews through it (section 5).
* A `subscription_created` or initial `subscription_payment_succeeded` whose `passthrough` names an Ownkey renewal checkout on this connection creates the subscription on that checkout's license, in either order. The payment alert records one `renewal` payment keyed by `order_id`, adds a period by the date rule, locks the license at the checkout's price, and marks the checkout paid. It then cancels the license's other subscriptions and moves the new subscription's next payment to the license's `paid_until` date: `POST /2.0/subscription/payments` with `is_paid=0` finds the next payment, and `POST /2.0/subscription/payments_reschedule` with `payment_id` and `date` moves it. A move Paddle refuses is logged and skipped; a next payment Paddle has not listed yet retries. A redelivered or reordered alert changes nothing. Ownkey stores only the checkout id from `passthrough`.
* Tax: Ownkey stores Classic amounts before tax (`sale_gross` minus `payment_tax`). Whether the pay-link price includes tax follows the vendor account's sales tax setting: added on top, the buyer pays the price plus tax; included, tax comes out of the price and the seller receives less. The locked price is the checkout's price either way, so it never drops from one renewal to the next.
* Accept other correctly signed alert types with HTTP 200 without storing them. Malformed alerts for a supported type still fail validation.
* Manage pages: an active or paused subscription offers `update_payment` and `cancel`, a past-due one offers `update_payment`. Each click reads `update_url` or `cancel_url` for the subscription from `POST /2.0/subscription/users`, so a link that changed after an update is never stale. Ownkey stores and logs neither URL and accepts only HTTPS URLs on a `paddle.com` host. A canceled subscription is `deleted` at Paddle, which lists no URLs for it, so it offers no page. Updating the card on a paused subscription makes Paddle charge it at once.
* Cancellation: `POST /2.0/subscription/users_cancel` with the subscription id. Paddle sets the subscription to `deleted` at once, charges nothing more, and sends `subscription_cancelled` with `cancellation_effective_date`, the end of the paid period. The license keeps its own `paid_until`. When a renewal through another connection cancels the license's other subscriptions (section 5), a paused Classic subscription is included, since resuming it would charge. When `users_cancel` fails, Ownkey treats a subscription that `subscription/users` lists with `state=deleted` as canceled, and otherwise retries.
* Today the primary alert URL points to EDD's gateway. At cutover, stop EDD from applying new renewals and drain its accepted work. Hold Classic ingestion and processing in Ownkey while taking and applying the final EDD snapshot. Keep intervening Classic deliveries available for verified replay. Resume ingestion after the import, catch-up and binding checks in the [EDD import runbook](scripts/edd/README.md). Keep existing reporting destinations separate from billing.

### EDD import for any store

* An admin registers an EDD source for a brand and reserves a seller-owned job. A seller read key can list source handles. The admin uploads one private UTF-8 JSON envelope containing the version 1 WordPress export and explicit mappings through the CLI or REST. The binary body has a 10 MiB limit. It stays immutable for the job. MCP can reserve a job and use its ID for status, preflight and continuation.
* A signed-in owner or admin downloads the version 1 exporter from the dashboard's EDD import drawer, with the WP-CLI command and the advice to keep the script and the export outside the web root. The build copies `scripts/edd/export.php` unchanged, and the Worker serves it only on that session route, as a `private, no-store` attachment typed `application/octet-stream`.
* An admin can opt in to buyer provisioning by selecting source customer IDs in the private envelope. Each selected customer needs a valid normalized email unique across the entire export. Selection cannot overlap an explicit customer mapping. Before writing licenses, run resolves the selected buyers in bounded slices. It creates a seller customer with the normalized email and the trimmed `customers.name` when present. For an existing customer of that seller with the same email, it fills a missing or whitespace-only name and sets `updated_at` to the job's reservation time only when it fills the name. The existing email, country, creation time, and any nonblank name are preserved. Explicit mappings continue to use the specified customer ID and leave the mapped profile intact.
* Version 1 exports may include `customers.created_on`, the original `YYYY-MM-DD` calendar date from EDD's customer record. Run records valid dates on selected buyers, including existing buyers on reimport, using the registered source and source customer ID. A date after the job's UTC reservation day or evidence that conflicts with an existing reference is held and counted in the receipt. Explicit mappings alone leave date evidence untouched. `customers.get` returns `edd_created_on` when the customer's dated references from the seller's EDD sources agree and `null` otherwise. The dashboard uses this field for “EDD customer since”.
* Status and preflight are read-only. Status reports the saved phase and counts. Preflight reports only counts and diagnostic codes. Each run call advances one bounded slice, with entitlements before history. The caller repeats run until the job is done or expired. The resume window starts at reservation and lasts 24 hours. Completion and expiry close the job and clean up its exact private snapshot while retaining a safe receipt.
* Importing leaves recurring billing with its current provider. M7 covers the separate cutover of our Paddle Classic alerts. The staging gate uses a representative 6,000-license export of about 10 MB. Hosted capacity requires a full staging run and resource measurements. See the [EDD import runbook](scripts/edd/README.md).
* Import licenses with their keys, status, expiration, activation limit, customer, and the Paddle Classic subscription id where EDD has one. Write one period ending on the EDD expiration date and import past orders as payments without new periods (section 5). Re-running the import reaches the same state.
* `imports.edd.catchUp` is an admin operation for one previously imported EDD license. Use the verified final snapshot, exact unchanged source and entitlement identity, expected Ownkey state, and a proven payment cutoff. A newer observation can extend a finite expiry or advance coverage on the original period. The operation updates the period and `paid_until` in one compare-and-set batch. It preserves period identity and `created_at`, activations, and payment history. A conflicting period, payment, checkout, disable, or mapping requires reconciliation before cutover.
* `imports.edd.reconcileActivation` is an admin operation for one exact EDD Software Licensing site on a previously imported license. After EDD activation writes stop, supply the verified source, license, product, site and observation time with the expected Ownkey row or its absence. Ownkey can insert the `edd-{site_id}` row, including an inactive audit row, or change the active state of that exact row. Changed or ambiguous identities, another active row for the same license, product and normalized site, and stale observations conflict. Replays of the same observation are idempotent. Activation timestamps record the cutover observation. The operation preserves existing instance IDs, other activations and the license and its history.
* Import EDD Software Licensing sites as activations and generate an `instance_id` for each imported site. The public deactivation operation also accepts a key and site URL for clients without an `instance_id`.
* The EDD source binding keeps renewal reminders off. Renewal checkout for an EDD-bound license goes through its renewal route (section 5) and stays on hold without one. A subscription that charges, is paused, or is past due reports its own reason.

### Paddle Billing

* A Paddle Billing connection uses a Paddle account ID (`slr_…`), an API key for the same environment, and a notification destination secret. `GET /account` verifies the account and `GET /settings/tax` reads its default tax mode when available. Sandbox uses `sandbox-api.paddle.com`; live uses `api.paddle.com`. Classic keeps its own credentials, webhook and subscription IDs.
* `POST /transactions` creates an automatically collected transaction for one mapped Paddle product (`pro_…`). It requires a notification signing secret before taking payments. It sends an inline price, quantity fixed at one, the quoted interval without a trial, and `tax_mode: external`. The first paid period uses the quoted cadence even when the seller edits the plan before payment. It uses the checkout's amount and currency, including a renewing key's locked price. Ownkey reads the default payment link, discount settings and currency conversions before checkout. The seller's Paddle.js page uses the returned `_ptxn` link and the Ownkey `ownkey_return` success destination. It sets `allowLogout: false` so a buyer already attached to a renewal cannot change the payment email. When a buyer is known, Ownkey sends its Paddle `customer_id`, looked up by the connection or through `GET /customers?email=…` and `POST /customers`, plus `custom_data.ownkey_customer_id`. The transaction also carries `custom_data.ownkey_checkout_id` and the purchase attribution fields.
* An unpaid renewal link is reusable for one day while Paddle still accepts the transaction. Before replacing it, Ownkey reads the transaction and cancels it with `PATCH /transactions/{id}` if it is still `draft` or `ready`. Ownkey waits for a canceled transaction before it offers another payment link.
* `/webhooks/paddle-billing/{connection_id}` verifies `Paddle-Signature` as HMAC-SHA256 of `ts:raw-body` within five seconds. Deduplication uses `event_id`, and only the fields needed to apply each event are stored.

| Paddle Billing event | Action |
|---|---|
| `transaction.completed` | The Ownkey checkout reference and transaction ID identify the first payment. Later recurring payments use the linked subscription and keep the same key. Payment IDs are the transaction IDs. The amount is the total after discounts, minus tax, before applying credits. Ownkey records tax separately. |
| `subscription.created`, `activated`, `updated`, `canceled`, `past_due`, `paused`, `resumed`, `trialing` | Apply a known subscription's newer `updated_at` snapshot. Scheduled cancellation keeps the end date. A canceled Paddle subscription becomes ended in Ownkey. |
| `subscription.imported` | Use `import_meta.external_id` from a Paddle Classic import to find the predecessor under the same seller and environment. Link one eligible predecessor to its existing key, or queue the subscription for matching. While an unresolved match can still charge, its candidate licenses cannot start another renewal. Linking creates no new paid period. |
| `adjustment.created`, `adjustment.updated` | An approved refund or chargeback applies the individual adjustment's pre-tax subtotal once. Pending refunds and warnings leave the paid period untouched. A full refund or chargeback uses the rules in section 5. |
| `address.created`, `address.updated` | Fill a linked buyer's missing country from `country_code`. |

* `POST /subscriptions/{id}/cancel` schedules cancellation for the next billing period. It cancels immediately for paused or past-due subscriptions to stop further charges, and after a full refund or chargeback. `PATCH /subscriptions/{id}` sends a later `next_billed_at` with `proration_billing_mode: do_not_bill` and stores Paddle's returned snapshot.
* `POST /customers/{id}/portal-sessions` sends `subscription_ids` for the connected buyer's subscription and opens its Paddle portal page. `GET /transactions/{id}/invoice` fetches the PDF link when requested. Portal and PDF links are checked against the provider hosts and fetched anew.

### Public beta and later providers

Polar and Paddle Billing support new payments in the public beta. Paddle Billing uses the common adapter interface (OWNKEY-99). Stripe Billing and Stripe Managed Payments are deferred (OWNKEY-98). Dodo, Creem and Gumroad follow later.

## 11. Releases and downloads

* Published assets are immutable in private R2. Their database rows hold the storage keys. New uploads get attempt-specific keys. Legacy keys at `{seller}/{product}/{version}/{filename}` remain readable and can be adopted after SHA-256 verification. The server computes SHA-256 on upload.
* Binary, MCP and provider-import writes reserve the exact file size before writing to R2. An import reserves the new files it downloaded for a version together before writing them. If Lemon Squeezy rate-limits a file, the importer defers that entire version until the provider delay has passed and continues with other versions. A committed asset replaces its reservation atomically. The ten-minute Cron reconciles expired attempts. Quota remains reserved until their bytes are cleared and any late write is fenced. Published assets and legacy keys are outside this cleanup.
* The asset a license gets for a release: its plan's own build of the unrestricted file if there is one (an asset restricted to the plan that names the file it `replaces`; the importer marks a per-variant build this way), otherwise the unrestricted one. Any other asset restricted to the plan is an extra the plan can download, never its update.
* `releases latest` picks the highest semver in the `stable` channel without `yanked_at`.
* `download_link` = `https://api.ownkey.dev/download/{token}`, where the token is base64url(asset_id, license_id or null, exp) plus an HMAC. Update links and the release download-link operation include the same Unix expiry as `?expires={exp}` so installed WordPress clients can refresh a cached link. The download route uses the signed expiry. For a key checked by Ownkey, the link carries the license. Starting in M2, `plugins-api` checks the key with the existing backend, then uses the authenticated seller-scoped `releases.downloadLink` operation (`POST /v1/assets/{asset}/download-link`) to request a link with no `license_id` (OWNKEY-179). That path covers Lemon Squeezy keys until the M3 switch and EDD keys until M7.
* The latest-release metadata is cached in the Cache API for 5 minutes and purged on a new release.
* A signed-in buyer with a valid single-product license can list the stable releases that have
  an asset for its plan and request a download link for one of those versions. Yanked releases
  and beta releases are excluded. The ordinary latest-download path keeps the plan's download policy.
* Yanking a release keeps its files in storage. A seller admin can permanently remove one file
  with explicit confirmation via `releases.removeAsset`. On a release that has not been yanked,
  every affected buyer must have a verified equivalent file in a newer stable release. A seller
  can remove a file from a yanked release without a replacement. Each removal keeps the release
  record and its other files.

## 12. Email

* Cloudflare Email Service sends through the `send_email` binding. In the beta, external sellers send from a shared Ownkey domain, with the brand name in `From` and the seller's configured support address in `Reply-To` (OWNKEY-195). The Worker uses operator-verified first-party From mailboxes keyed by seller and brand. A brand without a configured mailbox uses the shared sender. Custom sender domains for external sellers follow after the beta, once Cloudflare domain onboarding works with external DNS providers.
* Purchase and sign-in templates are `license_issued` and `login_link`.
* Buyer and seller sign-in links are sent directly, after the HTTP response, so the wait for the email queue does not delay them and the response reveals nothing about the address (rule 17). Before the direct send, Ownkey puts a copy on the email queue with a 20-second delay. The queue skips the copy when the link is already sent. When the direct send failed, took longer than 10 seconds or stopped with the Worker, the queue sends the same link with its usual retries. A send that timed out or stopped may still have gone out, so a buyer or seller can rarely get the same link twice. If the queue does not take the copy within 3 seconds, the direct send goes ahead without it.
* Every other email goes out through the queue. The queue consumer gives up on one email after 60 seconds and on one push request after 10 seconds and retries it later, so a send that hangs holds up the messages behind it for a limited time. An email that timed out may still have gone out, so any email can rarely arrive more than once.
* `sent` means Cloudflare accepted the email. Cloudflare's delivery events then say what the recipient's server did, through a queue separate from the email queue. For each Cloudflare message Ownkey keeps the latest delivery state, the time the recipient's server first accepted it, and why it was last deferred or not delivered. A deferred event never replaces a final state, whatever the order the events arrive in. Among final states the latest wins, because a server can accept an email and bounce it a moment later. An email sent more than once shows its last message. Failing to record a delivery never delays or repeats a send. The event's recipient, sender and subject are not stored, and addresses are removed from the stored reason. `emails.list` returns `delivery_status`, `delivered_at` and `delivery_error`, and the customer card shows them.
* The daily cron queues renewal notices for renewable licenses at UTC calendar offsets from `paid_until`: `renew_reminder_30`, `renew_reminder_7`, and `renew_reminder_1` before the end, then `license_expired` the day after and `license_expired_30` thirty days after. A missed step remains eligible for three days after its scheduled date, while the license is on the applicable side of expiry. Each step is sent once per license period. An existing `renew_reminder` counts as the 30-day step.
* When a tracked subscription becomes canceled or set to cancel at period end with 0 to 29 UTC calendar days left, Ownkey queues `subscription_canceled` as part of applying the provider snapshot. The remaining sequence skips steps scheduled before the cancellation. One notice per license can go out on a UTC day.
* All six notices link to the license in the branded account and include a signed one-click link that stops reminders for that license. The link submits a signed POST after a user-activated browser navigation. Browsers without a user-activation signal show a confirmation button. The notices show any end date for updates and the separate support date. Delivery checks the current period, renewal eligibility and opt-out again. A renewal drops messages queued for the old period. A disabled license, a subscription that will charge again, or an opt-out stops the sequence.

* Renewal reminders for active subscriptions and failed-payment emails are the provider's job, not Ownkey's.

### Buyer instructions

* Sellers can edit Install and Activate in the product drawer and start from a template. Both fields use Markdown. Existing values stay in place. Supported formatting is paragraphs, line breaks, bold, italic, ordered and bulleted lists with one nested level, and HTTPS or mailto links with optional titles.
* The purchase page, the account's installation card and the license email use the same allowlisted renderer. An empty field omits its instructions. Key delivery is independent of whether Activate is empty. Purchase emails use the current delivery setting at send time. With delivery off they omit the key and Activate instructions.

### Purchase delivery (OWNKEY-229)

* A brand opts in with an HTTPS `account_url` on its configured `domain` or the matching `www` host, with no credentials or fragment, and its exact origin in `embed_origins`. The purchase email and recovery link return to that exact URL. The page loads the usual `embed.js` with the intended brand ID and an `<ownkey-account>` before analytics or navigation code reads the URL. Other brands keep the account-link email and current hosted or configured account URL.
* The plain-text and HTML purchase email show the brand, product, one action that opens the branded page, and the license key when delivery is enabled. HTML license and renewal emails use the product logo when set, with the brand logo as a fallback. The action reads “Download {product}” for a single product and “View downloads” for a bundle. The reply line appears when the brand has a support reply address. The queue builds the link at each send attempt, including manual resend. The `ownkey_purchase` fragment carries a sealed brand-bound license reference. For a single product it also carries the existing one-hour token if an eligible ZIP exists. For a bundle it carries a versioned one-hour grant sealed for that brand and license with a distinct purpose. The URL carries no license key, customer session, or API key.
* The embed script strips the fragment field before creating the iframe and when a new purchase link opens in the same document. The iframe asks for the scope only when the registered parent origin and configured return URL match. Both sides check the exact message origin and source window. A scanner visit performs no download or sign-in exchange. Downloads start only after an explicit action and use the existing download route and its revocation, expiry, plan and seller checks.
* The payment status and purchase email views link to All purchases. The four branded purchase pages use their storefront's `/account/` page. The sign-in confirmation can resend through the ordinary rate-limited request. An empty account offers sign-in with another email and links to verified storefront support when available.
* Before sign-in the purchase view shows the public brand identity, the matching product's name and available downloads or a recovery prompt. When a single product ZIP or an included bundle ZIP is available, the view shows the product's Install step if it has installation instructions. The final step is Activate when activation instructions are set and License key otherwise. It exposes no key, customer identity, plan, sites, or other purchases. A single-file proof, including a previously issued bundle archive proof, stays valid only for its exact signed ZIP and original expiry. A bare reference shows purchase metadata. Unavailable or expired links can start the ordinary email sign-in flow with that reference. After sign-in, the account checks that the authenticated customer owns that exact license in the brand before showing its key or offering fresh downloads through the normal customer account operation.
* A bundle lists the latest eligible stable ZIP for each product included by its current plan grants, then, under its own label, the file its plan gets from the latest stable release of the bundle's own product that holds a file the seller uploaded, of any file type. Each signed URL binds one file to the license and, for guests, expires with the purchase grant. Missing or yanked files follow the normal release rules and unavailable files are omitted. A bundle owner can download the same files from the purchase page after sign-in or from the existing account card.

## 13. Customer account and embedding

The customer account supports these integrations.

| Way | Setup | Sign-in |
|---|---|---|
| inline | `<script src="https://api.ownkey.dev/embed.js" data-brand="lazy-blocks">` and `<ownkey-account></ownkey-account>` on a page of the brand's site, for example `lazyblocks.com/account` | built-in email sign-in link that returns to the same page with a single-use code in the URL fragment; the script hands it to the iframe, which exchanges it for a session token kept in memory |
| first-party inline | the store's same-origin session route and `data-browser-session="1"` on the inline script on both account and purchase pages | single-use code and an HttpOnly storefront cookie with a 30-day idle deadline |
| overlay | `Ownkey.open({ brand, token })` | embed token from the seller's server |
| hosted | `https://api.ownkey.dev/account/{brand}` | email sign-in link |
| headless | customer API with a token | embed token |

The account opens a purchases list or the only license. A license page shows releases, billing and payments. The hosted and embedded account uses the buyer view at `GET /app/account/{brand}/view`. The purchase page recovers a purchase through `POST /app/account/{brand}/purchase/view`. When key delivery is off, these responses omit the key and activation instructions. Empty site and device sections are hidden. Existing activations can be managed in the account. Legacy `GET /v1/account` and purchase recovery keep their original key fields. A cached storefront bridge can request the buyer view through its existing operation names and the `buyer_view` input. The `license` query parameter identifies the open
license in the account document, including inside the iframe. The inline embed also keeps it in the
storefront page address, so Back, Forward, reload and a copied link open the same license.
`embed.js` marks its frame with `nav=1`. On each navigation the frame posts
`ownkey:navigate` with the license id or `null`, and `embed.js` pushes the page address with
only `license` changed and any `checkout` dropped. On `popstate` it posts `ownkey:license` with
the address's license to the frame. A frame without `nav=1`, the checkout return, and a
purchase being delivered keep the frame's own history. The return URL sent to a provider's
subscription pages names the license the buyer is on. The iframe reports its height and
close requests through `postMessage` (`ownkey:resize`, `ownkey:close`). Until the frame posts
`ownkey:ready`, which it sends whenever its view finishes loading, `<ownkey-account>` shows a
skeleton in its place and keeps the frame transparent and inert, then fades the frame in. A signal
sent before `embed.js` hands the frame a sign-in code, a session token or a purchase does not
count. After 8 seconds without the signal it shows the frame anyway. The frame's minimum height reaches from its
top to the bottom of the viewport, and at least 480px. When a checkout return or
a renewal confirmation shows a paid payment, a frame with a registered parent posts
`ownkey:celebrate` and `embed.js` draws side bursts of confetti on a fixed full-viewport canvas
over the storefront page, removed when the effect ends. The hosted account draws over its own
page. Reduced motion skips the effect. An older `embed.js` ignores the message. Brand settings provide
the logo and accent. The inline embed renders the iframe in an open shadow root of
`<ownkey-account>`, so a framework that hydrates server-rendered markup finds the element empty
and keeps it, along with the code taken from the URL.

`account.get` returns the buyer's licenses for that brand, including the latest downloadable
release, subscription provider, payments tied to that license and customer, sites, and devices.
While a failed payment is eligible for grace, the buyer account and the seller's license
details show the grace deadline.
A subscription lists `manage_pages`, the provider pages `account.manageSubscription` opens:
`portal` for Polar and Lemon Squeezy, `update_payment` and `cancel` for Paddle Classic, with
`update_payment` alone while a payment is past due. The first is the default. A paused
subscription that resumes on payment also names `renew_page`; Renew then reads "Renew in
<provider>", opens that page, and the account says the card is charged at once and the
subscription resumes. No new checkout is offered while it exists. With one page,
Billing shows one button, "Update payment method" while past due or `Manage in <provider>`
otherwise. With more, `Manage in <provider>` opens a menu with "Update payment method" and
"Cancel subscription". Each opens the provider's page in a new tab, and the cancel page asks
the buyer to confirm.
Payment refund totals include live refunds and archived Paddle Classic adjustments. The account
shows whether the license exempts local and staging sites and describes bundle limits per
granted product.
Sites and machine activations have separate deactivation operations. A device label uses a short
suffix of its stored fingerprint hash when no name is recorded. Customer operations are available
through REST, the SDK and the first-party browser gateway. The purchase-page recovery operations are app routes and are not part of the SDK. The seller MCP transport omits customer operations.

### First-party buyer sessions

Enable the proxy before adding `data-browser-session="1"` to the storefront's `embed.js` script.
Use the same brand ID, Ownkey API environment and canonical HTTPS origin on `/account/` and
`/purchase/`. Register the exact storefront origin in the brand's `embed_origins`. Use a
separate hostname, API environment and brand configuration for staging. Serve the opted-in
pages as top-level documents with `connect-src 'self'` for the same-origin request, plus the
existing permissions for the Ownkey script and frame. Bypass page caching when rolling out the
opt-in markup. The script needs Web Locks and BroadcastChannel for first-party mode and uses
the ordinary inline flow where these APIs are unavailable.

The embed resolves the proxy path against the storefront's origin and uses Fetch mode
`cors` to preserve `Origin` under `Referrer-Policy: no-referrer`.

The store serves only `POST /ownkey/session` without query parameters. If the storefront
requires a trailing slash, serve `POST /ownkey/session/` and put
`data-browser-session-path="/ownkey/session/"` on the inline script on both pages. Require
`Content-Type: application/json`, at most 4096 bytes, and an `Origin` equal to the store's
configured HTTPS origin. If the browser sends `Sec-Fetch-Site`, require `same-origin`.
Forward the JSON unchanged to the store's fixed Ownkey
`POST https://api.ownkey.dev/app/account/{brand}/browser-session` endpoint. Pin the API origin and
brand in server configuration. Forward the validated `Origin`, JSON content type and only
`__Host-ownkey-buyer` from `Cookie`, if present. Never accept an upstream URL or authorization
header from the client. Disable redirects, CORS, and caching at the store, CDN and upstream
fetch. Relay the upstream status, JSON, and any `Set-Cookie` header unchanged. Set
`Cache-Control: no-store` on every proxy response, including errors. Exclude request and
response bodies and cookies from proxy, CDN and application logs.

Send `{"operation":"browserSession.status","input":{}}` to check and renew the session. The
gateway accepts exactly `operation` and `input` in the JSON object, and rejects extra fields in
each operation's input. It supplies the brand from the route. Allowed operations and inputs:

| Operation | Input |
|---|---|
| `browserSession.exchange` | `{code}`, the code from the email fragment |
| `browserSession.status` | `{}` |
| `account.get` | `{buyer_view?}`, with `buyer_view: true` to use product key delivery |
| `browserSession.logout` | `{session_id}` from exchange or status |
| `purchase.recover` | `{scope, buyer_view?}`, with the purchase reference or signed purchase proof and `buyer_view: true` to use product key delivery |
| `account.deactivateSite` | `{activation}` |
| `account.deactivateDevice` | `{activation}` |
| `account.releases` | `{license}` |
| `account.downloadLink` | `{license, product?, version?}` |
| `account.receiptLink` | `{payment}`, a payment on one of the buyer's licenses for the bound brand |
| `account.renew` | `{license}` |
| `account.manageSubscription` | `{license, return_url?, page?}`, a same-origin return URL if supplied, and one of the subscription's `manage_pages` |

Copied Lemon Squeezy receipts open from private storage through a temporary Ownkey URL, including
after the connection closes. Until a receipt is copied, an open connection can still return its
stored Lemon Squeezy link. An admin can run the
[receipt backfill](docs/runbooks/receipt-backfill.md) for one connection. It prints each Lemon
Squeezy receipt page to PDF in local headless Chrome and uploads missing copies through
`lemonReceipts.upload`. The default dry run uses `lemonReceipts.list` to check for missing copies
without calling Lemon Squeezy. After the last payment is imported, repeat from the first page
and require zero missing receipts and zero failures in the final dry run before closing the
connection.

The iframe requests the email directly with
`POST /app/account/{brand}/browser-session/sign-in-links`. Its JSON is `{email, return_url}`,
where the return URL is on the brand's registered storefront origin. This route uses the
usual per-IP and per-email limits and replies `{"sent":true}`. When a proxy reaches its
exchange rate limit, exchanges require an indexed check for a usable code before they can
write a session. Invalid attempts on that proxy receive HTTP 429 `exchange_limited` while
buyers with valid codes can still sign in.

Exchange and status reply
`{"ok":true,"session_id":"ses_…"}`. The session ID identifies the session for logout and grants
no access. Logout replies `{"ok":true}`. Account and purchase operations return their registry outputs. Errors use
`{"error":{"code":"…","message":"…"}}`. A missing, expired, revoked or wrong-audience
credential receives HTTP 401 `invalid_session` without a cookie. A storefront code is valid
for one hour, works once, and is bound to the brand, exact storefront origin and Ownkey
environment. Existing inline email codes can still exchange through the in-memory flow.
Public checkout status, purchase proofs and seller-supplied overlay tokens retain their
existing paths.

The Worker records failed sign-in exchanges in Analytics Engine with a random attempt ID,
transport, HTTP status and an allowlisted error code. Storefront exchange errors include the
attempt ID as `sign_in_attempt` so the proxy can relay it. Hosted exchange errors carry it in the
`X-Ownkey-Sign-In-Attempt` header. The account page reports the failure category and status
with that ID when available. A failure without a reply gets a separate random ID. Reports omit
email addresses, URLs, sign-in codes, cookies and request bodies. Reports are best effort.
See the [sign-in diagnostics runbook](docs/runbooks/sign-in-diagnostics.md).

The gateway sets `__Host-ownkey-buyer=<opaque>; Path=/; HttpOnly; Secure; SameSite=Strict;
Max-Age=2592000` on exchange and authenticated activity. The browser stores it on the storefront
host. Ownkey stores its digest bound to the issuing brand, storefront origin and API
environment. The credential appears only in cookie headers, and the bearer API rejects it.
Logout revokes the matching session before returning the same cookie with an empty value and
`Max-Age=0`. It is safe to retry logout. If another tab has replaced the session, the old
logout receives HTTP 409 `session_changed` without changing the cookie. Storefront tabs
serialize cookie requests and refresh their view after session changes. Every authenticated
request checks the deadline in Ownkey.

Run the Worker and browser checks from the repository root:

```sh
pnpm --filter @ownkey/web build
pnpm --filter @ownkey/worker exec vitest run test/browser-session.test.ts test/account.test.ts test/purchase-delivery.test.ts
pnpm exec tsx apps/worker/test/browser-session.browser.mjs --diagnostics-only firefox webkit chromium
pnpm exec tsx apps/worker/test/browser-session.browser.mjs chromium webkit
```

The browser test uses the Playwright installation at
`~/.cache/ownkey-verify/node_modules/playwright-core` or the directory in
`OWNKEY_PLAYWRIGHT`. Install its Firefox, WebKit and Chromium browsers before running the
checks. The harness uses a local HTTPS proxy, a dry-run Worker bundle and synthetic email. For storefront rollout, probe
the store route without a cookie and expect HTTP 401 `invalid_session`, `Cache-Control: no-store`
and no `Set-Cookie`. Verify both pages after reload and browser restart, use a test buyer on
staging before production, confirm a second tab loses access after sign-out, and follow a
valid purchase email link through All purchases.

## 14. Seller dashboard

First version: an overview of revenue, new licenses, valid licenses, production sites, what needs attention and top products; search a customer or a key; the customer card (licenses with their period history across providers, sites, payments and refunds, emails); add a period; set limit; set locked price; deactivate sites; resend email; products and releases; provider connections and the brand's checkout connection; imports; provider events with replay; the match queue; API keys. Everything in the dashboard is also in the API. Per-day breakdowns that dashboard charts draw, namely `overview.chart`, `overview.validLicenseHistory`, `overview.productionSiteHistory` and the product and license stats the dashboard plots, are dashboard operations because their shape follows the chart design, while list search, filters and sorts stay in the public API.

The seller dashboard shows Revenue in Overview, Products and Customers. It uses verified
seller proceeds and debits where available. It uses recorded sale and refund amounts for
the remaining payments and adjustments.
Recorded payment amounts normally exclude tax. Historical imports can retain an amount
including tax until provider evidence establishes the pre-tax amount. Recorded live refund
debits use the remaining payment balance after archived adjustments. Totals group by
currency. Brand and provider filters group adjustments with the original sale. The Overview
chart and Top products use the selected currency, and Products can show each available
currency.

Payment rows and payment details show verified net proceeds when available. If net proceeds are
unavailable, they show the recorded sale amount. Rows identify the basis in a tooltip. Payment
details label the headline as Net proceeds or Sale amount and keep the tax, fee and net
breakdown. The dashboard's largest-net sort ranks verified proceeds first and puts payments
without them last. The public overview and payment sort keep their original accounting basis.

A payment's order and subscription, a license's subscription and a customer's provider account link to the record in the provider's seller dashboard, opened in a new tab, wherever a verified template exists ([docs/providers.md](docs/providers.md), "Dashboard links"); elsewhere the external ID shows alone.
An EDD payment with a Paddle Classic order reference shows Paddle Classic as its provider
and links to that order. Payment details identify EDD as the import source. Other EDD
payments link to the store host configured on their EDD connection when it is available.

The dashboard calls operations through `POST /app/ops/{op}` on the app origin, with the session cookie and an `Origin` equal to the app origin. Operations that take a file (`releases.addAsset`, `imports.edd.upload`) go through `POST /app/uploads/{op}` instead, with the same session and origin rules, an owner or admin session, the file as an `application/octet-stream` body and the other input as query parameters. The REST route's limits apply: a `Content-Length` is required and a file is at most 100 MB, and the EDD envelope keeps its own 10 MiB limit. Publishing a release with files creates it on `beta`, uploads every file, then moves it to the chosen channel, so update checks see it only once all its files are stored.

### Seller notifications

Every seller user gets a notification for a new sale (a new or upgrade payment), a renewal, a refund or chargeback, and a subscription that becomes canceled or past due. The notification is written in the same batch as the provider event's payment, refund or subscription write, keyed per user, so a replayed event adds nothing; an imported payment adds none. The dashboard lists them newest first with an unread count (`notifications.list`, `notifications.markRead`).

Push is web push to the user's devices: a desktop browser, or an iPhone or iPad with the dashboard added to the Home Screen (iOS 16.4 and later). `/settings/notifications` turns push on for this device and turns each event on or off; a turned-off event stays in the list. Pushes leave from the email queue after the provider event is applied, so a push service failure never holds the event back. A push service answer of 404 or 410 removes the device; 429 and 5xx retry that device alone. Payloads are encrypted per RFC 8291 and signed with VAPID (RFC 8292) on WebCrypto; the key is the `VAPID_PRIVATE_KEY` Worker secret, which `scripts/provision.sh secrets` creates when missing. These operations belong to the signed-in user, so they live in the dashboard registry only: an API key has no user.

Ownkey holds a Lemon Squeezy cancellation push for 24 hours from the provider update. At delivery it checks the original subscription and any others on the license using the same billing rules as the buyer's cancellation email. It skips the push if a subscription still bills, can resume, or is retrying payment, or if a newer cancellation supersedes the event. The dashboard keeps the notification for the provider event.

## 15. Outgoing webhooks

Events: `license.created`, `license.renewed`, `license.disabled`, `license.expired`, `activation.created`, `activation.deleted`, `customer.updated`. Signed with Standard Webhooks, retried through a Queue with growing delays for up to 24 hours.

## 16. Usage and Ownkey's own billing (for other sellers)

* Hosted Ownkey launches as a paid service with a 14-day trial that requires no card. There is no free hosted tier. Sellers can self-host Ownkey in their own Cloudflare account under AGPL-3.0 without paying Ownkey.
* A daily Cron writes the count of valid licenses (`active`, with `paid_until` in the future or null) to `usage_daily`.
* Tiers, by valid keys, in USD:

  | Tier | Valid keys | Monthly | Yearly | Total storage |
  | --- | ---: | ---: | ---: | ---: |
  | Start | up to 500 | $9 | $90 | 25 GB |
  | Indie | up to 1,000 | $15 | $150 | 50 GB |
  | Grow | up to 2,500 | $25 | $250 | 100 GB |
  | Studio | up to 5,000 | $39 | $390 | 150 GB |
  | Pro | up to 10,000 | $59 | $590 | 250 GB |
  | Business | up to 25,000 | $99 | $990 | 400 GB |
  | Scale | up to 50,000 | $169 | $1,690 | 600 GB |
  | Scale 100K | up to 100,000 | $279 | $2,790 | 1,000 GB |

  Above 100,000 valid keys the tier is Custom, priced by agreement through support@ownkey.dev. The API reports it as `custom`.
* The limit is soft. When the daily count exceeds a hosted tier, the seller's owner gets one email. The daily Cron moves the seller to the next recorded tier after at least 30 days from the notice if the count is still over the limit. A count at or below the limit resets the clock. Above Scale 100K the email directs the seller to support.
* Ownkey's own subscription is sold through Polar. The nK seller is internal and receives no usage-limit notices or tier changes. It does not pay.
* Release storage uses decimal GB. Trial allows 1 GB per file and 5 GB in total. Every paid tier allows 5 GB per file and the total storage in the tier table. The active hosted tier comes from the seller plan or trial expiry. Operator-provisioned sellers with no hosted plan or trial stay operator-managed. Trial expiry stops new writes without changing download eligibility.
* Committed bytes include every stored release asset, including yanked and beta assets. Reservations count until publication or cleanup. Plan grants add no bytes. Writes that would exceed either limit are refused before R2 receives the file. A downgrade preserves existing files and download eligibility.
* A seller may permanently remove a release file after confirming that downloads for that file and version will end. A newer stable release must provide an equivalent file for every affected plan and target. Downloads for other files and release metadata stay available under the usual rules. The stored bytes count against quota until removal from R2 succeeds. A failed removal can be retried. Yank continues to retain files.
* `releases.storageUsage` (`GET /v1/storage/usage`) gives the authenticated seller their plan limits, committed and reserved bytes, available capacity, and committed and reserved bytes per product.

## 17. Operations

* Cron: re-enqueue `pending` provider events (every 10 minutes), Lemon Squeezy reconciliation (daily, until 2027-03-31), D1 export to R2 (daily), usage count (daily), renewal reminders (daily), deletion of event bodies older than 90 days.
* Logs: Workers invocation logs are turned off, because they record request URLs and a URL can carry a download token. The Worker writes its own structured logs with keys, tokens and secrets removed. Processing errors go to `provider_events.error`.
* Operator alerts (OWNKEY-193): the ten-minute Cron checks failed provider events, provider and email dead-letter queues, and aggregate Worker runtime errors. It alerts on at least five runtime errors and an error rate of at least 5% in the 30-minute window ending five minutes before the Cron tick. DLQ consumers record arrivals so the Cron can detect a queue that has already drained.
* A new Ownkey checkout with confirmed Polar payment evidence raises an operator alert if no license is available after 15 minutes. The check uses recorded payments and signed paid events awaiting fulfillment. A repeat opening follows the one-hour cooldown. A recovery notice goes out when no checkout is still waiting past the grace period.
* All alert checks and DLQ observations stay off until the environment has both queue bindings, the Worker name, a valid sender and operator inbox, the owning Cloudflare account ID and a dedicated read-only Account Analytics token. Production CI supplies the inbox, account ID and token as Worker secrets. Staging uses its own Worker secrets. Invocation logs and Logpush stay off.
* Operator email uses fixed text and aggregate counts, logged through `log()`. Private R2 checkpoints under `ops/alerts/` group repeats by signal with a one-hour cooldown. The Cron retries failed sends and looks back at most 24 hours for failed provider events and DLQ arrivals. These internal alerts use the Cron and R2 for delivery state. Section 12 covers seller and customer email.
* Secrets: `wrangler secret`; the key that encrypts connection credentials lives apart from D1.
* The seller data export writes JSON and a ZIP of CSV tables from the same seller-scoped reads.
  Admins can request it in Settings → Data export or with `export.run`. Callers supply a UUIDv4
  to retry the same export. A run becomes available after both files are in private R2. Downloads
  require the same seller's admin credentials and expire 24 hours after completion. Cron removes
  expired files and abandoned artifacts. The [export guide](docs/data-export.md) describes the
  versioned schema and portable fields.

## 18. Milestones and checks

The public beta opens before our provider migration is complete. The November 19 work order (Linear OWNKEY-170) puts M9a and M2 first, then M5, then M9b. The Lemon Squeezy importer used for beta acceptance comes from M3. The remaining M3 work on our own stores and M6 follow the beta and finish by the Lemon Squeezy shutdown on 2027-03-31 (Linear GEN-40). M7 and M8 follow.

| Milestone | Done when | Check |
|---|---|---|
| M0. Skeleton | monorepo, Worker on `staging` and `production`, D1, R2, Queues with a dead-letter queue, migrations, `GET /health`, invocation logs off | deploy passes, migrations apply to an empty database |
| M1. Catalog, releases, CLI, MCP | operation registry, API keys, brands, products, plans with grants and bundles, releases with product-level and plan-specific assets, `/download`, CLI, `/mcp`, Lemon Squeezy connection and `import lemonsqueezy --only files,catalog` | our 4 brands and products created through the CLI; every zip version from Lemon Squeezy in R2 with a matching sha256; download by token works |
| M4. Polar | Polar connections for 4 brands, `ensurePrice`, checkouts with metadata, license issue, key email, inline account on the brands' `/account` pages with Renew, minimal dashboard | in the Polar sandbox: purchase → email → activate → update → renewal of an imported key at its locked price, and the second charge repeats that price → next charge moved to `paid_until` → refund voids only its period |
| M9a. Beta scope, by 2026-12-01 | seller sign-up, API keys, isolation and abuse limits, hosted billing and daily usage counts, daily D1 backup and error alerts, shared sender domain, renewal reminders, Paddle Billing adapter alongside Polar, PHP updater for WordPress plugins and themes, EDD import for any store, seller export to JSON and CSV, machine activations, public update operation, CLI and TypeScript SDK on npm. Marketing site, legal pages and docs ready | beta features pass their tests and staging checks. Public licensing and updates work for sites and machines. A clean machine runs the published CLI |
| M2. Updates from Ownkey, by 2026-12-01 | requests proxied by `plugins-api` are rate-limited by the end client's IP; `plugins-api` takes `download_link` from Ownkey (token without a license) for Lemon Squeezy and EDD keys and keeps existing key checks | a built Pro plugin on staging updates from an R2 zip; no requests to Lemon Squeezy files |
| M5. Sales live, 2026-12-08 | `plugins-api` owns the WordPress compatibility layer and uses `/v1` for new Ownkey keys; buy buttons go to Polar and Lemon Squeezy sales are off | unchanged builds of the 3 Pro plugins use their existing API addresses to activate, deactivate and update with a Lemon Squeezy key, an EDD key and a new Ownkey key; the first live purchase passes the M4 chain |
| M9b. Public beta, 2026-12-15 | M9a and M5 complete. Ownkey removes the transitional `/wp/v1` routes after the compatibility checks in section 8 and publishes the code under AGPL-3.0 with a CLA after checking Git history for secrets and real business data. The public beta opens after the outside-seller import check passes | an outside seller signs up and imports a Lemon Squeezy store through the CLI or MCP without help |
| M3. Lemon Squeezy keys in Ownkey | the full importer with periods, payments and locked prices is available for M9b acceptance. Lemon Squeezy webhooks use the pending/queue flow. After the beta, finish reconciliation and shadow mode in `plugins-api` for our stores | every Lemon Squeezy key and activation in D1; every imported `paid_until` equals the source's date; a week without differences; then `plugins-api` checks Lemon Squeezy keys through Ownkey `/v1` |
| M6. Lemon Squeezy subscriptions, decision by 2027-02-01 | Lemon Squeezy connection `closes_at` = 2027-03-31; `subscription.migrated` handling and the match queue, or `renew_reminder` emails with Renew | every Lemon Squeezy subscription that would renew after 2027-03-31 is linked to a Polar subscription, or is renewable with a reminder sent; one such renewal tested end to end in live mode; on 2027-03-31 no request goes to Lemon Squeezy |
| M7. EDD retired | our EDD data imported with the beta importer, Paddle Classic adapter, Paddle Classic alerts point to Ownkey | every EDD license imported with its expiration date; a Paddle Classic renewal adds a period to the same key |
| M8. Embedding and API | overlay with embed tokens, outgoing webhooks | a test app opens the account overlay with a token |

## 19. Roadmap beyond the migration

Section 18 covers the public beta for sellers of any software and our move off Lemon Squeezy. The public beta includes online machine activations and the public update operation for any product. The tables below cover later work. Each item names who already has it (K Keygen, F Freemius, E EDD, P Polar, C Cryptlex, L LicenseSpring, M Moonbase). Market research of 2026-11-18.

### R1. WordPress sellers

| Feature | Who has it | Note |
|---|---|---|
| `readme.txt` parsing from the zip into the update dialog | E, F | Removes the wordpress.org lookup in `plugins-api` |
| Beta channel opt-in per site | E, F | `channel` already exists on releases |
| Staged rollouts by percentage or installed version | E, F | Limits damage from a bad release |
| GitHub Action and release ingest from GitHub Releases | E, K, M | Replaces manual uploads |
| Install analytics from update checks: active sites, plugin, WordPress and PHP versions | F, Appsero | We already receive this data on every check |
| Expired-license win-back emails with the locked price | E, F | Beta renewal reminders cover subscriptions that will not renew (section 12) |
| Upgrade paths with proration between plans and products | E, F | Section 5 covers the basics |
| License transfer to another customer from the account page | F, P, K | Fewer support tickets |
| Deactivation reason survey (plugin side) | F, Appsero | Churn insight |

### R2. Desktop and native apps (first after the beta)

| Feature | Who has it | Note |
|---|---|---|
| Signed license files and machine files (Ed25519), optional encryption, TTL | K, M, C, L | Offline validation; table stakes for desktop |
| Signed API responses with a request nonce | K | Stops spoofed "valid" replies, useful for WordPress too |
| Offline activation by request file or QR | K, L, M | Air-gapped customers |
| Trials (time-limited keys, with or without a card at the provider) | F, C, L | Growth |
| Feature entitlements (flags per plan or license) checked by the app | K, C, L, P | Tiers without separate builds |
| Floating seats with heartbeats and leases | K, C, L | Teams and labs |
| Update feeds: Tauri updater JSON, Sparkle appcast, electron-updater generic provider | K | Builds on the public update operation |
| Usage metering (credits, consumption) | K, P, L, C | AI and API features |
| App SDKs for desktop and native apps: TypeScript, Swift, Go, Rust, C# | K, C, L, M | Start with TypeScript app integration on top of the API SDK |
| Clock-tamper checks, VM detection, air-gap relay server | C, L, K | Premium, only on demand |

### R3. Customer experience

| Feature | Who has it | Note |
|---|---|---|
| Team members on a license (agency staff manage sites) | K (users, groups) | Agencies |
| White-label account (hide seller details, URL allowlist) | F | Agencies reselling to clients |
| Invoices and receipts links from the provider in the account page | F, P | Fewer support tickets |
| In-app upgrade checkout from the plugin's settings screen | F | Conversion |
| Memberships and all-access plans that include future products | F, E | Bundle plans with an "all products" grant |

### R4. Seller tools and integrations

| Feature | Who has it | Note |
|---|---|---|
| Request and event logs per license | K | Support debugging |
| Poise integration: licenses, sites and payments in the ticket sidebar | | Our own helpdesk |
| Seller sandbox environments | K, F | Safe testing |
| Coupons and renewal discounts at checkout through the provider | F, E | Only where the provider supports them |
| Zapier, Make, Slack notifications | K, F | Through outgoing webhooks |
| More provider adapters: Dodo, Creem, Gumroad | | Section 10 |
| Package registries (npm, PyPI, OCI) behind a license | K | Developer tools sellers |

Outside Ownkey's scope: checkout, tax, invoicing, affiliates, cart abandonment and dunning.

## Sources

* Lemon Squeezy: [webhook event types](https://docs.lemonsqueezy.com/help/webhooks/event-types), [signing requests](https://docs.lemonsqueezy.com/help/webhooks/signing-requests), [create checkout](https://docs.lemonsqueezy.com/api/checkouts/create-checkout)
* Polar: [webhook events](https://polar.sh/docs/integrate/webhooks/events), [create checkout session](https://polar.sh/docs/api-reference/2026-04/checkouts/create-checkout-session), [order.paid](https://polar.sh/docs/api-reference/2026-04/order_paid), [update subscription](https://polar.sh/docs/api-reference/subscriptions/update), [customer sessions](https://polar.sh/docs/api-reference/customer-sessions/create-customer-session), [Custom benefit](https://polar.sh/docs/features/benefits/custom)
* Paddle Billing: [custom prices](https://developer.paddle.com/build/transactions/bill-create-custom-items-prices-products), [custom data](https://developer.paddle.com/build/transactions/custom-data), [change billing dates](https://developer.paddle.com/build/subscriptions/change-billing-dates)
* Paddle Classic: [subscription alerts](https://classic.paddle.com/webhooks/subscription-alerts/subscription-created/), [verifying webhooks](https://classic.paddle.com/webhooks/verifying-webhooks/)
* Stripe: [checkout sessions](https://docs.stripe.com/api/checkout/sessions/create)
* Dodo: [checkout sessions](https://docs.dodopayments.com/api-reference/checkout-sessions/create), [patch subscription](https://docs.dodopayments.com/api-reference/subscriptions/patch-subscriptions)
* Creem: [create checkout](https://docs.creem.io/api-reference/endpoint/create-checkout), [update subscription](https://docs.creem.io/api-reference/endpoint/update-subscription)
* Cloudflare: [Email Service Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/), [D1](https://developers.cloudflare.com/d1/), [R2](https://developers.cloudflare.com/r2/), [Queues](https://developers.cloudflare.com/queues/)
