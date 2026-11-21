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

Each exported customer has `created_on`, the calendar part of `edd_customers.date_created`,
copied as `YYYY-MM-DD`. A missing or zero source date exports as `null`. Older version 1
exports may omit the field. Verify the recorded date against the selected EDD store. Use only
the EDD customer row as evidence for this field.

The optional EDD Recurring Payments table contributes its local subscription ID, provider
profile ID, gateway, original payment ID, product and customer references, status, interval,
dates, and recorded amounts. Additional known columns are included if present. `subscriptions:
null` means the table is absent. An empty list means the table exists and has no matching rows.
A gateway-specific extension can leave its evidence in license metadata or use a separate table.
The export leaves separate, undocumented gateway tables out of scope.
[EDD_Subscription reference](https://easydigitaldownloads.com/docs/recurring-payments-developer-edd_subscription/)

For Paddle Classic, the EDD recurring amount is a local observation. Ownkey needs the verified
current recurring amount before tax and its currency from Paddle Classic to set a locked price.
Record missing price evidence during planning. A next-payment gross amount from Classic List
Users, an old payment, the current product price, the store currency, and any one-time balance
are insufficient evidence of the current pre-tax recurring price.
[Paddle Classic data mapping](https://developer.paddle.com/migrate/plan/data-mapping/),
[Paddle subscription migration](https://developer.paddle.com/migrate/start/port-data/)

## Run an import

Use an admin key with the normal Ownkey CLI configuration on the intended API. Keep the export,
mappings and envelope in a private directory. The envelope's `snapshot` field is the UTF-8
text of the version 1 export. The other fields come from `mappings.json`.

```json
{
  "customers": [{"sourceCustomerId": "9", "customerId": "cus_example"}],
  "provisionCustomers": ["10"],
  "products": [{"downloadId": "41", "priceId": "0", "productId": "prd_example", "planId": "pln_example"}],
  "licenseDates": {"timeZone": "Europe/Berlin", "expiration": "unix"}
}
```

`provisionCustomers` is an optional list of source customer IDs. Omit it to use only explicit
customer mappings. Each selected ID must be present exactly once in the list and refer to a buyer
with a valid email after trimming and lowercasing. The email must occur only once across all
source customers, including those outside the selection. A selected source ID or normalized email
cannot overlap an explicit mapping's source ID or target email. Plan and run reject the job on
an invalid selection and return a diagnostic code.

Reserve a job after preparing the envelope. Use the source ID returned by registration and the
job ID returned by reservation.

```sh
umask 077
node -e 'const fs = require("node:fs"); const mappings = JSON.parse(fs.readFileSync("mappings.json", "utf8")); process.stdout.write(JSON.stringify({...mappings, snapshot: fs.readFileSync("edd-export.json", "utf8")}));' > envelope.json
ownkey imports edd register-source --brand "$BRAND" --slug "$STORE_SLUG" --json
ownkey imports edd reserve --source "$SOURCE_ID" --json
ownkey imports edd upload "$JOB_ID" envelope.json --json
ownkey imports edd plan "$JOB_ID" --json
ownkey imports edd status "$JOB_ID" --json
ownkey imports edd run "$JOB_ID" --json
```

REST uploads the same bytes with `PUT /v1/imports/edd/jobs/{job}/snapshot` as
`application/octet-stream` with `Content-Length`. The server accepts up to 10 MiB and expects
uncompressed UTF-8. A repeat upload with identical bytes is safe while the job remains open.
Reserve a new job to correct the envelope after upload. MCP accepts job IDs for preflight,
status and run. Keep the envelope outside the MCP request.

Read the preflight issue and billing codes before writing entitlements. Preflight counts
candidate rows and historical sales with matching export evidence. It reports issues and skipped
orders separately. If the envelope is invalid, correct the file and reserve another job.

The run receipt reports committed progress. A run advances one slice and can change the phase
from `entitlements` to `history`. When opted in, the first slices resolve buyers within the
seller and report progress in `counts.buyers`. A newly created customer starts with its email.
Ownkey saves the trimmed EDD `customers.name` when it contains a non-whitespace character.
For a selected buyer with the same normalized email on that seller, Ownkey fills a missing or
whitespace-only name. The fill uses the job's reservation time for `updated_at`. Ownkey preserves
existing nonblank names, emails, countries, creation times, and explicitly mapped profiles.
Repeat run until `status` is `done`.

After deploying buyer name support, reuse the private envelope from the verified import to
restore missing names. Keep its snapshot and mappings, including the intended
`provisionCustomers` selection. For the same registered source, reserve a new job, upload the
envelope to that job, and check the preflight diagnostics before you run it. Repeat run until
`status` is `done`, then check the affected customer profiles in Ownkey. A completed job returns
its saved receipt, so use the new job ID for each command.
After a lost response, read status and continue with the same job ID. A `503` can be retried
within the 24-hour window.
After expiration, use the saved receipt to check progress. Start a new job for the same source
to import any remaining rows. Rows committed by the expired job stay in place and are matched
on replay.

The staging target is a representative synthetic 6,000-license envelope of about 10 MB.
Hosted capacity depends on completing the import and measuring Worker CPU, peak memory,
and D1 calls on staging. Billing verification, refund attribution and provider cutover are
separate steps.

### Backfill original EDD registration dates

After release, run the updated exporter for the same verified store. Compare its stable customer
IDs, normalized emails and `created_on` values with the source and the previously approved buyer
selection. Keep only buyers whose identity you can verify. For a date backfill, use those IDs in
`provisionCustomers` and leave `customers` and `products` empty. Explicitly mapped buyers need
separate verification before they can be selected for provisioning by email.

Build the private envelope as above and reuse the original `SOURCE_ID`. Run `reserve`, `upload`,
and `plan` with the new job ID. Expect `missing_product_mapping` for licenses and
`missing_customer_mapping` for buyers outside the selection. Resolve unexpected
diagnostics before running. Repeat `run` until `status` is `done`, then check
`ownkey customers get "$CUSTOMER_ID" --json` for `edd_created_on` or open the customer card.

An invalid calendar date makes the snapshot fail preflight. A date after the job's UTC reservation
day is held as `buyers:skipped:future_edd_customer_date`. A source customer ID already associated
with a different target or date is held as `buyers:skipped:edd_customer_date_conflict`. The existing
reference stays intact. When dates from different references for one customer disagree, the card
omits the date. Investigate these cases against the original EDD customer rows and approved
mappings before another run. If the evidence is ambiguous, leave the date unresolved.

## Catch up a verified cutover snapshot

1. Complete the initial import. Stop EDD renewal writes and drain accepted work before taking the
   final consistent export. Keep Classic deliveries available for replay. Hold Ownkey's Classic
   webhook ingestion and queue processing, including any in-flight work, until reconciliation is
   complete. Keep EDD site and license changes quiet while taking the final observation.
2. Run a regular import of the final export for new entitlements and historical payments. Regular
   import replays existing entitlement and site rows without updating them. Compare the final
   export and its verified mappings to the initial evidence and current Ownkey records. Keep the
   export, mappings and reconciliation files private.
3. For each previously imported license that needs expiry or payment coverage catch-up, verify
   the exact store, EDD license ID and key casing, customer, product, plan, site records and
   activation limit. Check that the license was eligible for the operation throughout the cutover.
   Record `observed.at` as the UTC observation time of the consistent source snapshot. It must be
   newer than the initial imported period's `created_at` and any prior catch-up observation. For
   an entitlement first created by the final import, verify a fresh observation if it also needs
   an explicit cutoff.
4. Set `observed.payment_covered_through` to the inclusive Classic payment timestamp through
   which every relevant successful payment is proven to be reflected in the snapshot's expiry.
   Reconcile payment identities and dates against EDD and Classic evidence. Check that every
   later successful payment is still due to be applied. Hold the license if a gap, tied timestamp,
   or out-of-order payment prevents one cutoff from separating the two sets. Use the Classic
   event timestamp and the imported payment's recorded payment time consistently. The job
   reservation, upload and observation times do not establish payment coverage. The cutoff can
   precede the observation and can replace the initial fallback with an earlier proven boundary.
   Once explicitly set, coverage can only advance.
5. POST one private JSON file per eligible license. Use the exact prior `paid_until`, activation
   limit and timestamps from the Ownkey license and its imported period. Use null for both
   prior cutover timestamps on the first request. For later observations, use the committed values
   from the previous request and refresh the license and period timestamps. The API returns
   `applied` for a committed write and `replayed` for the same result on an unchanged entitlement.
   Retry the same request after a lost response. For `409`, re-read and reconcile the evidence
   before submitting an updated request.

Example body with synthetic values for `POST /v1/imports/edd/licenses/lic_example/catch-up`:

```json
{
  "source": "con_example",
  "brand": "brd_example",
  "store_slug": "example-store",
  "source_license": "10",
  "key": "abcdabcd012345678901234567890123",
  "customer": "cus_example",
  "product": "prd_example",
  "plan": "pln_example",
  "expected": {
    "paid_until": "2027-04-01T00:00:00.000Z",
    "activation_limit": 3,
    "license_updated_at": "2026-04-01T00:00:00.000Z",
    "period_created_at": "2026-04-01T00:00:00.000Z",
    "period_updated_at": "2026-04-01T00:00:00.000Z",
    "observed_at": null,
    "payment_covered_through": null
  },
  "observed": {
    "paid_until": "2028-04-01T00:00:00.000Z",
    "status": "active",
    "at": "2026-05-17T00:00:00.000Z",
    "payment_covered_through": "2026-05-15T00:00:00.000Z"
  }
}
```

The operation writes only the finite expiry and coverage of the original imported period and the
matching license expiry. Changed limits, lifetime or shortened expiry, disable or re-enable
evidence, a mismatched mapping, an open checkout, another period, an adjustment, or a payment
already applied by Ownkey require separate reconciliation.

### Reconcile exact EDD site rows

After stopping EDD activation writes and draining accepted requests, take a verified read-only
snapshot. Compare its site IDs, parent license IDs, URLs and activation flags with the Ownkey
rows for the registered source and mapped product. Keep the evidence private. Submit only IDs
for absent rows or state changes on the same normalized site. Hold removed, moved, ambiguous or
conflicting IDs for manual reconciliation. A missing source row gives no deactivation evidence.

Use `POST /v1/imports/edd/licenses/{license}/activations/{source_site}/reconcile` with an admin
key. Here is a synthetic request body for a new row:

```json
{
  "source": "con_example",
  "brand": "brd_example",
  "store_slug": "example-store",
  "source_license": "10",
  "product": "prd_example",
  "expected": null,
  "observed": {
    "site_url": "https://example.test/subsite/",
    "active": true,
    "at": "2026-05-17T00:00:00.000Z"
  }
}
```

For an existing row, supply its Ownkey `id`, `updated_at` and `deactivated_at` in `expected`.
An active row has `deactivated_at: null`. Use the verified UTC snapshot observation time with
millisecond precision. It must be newer than the original import and the prior row timestamps
and must be at or before the Worker clock. EDD supplies no event time for activation rows.
`last_seen_at` and `updated_at` record this operational observation. On insert, `created_at`
and `first_seen_at` record it too. An inactive row's `deactivated_at` records when the operator
observed it inactive. Reactivation clears `deactivated_at` and preserves `first_seen_at`.

`applied` confirms the activation change. Retry the exact request after a lost response.
`replayed` confirms the latest committed request for the source site, including its expected
row and observed URL. A `409` means to re-read both sides and verify the evidence before
submitting a new request. Inactive history can share a normalized URL. Another active row for
that license, product and normalized URL blocks the request. Verify the final activation state
before redirecting activation traffic to Ownkey.

### Bind verified Classic history

Before resuming Classic alert processing, verify the subscription and historical payment bindings
for the affected licenses. Use `connections.bindPaddleClassicSubscription` with the exact
Classic subscription, initial paid order, imported EDD payment and imported EDD license. Reconcile
the verified provider inventory by Ownkey license before sending any bindings. Hold every profile
in a group with multiple active Classic profiles, as well as profiles with a missing initial
payment or an ambiguous match. Shared EDD payments without one license owner require reconciliation.

- For a verified first purchase, omit `anchor_mode` or send `initial_purchase`. The exact imported
  EDD payment has `kind: new`.
- For a verified first charge on a replacement profile, send `anchor_mode: replacement_renewal`
  for an imported EDD payment with `kind: renewal`, or `anchor_mode: replacement_upgrade` for
  `kind: upgrade` on the existing license. Verify the provider subscription and first paid order
  against the exact EDD sale. Check the payment's seller, customer, license and live EDD source for
  the product's brand. The same EDD source must hold the license reference and a single immutable
  `edd-order-license` reference for that order and license. Hold any competing Classic profiles,
  payments or references for reconciliation. Keep the source evidence in the private migration
  record.

In all modes, send `recurring_amount` in minor units and `currency` only with verified evidence
of the current recurring price before tax. Omit both fields when the price is unknown, including
when Paddle Classic supplies only the next-payment gross amount. Record the missing price evidence.
The verified identity can still bind. The subscription has a null amount and currency and the
license keeps its current price lock.

Bind a verified paused profile with `status: paused` and `current_period_end: null`. Keep
checkout and reminders held. Paddle Classic can resume the profile and collect a payment
without a next charge date on the paused snapshot. A later signed status update can restore
the active status. A paid renewal follows the same coverage and payment identity checks as an
uninterrupted renewal.

A repeat with the same mode and identities resolves to the original binding. Submit verified
bindings independently for distinct licenses. Binding and processing the initial paid alert for
that subscription and order preserve the imported payment, paid period, customer, plan, key and
activations. Checkout and reminders remain held pending a separate verified billing release.
Provider routing is handled separately.

Use `connections.bindPaddleClassicPayment` with the exact Classic order and subscription payment
IDs for each covered EDD renewal. A covered renewal waits for its historical payment binding and
retains the EDD payment without adding a period once matched. Replay held deliveries after the
checks. Verify that later signed paid renewals advance the original license once and record the
amount and tax from the alert. Apply the legacy updater fence and routing separately when all
affected site state is ready.

Before any paused snapshots are written, this change requires no database migration or data
cleanup to roll back. Once a binding or signed alert stores `paused`, keep a build that can read
that status, clear its scheduled date and block checkout while it can resume. Older builds can
fail account and license responses when validating a paused row, and can misclassify later
pause alerts. Use a forward fix that preserves the paused rows, payment coverage and renewal
holds.

### Standalone Classic orders

Reconcile standalone purchases before switching the shared Classic alert destination. Verify
each positive decimal Classic order ID against the exact EDD transaction, imported payment,
and license. Keep the provider evidence in the private migration record. The import stores the
EDD order and license identities. The operator verifies the Classic transaction identity.

Use `connections.bindPaddleClassicOneOffOrder` with the live Classic connection, verified
`order_id`, `imported_payment`, and `license`. For a verified standalone manual renewal, send
`order_mode: manual_renewal` and the imported renewal payment. A repeat resolves to the same
payment. Multiple standalone orders on a license each need their own verified payment. Hold
orders with ambiguous EDD references, mismatched ownership, or an existing Classic subscription
or native payment claim for reconciliation.

After binding, replay held `payment_refunded` and `payment_dispute_created` alerts and verify
their adjustments point to the original imported payments. The imported periods stay in the
ledger and the normal refund and chargeback rules apply. Continue matching
`subscription_payment_refunded` alerts with the subscription bindings.

### Switch the legacy Paddle Classic callback

Install [`paddle-classic-webhook-bridge.php`](paddle-classic-webhook-bridge.php) directly in
`wp-content/mu-plugins/` on every origin serving the legacy callback. The checkout and callback
mode constants below default to off and require boolean `true` in `wp-config.php`. During hold and initial forwarding,
keep the Classic destination at `/index.php?edd-listener=owp-paddle`. The MU plugin matches that
query listener at `init` priority 0,
before nk Paddle Gateway 1.1.5's priority-10 handler and its `add_payment` and `renew` writes.
Verify this ordering on a private copy of the installed version. Check that an existing cached
ZIP GET and an unrelated legacy request still follow their normal paths with each mode enabled.

1. Close the old EDD checkout to new Classic purchases while keeping existing Classic billing
   active. Disable Paddle as a new-payment option in EDD and set
   `OWNKEY_CLOSE_PADDLE_CLASSIC_CHECKOUT` to `true`. This also stops the installed gateway's direct
   buy-now and payment-reservation AJAX actions without disabling the plugin or its callback.
   Verify the checkout is closed and reconcile all payable hosted links and incomplete purchases.
   Ownkey renews bound subscriptions and settles adjustments to imported payments. The temporary
   bridge withholds acknowledgment of `payment_succeeded` so a standalone sale can be investigated.
   Keep checkout closed through the callback switch and any billing rollback.
2. Set `OWNKEY_HOLD_PADDLE_CLASSIC_WEBHOOK` to `true` on every origin before the final export.
   Check that the callback returns an empty, non-cacheable `503` and that the old writer stays
   idle. Drain EDD callbacks already in flight and confirm failed Classic deliveries are available
   for retry or replay. Keep Ownkey ingestion and processing for these deliveries held while
   completing the final snapshot, catch-up, and Classic history binding above.
3. While hold is active, set `OWNKEY_PADDLE_CLASSIC_WEBHOOK_URL` to the verified live connection's
   exact `https://api.ownkey.dev/webhooks/paddle-classic/con_<id>` URL. Verify PHP cURL and TLS
   connectivity from each origin. Set `OWNKEY_FORWARD_PADDLE_CLASSIC_WEBHOOK` to `true`. Hold
   takes precedence while both flags are set. When reconciliation is complete and Ownkey's
   ingestion and queue are ready, unset hold or set it to `false` on every origin.
4. Check that a controlled unsigned form receives `503`. Verify exact signed forwarding on a
   private copy. When a pending signed Classic retry arrives at the old production address,
   confirm it receives `200` and Ownkey processes it once, with no corresponding EDD write.
   The bridge forwards up to 1,000,000 bytes. A `200` confirms an exact Ownkey acknowledgment.
   Check the event outcome separately. Keep payloads out of logs and record only delivery status
   and reconciliation evidence in the private migration record.
5. Point the primary Classic destination at the exact Ownkey endpoint and verify the existing
   analytics destination still receives the selected events. Keep forwarding on the old
   callback for retries addressed to it. Check the first real production delivery and reconcile
   the event and payment against the affected license. Keep the old callback available for the
   provider retry window and verify there are no remaining deliveries to the old address before
   removing its compatibility handler.
6. To stop forwarding, re-enable hold everywhere and drain in-flight requests. Restore the old
   primary destination while that address is still held. Keep hold while reconciling all
   accepted Ownkey alerts, including queued events and ambiguous timeouts, with Classic delivery
   history and EDD payments and expiries. Reconcile Ownkey-only payments and expiry changes into
   EDD before restoring it. Classic can retry after a timeout even if Ownkey accepted the alert.
   Verify that those retries cannot apply the same payment again in EDD. Once Ownkey processing
   has stopped for these alerts and reconciliation is complete, turn forward off while hold is
   active, then turn hold off. Verify a pending delivery reaches only the old writer and cached
   ZIPs still work.

## Planning the import

`planEddImportForSeller` takes a version 1 JSON snapshot, the ID of a registered EDD source,
and explicit customer and product/plan mappings. It requires an admin and checks the source and
target rows against the authenticated seller in D1. A mapped plan must belong to the mapped product on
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

## Register and identify the source

`imports.edd.registerSource` takes an owned brand and a seller-chosen slug. It stores the slug in
`external_store_id` on a `live`, `legacy` EDD connection with an empty `credentials` value. Each
seller can register a slug once. Repeating the request with the same brand returns the original
connection ID. Use that ID for a moved store and choose a new slug for a distinct store.

`imports.edd.listSources` returns connection IDs, brand IDs and slugs to the seller's admin and
read keys. The two operations are available in the local test registry. Payment connection
management, provider prices and webhook replay exclude EDD sources. Use a separately verified
billing connection for provider billing.

## Local import writer

### Entitlements

The writer rechecks the connection, catalog and customer mappings, source references, and
normalized keys in D1. It claims a source license reference and creates the license, its detached
period and its safe activations in one batch. Exact replays preserve the original entitlement.
Conflicting bindings go to reconciliation.

### Historical sales

After the entitlement phase, the local writer records completed live sales with one provable
kind, exact positive pre-tax money and a valid EDD UTC completion date. The order's subtotal
minus discount must agree with its total minus tax. The completed download items must reconcile
to the order's gross and tax totals. The supported gateway slugs are `paddle`, `paddle_classic`,
`owp_edd_paddle`, `paypal`, `paypal_commerce`, `square` and `stripe`. The snapshot must contain one
completed transaction with the same gateway and amount. The three Paddle Classic gateway slugs
share transaction identity for duplicate detection. The payment identity is
`edd-order:<EDD order ID>` in the selected EDD connection.

Every source license link must resolve to an exact imported entitlement for the mapped buyer
under that connection, and every order line needs a proven license link. The writer rechecks
the connection, seller, customer, catalog, license references and detached periods in the same
D1 batch that records the payment. A single binding sets `payments.license_id`. A shared order
keeps the full amount with the buyer and leaves
`license_id` null. In either case, the batch records each association as an `edd-order-license`
entry in `external_refs`, scoped to the same connection. Its external ID is
`<EDD order ID>:<EDD license ID>` and its target is the bound Ownkey license. Retain these
references with the payment for future portability work.

An original purchase with a different recorded price ID can be imported when the license's
`payment_id` identifies that purchase and its single line matches the license's EDD customer,
product and cart index. The same license's explicit EDD payment history must identify a later
completed renewal with one line for the exact current price ID. Both sales must pass the payment
checks above. The purchase keeps its own recorded amount and the entitlement keeps its current
plan.

The payment keeps the recorded completion date as `paid_at` and the first import time as
`imported_at`. The writer leaves the imported period detached and leaves settlement,
subscriptions, locked prices and renewal eligibility to their existing paths. A repeat verifies
the payment and its full association set. Changed money, dates or bindings go to reconciliation
with the original rows intact. An order batch can be retried after an entitlement or another
order has committed.

Historical payment diagnostics use one-based positions sorted by numeric EDD order ID and
constant codes. Use the private snapshot to identify a row from its position. Refunds, their linked
parent sales, adjustments, incomplete sales, legacy or extension data with uncertain evidence,
and mixed purchase kinds go to review. The source can contain backfilled completion dates with
no surviving evidence of the original date. Before M7 alert ingestion, reconcile EDD order
identities with verified Paddle Classic payment IDs to prevent duplicate credits across billing
connections.

### Hold Ownkey renewals until verified

The checkout guard returns `409 not_renewable` on both renewal checkout routes for a seller-owned
`edd` license with an exact `edd-license` reference on an EDD source for the license product's brand.
It requires the reference to target that license and carry a canonical positive decimal source ID.
The seller and connection namespace come from the reference, so the guard also covers licenses
with no `licenses.external_license_id`. Closing the source connection leaves the binding in place.
Checkout eligibility is separate from the entitlement.
Existing provider billing, license validation, the paid window and downloads follow their existing rules.

The local writer uses this binding as the hold. Its initial D1 batch creates the license, binding,
detached period and unambiguous site activations together. An existing unbound license with the
same normalized key requires reconciliation. A later billing release needs explicit verified state
tied to the immutable source reference.

Release requires authenticated evidence of the charging disposition tied to the same seller,
EDD connection and source license, Ownkey license, and verified billing account. Retain the
billing connection, provider subscription identity where applicable, and the evidence identifier
and verification time as provenance. Commit the verified disposition and any corresponding
subscription update and locked recurring pre-tax amount and currency with the release. A normal
locked-price edit changes the amount quoted at checkout and supplies no evidence of future
charges. Plan prices, historical payments, EDD metadata and store closure dates also supply
insufficient evidence. Active billing and retries continue to block renewal through the current
subscription rules.

- **Account.** `account.get` uses the checkout's eligibility check. For a held EDD license it
  returns `renewable: false` with the existing nullable `renew_blocked_by` field set to `null`.
  The account hides Renew while keeping existing access and download rules. The checkout hold
  also covers an EDD lifetime license mapped to a recurring plan.
- **Checkout.** Both renewal entry points call `createRenewalCheckout`. Its first read checks
  the binding before price fallback, open checkout lookup or provider calls. The unique-conflict
  lookup runs only after the same entry check and a provider call. Both paths see the new license
  and its binding together.
- **Reminders.** The scheduled Worker and email service can enqueue and retry messages. When the
  renewal reminder job is implemented, use the same renewal eligibility at selection and again
  before delivery. Held licenses produce no renewal reminder. After release, the reminder follows
  the existing period window and uses the license and period for deduplication.
- **Portability.** Include the source connection identity, source-license binding, hold state and
  safe verification provenance in the seller's portable data. Exclude credentials and raw
  provider evidence. Restore the linkage and hold before enabling renewals. If the binding or
  evidence cannot be verified on restore, keep the license held.
- **Rollback.** Once bound licenses exist, roll back only to a build that still refuses their
  renewals, including the pre-writer guard. If a rollback must precede that guard, stop imports and
  disable both renewal entry points before switching builds. Keep the bindings and entitlement
  rows so validation and downloads can continue. A local checkout status cannot revoke a URL
  already issued by a provider.

### Private snapshot cleanup

An EDD import job can read its snapshot for 24 hours from reservation. Completion closes the
job and deletes its exact R2 object. The existing ten-minute Worker schedule expires abandoned
jobs and retries exact deletes for closed jobs. Each tick takes up to 32 jobs, oldest attempt
first. A failed or interrupted attempt goes behind earlier work when its D1 update committed.
The schedule retains terminal receipts and revisits their keys because a PUT with an unknown
outcome can commit after a successful delete. A write or read that crosses the deadline cannot
make the snapshot readable after it.

Before enabling uploads in each environment, require an R2 lifecycle rule on the private
`FILES` bucket that deletes objects aged 24 hours under the exact prefix `edd-snapshots/`.
Reserve this prefix for raw snapshots. Job receipts stay in D1, and release files use their
seller prefix. Keep the other lifecycle rules intact. The rule covers an outage or a cleanup backlog.
Cloudflare measures this age from object creation and applies expiration asynchronously. Ownkey's
read deadline uses job reservation time, and completion and the scheduled sweep issue direct
deletes. [R2 consistency](https://developers.cloudflare.com/r2/reference/consistency/),
[R2 object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/).

## Legacy updater bridge

The EDD edge Worker has a separate configuration in
[`apps/worker/wrangler.edd-legacy.jsonc`](../../apps/worker/wrangler.edd-legacy.jsonc).
It ships with its flag off, no routes, and synthetic origins.
The Ownkey API uses its own `EDD_LEGACY_ENABLED` flag and defaults to off.
The operator connects the legacy route after the affected licenses, site activations
and product assets are present in Ownkey.

### Publish the dormant Worker

From the repository root, verify the bundle locally without Cloudflare credentials.

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/worker exec wrangler deploy --config wrangler.edd-legacy.jsonc --dry-run
```

For the first dormant release, run **Deploy EDD Worker** from `main` in GitHub Actions
with `mode=dormant`. The workflow reads the repository Actions secrets.
Dispatch a new run if `main` advances before deployment. The workflow publishes only when
Cloudflare confirms that the Worker is absent. This prevents the dormant configuration from
replacing a running bridge. After the run succeeds, open
`ownkey-edd-legacy` in Cloudflare Workers & Pages and confirm an active deployment. Under
**Settings → Domains & Routes**, confirm there are no attached routes or custom domains and
that `workers.dev` and preview URLs are disabled. Confirm observability and Logpush are off
and `EDD_LEGACY_ENABLED=false`.

### Prepare the enabled versions

1. Store `EDD_LEGACY_PRODUCTS` as an Actions secret. Verify its three distinct EDD item IDs
   and three distinct Ownkey product IDs against the private cutover mapping. The enabled
   run uses the existing Actions secret `EDD_LEGACY_PROXY_KEY`.
2. Confirm the separate EDD proxy key hash registration is deployed on the API. Set the
   GitHub Actions repository variable `EDD_LEGACY_ENABLED` to `true` for the normal
   CI deploy from `main`. After deployment, verify the registered key with a controlled
   `check_license` request.
   An unset, empty or `false` value deploys the API with the bridge off. Any other value
   fails the deploy before migrations.
3. Confirm the existing edge Worker still has no routes or custom domains. Run **Deploy EDD
   Worker** from `main` with `mode=enabled`. The workflow deploys the new version with
   `https://nkdev.info` as the legacy origin and `https://api.ownkey.dev` as the API origin.
   The deployment leaves triggers untouched. Confirm that the deployed version is active,
   that the Worker is still unreachable, and that observability and Logpush are off.

### Verify before cutover

Verify that the canonical API registers `POST /v1/products/{product_id}/edd-legacy`.
Match each legacy item ID to the seller's
Ownkey product and verify the imported entitlements and assets. Keep credentials, live mappings
and package URLs out of logs and tracked files. Verify that a still-valid EDD package GET passes
through to the legacy origin and succeeds. Keep that origin and its package handling available
for the full configured 72-hour lifetime after the last EDD package link is issued.

Configure the legacy HTTPS origin and the canonical Ownkey API HTTPS origin as
different origins. Set `EDD_LEGACY_PRODUCTS` to a JSON object mapping EDD item IDs
to Ownkey product IDs owned by one seller. Issue a separate seller API key with
scope `proxy` in the matching environment. Keep its one-time value in the secret
store and configure it as `EDD_LEGACY_PROXY_KEY` on the edge Worker. Compute the
lowercase SHA-256 hex digest of the exact key bytes with no trailing newline.
Pass the value and the digest through secret input or a protected pipe, with
shell tracing off. For the production API deployment, store only the digest in
the GitHub Actions secret `EDD_LEGACY_PROXY_KEY_SHA256`. For staging, pass the
digest in the environment of `scripts/deploy.sh staging`. An empty digest
disables the separate registration. The API accepts it only for
`licenses.eddLegacy` and checks the key's mode, proxy scope, revocation status
and product ownership. Keep the existing `TRUSTED_PROXY_KEY_SHA256` registration
in place for its current clients. The bridge also accepts that shared proxy.

The adapter copies Cloudflare's incoming client IP to the registered forwarding
header. Cloudflare can substitute its own IP on a Worker request crossing zones.
[Cloudflare HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip)

Use a Cloudflare Worker Route over the existing legacy origin. The adapter preserves
the request URL and forwards redirects to the client. The origin still handles
cached EDD package GETs and unrelated traffic. The adapter inspects up to 16 KiB
of a root form POST. It rejects oversized or malformed forms that it can identify
as updater requests and forwards other requests with their original body. An allowlisted
action and item must come from the form body without competing query parameters.
The exact bridge actions are `activate_license`, `deactivate_license`,
`check_license` and `get_version`.
An Ownkey failure returns a non-200 response without retrying the action at the
legacy origin. The adapter accepts package links only from the configured Ownkey
HTTPS origin and the EDD grant path. It omits form values and download links from
logs and marks bridge replies private and non-cacheable.
[Cloudflare Worker Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)

Install [`legacy-origin-fence.php`](legacy-origin-fence.php) as a must-use plugin
on the legacy WordPress origin. It does nothing until the operator defines
`OWNKEY_DISABLE_EDD_LICENSE_API` as boolean `true`. At the final cutover, once
the shared plugin APIs use Ownkey for their imported keys, enable the fence and
verify that the origin rejects remote EDD license operations before enabling
live edge traffic. The fence runs at WordPress's EDD action hooks after request
parsing. Requests outside the edge parser's supported form can still reach the
origin, where the fence prevents further remote license decisions across the
store. Already issued EDD package URLs and other WordPress actions still use
the existing origin. Test these paths on the installed EDD version before
changing live traffic. Enable the fence only once all products still using
those actions have a replacement. Disable the fence when restoring EDD as the
authoritative backend after reconciling any changes made in Ownkey.

After the final consistent EDD snapshot has been imported and reconciled, verify the
fence and both enabled deployments. In a separate cutover operation, the exact route
candidate is `https://nkdev.info/` for `ownkey-edd-legacy`. This matches the HTTPS
root URL without a query string. Confirm that the installed updaters send their actions
as root form POSTs. Cached package URLs with query strings and non-root paths stay
on the legacy origin. [Cloudflare route matching](https://developers.cloudflare.com/workers/configuration/routing/routes/#matching-behavior)

The Worker contract test exercises the adapter, Ownkey REST and D1/R2 redemption
with synthetic data. Before connecting the route, verify the actual legacy host's
origin behavior and the response and cached-download flow of the installed builds
against the imported entitlements.
