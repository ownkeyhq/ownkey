# Licensing

The [license and activation operations](../packages/core/src/ops/public-licenses.ts) share the
same license and period data across providers. The [product rules](../SPEC.md#product-rules)
define the invariants and point to their tests.

For apps, see [account activation and signed licenses](desktop.md). [Buyer trials](desktop-plans.md)
expire at their fixed deadline even on a plan with lifetime downloads. Native updates require an
active license and device regardless of the plan's ordinary download policy.

## Keys and catalog

* A new Ownkey key is `{PREFIX}-{UUIDv4}` in uppercase. The product sets the prefix with `OK` as the
  default. Existing Crockford Base32 keys and imported provider keys keep their original values.
* Lookup normalizes the key: upper case, no spaces. Imported keys (Lemon Squeezy UUIDs, 32-hex EDD keys)
  are stored as they are and matched case-insensitively.
* The database row says which provider a key came from. The key's format never does.
* A key never changes. A new provider, a renewal or a plan change keeps the same key.
* An agency has one key with many site activations, not many keys.

### Products, plans, bundles, and files

* **Files belong to the product.** A release is one version of a product with one or more assets. An
  asset with `plan_ids` null goes to every plan that grants the product. Uploading a version once is
  enough.
* **Plan-specific files are optional.** An asset can be limited to some plans (for example an extra
  add-on zip only for Agency). A plan sees every unrestricted asset plus the assets restricted to it.
* **Plans grant products.** `plan_grants` lists the products a plan gives access to. A normal plan
  grants its own product. A bundle plan grants several, so one bundle key downloads, activates and
  updates every product in it, and a product added to the bundle later is granted at once.
* **A bundle opens its products, it is not an archive.** A bundle license downloads each granted
  product's own latest file. Ownkey never builds a combined archive of the included products. A file the
  seller uploads to a release of the bundle's own product is the bundle's own file and is listed apart
  from the included products. A file an import created there is never listed, because Lemon Squeezy held
  a combined archive on the bundle.
* **One key for a bundle.** The public endpoints accept a key for product P when the key's plan grants
  P. A bundle key with a limit of 1 has one counted slot for each granted product (rule 2).
* **Key delivery.** Each purchase keeps its key. A license delivers the key to a buyer if any product
  its plan grants, including the bundle itself, has key delivery enabled. Changing delivery affects
  existing purchases and does not change keys, grants or activations. Seller tools continue to show the
  key. Legacy seller REST responses keep their fields. The dashboard includes the effective setting, and
  REST clients can request `key_visible` on products and licenses with the `X-Ownkey-Key-Visibility: 1`
  header. Product mutations that set `key_visible` also return it.
* **Access and support are separate.** `downloads = while_paid`: downloads and updates stop when the license expires, after any applicable grace period. `downloads = lifetime`: downloads and updates never stop. `support_interval` sets `support_until` from the purchase date, shown in the account page and the dashboard.
* **Imports dedupe files.** The Lemon Squeezy importer groups the files of all variants of a product by
  version and sha256 into one release. A file that exists in only some variants with a different
  checksum becomes a plan-specific asset. The dry run and the run report name the versions some plans
  have no published file for. Files on a variant mapped to a bundle plan are skipped and
  counted on every run.
* An imported license gets the larger of its source limit and the plan's limit.

## Entitlement and grace

`licenses.paid_until` is the latest `ends_at` among periods that are not voided (null when a lifetime
period exists). It is written in the same D1 batch that adds or voids a period, with one SQL expression,
never computed in JavaScript from an earlier read.

A license is **valid** when `disabled_at` is null and `paid_until` is null, in the future, or within the plan’s grace period. Grace lasts until `paid_until` plus `grace_days` (14 days by default). It applies while a subscription is past due and eligible to retry, or is active and eligible to renew. A license without an eligible subscription expires at `paid_until`. A canceled or ended subscription, a pause in billing, and exhausted retries grant no grace. A refund-triggered cancellation blocks grace until a newer provider snapshot confirms that the subscription can renew or retry. Invoice events do not change the recorded grace eligibility of a subscription snapshot. Grace changes access only. The paid term, including the basis for computing the next paid period, follows the ledger.

## Activations

Machine activations use the same table with `kind = machine` and a SHA-256 hash scoped to the license and granted product. Site rows have a null `fingerprint_hash`. Machine rows have a blank `site_url` and a reserved value based on `instance_id` in `site_url_normalized` for the legacy unique index. The partial machine index enforces one active row per license, granted product and fingerprint hash.

### Site kinds

Every site activation is stored with `kind` = `local`, `staging` or `production` and shown in the customer's account. Of these site kinds, `production` counts toward the limit.

A site's `kind` is decided by the host only, recomputed from the stored host on every check, never from
the path (so `example.com/staging` is production):

1. Normalize: lower case, strip the port and a trailing dot, convert IDN to punycode.
2. **local:** a single-label host; `localhost`, `*.localhost`; IPv4 `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`; IPv6 `::1`, `fc00::/7`, `fe80::/10`; TLDs `.test`, `.local`, `.localhost`, `.example`, `.invalid`, `.loc`; `*.ddev.site`, `*.lndo.site`.
3. **staging by label:** any whole label left of the registrable domain (Public Suffix List) equal to `dev`, `local`, `test`, `testing`, `stage`, `staging`, `staging` followed by digits, `stg`, `sandbox`. Whole labels only: `shop.developer.com` is production.
4. **staging by host:** `*.wpengine.com`, `*.wpenginepowered.com`, `*.cloudwaysapps.com`, `*.flywheelstaging.com`, `*.flywheelsites.com`, `*.wpcomstaging.com`, `*.mystagingwebsite.com`, `*.myftpupload.com`, `*.tempurl.host`, `*.wpmudev.host`, `dev-*` and `test-*` on `pantheonsite.io`, `stg-*`, `staging-*` and `env-*` on `kinsta.cloud` and `kinsta.com`, `*.instawp.xyz`, `*.instawp.co`, `*.instawp.link`, `*.instawp.app`, `*.tastewp.com`, `playground.wordpress.net`, `*.ngrok.io`, `*.ngrok-free.app`.
5. The `.dev` TLD is a real public TLD and is **production**.
6. The environment a client reports (`wp_get_environment_type()`) is stored and shown, but never makes a
   site free on its own.
7. **Free-site cap:** a license may hold at most 10 `local` plus `staging` activations at once
   (`plans.free_sites`, default 10, with a per-license override). Past the cap, a new local or staging
   site is refused with the same error as a full limit. Unlimited licenses have no cap.
8. Support can turn the exemption off for one license, and add custom host patterns for one seller.
9. The pattern lists live in one file with a test per pattern, including the false positives above.

## Renewals

### A license outlives its subscriptions

A license can be paid by successive subscriptions on different providers. Recurring payments
extend it through the period ledger. A provider event updates its own payments and subscription
state. License access follows the ledger and the rules below.

### Renewal date rule (the same for every provider)

* A new live payment adds one plan interval (calendar months or years, not a day count) to the later of the payment's `paid_at` and the current `paid_until`. For Polar, Stripe and Paddle Billing it is the interval the payment was charged for, also when the license has moved to another plan since. The interval is copied onto the period, so a later plan change does not alter old periods.
* A live payment does not start after time bought through a sandbox connection. It keeps its full length and starts at the later of its `paid_at` and the end of the live, manual, or imported time. The next charge of a live subscription moves to the end of that time.
* In production, time added by hand opens release files from the day it starts. A month added to a license with test time left starts after that time; add it with dates to open files today.
* In production, a sandbox payment does not cancel a live subscription on the same license.
* Renewing early loses nothing: the customer pays earlier, the new period starts at the old `paid_until`.
* A lapsed license renews from the payment date. The customer does not pay for the time they had no
  updates.
* The payment is charged at checkout. Checkout never starts a trial or delays the first charge.
* After the payment, where the provider allows it, Ownkey moves the subscription's next charge to the new `paid_until` (Polar `current_billing_period_end`, Paddle Billing `next_billed_at`, or the Paddle Classic charge date). Where it does not (Lemon Squeezy), the provider charges again one interval after the payment, and that payment again extends from `paid_until`: the customer keeps paying a little early but never loses time.
* An upgrade payment does not add time ([Upgrades](#upgrades)).

### External orders

An external store can grant access through Zapier. The store remains responsible for charging,
refunding and renewing subscriptions. A grant writes the customer if needed, the key, the first
period, the order binding and any requested delivery email in one batch. It uses the selected
plan's activation limit, grants, term and locked price. It never creates a sale. A sales-only
product cannot issue a key. Ownkey offers no renewal checkout or renewal reminder for these keys.

Within one seller, the source, store, original order and line identify one grant. A subscription
can match several lines. In that case, supply enough of the original order to select one.
An invoice ID must be unique across the seller's stores and periods. A change reference must be
unique across suspensions, reinstatements, limit changes and site deactivations. Reuse the
original values and event time on retry. A replay returns the original response even if the
current state differs. A new reference cannot supersede a later decision with an older event.

Only a license issued for an external order can renew this way. The new period starts at the
later of the invoice time and the existing end date. A provider payment, subscription or open
checkout prevents an external renewal. An open connection for the brand blocks both issue and
renewal, even before its webhook arrives. A matching store or mapped plan also blocks both
after disconnection, since a seller can reopen the connection. A Zap can lift only its class
of suspension, never a manual block, refund or chargeback. Reinstatement adds no time.

### Locked renewal price

* Every license carries `locked_renewal_amount` and `locked_renewal_currency` for the recurring base
  price before provider-managed discounts and tax. For a new purchase it is the plan's `renewal_amount`
  at the time of purchase. For an import it is the Lemon Squeezy subscription's current item price or
  the verified Paddle Classic recurring base price when available. A Paddle Classic pay-link renewal
  locks the price its checkout charged.
* A price change on the plan applies to new customers only. Existing keys renew at their locked price
  for as long as the license exists.
* An upgrade sets the locked price to the new plan's current `renewal_amount`.
* The adapter quotes the locked amount and currency at checkout. It uses an inline price when
  the provider repeats it on renewal, as Polar does. A provider that needs a catalog price
  creates it once and caches it in `provider_prices` (kind `locked`).
* When an active Polar connection has a recorded inclusive account default, the seller dashboard and
  price preparation warn that tax may reduce what the seller receives if inclusive tax applies. The
  recorded default is an account observation. A checkout may use different tax treatment. A null or
  location-based observation leaves the checkout's tax treatment unknown. The warning preserves the
  locked amount and currency and sends the existing provider price unchanged.
* Only new-purchase Polar checkouts accept discount codes configured in Polar. Polar applies a coupon to
  invoices according to its configured duration.
* A new-purchase checkout for a plan accepts up to 5 attribution values, such as an analytics visitor
  id, and copies them to the provider checkout metadata unchanged. Keys starting with `ownkey_` are
  reserved, so a storefront cannot replace the values Ownkey matches payments by.
* A migrated subscription whose amount differs from the locked price is listed in the dashboard before
  its next charge, with three actions: keep it, change it through the provider where the provider allows
  it, or cancel it at period end and send Renew at the locked price.

### When a license can be renewed

The account page shows Renew, and the API accepts a renewal checkout, only when the license has no
subscription that will charge again:

* no subscription at all, or
* its subscription is `canceled`, `ended`, or set to cancel at period end, or
* its subscription's connection has a `closes_at` before the subscription's `current_period_end`.

A `past_due` subscription is not renewable while the provider may still retry the payment. The account
page shows the provider's "update payment method" link when available. After the Lemon Squeezy cutoff
has passed and the seller has closed the connection, a last `past_due` snapshot no longer blocks a
subscription that otherwise qualifies under the cutoff rule. For an imported license with a subscription
Ownkey does not track, confirm the external subscription will not charge again before offering renewal.
An import on its own does not confirm this.

A `paused` Paddle Classic subscription has no scheduled next charge and blocks a new renewal checkout
while the provider can resume it. The account shows the subscription as paused and continues to show the
license's own status and paid-through date. Updating the card on it makes Paddle charge at once and
resume it, so the account's Renew opens that subscription's update-payment page and says the card is
charged at once (`subscription.renew_page`). Its signed payment alert extends the same key like any
renewal.

A disabled license, a lifetime license, and the subscription rules in this section, including the [Lemon Squeezy cancellation hold](provider-reference.md#lemon-squeezy-to-polar), are checked first, in that order, and their reason is the one reported. An EDD-bound license that would otherwise be renewable renews only through its renewal route below, and without one it is held with `edd_billing_unverified`. So an EDD license whose Paddle Classic subscription is active shows "Renews on" like any other subscription, and a paused or past-due one shows that state.

An EDD-bound license's renewal route:

* Connection: the one that took the license's last payment. An imported EDD payment counts as the Paddle Classic connection when a Classic reference names that payment or a Classic subscription is bound to the license. A license whose payments are all imported EDD payments and that has no subscription row counts as billed by the seller's live Paddle Classic connection that serves its brand; with two or more such connections the license stays on hold. This route relies on verified Classic billing for the imported EDD catalog. Other cases without Classic evidence stay on hold. When the connection is not `active`, is past its `closes_at`, or takes no renewal checkout, the brand's checkout connection takes the renewal. A plan with no provider price on the chosen connection holds the license; it does not fall back.
* Price, before tax in its currency: the license's locked price when set, else the amount of its latest
  subscription with a known amount, else its last renewal payment, else its purchase payment. Upgrade
  payments do not count.
* With no payment, no mapped plan, no usable connection, or no `paid_until` (an imported lifetime
  entitlement), the hold stays.

### Upgrades

An upgrade (for example Personal to Agency) changes the plan on the same key. The provider's subscription changes product with proration where the provider supports it, otherwise the customer pays the prorated difference as a one-time `upgrade` checkout. An upgrade payment adds no time: `paid_until` stays, the new activation limit applies at once, and the locked price becomes the new plan's `renewal_amount`.

In production, a plan change on a sandbox subscription does not move a license that also has live,
manual, or imported time.

A Polar product switch that resolves to the license's current plan keeps the license's terms. For a
Polar subscription linked to its Lemon Squeezy predecessor, an equivalent plan also keeps the existing
plan, activation limit and locked renewal amount and currency. Plans are equivalent here when they
belong to the same Ownkey product and have the same plan name (ignoring ASCII letter case and
surrounding spaces), kind and billing interval including its count. A Polar renewal checkout using an
equivalent saves its offered product with the original plan. Payments and subscription snapshots for
that product keep the original plan and license terms. A subsequent switch to a different Polar product
follows the usual plan-change rules.

### Refunds and chargebacks

| Reversal | License key | Paid period | Provider subscription |
|---|---|---|---|
| Full refund of the first payment | Disabled with reason `refund` | Void the period paid by that payment | Cancel immediately |
| Chargeback | Disabled with reason `chargeback` | Void the period paid by that payment | Cancel immediately |
| Full refund of a renewal | Unchanged | Void the period paid by that payment | Cancel immediately |
| Partial refund | Unchanged | Unchanged | Unchanged |

A refund or chargeback of a sandbox payment voids its period and disables the license only when it has no live, manual, or imported period that was not taken back. A license whose live time has ended stays expired and can be renewed.

Each reversal is recorded in `refunds`. Voiding a period recomputes `paid_until` from the remaining periods. For Polar, Paddle Billing and Lemon Squeezy, the provider cancellation is queued after the refund is recorded. Polar and Paddle Billing end the subscription. Lemon Squeezy cancels future charges immediately and retains the subscription through `ends_at`. A seller can see a failed cancellation and replay it in the provider event list.

A new purchase by the same customer creates a new valid key. A seller can re-enable a disabled license
from the dashboard.

Enabling a license clears `disabled_at`, and activating a site again clears `deactivated_at`. The time it
was off stays in `disabled_spans` or `inactive_spans` as `[[from, to], ...]`, oldest first, so the daily
counts of licenses and sites keep past days as they were. For a license imported as disabled, that time
starts at its latest refund, else at the end of its last period, else at its creation. A time off within
one UTC day is not recorded, because it changes no daily count. Machine activations record none, because
the daily counts cover sites.
