# Ownkey product contract

Ownkey manages license keys, activations, customers, orders, releases and updates for software
sellers. Payment providers handle checkout, tax, invoicing and recurring charges. A provider
change preserves the license key, its activations, its paid time and its release access.

This contract and the linked domain guides define Ownkey's behavior. Use the
[Help Center](https://ownkey.dev/docs) for seller and buyer guides and the [README](README.md)
to run Ownkey.

## Terms

| Term | Meaning |
|---|---|
| seller | an Ownkey account that owns its catalog and buyer data |
| user | a person who signs in to the seller dashboard |
| brand | a seller's brand: its own domain, account page, email sender, look, and its own provider connections |
| product | a plugin, theme or app of a brand. A sales-only product records its Polar sales and issues no licenses |
| plan | a variant of a product: activation limit, billing interval, prices, mapping to provider prices |
| customer | a buyer of the seller: name, email, country |
| license | a key: product, plan, customer, paid-until date, locked renewal price, disabled flag |
| period | one paid stretch of a license: start, end, the payment that paid for it |
| activation | a site or machine where the key is active |
| subscription | a subscription at a provider that pays for a license or a sales-only product |
| payment | a ledger entry for money received: new purchase, renewal, upgrade. Refunds and chargebacks are separate entries that point at a payment |
| checkout | an Ownkey-side request to pay for something (new purchase, renewal, upgrade) at a provider |
| release | a version of a product: zip in R2, sha256, channel |
| connection | a brand's link to one provider account |

## Domain contracts

| Area | Details |
|---|---|
| Data, authentication, and API | [Architecture](docs/architecture.md) |
| Keys, activations, entitlements, and renewals | [Licensing](docs/licensing.md) |
| Desktop apps | [Sign-in and SDKs](docs/desktop.md), [plan features and trials](docs/desktop-plans.md), [native updates](docs/native-updates.md) |
| Checkout, incoming webhooks, and imports | [Payment integrations](docs/provider-reference.md) and [adapter guide](docs/providers.md) |
| Zapier | [External orders](docs/licensing.md#external-orders), [event delivery](docs/architecture.md#outgoing-webhooks) and [app checks](apps/zapier/README.md) |
| Buyer payments, usage, and hosted plans | [Billing](docs/billing.md) |
| Buyer sign-in, purchase delivery, and embedding | [Customer account](docs/customer-account.md) |
| Scheduled notices and notifications | [Email](docs/email.md) |
| Publishing, updates, and download links | [Releases](docs/releases.md) |
| Portable data | [Seller export](docs/data-export.md) |

## Product rules

Keep the rule ID stable and name its tests with the same `rule-NN` prefix. The test links point
to representative checks. Worker tests live in [apps/worker/test](apps/worker/test) and pure tests
in the package that owns the rule.

### rule-01

Activating the same site or machine again returns the same `instance_id` and takes no extra slot. A deactivated site or machine
that comes back gets its old row reactivated. When an imported site's original Lemon Squeezy ID has been released, activation
returns a remaining active Lemon Squeezy ID or assigns an Ownkey ID when reactivating the old row.
[rule-01 test](apps/worker/test/activations.test.ts#L178)

### rule-02

Two concurrent requests for the last slot: exactly one succeeds. The count per granted product covers active `production` sites
and active `machine` rows. A license with `activation_limit` null skips the count. The check and the insert are one statement,
backed by the unique index. [rule-02 test](apps/worker/test/machine-activations.test.ts#L114)

### rule-03

Local and staging sites take no slot, by the [site classification rules](docs/licensing.md#site-kinds), up to the license's free-site cap. [rule-03 test](packages/core/test/sites.test.ts#L102)

### rule-04

Site URL normalization: drop the scheme and `www.`, lower-case the host, keep the path (multisite subdirectories), drop a trailing `/`. [rule-04 test](packages/core/test/sites.test.ts#L13)

### rule-05

Refunds and chargebacks follow the [reversal rules](docs/licensing.md#refunds-and-chargebacks). A voided period belongs to the reversed payment. Replaying a refund adds no second reversal or cancellation. Cancelling a subscription on its own keeps the license valid until `paid_until`. [rule-05 test](apps/worker/test/webhooks.test.ts#L649)

### rule-06

A replayed or out-of-order event never lowers `paid_until`, never revives a disabled license, and never applies a subscription snapshot older than the stored `provider_updated_at`. A terminal status (`ended`) is not overwritten by an older update. [rule-06 test](apps/worker/test/webhooks.test.ts#L797)

### rule-07

A new live payment adds one plan interval to the later of its `paid_at` and `paid_until`. Time bought through a sandbox connection does not count as `paid_until` for a payment through a live one. A payment already recorded under `(connection_id, external_payment_id)` adds nothing. Lemon Squeezy's `subscription_payment_success` and `subscription_payment_recovered` for the same invoice are one payment. [rule-07 test](apps/worker/test/webhooks.test.ts#L607)

### rule-08

A license renews from its locked base price, whatever the plan's current price.
[rule-08 test](apps/worker/test/webhooks.test.ts#L957)

### rule-09

A provider change never changes a key, its activations or its `paid_until`. [rule-09 test](apps/worker/test/webhooks.test.ts#L930)

### rule-10

A license never has two subscriptions that will both charge for the same period.
[rule-10 test](apps/worker/test/polar-webhooks.test.ts#L2886)

### rule-11

Update checks and license checks do not write to the database on every request. `last_seen_at` is updated at most once a day.
[rule-11 test](apps/worker/test/activations.test.ts#L325)

### rule-12

The public update operation returns `download_link` only for a release that is not yanked and a license that grants the product, is not disabled, and either is valid under the [entitlement and grace rules](docs/licensing.md#entitlement-and-grace), or has a plan with `downloads = lifetime`. `/download` checks the same conditions again for a license-bound link before it streams. A regular download link lives 1 hour. A legacy EDD package URL is a sealed grant for one asset, one license, and one site activation. It can be reused while that site is active and the license grants access to the asset. Ownkey checks both conditions before serving the file. In production, time bought through a sandbox connection keeps the key valid but opens no release files. Downloads are refused with `test_purchase`, the public update operation answers `download_denied: "test_purchase"`, and the account shows a test purchase. Time paid through a live connection, added by hand, or imported keeps its files. Other environments serve files for sandbox purchases. [rule-12 test](apps/worker/test/rule-12.test.ts#L91)

### rule-13

The WordPress compatibility layer preserves the requests, responses and error text of existing clients. Keep the synthetic
contract fixtures with the compatibility implementation. [rule-13 test](apps/worker/test/proxy.test.ts#L360)

### rule-14

Keys, tokens, secrets, machine fingerprints and their hashes never reach logs, including request URLs.
[rule-14 test](apps/worker/test/rule-14.test.ts#L49)

### rule-15

A seller's secret key never reaches the customer browser or the embedded account. The seller dashboard shows it once, in the creation response with `Cache-Control: no-store`. Dashboard creation requires an owner or admin session less than 15 minutes old. Lists contain only key metadata, and logs never contain the full key. An embed token lives 1 hour, is issued for one customer, and is held in memory by the iframe, not in a cookie. The account iframe loads only on the brand's `embed_origins` (`Content-Security-Policy: frame-ancestors`), and `postMessage` is accepted only from those origins. [rule-15 test](apps/worker/test/rule-15.test.ts#L43)

### rule-17

A sign-in link is single-use, lives one hour, carries its code in the URL fragment, and the response is the same whether the
email exists or not. A dashboard link opened in a browser that did not ask for it names the account and signs in after a confirmation. [rule-17 test](apps/worker/test/account.test.ts#L160)

### rule-18

Imports and webhooks are idempotent: running one again reaches the same state.
[rule-18 test](apps/worker/test/import-lemonsqueezy.test.ts#L453)

### rule-19

A payment, an imported period and its `paid_until` are written in one D1 batch.
[rule-19 test](apps/worker/test/import-licenses.test.ts#L676)

### rule-20

A sale of a [sales-only product](docs/provider-reference.md#sales-only-products) records the customer and the payment, and
never issues a license, sends the buyer an email or cancels the subscription at the provider. A product with licenses cannot
become sales-only. [rule-20 test](apps/worker/test/sales-only.test.ts#L134)

### rule-21

Only the signed-in buyer can approve a code in the hosted brand account for an eligible license they own.
Claiming it occupies one machine slot. Releasing the machine invalidates its token, even if a later
activation reuses its instance ID. [rule-21 test](apps/worker/test/devices.test.ts)

### rule-22

Offline access requires a signed license for the product and installation. It lasts at most 30 days
and never beyond the paid or trial term. A server denial takes precedence over cached rights.
[rule-22 test](apps/worker/test/devices.test.ts)

### rule-23

Native feeds and their downloads require a current device session and a valid license. The stable,
non-yanked build must match the plan, platform, architecture and registered file digest. A download
URL alone grants no access. [rule-23 test](apps/worker/test/native-updates.test.ts)

### rule-24

A seller admin can issue one fixed trial per buyer and product, without a charge or subscription.
The trial grants the plan's features and ends without grace or lifetime downloads, including under
rule-12. A retry never extends it. [rule-24 test](apps/worker/test/desktop-plans.test.ts)

### rule-25

An external order line grants one license. A renewal invoice adds one period to that license.
Neither operation records a payment or opens a checkout. Replaying the same command returns its
original result without repeating its effects. A conflicting reference or an ambiguous billing
source stops the change. [rule-25 test](apps/worker/test/automation-actions.test.ts)

### rule-26

A Zapier event and its matching deliveries commit with the change. A retry keeps the event ID.
Only the active subscription and credential can resolve a notification. Revoking a key stops its
subscriptions. No callback carries a license key, customer address or device fingerprint.
[rule-26 tests](apps/worker/test/automation-events.test.js) · [Delivery tests](apps/worker/test/automation-hooks.test.ts)
