# Ownkey product spec

Ownkey keeps a seller's license keys, site activations, customers, orders, releases and update delivery. A payment provider (merchant of record) only takes the money and sends events. When the seller changes provider, only the adapter changes: keys, sites and files stay where they are.

The first seller is nK, the team building Ownkey: brands Ghost Kit, Lazy Blocks, Visual Portfolio and Priority Vision. We move our own products and files into Ownkey the way a future customer would: through the CLI, the MCP server and the Lemon Squeezy importer, never by copying files into R2 by hand.

Ownkey does not do checkout, tax, invoices, recurring charges, marketing email, revenue analytics, affiliates, offline licenses or machine binding. Those stay with the provider.

The code will be released under AGPL-3.0 when Ownkey opens to other sellers. Until then the repository is private.

## 1. Terms

| Term | Meaning |
|---|---|
| seller | an Ownkey account. Every row belongs to a seller (`seller_id` on every table except `sellers` and `users`) |
| user | a person who signs in to the seller dashboard |
| brand | a seller's brand: its own domain, account page, email sender, look, and its own provider connections |
| product | a plugin, theme or app of a brand |
| plan | a variant of a product: activation limit, billing interval, prices, mapping to provider prices |
| customer | a buyer of the seller: name, email, country |
| license | a key: product, plan, customer, paid-until date, locked renewal price, disabled flag |
| period | one paid stretch of a license: start, end, the payment that paid for it |
| activation | a site or install where the key is active |
| subscription | a subscription at a provider that pays for a license |
| payment | a ledger entry for money received: new purchase, renewal, upgrade. Refunds and chargebacks are separate entries that point at a payment |
| checkout | an Ownkey-side request to pay for something (new purchase, renewal, upgrade) at a provider |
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

Every table has `id` (text with a type prefix: `cus_`, `lic_`, …), `seller_id`, `created_at`, `updated_at` (ISO 8601 UTC). Two exceptions have no `seller_id`: `sellers`, and `users`, since one person can work for several sellers through `seller_users`. Money is an integer in minor units (cents) with a currency, always the recurring amount before tax.

| Table | Columns |
|---|---|
| `sellers` | name, plan, trial_ends_at |
| `users` | email, name |
| `seller_users` | seller_id, user_id, role (`owner`, `admin`, `support`) |
| `brands` | slug, name, domain, account_url, from_email, from_name, logo_url, colors, embed_origins (list), checkout_connection_id (the provider used for new payments) |
| `connections` | brand_id, provider, mode (`live`, `sandbox`), state (`active`, `legacy`, `closed`), closes_at (the date the provider stops charging, if known), credentials (encrypted), webhook_secret (encrypted), external_store_id |
| `products` | brand_id, slug, name, kind (`plugin`, `theme`, `app`), key_prefix, wp_slug |
| `plans` | product_id, name, kind (`single`, `bundle`), activation_limit (null = unlimited, applied per granted product), free_sites (default 10), interval (`month`, `year`, null = lifetime), interval_count, downloads (`while_paid`, `lifetime`), support_interval, support_interval_count (null = no support period), price_amount, renewal_amount, currency |
| `plan_grants` | plan_id, product_id. Every plan grants its own product; a bundle plan grants several |
| `provider_prices` | connection_id, plan_id, kind (`new`, `renewal`, `locked`), amount, currency, interval, interval_count, external_product_id, external_price_id |
| `customers` | email (unique per seller), name, country |
| `customer_accounts` | customer_id, connection_id, external_customer_id |
| `licenses` | key, key_normalized (unique per seller), product_id, plan_id, customer_id, disabled_at, disabled_reason (`chargeback`, `refund`, `manual`), paid_until (null = lifetime), support_until, activation_limit (null = unlimited), locked_renewal_amount, locked_renewal_currency, source (`lemonsqueezy`, `edd`, `polar`, `manual`, …), external_license_id |
| `license_periods` | license_id, payment_id, starts_at, ends_at, interval, interval_count, voided_at |
| `payments` | customer_id, license_id, connection_id, checkout_id, external_payment_id (unique per connection: Lemon Squeezy order or subscription invoice id, Polar order id, Paddle Classic `subscription_payment_id` or order id), kind (`new`, `renewal`, `upgrade`), amount, currency, paid_at (the provider's payment time) |
| `refunds` | payment_id, connection_id, external_refund_id (unique per connection), kind (`refund`, `chargeback`), amount, currency, refunded_at |
| `subscriptions` | license_id, connection_id, external_subscription_id, migrated_from_id (an older `subscriptions` row), status (`active`, `past_due`, `canceled`, `ended`), cancel_at_period_end, amount, currency, current_period_end, provider_updated_at |
| `checkouts` | brand_id, connection_id, customer_id, license_id (null for a new purchase), plan_id, kind (`new`, `renewal`, `upgrade`), amount, currency, external_checkout_id, url, status (`open`, `paid`, `expired`), expires_at |
| `match_queue` | connection_id, external_subscription_id, payload, reason, candidates, resolved_license_id, resolved_at |
| `activations` | license_id, product_id, instance_id, site_url, site_url_normalized, kind (`production`, `staging`, `local`), reported_environment, first_seen_at, last_seen_at, deactivated_at |
| `releases` | product_id, version, channel (`stable`, `beta`), notes, released_at, yanked_at |
| `release_assets` | release_id, filename, r2_key, sha256, size, plan_ids (null = every plan that grants the product), platform, arch |
| `provider_events` | connection_id, external_event_id, type, status (`pending`, `processed`, `failed`), attempts, received_at, processed_at, error, body (kept 90 days) |
| `emails` | customer_id, template, to, status, error, sent_at |
| `api_keys` | name, prefix, hash (SHA-256), scope (`admin`, `read`), last_used_at |
| `sessions` | kind (`user`, `customer`, `embed`, `signin_code`), subject_id, hash, expires_at, used_at |
| `webhook_endpoints` | url, secret, events |
| `webhook_deliveries` | endpoint_id, event, status, attempts, next_attempt_at |
| `usage_daily` | date, valid_licenses |

Unique indexes: `(seller_id, key_normalized)`; `(license_id, product_id, site_url_normalized)` among activations that are not deactivated; `(connection_id, external_event_id)`; `(connection_id, external_payment_id)`; `(connection_id, external_refund_id)`; `(license_periods.payment_id)`; `(connection_id, external_subscription_id)`; `(seller_id, email)` on customers; one `open` checkout per license.

`licenses.paid_until` is the latest `ends_at` among periods that are not voided (null when a lifetime period exists). It is written in the same D1 batch that adds or voids a period, with one SQL expression, never computed in JavaScript from an earlier read.

A license is **valid** when `disabled_at` is null and `paid_until` is null or in the future. "Expired" is not stored, it is `paid_until` in the past.

Not stored: addresses, tax data, cards, invoices.

## 4. Keys

* An Ownkey key is `{PREFIX}-XXXX-XXXX-XXXX-XXXX`: Crockford base32 from `crypto.getRandomValues`, 80 bits. The product sets the prefix (`LZB`, `GK`, `VP`).
* Lookup normalizes the key: upper case, no spaces. Imported keys (Lemon Squeezy UUIDs, 32-hex EDD keys) are stored as they are and matched case-insensitively.
* The database row says which provider a key came from. The key's format never does.
* A key never changes. A new provider, a renewal or a plan change keeps the same key.
* An agency has one key with many site activations, not many keys.

### 4.1 Catalog: products, plans, bundles, files

Lemon Squeezy made us upload the same zip to every variant (Personal, Freelancer, Agency) and again to the bundle. Ownkey does not.

* **Files belong to the product.** A release is one version of a product with one or more assets. An asset with `plan_ids` null goes to every plan that grants the product. Uploading a version once is enough.
* **Plan-specific files are optional.** An asset can be limited to some plans (for example an extra add-on zip only for Agency). A plan sees every unrestricted asset plus the assets restricted to it.
* **Plans grant products.** `plan_grants` lists the products a plan gives access to. A normal plan grants its own product. A bundle plan grants several, so one bundle key downloads, activates and updates every product in it, and a product added to the bundle later is granted at once.
* **One key for a bundle.** The public endpoints accept a key for product P when the key's plan grants P. Activations are counted per product: a bundle key with a limit of 1 can be active on one site for each granted product.
* **Access and support are separate.** `downloads = while_paid`: downloads and updates stop at `paid_until` (the plugins). `downloads = lifetime`: downloads and updates never stop (the Ghost themes and their lifetime bundle). `support_interval` sets `support_until` from the purchase date, shown in the account page and the dashboard (the themes sell one year of support).
* **Imports dedupe files.** The Lemon Squeezy importer groups the files of all variants of a product by version and sha256 into one release. A file that exists in only some variants with a different checksum becomes a plan-specific asset.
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

### Locked renewal price

* Every license carries `locked_renewal_amount` and `locked_renewal_currency`: the recurring amount before tax that this customer pays per interval. For a new purchase it is the plan's `renewal_amount` at the time of purchase, never a first-year discount. For an import it is what the source will actually charge next: the Lemon Squeezy subscription's current item price, the Paddle Classic subscription's recurring amount.
* A price change on the plan applies to new customers only. Existing keys renew at their locked price for as long as the license exists.
* An upgrade sets the locked price to the new plan's current `renewal_amount`.
* When Ownkey needs a checkout at a locked amount, the adapter's `ensurePrice(plan, amount, currency, interval)` returns a provider price. If the provider keeps an inline (ad-hoc) checkout price on every renewal, it uses that. Otherwise it creates a catalog price for that amount through the provider's API once and caches it in `provider_prices` (kind `locked`). Whether Polar renews an ad-hoc price at the same amount is unproven: check it in the Polar sandbox before M4, and use a cached catalog price if it does not.
* No coupons. A coupon expires, can leak, and some providers apply it to the first payment only.
* A migrated subscription whose amount differs from the locked price is listed in the dashboard before its next charge, with three actions: keep it, change it through the provider where the provider allows it, or cancel it at period end and send Renew at the locked price.

### When a license can be renewed

The account page shows Renew, and the API accepts a renewal checkout, only when the license has no subscription that will charge again:

* no subscription at all, or
* its subscription is `canceled`, `ended`, or set to cancel at period end, or
* its subscription's connection has a `closes_at` before the subscription's `current_period_end`.

A `past_due` subscription is not renewable: the provider is still retrying the card. The account page shows the provider's "update payment method" link instead.

### Renewing from the account page

1. The customer presses Renew on a renewable key.
2. Ownkey reuses the license's `open` checkout if one exists, otherwise creates one: the plan's provider product, the locked price, quantity 1, the customer's email, and metadata `ownkey_checkout_id`.
3. The provider's webhook returns `ownkey_checkout_id`. Ownkey records the payment, adds a period by the date rule, attaches the new subscription to the same license, and marks the checkout paid.
4. When the new subscription starts, Ownkey cancels every other subscription on that license at period end through its own adapter, if that provider is still reachable.
5. If a provider sends the id on some events only, Ownkey also stores the provider's checkout or order id and matches on it.

### Changing provider

* A brand has one connection for new payments (`brands.checkout_connection_id`). Switching it changes where new purchases and renewals go. Nothing else moves.
* An old connection becomes `legacy`: it keeps receiving events for the subscriptions it still bills.
* When a provider announces its shutdown, the seller sets the connection's `closes_at` (for Lemon Squeezy: 2027-03-31). From that moment every subscription on it that renews after `closes_at`, or pays with a method that cannot migrate (Lemon Squeezy PayPal), is renewable. Thirty days before such a license's `paid_until`, Ownkey emails `renew_reminder`. This is the built-in version of the campaign we run for Lemon Squeezy now.
* When a provider moves subscriptions in itself, Ownkey links them without the customer doing anything. Polar sends `subscription.migrated` with `provider` and `provider_subscription_id` (and no `subscription.created` or `subscription.active` for this path): Ownkey finds the old `subscriptions` row by that id, creates the new row with `migrated_from_id`, and keeps the same license. A subscription Ownkey cannot match by id, or that matches more than one license, goes to `match_queue` with its candidates for a person to resolve. Email and product are only a suggestion there, never an automatic match.

### Upgrades

An upgrade (for example Personal to Agency) changes the plan on the same key. The provider's subscription changes product with proration where the provider supports it, otherwise the customer pays the prorated difference as a one-time `upgrade` checkout. An upgrade payment adds no time: `paid_until` stays, the new activation limit applies at once, and the locked price becomes the new plan's `renewal_amount`.

### Refunds and chargebacks

* A refund voids the period that its payment created and recomputes `paid_until`. Periods paid by other payments, from any provider, stay.
* A refund of the license's first payment, or any chargeback, also disables the license (`disabled_reason`).
* A new purchase by the same customer creates a new valid key, it does not revive a disabled one. A person can re-enable a license from the dashboard.

## 6. Rules, each one a test

1. Activating the same site again returns the same `instance_id` and takes no extra slot. A deactivated site that comes back gets its old row reactivated.
2. Two concurrent requests for the last slot: exactly one succeeds. The count covers rows with `deactivated_at` null and `kind = production` only. A license with `activation_limit` null skips the count. The check and the insert are one statement, backed by the unique index.
3. Local and staging sites take no slot, by the host rules in section 6.1, up to the license's free-site cap.
4. Site URL normalization: drop the scheme and `www.`, lower-case the host, keep the path (multisite subdirectories), drop a trailing `/`.
5. A refund voids only the period its payment paid for. A chargeback or a refund of the first payment disables the license. Cancelling a subscription keeps the license valid until `paid_until`.
6. A replayed or out-of-order event never lowers `paid_until`, never revives a disabled license, and never applies a subscription snapshot older than the stored `provider_updated_at`. A terminal status (`ended`) is not overwritten by an older update.
7. A new live payment adds one plan interval to the later of its `paid_at` and `paid_until`. A payment already recorded under `(connection_id, external_payment_id)` adds nothing. Lemon Squeezy's `subscription_payment_success` and `subscription_payment_recovered` for the same invoice are one payment.
8. A license renews at its locked price, whatever the plan's current price.
9. A provider change never changes a key, its activations or its `paid_until`.
10. A license never has two subscriptions that will both charge for the same period.
11. Update checks and license checks do not write to the database on every request. `last_seen_at` is updated at most once a day.
12. `/update` returns `download_link` only when the license grants the product, is not disabled, and either is valid (`paid_until` null or in the future) or its plan has `downloads = lifetime`; and only for a release that is not yanked. `/download` checks the same again before it streams. A download link lives 1 hour.
13. `/wp/v1/*` keeps the exact request and response shapes of the current `plugins-api`, recorded as contract fixtures (section 8).
14. Keys, tokens and secrets never reach logs, including request URLs.
15. A seller's secret key never reaches a browser. An embed token lives 1 hour, is issued for one customer, and is held in memory by the iframe, not in a cookie. The account iframe loads only on the brand's `embed_origins` (`Content-Security-Policy: frame-ancestors`), and `postMessage` is accepted only from those origins.
16. Overlay: Esc closes it, focus is trapped inside and returns to the element that opened it, and below 640 px it fills the screen.
17. A sign-in link is single-use, lives 15 minutes, carries its code in the URL fragment, and the response is the same whether the email exists or not.
18. Imports and webhooks are idempotent: running one again reaches the same state.
19. A payment, an imported period and its `paid_until` are written in one D1 batch.

### 6.1 Site kinds

Every activation is stored with `kind` = `local`, `staging` or `production`, shown in the customer's account, and only `production` counts toward the limit. This matches what EDD Software Licensing, ACF PRO, Freemius, Elementor, Gravity Forms and WP Rocket customers already expect. Lemon Squeezy has no exemption, so Lemon Squeezy customers gain from it.

`kind` is decided by the host only, recomputed from the stored host on every check, never from the path (so `example.com/staging` is production):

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
* **API, CLI, MCP:** a secret key `ok_live_…` or `ok_test_…`, stored as a hash. `ownkey login` saves the key in the user's config.
* **Customer account:** a sign-in link by email whose single-use code sits in the URL fragment (never sent to a server, never in a Referer). The page exchanges the code for a session with a `POST`. Or an embed token the seller's server gets from `POST /v1/customers/{id}/sessions` and passes to the iframe by `postMessage`.
* **Public license endpoints** (`/wp/v1/{product_id}/*`, `/v1/products/{product_id}/licenses/*`) work with the license key, without a seller key. Rate-limited per key and per IP.

## 8. Public endpoints

### WordPress, compatible with `plugins-api`

Shapes come from `plugins-api` (`packages/routes/src/activateLicense.ts`, `deactivateLicense.ts`, `update.ts`):

* `POST /wp/v1/{product_id}/activate` `{license, url}` → `{success, error?, instance_id?}`
* `POST /wp/v1/{product_id}/deactivate` `{license, url, instance_id?}` → `{success, error?}`. EDD-era clients send no `instance_id`: deactivate by key and normalized URL.
* `POST /wp/v1/{product_id}/update` `{license, version, slug, url, php_version?, wp_version?}` → `{success, name, version, download_link, …}`. `plugins-api` keeps taking the description and changelog from the free plugin on wordpress.org.

`product_id` in the path identifies the seller and the product. A key whose plan does not grant that product is rejected. A request without a key, or with an invalid key, gets the version without `download_link`.

Before M2, record the real requests and responses of the current `plugins-api` for each endpoint and each key type (Lemon Squeezy, EDD, none), including every error message the plugins show, and commit them as contract fixtures. `/wp/v1/*` must reproduce them exactly; the `…` above is filled from the fixtures, not invented.

### General

* `POST /v1/products/{product_id}/licenses/validate`, `/activate`, `/deactivate`: the same for non-WordPress products, shapes in OpenAPI.
* `GET /download/{token}`: checks the HMAC signature and expiry, then that the license is still valid and the release not yanked, and streams the R2 object through the binding with `Content-Disposition`.
* `POST /webhooks/{provider}/{connection_id}`: provider events.
* `GET /account/*`: customer account. `GET /embed.js`: embed script.
* `/mcp`: MCP server (Streamable HTTP), authorized with a secret key.

## 9. Operations (REST = MCP = CLI)

| Group | Operations |
|---|---|
| brands | list, get, create, update, set checkout connection |
| products | list, get, create, update |
| plans | list, create, update, set granted products, map provider price |
| releases | create, add asset (upload, sha256 computed on the server, optional plan restriction), list, latest, set channel, yank |
| connections | list, create (Lemon Squeezy: API key and store id; Polar: organization token and webhook secret; Paddle Classic: vendor id, auth code, public key), test, set state, delete |
| imports | `lemonsqueezy` plan (dry run with a report) and run (resumable, in parts: `files`, `catalog`, `customers`, `payments`, `subscriptions`, `licenses`); `edd` plan and run; status |
| customers | list, get, find by email, update, export |
| licenses | find by key, list by customer, create manual, add period, set limit, set locked price, disable, enable, transfer to another customer |
| activations | list by license, deactivate |
| payments | list by customer, list refunds |
| checkouts | create renewal checkout for a license (refused unless renewable), create upgrade checkout, create checkout for a plan |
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

Normalized events: `payment.succeeded` (with kind `new`, `renewal` or `upgrade`, `external_payment_id`, `paid_at`), `refund.created`, `chargeback.created`, `subscription.updated` (a full snapshot with `provider_updated_at`), `subscription.migrated`, `customer.updated`. Payments and refunds are facts applied once; subscription snapshots are state applied only when newer.

Webhook flow:

1. Verify the signature.
2. Insert into `provider_events` with status `pending`. A duplicate `external_event_id` whose row is `processed` is acknowledged and dropped; one that is still `pending` or `failed` is enqueued again.
3. `queue.send` the event id, then respond 200. If the send fails, respond 500 so the provider retries.
4. The consumer applies the event in one D1 batch and sets `processed`. Retries go to a dead-letter queue after the last attempt, and the row becomes `failed` with its error.
5. A Cron every 10 minutes re-enqueues rows still `pending` after 10 minutes. The dashboard lists `failed` rows with Replay.

Payment idempotency does not rely on the event id: a payment is keyed by `(connection_id, external_payment_id)`, a refund by `(connection_id, external_refund_id)`.

Capabilities differ by provider (checked against vendor docs on 2026-11-18):

| Capability | Polar | Paddle Billing | Stripe | Dodo | Creem | Lemon Squeezy | Paddle Classic |
|---|---|---|---|---|---|---|---|
| Metadata echoed in webhooks | `metadata` | `custom_data` | `metadata` | `metadata` | `metadata` (some events) | `custom_data` (some events) | `passthrough` |
| Inline price for a subscription | yes (`prices`, product required) | yes | yes | no, one-time only | no, one-time only | yes (`custom_price`) | yes (pay link) |
| Move the next charge date via API | `current_billing_period_end` (unproven, check in sandbox) | `next_billed_at` | `billing_cycle_anchor` / `trial_end` | `next_billing_date` | no | no | `payments_reschedule` |
| Cancel at period end via API | yes | yes | yes | yes | yes | yes | unproven |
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
| `subscription_payment_failed` | subscription `past_due`, the key keeps working until `paid_until` |
| `order_refunded`, `subscription_payment_refunded` | refund of that payment: void its period (section 5) |

* Import through the Lemon Squeezy REST API: stores, products, variants, variant files (with their version) → `releases` and zips in R2. Then customers, orders and `subscription-invoices` (→ `payments` with their real dates), subscriptions (current item price → locked price; payment method, to flag PayPal), license keys (`license-keys`: one period ending at the subscription's `renews_at`/`ends_at` or the key's `expires_at`, per section 5 "Imported history"), activations (`license-key-instances`: `identifier` → `instance_id`, `name` → `site_url`). External ids are stored, so a rerun creates nothing twice. Lemon Squeezy file URLs expire in 1 hour, download them at once.
* A daily Cron compares subscriptions and keys with the Lemon Squeezy API and records differences.

### Polar

* One Polar organization per brand, one connection per brand.
* Signature: Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`).
* Events: `order.paid` → customer, payment keyed by the order id, license (new, or a period on an existing one by `ownkey_checkout_id` or `subscription_id`), key email. `subscription.active`, `subscription.updated`, `subscription.canceled`, `subscription.uncanceled`, `subscription.past_due`, `subscription.revoked` → subscription row, applied only if newer than `provider_updated_at`. `subscription.migrated` → link to the old subscription (section 5). `order.refunded` → refund of that payment.
* Checkout: Ownkey creates checkout sessions through the API with `metadata.ownkey_checkout_id` and `external_customer_id` = the Ownkey customer id. Locked prices go through `ensurePrice` (section 5); check in the sandbox whether an inline `prices` amount repeats on renewal.
* After a renewal payment, patch `current_billing_period_end` to the new `paid_until` (section 5).
* Polar products carry a Custom benefit with text and a link to the brand's account page. The License Key and File Downloads benefits are not used.
* Manage-subscription link: `POST /v1/customer-sessions/` → `customer_portal_url`.
* Lemon Squeezy subscriptions moved by Polar's migrator are matched as described in section 5.

### Paddle Classic (EDD subscriptions stay here)

Our EDD customers keep paying through Paddle Classic. EDD itself goes away: Ownkey imports EDD's licenses and activations and takes over Paddle Classic's subscription alerts.

* Signature: `p_signature`, RSA-SHA1 over the PHP-serialized, sorted alert fields, verified with the vendor public key.
* Alerts: `subscription_created`, `subscription_updated`, `subscription_cancelled`, `subscription_payment_succeeded` (new period), `subscription_payment_failed`, `subscription_payment_refunded`, `payment_refunded`, `payment_dispute_created`.
* `external_event_id` = `alert_id`. A payment is keyed by `subscription_payment_id` (renewals) or `order_id` (first payment). A `subscription_payment_succeeded` with `initial_payment = 1` that the import already holds adds nothing.
* Today the alerts go to EDD's gateway. Check in the Paddle Classic dashboard exactly which URL receives subscription alerts. On cutover day exactly one receiver is set: import, switch the URL to Ownkey, then run the EDD import again to catch alerts that arrived in between. Until then, Ownkey reads EDD as an import source.

### EDD import

* Source: the WordPress database of the EDD store (export script or a read-only REST endpoint on that site).
* Licenses with their keys, status, expiration, activation limit, the customer, and the Paddle Classic subscription id that EDD stores for each subscription.
* Activations (EDD Software Licensing sites) → `activations`. `plugins-api` returns no `instance_id` for EDD keys (`activateLicense.ts` sets it for Lemon Squeezy keys only), so Ownkey generates one per imported site and matches deactivation by key and URL when the request carries no `instance_id`.
* Locked price: the subscription's current recurring amount at Paddle Classic.

### Later

Paddle Billing, Stripe, Dodo, Creem, Gumroad. The adapter interface stays the same.

## 11. Releases and downloads

* Assets live in R2 at `{seller}/{product}/{version}/{filename}` and are never overwritten. The server computes sha256 on upload.
* The asset a license gets for a release: its plan's own build of the unrestricted file if there is one (an asset restricted to the plan that names the file it `replaces`; the importer marks a per-variant build this way), otherwise the unrestricted one. Any other asset restricted to the plan is an extra the plan can download, never its update.
* `releases latest` picks the highest semver in the `stable` channel without `yanked_at`.
* `download_link` = `https://api.ownkey.dev/download/{token}`, where the token is base64url(asset_id, license_id or null, exp) plus an HMAC. In M2, before keys are imported, `plugins-api` has already checked the key with the old provider and asks for a link with no `license_id`; from M3 on the link carries the license.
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
| inline | `<script src="https://api.ownkey.dev/embed.js" data-brand="lazy-blocks">` and `<ownkey-account></ownkey-account>` on a page of the brand's site, for example `lazyblocks.com/account` | built-in email sign-in link that returns to the same page with a single-use code in the URL fragment; the script hands it to the iframe, which exchanges it for a session token kept in memory |
| overlay | `Ownkey.open({ brand, token })` | embed token from the seller's server |
| hosted | `https://api.ownkey.dev/account/{brand}` | email sign-in link |
| headless | customer API with a token | embed token |

Inside: purchased products with plan and `paid_until`, the key with a copy button, sites with a Deactivate button, a download of the latest version, Renew for keys without an active subscription, Upgrade, and a link to manage the subscription at the provider. The iframe reports its height and close requests through `postMessage` (`ownkey:resize`, `ownkey:close`). The look comes from `brands`.

## 14. Seller dashboard

First version: search a customer or a key; the customer card (licenses with their period history across providers, sites, payments and refunds, emails); add a period; set limit; set locked price; deactivate sites; resend email; products and releases; provider connections and the brand's checkout connection; imports; provider events with replay; the match queue; API keys. Everything in the dashboard is also in the API.

## 15. Outgoing webhooks

Events: `license.created`, `license.renewed`, `license.disabled`, `license.expired`, `activation.created`, `activation.deleted`, `customer.updated`. Signed with Standard Webhooks, retried through a Queue with growing delays for up to 24 hours.

## 16. Usage and Ownkey's own billing (for other sellers)

* A daily Cron writes the count of valid licenses (`active`, with `paid_until` in the future or null) to `usage_daily`.
* Tiers: Start up to 500, Grow up to 2,500, Pro up to 10,000, Scale up to 40,000 valid keys. Prices are tracked in Linear GEN-41.
* The limit is soft: over it, the seller gets an email and 30 days, then moves to the next tier.
* Ownkey's own subscription is sold through Polar. The nK seller is internal and does not pay.

## 17. Operations

* Cron: re-enqueue `pending` provider events (every 10 minutes), Lemon Squeezy reconciliation (daily, until 2027-03-31), D1 export to R2 (daily), usage count (daily), renewal reminders (daily), deletion of event bodies older than 90 days.
* Logs: Workers invocation logs are turned off, because they record request URLs and a URL can carry a download token. The Worker writes its own structured logs with keys, tokens and secrets removed. Processing errors go to `provider_events.error`.
* Secrets: `wrangler secret`; the key that encrypts connection credentials lives apart from D1.
* Full export of a seller's data to JSON and CSV with a documented schema.

## 18. Milestones and checks

Dates follow the Lemon Squeezy shutdown on 2027-03-31 (Linear GEN-40).

| Milestone | Done when | Check |
|---|---|---|
| M0. Skeleton | monorepo, Worker on `staging` and `production`, D1, R2, Queues with a dead-letter queue, migrations, `GET /health`, invocation logs off | deploy passes, migrations apply to an empty database |
| M1. Catalog, releases, CLI, MCP | operation registry, API keys, brands, products, plans with grants and bundles, releases with product-level and plan-specific assets, `/download`, CLI, `/mcp`, Lemon Squeezy connection and `import lemonsqueezy --only files,catalog` | our 4 brands and products created through the CLI; every zip version from Lemon Squeezy in R2 with a matching sha256; download by token works |
| M2. Updates from Ownkey | contract fixtures recorded from the current `plugins-api`; `plugins-api` takes `download_link` from Ownkey (token without a license) for Lemon Squeezy and EDD keys; key checks unchanged | a built Pro plugin on staging updates from an R2 zip; no requests to Lemon Squeezy files |
| M3. Lemon Squeezy keys in Ownkey | full import with periods, payments and locked prices; Lemon Squeezy webhooks with the pending/queue flow; reconciliation; `/wp/v1/*` passing the fixtures; shadow mode in `plugins-api` | every Lemon Squeezy key and activation in D1; every imported `paid_until` equals the source's date; a week without differences; then `plugins-api` checks Lemon Squeezy keys through Ownkey |
| M4. Polar | Polar connections for 4 brands, `ensurePrice`, checkouts with metadata, license issue, key email, inline account on the brands' `/account` pages with Renew, minimal dashboard | in the Polar sandbox: purchase → email → activate → update → renewal of an imported key at its locked price, and the second charge repeats that price → next charge moved to `paid_until` → refund voids only its period |
| M5. Sales live, by 2027-01-15 | buy buttons go to Polar, Lemon Squeezy sales off | unchanged builds of the 3 Pro plugins, through their old API addresses, activate, deactivate and update with a Lemon Squeezy key, an EDD key and a new Ownkey key; the first live purchase passes the M4 chain |
| M6. Lemon Squeezy subscriptions, decision by 2027-02-01 | Lemon Squeezy connection `closes_at` = 2027-03-31; `subscription.migrated` handling and the match queue, or `renew_reminder` emails with Renew | every Lemon Squeezy subscription that would renew after 2027-03-31 (and every PayPal one) is linked to a Polar subscription, or is renewable with a reminder sent; one such renewal tested end to end in live mode; on 2027-03-31 no request goes to Lemon Squeezy |
| M7. EDD retired | EDD import, Paddle Classic adapter, Paddle Classic alerts point to Ownkey | every EDD license imported with its expiration date; a Paddle Classic renewal adds a period to the same key |
| M8. Embedding and API | overlay with embed tokens, outgoing webhooks, export | a test app opens the account overlay with a token |
| M9. Other sellers | sign-up, usage count, Ownkey subscription through Polar, open source (AGPL-3.0, CLA), docs, landing page | an outside seller connects through the CLI or MCP and imports a Lemon Squeezy store |

## 19. Roadmap beyond the migration

Milestones M0 to M9 cover what we need to leave Lemon Squeezy and to open Ownkey to other sellers. The rest of the market's features, grouped and ordered by value for small software sellers, are the backlog. Each item names who already has it (K Keygen, F Freemius, E EDD, P Polar, C Cryptlex, L LicenseSpring, M Moonbase). Market research of 2026-11-18.

### R1. WordPress sellers (right after M9)

| Feature | Who has it | Note |
|---|---|---|
| PHP updater library for plugins and themes (Composer), drop-in for the WordPress update UI | E, F | New sellers need it; our plugins keep their own updater |
| `readme.txt` parsing from the zip into the update dialog | E, F | Removes the wordpress.org lookup in `plugins-api` |
| Beta channel opt-in per site | E, F | `channel` already exists on releases |
| Staged rollouts by percentage or installed version | E, F | Limits damage from a bad release |
| GitHub Action and release ingest from GitHub Releases | E, K, M | Replaces manual uploads |
| Install analytics from update checks: active sites, plugin, WordPress and PHP versions | F, Appsero | We already receive this data on every check |
| Renewal reminders and expired-license win-back emails with the locked price | E, F | Main recurring revenue lever |
| Upgrade paths with proration between plans and products | E, F | Section 5 covers the basics |
| License transfer to another customer from the account page | F, P, K | Fewer support tickets |
| Deactivation reason survey (plugin side) | F, Appsero | Churn insight |

### R2. Desktop and native apps

| Feature | Who has it | Note |
|---|---|---|
| Machine activations with fingerprints (`activations.kind = machine`) | K, C, L | Same table as sites, a fingerprint instead of a URL |
| Signed license files and machine files (Ed25519), optional encryption, TTL | K, M, C, L | Offline validation; table stakes for desktop |
| Signed API responses with a request nonce | K | Stops spoofed "valid" replies, useful for WordPress too |
| Offline activation by request file or QR | K, L, M | Air-gapped customers |
| Trials (time-limited keys, with or without a card at the provider) | F, C, L | Growth |
| Feature entitlements (flags per plan or license) checked by the app | K, C, L, P | Tiers without separate builds |
| Floating seats with heartbeats and leases | K, C, L | Teams and labs |
| Update feeds: Tauri updater JSON, Sparkle appcast, electron-updater generic provider, raw download with platform and arch | K | Uses `release_assets.platform` and `arch` |
| Usage metering (credits, consumption) | K, P, L, C | AI and API features |
| Client SDKs: TypeScript, Swift, Go, Rust, C# | K, C, L, M | Start with TypeScript |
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
| More provider adapters: Paddle Billing, Stripe, Dodo, Creem, Gumroad | | Section 10 |
| Package registries (npm, PyPI, OCI) behind a license | K | Developer tools sellers |

Not planned: checkout, tax, invoicing, affiliates, cart abandonment, dunning. Those belong to the provider.

## Sources

* Lemon Squeezy: [webhook event types](https://docs.lemonsqueezy.com/help/webhooks/event-types), [signing requests](https://docs.lemonsqueezy.com/help/webhooks/signing-requests), [create checkout](https://docs.lemonsqueezy.com/api/checkouts/create-checkout)
* Polar: [webhook events](https://polar.sh/docs/integrate/webhooks/events), [create checkout session](https://polar.sh/docs/api-reference/checkouts/create-session), [update subscription](https://polar.sh/docs/api-reference/subscriptions/update), [customer sessions](https://polar.sh/docs/api-reference/customer-sessions/create-customer-session), [Custom benefit](https://polar.sh/docs/features/benefits/custom)
* Paddle Billing: [custom prices](https://developer.paddle.com/build/transactions/bill-create-custom-items-prices-products), [custom data](https://developer.paddle.com/build/transactions/custom-data), [change billing dates](https://developer.paddle.com/build/subscriptions/change-billing-dates)
* Paddle Classic: [subscription alerts](https://classic.paddle.com/webhooks/subscription-alerts/subscription-created/), [verifying webhooks](https://classic.paddle.com/webhooks/verifying-webhooks/)
* Stripe: [checkout sessions](https://docs.stripe.com/api/checkout/sessions/create)
* Dodo: [checkout sessions](https://docs.dodopayments.com/api-reference/checkout-sessions/create), [patch subscription](https://docs.dodopayments.com/api-reference/subscriptions/patch-subscriptions)
* Creem: [create checkout](https://docs.creem.io/api-reference/endpoint/create-checkout), [update subscription](https://docs.creem.io/api-reference/endpoint/update-subscription)
* Cloudflare: [Email Service Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/), [D1](https://developers.cloudflare.com/d1/), [R2](https://developers.cloudflare.com/r2/), [Queues](https://developers.cloudflare.com/queues/)
