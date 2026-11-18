# Ownkey product spec

Ownkey keeps a seller's license keys, site activations, customers, orders, releases and update delivery. A payment provider (merchant of record) only takes the money and sends events. When the seller changes provider, only the adapter changes: keys, sites and files stay where they are.

The first seller is nK, the team building Ownkey: brands Ghost Kit, Lazy Blocks, Visual Portfolio and Priority Vision. We move our own products and files into Ownkey the way a future customer would: through the CLI, the MCP server and the Lemon Squeezy importer, never by copying files into R2 by hand.

Ownkey does not do checkout, tax, invoices, recurring charges, marketing email, revenue analytics, affiliates, offline licenses or machine binding. Those stay with the provider.

The code will be released under AGPL-3.0 when Ownkey opens to other sellers. Until then the repository is private.

## 1. Terms

| Term | Meaning |
|---|---|
| seller | an Ownkey account. Every row belongs to a seller (`seller_id` on every table) |
| user | a person who signs in to the seller dashboard |
| brand | a seller's brand: its own domain, account page, email sender, look, and its own provider connections |
| product | a plugin, theme or app of a brand |
| plan | a variant of a product: activation limit, duration, list prices, mapping to provider prices |
| customer | a buyer of the seller: name, email, country |
| license | a key: product, plan, customer, status, paid-until date, locked renewal price |
| period | one paid stretch of a license: start, end, the order that paid for it |
| activation | a site or install where the key is active |
| subscription | a subscription at a provider that pays for a license |
| order | a ledger entry: new purchase, renewal, upgrade, refund, chargeback |
| checkout | an Ownkey-side request to pay for something (new purchase or renewal) at a provider |
| release | a version of a product: zip in R2, sha256, channel |
| connection | a brand's link to one provider account (Lemon Squeezy, Polar, Paddle Classic, later Paddle Billing, Stripe, Dodo, Creem) |

## 2. Stack and layout

* TypeScript, pnpm monorepo, Biome, Vitest with `@cloudflare/vitest-pool-workers`.
* One Cloudflare Worker on Hono: API, public endpoints, webhooks, Cron Triggers, Queue consumers, MCP, static assets for the web apps.
* D1 through Drizzle ORM, migrations with Drizzle Kit. R2 for zips, exports and backups. Queues for incoming provider events and outgoing webhooks. Cron Triggers for reconciliation, backups and usage counts. Email through the Email Service `send_email` binding.
* Web apps (seller dashboard and customer account) in React with Vite, built into the Worker's static assets.
* Environments: `staging` and `production`, each with its own D1 and R2. API at `api.ownkey.dev`, dashboard at `app.ownkey.dev`.

```
apps/worker      Hono: /v1, /wp, /download, /webhooks, /mcp, /account, cron, queues
apps/web         React: seller dashboard and customer account
packages/core    operations, D1 schema, license rules, provider adapters
packages/embed   ownkey.js: overlay and <ownkey-account>
packages/sdk     TypeScript client generated from OpenAPI
packages/cli     the ownkey command
```

### One operation, three entry points

Every action is defined once: name, Zod input and output schemas, permission check, handler. The REST API (`/v1`), the OpenAPI document, the MCP tools and the CLI commands (through the SDK) are all generated from that registry. REST, MCP and CLI hold no logic of their own.

## 3. Data

Every table has `id` (text with a type prefix: `cus_`, `lic_`, …), `seller_id`, `created_at`, `updated_at` (ISO 8601 UTC).

| Table | Columns |
|---|---|
| `sellers` | name, plan, trial_ends_at |
| `users` | email, name |
| `seller_users` | seller_id, user_id, role (`owner`, `admin`, `support`) |
| `brands` | slug, name, domain, account_url, from_email, from_name, logo_url, colors, embed_origins (list), checkout_connection_id (the provider used for new payments) |
| `connections` | brand_id, provider, mode (`live`, `sandbox`), state (`active`, `legacy`, `closed`), credentials (encrypted), webhook_secret (encrypted), external_store_id |
| `products` | brand_id, slug, name, kind (`plugin`, `theme`, `app`), key_prefix, wp_slug |
| `plans` | product_id, name, activation_limit (null = unlimited), duration_days (null = lifetime), recurring (bool), price, renewal_price, currency |
| `provider_prices` | connection_id, plan_id, kind (`new`, `renewal`), amount, currency, interval, external_product_id, external_price_id. Also caches prices Ownkey created for locked amounts |
| `customers` | email (unique per seller), name, country |
| `customer_accounts` | customer_id, connection_id, external_customer_id |
| `licenses` | key, key_normalized (unique per seller), product_id, plan_id, customer_id, status (`active`, `expired`, `disabled`, `refunded`), paid_until (null = lifetime), activation_limit, locked_renewal_amount, locked_renewal_currency, source (`lemonsqueezy`, `edd`, `polar`, `manual`, …), external_license_id |
| `license_periods` | license_id, starts_at, ends_at, order_id, connection_id |
| `activations` | license_id, instance_id, site_url, site_url_normalized, kind (`production`, `staging`, `local`), first_seen_at, last_seen_at, deactivated_at |
| `subscriptions` | license_id, connection_id, external_subscription_id, status (`active`, `past_due`, `canceled`, `ended`, `orphaned`), amount, currency, current_period_end, cancel_at_period_end |
| `orders` | customer_id, license_id, connection_id, checkout_id, external_order_id, kind (`new`, `renewal`, `upgrade`, `refund`, `chargeback`), amount, currency, paid_at |
| `checkouts` | brand_id, connection_id, customer_id, license_id (null for a new purchase), plan_id, kind (`new`, `renewal`), amount, currency, external_checkout_id, url, status (`open`, `paid`, `expired`), expires_at |
| `match_queue` | connection_id, external_subscription_id, payload, reason, resolved_license_id, resolved_at |
| `releases` | product_id, version, channel (`stable`, `beta`), r2_key, sha256, size, notes, released_at, yanked_at |
| `provider_events` | connection_id, external_event_id, type, received_at, processed_at, error, body (kept 90 days) |
| `emails` | customer_id, template, to, status, error, sent_at |
| `api_keys` | name, prefix, hash (SHA-256), scope (`admin`, `read`), last_used_at |
| `sessions` | kind (`user`, `customer`, `embed`), subject_id, hash, expires_at, used_at |
| `webhook_endpoints` | url, secret, events |
| `webhook_deliveries` | endpoint_id, event, status, attempts, next_attempt_at |
| `usage_daily` | date, valid_licenses |

Unique indexes: `(seller_id, key_normalized)`; `(license_id, site_url_normalized)` among activations that are not deactivated; `(connection_id, external_event_id)`; `(connection_id, external_order_id)`; `(connection_id, external_subscription_id)`; `(seller_id, email)` on customers.

`licenses.paid_until` is derived: the latest `ends_at` in `license_periods` (null if a lifetime period exists). It is stored for fast reads and recomputed in the same write that adds a period.

Not stored: addresses, tax data, cards, invoices.

## 4. Keys

* An Ownkey key is `{PREFIX}-XXXX-XXXX-XXXX-XXXX`: Crockford base32 from `crypto.getRandomValues`, 80 bits. The product sets the prefix (`LZB`, `GK`, `VP`).
* Lookup normalizes the key: upper case, no spaces. Imported keys (Lemon Squeezy UUIDs, 32-hex EDD keys) are stored as they are and matched case-insensitively.
* The database row says which provider a key came from. The key's format never does.
* A key never changes. A new provider, a renewal or a plan change keeps the same key.

## 5. Renewals and provider changes

This is the part that must survive every provider change without hurting the customer.

### A license outlives its subscriptions

A license is Ownkey's. A subscription is only a source of payment attached to it. Over its life one license can be paid by Lemon Squeezy, then Polar, then something else. Each payment adds a row to `license_periods`, so the customer's history reads "2025 Lemon Squeezy, 2026 Polar" on the same key.

### Renewal date rule (the same for every provider)

* A payment for a license adds the plan's duration to the later of today and `paid_until`.
* Renewing early loses nothing: the customer pays earlier, the period still starts at the old `paid_until`.
* A lapsed license renews from today. The customer does not pay for the time they had no updates.
* Where the provider can schedule the first charge of a new subscription on a chosen date (Stripe at checkout; Polar and Dodo by patching the trial end after creation), Ownkey aligns the charge with `paid_until`. Where it cannot (Creem, Lemon Squeezy), the early-payment rule above keeps the customer whole.

### Locked renewal price

* Every license carries `locked_renewal_amount` and `locked_renewal_currency`: what this customer pays to renew. It is set from the first order (or the plan's `renewal_price`, if lower) and from imports (the current price of the Lemon Squeezy subscription, the EDD renewal price with its discount).
* A price change on the plan applies to new customers only. Existing keys renew at their locked price for as long as the license exists.
* When Ownkey needs a checkout at a locked amount, the adapter's `ensurePrice(plan, amount, currency, interval)` returns a provider price:
  * Polar, Paddle Billing, Stripe, Lemon Squeezy: an inline (ad-hoc) price on the checkout.
  * Providers that only accept catalog prices for subscriptions (Creem, Dodo): create the price once through the provider's API and cache it in `provider_prices`.
* No coupons. A coupon expires, can leak, and some providers apply it to the first payment only.
* When a provider migrator brings a subscription over, Ownkey compares its amount with the locked price and lists mismatches in the dashboard.

### Renewing from the account page

1. The customer opens the account page and presses Renew on a key that has no active subscription.
2. Ownkey creates a row in `checkouts` and asks the brand's current checkout connection for a checkout: the plan's provider product, the locked price, quantity 1, the customer's email, and metadata `ownkey_checkout_id`.
3. The provider's webhook returns `ownkey_checkout_id`. Ownkey records the order, adds a period by the date rule, attaches the new subscription to the same license, and marks the checkout paid.
4. If a provider sends the id on some events only, Ownkey also stores the provider's checkout or order id and matches on it.

### Changing provider

* A brand has one connection for new payments (`brands.checkout_connection_id`). Switching it changes where new purchases and renewals go. Nothing else moves.
* An old connection becomes `legacy`: it keeps receiving events for the subscriptions it still bills.
* When a provider shuts down, the connection becomes `closed` and its subscriptions `orphaned` at their period end. Thirty days before a license's `paid_until`, Ownkey emails the customer "continue automatic renewal", and the account page shows Renew. This is the built-in version of the campaign we run for Lemon Squeezy now.
* When a provider moves subscriptions in itself (a migrator, as Polar plans for Lemon Squeezy), the new subscriptions arrive without `ownkey_checkout_id`. Ownkey matches them by the old subscription id when the provider passes it, otherwise by email and product. Anything it cannot match goes to `match_queue` for a person to resolve in the dashboard.

### Upgrades

An upgrade (for example Personal to Agency) changes the plan on the same key: the provider's subscription changes product with proration where the provider supports it, otherwise the customer pays the difference as a one-time checkout. The new plan's activation limit applies at once.

## 6. Rules, each one a test

1. Activating the same site again returns the same `instance_id` and takes no extra slot.
2. Two concurrent requests for the last slot: exactly one succeeds. The limit check and the insert are one `INSERT … SELECT … WHERE (SELECT count(*) …) < limit` statement, backed by the unique index.
3. `localhost`, `127.0.0.1`, `*.local`, `*.test`, `*.localhost` are stored with `kind = local` and take no slot. The rule for staging hosts (`staging.*`, `*.wpengine.com`, `*.kinsta.cloud` and similar) is decided before limits are enforced.
4. Site URL normalization: drop the scheme and `www.`, lower-case the host, keep the path (multisite subdirectories), drop a trailing `/`.
5. A refund or chargeback sets the license to `refunded` or `disabled` at once. A canceled subscription keeps the license until `paid_until`.
6. A replayed or out-of-order event never lowers `paid_until` and never revives a disabled license.
7. Every payment for a license adds the plan duration to the later of today and `paid_until`.
8. A license renews at its locked price, whatever the plan's current price.
9. A provider change never changes a key, its activations or its `paid_until`.
10. Update checks and license checks do not write to the database on every request. `last_seen_at` is updated at most once a day.
11. A download link lives 1 hour. `/update` always returns a fresh one.
12. `/wp/v1/*` responses keep the exact shapes the current `plugins-api` returns (section 8).
13. Keys, tokens and secrets never reach logs.
14. A seller's secret key never reaches a browser. An embed token lives 1 hour and is issued for one customer. The account iframe loads only on the brand's `embed_origins` (`Content-Security-Policy: frame-ancestors`).
15. Overlay: Esc closes it, focus is trapped inside and returns to the element that opened it, and below 640 px it fills the screen.
16. A sign-in link is single-use, lives 15 minutes, and the response is the same whether the email exists or not.
17. Imports and webhooks are idempotent: running one again reaches the same state.

## 7. Access

* **Seller dashboard:** sign-in link by email, session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`).
* **API, CLI, MCP:** a secret key `ok_live_…` or `ok_test_…`, stored as a hash. `ownkey login` saves the key in the user's config.
* **Customer account:** sign-in link by email, or an embed token the seller's server gets from `POST /v1/customers/{id}/sessions`.
* **Public license endpoints** (`/wp/v1/{product_id}/*`, `/v1/products/{product_id}/licenses/*`) work with the license key, without a seller key. Rate-limited per key and per IP.

## 8. Public endpoints

### WordPress, compatible with `plugins-api`

Shapes come from `plugins-api` (`packages/routes/src/activateLicense.ts`, `deactivateLicense.ts`, `update.ts`):

* `POST /wp/v1/{product_id}/activate` `{license, url}` → `{success, error?, instance_id?}`
* `POST /wp/v1/{product_id}/deactivate` `{license, url, instance_id}` → `{success, error?}`
* `POST /wp/v1/{product_id}/update` `{license, version, slug, url, php_version?, wp_version?}` → `{success, name, version, download_link, …}`. `plugins-api` keeps taking the description and changelog from the free plugin on wordpress.org.

`product_id` in the path identifies the seller and the product. A key for another product is rejected. A request without a key gets the version without `download_link`.

### General

* `POST /v1/products/{product_id}/licenses/validate`, `/activate`, `/deactivate`: the same for non-WordPress products, shapes in OpenAPI.
* `GET /download/{token}`: checks the HMAC signature and expiry, streams the R2 object through the binding with `Content-Disposition`.
* `POST /webhooks/{provider}/{connection_id}`: provider events.
* `GET /account/*`: customer account. `GET /embed.js`: embed script.
* `/mcp`: MCP server (Streamable HTTP), authorized with a secret key.

## 9. Operations (REST = MCP = CLI)

| Group | Operations |
|---|---|
| brands | list, get, create, update, set checkout connection |
| products | list, get, create, update |
| plans | list, create, update, map provider price |
| releases | create (zip upload, sha256 computed on the server), list, latest, set channel, yank |
| connections | list, create (Lemon Squeezy: API key and store id; Polar: organization token and webhook secret; Paddle Classic: vendor id, auth code, public key), test, set state, delete |
| imports | `lemonsqueezy` plan (dry run with a report) and run (resumable, in parts: `files`, `catalog`, `customers`, `licenses`, `subscriptions`, `orders`); `edd` plan and run; status |
| customers | list, get, find by email, update, export |
| licenses | find by key, list by customer, create manual, extend, set limit, set locked price, disable, enable, transfer to another customer |
| activations | list by license, deactivate |
| orders | list by customer |
| checkouts | create renewal checkout for a license, create checkout for a plan |
| match queue | list, resolve |
| emails | resend license, send sign-in link |
| sessions | create embed session for a customer |
| provider events | list, replay |
| webhooks | endpoints CRUD, deliveries list, redeliver |
| export | run (JSON and CSV to R2, download link) |
| api keys | list, create, revoke |

The CLI mirrors the groups: `ownkey brands create …`, `ownkey releases push lazy-blocks-pro 4.2.0 ./lazy-blocks-pro.zip`, `ownkey import lemonsqueezy --only files`, `ownkey licenses find LZB-…`. Output is a table by default, JSON with `--json`.

## 10. Providers

Each adapter: verify the signature, parse the body into normalized events, create a checkout, ensure a price, cancel or change a subscription, return a link to manage the subscription.

Normalized events: `order.paid`, `subscription.started`, `subscription.renewed`, `subscription.canceled`, `subscription.uncanceled`, `subscription.past_due`, `subscription.ended`, `order.refunded`, `order.chargeback`, `customer.updated`.

Webhook flow: verify the signature → insert into `provider_events` (a duplicate `external_event_id` is dropped) → respond 200 → process from a Queue with retries.

Capabilities differ by provider (checked against vendor docs on 2026-11-18):

| Capability | Polar | Paddle Billing | Stripe | Dodo | Creem | Lemon Squeezy | Paddle Classic |
|---|---|---|---|---|---|---|---|
| Metadata echoed in webhooks | `metadata` | `custom_data` | `metadata` | `metadata` | `metadata` (some events) | `custom_data` (some events) | `passthrough` |
| Inline price for a subscription | yes (`prices`, product required) | yes | yes | no, one-time only | no, one-time only | yes (`custom_price`) | yes (pay link) |
| First charge on a chosen date | trial, then patch `trial_end` | trial, then `next_billed_at` (unproven) | yes (`trial_end`) | trial, then patch `next_billing_date` | no | no | `payments_reschedule` |
| Cancel at period end via API | yes | yes | yes | yes | yes | yes | unproven |
| Link to an existing customer | `external_customer_id` | `customer_id` | `customer` | `customer_id` | `customer.id` | email only | email |

### Lemon Squeezy (until 2027-03-31)

* Signature: header `X-Signature`, hex HMAC-SHA256 of the raw body with the webhook secret. Read the event type from `meta.event_name` in the body, not from the header.
* Events:

| Lemon Squeezy event | Action |
|---|---|
| `order_created` | `new` order, customer |
| `license_key_created`, `license_key_updated` | license with the Lemon Squeezy key, limit, status |
| `subscription_created`, `subscription_updated` | subscription, `current_period_end`, cancel at period end, amount |
| `subscription_payment_success`, `subscription_payment_recovered` | `renewal` order, new period |
| `subscription_cancelled`, `subscription_resumed` | `cancel_at_period_end` |
| `subscription_expired` | license `expired` after `paid_until` |
| `subscription_payment_failed` | subscription `past_due`, the key keeps working until `paid_until` |
| `order_refunded`, `subscription_payment_refunded` | license `refunded` |

* Import through the Lemon Squeezy REST API: stores, products, variants, variant files (with their version) → `releases` and zips in R2. Then customers, orders, subscriptions (with their current price → locked price), license keys (`license-keys`), activations (`license-key-instances`: `identifier` → `instance_id`, `name` → `site_url`). External ids are stored, so a rerun creates nothing twice. Lemon Squeezy file URLs expire in 1 hour, download them at once.
* A daily Cron compares subscriptions and keys with the Lemon Squeezy API and records differences.

### Polar

* One Polar organization per brand, one connection per brand.
* Signature: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`).
* Events: `order.paid` → customer, order, license (new, or a period on an existing one by `ownkey_checkout_id` or `subscription_id`), key email. `subscription.active`, `subscription.canceled`, `subscription.uncanceled`, `subscription.past_due`, `subscription.revoked` → subscription state. `order.refunded` → license `refunded`.
* Checkout: Ownkey creates checkout sessions through the API with `metadata.ownkey_checkout_id` and `external_customer_id` = the Ownkey customer id. Locked prices use the inline `prices` map on the plan's product.
* Polar products carry a Custom benefit with text and a link to the brand's account page. The License Key and File Downloads benefits are not used.
* Manage-subscription link: `POST /v1/customer-sessions/` → `customer_portal_url`.
* Lemon Squeezy subscriptions moved by Polar's migrator are matched as described in section 5.

### Paddle Classic (EDD subscriptions stay here)

Our EDD customers keep paying through Paddle Classic. EDD itself goes away: Ownkey imports EDD's licenses and activations and takes over Paddle Classic's subscription alerts.

* Signature: `p_signature`, RSA-SHA1 over the PHP-serialized, sorted alert fields, verified with the vendor public key.
* Alerts: `subscription_created`, `subscription_updated`, `subscription_cancelled`, `subscription_payment_succeeded` (new period), `subscription_payment_failed`, `subscription_payment_refunded`, `payment_refunded`, `payment_dispute_created`.
* The alert URL is one per Paddle Classic vendor account and points at EDD today. Ownkey takes it over on the day EDD is retired, after the import. Until then, Ownkey reads EDD as an import source.

### EDD import

* Source: the WordPress database of the EDD store (export script or a read-only REST endpoint on that site).
* Licenses with their keys, status, expiration, activation limit, the customer, and the Paddle Classic subscription id that EDD stores for each subscription.
* Activations (EDD Software Licensing sites) → `activations`. `plugins-api` returns no `instance_id` for EDD keys (`activateLicense.ts` sets it for Lemon Squeezy keys only), so Ownkey generates one per imported site and matches deactivation by key and URL when the request carries no `instance_id`.
* Locked price: the subscription's current recurring amount at Paddle Classic.

### Later

Paddle Billing, Stripe, Dodo, Creem, Gumroad. The adapter interface stays the same.

## 11. Releases and downloads

* Zips live in R2 at `{seller}/{product}/{version}/{file}.zip` and are never overwritten. The server computes sha256 on upload.
* `releases latest` picks the highest semver in the `stable` channel without `yanked_at`.
* `download_link` = `https://api.ownkey.dev/download/{token}`, where the token is base64url(release_id, license_id, exp) plus an HMAC.
* The latest-release metadata is cached in the Cache API for 5 minutes and purged on a new release.

## 12. Email

* Cloudflare Email Service, binding `send_email`, `env.EMAIL.send({to, from, subject, html, text})`. Each brand's sender domain is onboarded with `wrangler email sending enable <domain>`.
* Templates: `license_issued` (key, product, link to the brand's account page), `login_link`, `renew_reminder` (a subscription that will not renew, for example after a provider closed, 30 days before `paid_until`), `license_expired` (licenses without automatic renewal, second phase).
* Every email is logged in `emails`. A failed send retries through a Queue. The key is always visible in the account page if an email does not arrive.
* Renewal reminders for active subscriptions and failed-payment emails are the provider's job, not Ownkey's.

## 13. Customer account and embedding

One UI, shown four ways:

| Way | Setup | Sign-in |
|---|---|---|
| inline | `<script src="https://api.ownkey.dev/embed.js" data-brand="lazy-blocks">` and `<ownkey-account></ownkey-account>` on a page of the brand's site, for example `lazyblocks.com/account` | built-in email sign-in link that returns to the same page with a token |
| overlay | `Ownkey.open({ brand, token })` | embed token from the seller's server |
| hosted | `https://api.ownkey.dev/account/{brand}` | email sign-in link |
| headless | customer API with a token | embed token |

Inside: purchased products with plan and `paid_until`, the key with a copy button, sites with a Deactivate button, a download of the latest version, Renew for keys without an active subscription, Upgrade, and a link to manage the subscription at the provider. The iframe reports its height and close requests through `postMessage` (`ownkey:resize`, `ownkey:close`). The look comes from `brands`.

## 14. Seller dashboard

First version: search a customer or a key; the customer card (licenses with their period history across providers, sites, orders, emails); extend; set limit; set locked price; deactivate sites; resend email; products and releases; provider connections and the brand's checkout connection; imports; provider events with replay; the match queue; API keys. Everything in the dashboard is also in the API.

## 15. Outgoing webhooks

Events: `license.created`, `license.renewed`, `license.disabled`, `license.expired`, `activation.created`, `activation.deleted`, `customer.updated`. Signed with Standard Webhooks, retried through a Queue with growing delays for up to 24 hours.

## 16. Usage and Ownkey's own billing (for other sellers)

* A daily Cron writes the count of valid licenses (`active`, with `paid_until` in the future or null) to `usage_daily`.
* Tiers: Start up to 500, Grow up to 2,500, Pro up to 10,000, Scale up to 40,000 valid keys. Prices are tracked in Linear GEN-41.
* The limit is soft: over it, the seller gets an email and 30 days, then moves to the next tier.
* Ownkey's own subscription is sold through Polar. The nK seller is internal and does not pay.

## 17. Operations

* Cron: Lemon Squeezy reconciliation (daily, until 2027-03-31), D1 export to R2 (daily), usage count (daily), renewal reminders (daily), deletion of event bodies older than 90 days.
* Logs: Workers Logs; processing errors in `provider_events.error`.
* Secrets: `wrangler secret`; the key that encrypts connection credentials lives apart from D1.
* Full export of a seller's data to JSON and CSV with a documented schema.

## 18. Milestones and checks

| Milestone | Done when | Check |
|---|---|---|
| M0. Skeleton | monorepo, Worker on `staging` and `production`, D1, R2, migrations, `GET /health` | deploy passes, migrations apply to an empty database |
| M1. Catalog, releases, CLI, MCP | operation registry, API keys, brands, products, plans, releases, `/download`, CLI, `/mcp`, Lemon Squeezy connection and `import lemonsqueezy --only files,catalog` | our 4 brands and products created through the CLI; every zip version from Lemon Squeezy in R2 with a matching sha256; download by token works |
| M2. Updates from Ownkey | `plugins-api` takes `download_link` from Ownkey for Lemon Squeezy and EDD keys; key checks unchanged | a built Pro plugin on staging updates from an R2 zip; no requests to Lemon Squeezy files |
| M3. Lemon Squeezy keys in Ownkey | full import with locked prices, Lemon Squeezy webhooks, reconciliation, `/wp/v1/*`, shadow mode in `plugins-api` | every Lemon Squeezy key and activation in D1; a week without differences; then `plugins-api` checks Lemon Squeezy keys through Ownkey |
| M4. Polar | Polar connections for 4 brands, price mapping, checkouts with metadata and locked prices, license issue, key email, inline account on the brands' `/account` pages with Renew, dashboard | in sandbox: purchase → email → activate → update → renewal of an imported key at its locked price → refund disables the key |
| M5. Sales live | buy buttons go to Polar, Lemon Squeezy sales off | the first live purchase passes the M4 chain |
| M6. Lemon Squeezy subscriptions | Polar migrator matched (with the match queue), or `renew_reminder` emails with Renew | every Lemon Squeezy subscription is matched to a Polar subscription or has a reminder sent; on 2027-03-31 no request goes to Lemon Squeezy |
| M7. EDD retired | EDD import, Paddle Classic adapter, Paddle Classic alerts point to Ownkey | every EDD license imported; a Paddle Classic renewal adds a period to the same key |
| M8. Embedding and API | overlay with embed tokens, outgoing webhooks, export | a test app opens the account overlay with a token |
| M9. Other sellers | sign-up, usage count, Ownkey subscription through Polar, open source (AGPL-3.0, CLA), docs, landing page | an outside seller connects through the CLI or MCP and imports a Lemon Squeezy store |

## Sources

* Lemon Squeezy: [webhook event types](https://docs.lemonsqueezy.com/help/webhooks/event-types), [signing requests](https://docs.lemonsqueezy.com/help/webhooks/signing-requests), [create checkout](https://docs.lemonsqueezy.com/api/checkouts/create-checkout)
* Polar: [webhook events](https://polar.sh/docs/integrate/webhooks/events), [create checkout session](https://polar.sh/docs/api-reference/checkouts/create-session), [update subscription](https://polar.sh/docs/api-reference/subscriptions/update), [customer sessions](https://polar.sh/docs/api-reference/customer-sessions/create-customer-session), [Custom benefit](https://polar.sh/docs/features/benefits/custom)
* Paddle Billing: [custom prices](https://developer.paddle.com/build/transactions/bill-create-custom-items-prices-products), [custom data](https://developer.paddle.com/build/transactions/custom-data), [change billing dates](https://developer.paddle.com/build/subscriptions/change-billing-dates)
* Paddle Classic: [subscription alerts](https://classic.paddle.com/webhooks/subscription-alerts/subscription-created/), [verifying webhooks](https://classic.paddle.com/webhooks/verifying-webhooks/)
* Stripe: [checkout sessions](https://docs.stripe.com/api/checkout/sessions/create)
* Dodo: [checkout sessions](https://docs.dodopayments.com/api-reference/checkout-sessions/create), [patch subscription](https://docs.dodopayments.com/api-reference/subscriptions/patch-subscriptions)
* Creem: [create checkout](https://docs.creem.io/api-reference/endpoint/create-checkout), [update subscription](https://docs.creem.io/api-reference/endpoint/update-subscription)
* Cloudflare: [Email Service Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/), [D1](https://developers.cloudflare.com/d1/), [R2](https://developers.cloudflare.com/r2/), [Queues](https://developers.cloudflare.com/queues/)
