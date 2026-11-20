# Export EDD data for Ownkey

Run the exporter with WP-CLI on a seller-controlled WordPress installation or on a private copy of
its database. Keep both the script and the export outside the document root. The JSON contains
license keys, customer information, activation URLs, payment references, and extension metadata.

```sh
umask 077
export_dir=$(mktemp -d) || exit
wp --path=/path/to/wordpress --skip-plugins --skip-themes \
  eval-file /private/path/to/export.php --use-include > "$export_dir/edd-export.json"
```

On multisite, pass `--url=https://store.example.test` to select the store before running the command.
Use the file only if WP-CLI exits with status 0. The exporter reads the selected site's prefixed
tables in a read-only transaction. The consistent snapshot requires InnoDB. On a site with
nontransactional tables, export from a quiescent copy. WP-CLI still loads must-use plugins with
`--skip-plugins`. Use a controlled copy if they have side effects. The script holds one snapshot
in memory and writes one UTF-8 JSON document. The file stays on the seller's machine until they
supply it to the Ownkey import. [WP-CLI eval-file](https://developer.wordpress.org/cli/commands/eval-file/),
[WordPress wpdb](https://developer.wordpress.org/reference/classes/wpdb/)

## Compatibility

- Version 1 targets the migrated tables from EDD 3.x and Software Licensing 3.6 onward. The
  projection was checked against EDD 3.7.1 and the author's Software Licensing 3.8.14 source mirrored
  at the commit linked below. A synthetic run used those table definitions with WordPress 6.8.3,
  WP-CLI 2.12 and MariaDB. Other version combinations and extension layouts need their own checks.
  [EDD schema](https://github.com/awesomemotive/easy-digital-downloads/tree/3.7.1/src/Database/Tables),
  [Software Licensing tables](https://github.com/pronamic/edd-software-licensing/tree/409dd3b9c76b784aff473c97a2433fb2e51c78e1/includes/classes),
  [Software Licensing 3.6 changelog](https://easydigitaldownloads.com/changelog/version-3-6-phased-roll-out/)
- Older versions stored licenses, payments, and active sites in WordPress posts and post metadata.
  When legacy posts remain, the exporter requires the corresponding order, license, and bundle
  migrations to be marked complete. Finish the vendor's upgrades on a backup copy and export from
  the resulting tables. Legacy data that the vendor migration could no longer recover stays
  unavailable. Version 1 accepts 32-hex license keys, including mixed case. A custom key outside
  that format stops the export.
  [Legacy Software Licensing source](https://github.com/osthafen/edd-software-licensing/blob/master/edd-software-licenses.php),
  [License migration](https://github.com/pronamic/edd-software-licensing/blob/409dd3b9c76b784aff473c97a2433fb2e51c78e1/includes/admin/classes/class-sl-license-migration.php),
  [EDD 3.x migration guide](https://easydigitaldownloads.com/docs/troubleshooting-30-migration/)
- The exporter calculates EDD's stored activation limit from the license override, bundle parent,
  and product or variable-price metadata. `"0"` is unlimited in EDD. `null` means the source
  lacks enough data to resolve a limit. Runtime filters can override those settings on the
  seller's site. The export preserves both active and deactivated site records and the source's
  local-site flag. The default activation table has no timestamps.
  [Software Licensing license model](https://github.com/pronamic/edd-software-licensing/blob/409dd3b9c76b784aff473c97a2433fb2e51c78e1/includes/classes/class-sl-license.php),
  [Activation table](https://github.com/pronamic/edd-software-licensing/blob/409dd3b9c76b784aff473c97a2433fb2e51c78e1/includes/classes/class-sl-activations-db.php)

## Source data in version 1

The envelope is `format: "ownkey.edd"` with `version: 1`. Fields use names from the source tables.
IDs and decimal amounts are strings to preserve their precision. The license expiry is the value
stored by Software Licensing. `"0"` is its lifetime sentinel and `null` means the value is absent.
License metadata keeps repeated keys, original values, and legacy IDs. Treat its raw values as
opaque. Old license expirations can use WordPress's offset timestamp convention. EDD 3.x
stores order dates in UTC. The export preserves the recorded dates and the WordPress timezone
for import-time interpretation. [WordPress current_time](https://developer.wordpress.org/reference/functions/current_time/),
[EDD order migration](https://github.com/awesomemotive/easy-digital-downloads/blob/3.7.1/src/Admin/Upgrades/v3/Data_Migrator.php)

The payment history includes recorded primary and renewal or upgrade payment links, direct child
orders, their items and transactions, and recorded licensing links in order metadata. It retains
order status, mode, transaction IDs, currency, amounts, and dates for the import's payment
classification. It includes customers referenced by the exported licenses, orders or
subscriptions. When a row was deleted in EDD, a surviving reference stays in the file.
The projection excludes billing addresses, payment keys, and unrelated orders.

The optional EDD Recurring Payments table contributes its local subscription ID, provider
profile ID, gateway, original payment ID, product and customer references, status, interval,
dates, and recorded amounts. Additional known columns are included if present. `subscriptions:
null` means the table is absent. An empty list means the table exists and has no matching rows.
A gateway-specific extension can leave its evidence in license metadata or use a separate table.
The export leaves separate, undocumented gateway tables out of scope.
[EDD_Subscription reference](https://easydigitaldownloads.com/docs/recurring-payments-developer-edd_subscription/)

For Paddle Classic, the EDD recurring amount is a local observation. Ownkey needs the verified
current recurring amount before tax and its currency from Paddle Classic to set a locked price.
If Paddle Classic details are unavailable, surface the missing evidence during planning. Leave the
locked price unresolved and keep checkout at that price blocked until the evidence is available.
An old payment, the current product price, the store currency, and any one-time balance do not
establish the recurring price. [Paddle Classic data mapping](https://developer.paddle.com/migrate/plan/data-mapping/),
[Paddle subscription migration](https://developer.paddle.com/migrate/start/port-data/)

## Planning the import

`planEddImportForSeller` takes a version 1 JSON snapshot, the ID of a pre-bound EDD connection,
and explicit customer and product/plan mappings. It checks the connection and target rows
against the authenticated seller in D1. A mapped plan must belong to the mapped product on
the connection's brand. Each product mapping names the source download and price option.
Option `"0"` is a real option. The planner makes no writes or provider requests.

The chosen connection ID defines the scope of source IDs. Version 1 has no intrinsic store ID.
The home URL is a display label, so an export from a moved installation can use the same
connection when the seller explicitly selects it. The seller must explicitly select the intended
connection for a clone as well. The planner does not infer a connection from the home URL,
file contents, or a digest. It cannot prove the provenance of two identical exports.

The seller's normalized key index spans connections. An existing normalized key is a collision
unless the selected connection's exact source license reference resolves to that same license.
The planner also reports a dangling binding or a binding to a key that differs from the source
key after normalization. The pure projection `planEddImport` groups unresolved mappings and
history in `issues` and recurring price and charging uncertainty in `billingIssues`. A plan
can describe a valid entitlement even when its renewal billing is unverified. The returned plan
contains private source data and is for internal use.

The plan retains original key casing, source IDs and status. It uses Ownkey's key and site
normalization, keeps inactive sites and gives each source activation a stable `edd-<site ID>`
instance ID within its license. Duplicate normalized active sites require reconciliation.
The source activation rows carry no observation times.

EDD 3.x stores order dates in UTC. The plan converts the recorded completion date of a live paid
sale. A missing or invalid completion date requires review. The EDD migration sometimes
backfills completion from creation, so this value is only as precise as the source record.
Software Licensing writes license creation in WordPress local time and uses WordPress offset
timestamps for its normal expiration comparisons. The migration copies the old local creation
date and stored expiration. Version 1 carries the current WordPress timezone, which might differ
from the timezone in effect for an old row. Supply `licenseDates` only when the historical
timezone and expiration convention are confirmed for the snapshot. The planner supports WordPress
named zones and fixed offsets, and reports DST gaps and repeated local times. A zero expiry
produces a lifetime period. An absent or unresolved expiry produces no period candidate.
[EDD order dates](https://easydigitaldownloads.com/development/2022/07/09/easy-digital-downloads-3-0-release-update/),
[EDD order migration](https://github.com/awesomemotive/easy-digital-downloads/blob/3.7.1/src/Admin/Upgrades/v3/Data_Migrator.php#L610-L660),
[Software Licensing dates](https://github.com/pronamic/edd-software-licensing/blob/409dd3b9c76b784aff473c97a2433fb2e51c78e1/includes/classes/class-sl-license.php#L303-L360),
[WordPress current_time](https://developer.wordpress.org/reference/functions/current_time/),
[WordPress wp_timezone_string](https://developer.wordpress.org/reference/functions/wp_timezone_string/)

History has one entry per source order ID. License payment references and item metadata attach
evidence to that entry. A parent or previous order can suggest candidate licenses. EDD's
`edd_subscription` status identifies a renewal. Refund, ambiguous and unsupported rows remain
in the history with their source state. Paid sale candidates use `total - tax` in the order's
currency. The plan converts that difference exactly to ISO 4217 minor units using the SIX list
published on 2026-09-17. EDD's decimal filter controls formatting and can vary with the site.
Historical or custom codes outside the list and values that require rounding stay unresolved.
Amounts are never split among the licenses of a shared order. The one period candidate per
license has a null payment reference.
[EDD completion statuses](https://easydigitaldownloads.com/docs/adding-custom-code-after-an-order-is-completed/),
[EDD order columns](https://github.com/awesomemotive/easy-digital-downloads/blob/3.7.1/src/Database/Tables/Orders.php#L82-L92),
[EDD decimal filter](https://github.com/awesomemotive/easy-digital-downloads/blob/3.7.1/includes/formatting.php#L189-L204),
[ISO 4217 minor units](https://www.six-group.com/en/products-services/financial-information/market-reference-data/data-standards.html)

## Draft for the writer stage

### Register and identify the source

The existing connection store index covers seller, provider, mode, and external store ID. A future
admin registration can create a seller-owned import-only EDD connection for a verified brand with
an Ownkey-issued, immutable external store ID. Reuse the same connection for a move and require a
separate explicit registration for a distinct store. An authenticated seller's selection is the
binding for v1. A snapshot digest can identify an uploaded file for retries within that binding.

`connections.create` currently accepts Lemon Squeezy and Polar and requires an API key.
`connections.test` dispatches non-Polar rows to the Lemon Squeezy client helper.
`connections.setCredentials` currently accepts any owned connection. The D1 tests can seed an
EDD row with an empty value in the required `credentials` column. Before registering real rows,
define credential absence for import-only connections and handle that kind explicitly in testing
and credential rotation. `brands.setCheckoutConnection` currently admits any active connection on
the brand, while billing later requires Polar. Register the source as legacy and prevent assignment
for the EDD kind even if its lifecycle otherwise allows state changes. EDD source rows carry no
provider secrets, webhook secret, provider price, checkout assignment or subscription.
Continue to scope provider payments and subscriptions to the separately verified billing
connection. The EDD connection is the source for imported history. Existing references already
prevent deleting an in-use connection through the current foreign keys.

### Write entitlements and history

Recheck the connection, targets, source references, and normalized keys when writing. Planning can
race with catalog changes and another import. Atomically claim the connection's source license
reference and write the license, its one detached period, and any required renewal hold. Treat a
retry for that exact reference and normalized key as a replay. Keep the original key and import
timestamp. Report mismatched customer/catalog bindings, conflicting normalized keys, or an
already-bound source ID for reconciliation. Scope customers, source orders and activation IDs to
the selected connection or its licenses. A historic order yields at most one payment with an
import marker and creates no period. Shared payments, refunds and ambiguous historical links need
an attribution rule before writing them. Before M7 alert ingestion, reconcile historical order
identities with verified Paddle Classic payment IDs to prevent duplicate credits.

### Hold Ownkey renewals until verified

Import valid entitlements even when recurring price or charging state is unknown. Existing
provider billing continues. Persist a hold per renewable license, tied to the EDD connection
and source license reference, in the same batch that makes the entitlement visible. Keep a
dedicated persisted state for held and verified licenses so replay can distinguish an earlier
release from missing state. Treat missing state as held for renewal-eligible EDD licenses.
Require authenticated evidence tied to that source connection, license, and verified billing
account before releasing the hold. Commit the verified charging state and, where applicable, the
locked recurring pre-tax amount and currency with the release. Plan prices, historic payments,
EDD status and recurring amount, and store closure dates cannot release a hold. Verified billing
that remains active or retrying continues to block renewal through the existing subscription rules.

- **Account.** `account.get` uses `renewability` for `renewable` and `renew_blocked_by`.
  Add a distinct billing verification reason for held renewable licenses when integrating the
  public account contract. Keep disabled and lifetime outcomes and existing access semantics.
  Today the lifetime check uses the plan interval. The writer must account for an EDD lifetime
  license explicitly mapped to a recurring plan so that the source lifetime sentinel cannot
  bypass the hold.
- **Checkout.** Both renewal entry points call `createRenewalCheckout`. Keep the hold check
  before reading a reusable checkout or creating a provider checkout. The current code falls back
  to the plan price when the locked price is null and can return an open checkout from the unique
  constraint retry path. Cover that path too. For any writer that can reinstate a hold on an
  existing license, coordinate it with in-flight checkout creation and invalidate earlier provider
  sessions through the checkout provider where supported. A local status cannot revoke a link the
  provider already issued.
- **Reminders.** The scheduled Worker and email service can enqueue and retry messages. When the
  renewal reminder job is implemented, use the same renewal eligibility at selection and again
  before delivery. Held licenses produce no renewal reminder. After release, the reminder follows
  the existing period window and uses the license and period for deduplication.
- **Portability.** Include the source connection identity, source-license binding, hold state and
  safe verification provenance in the seller's portable data. Exclude credentials and raw
  provider evidence. Restore the linkage and hold before enabling renewals. If the binding or
  evidence cannot be verified on restore, keep the license held.

Before public integration, bound upload and planning work and return a diagnostic summary that
omits private source rows. Exercise replay under concurrent writes, mid-batch rollback, and hold
enforcement on both account and seller checkout paths with an otherwise reusable checkout.
The draft leaves registration, persistence, billing verification, and the public import operations
for the next stage.
