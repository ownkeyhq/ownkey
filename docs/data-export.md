# Export seller data

Open **Settings → Data export** in the Ownkey dashboard and select **Create export**. When the
export is ready, download **JSON** for migration or **CSV ZIP** to work with individual tables in a
spreadsheet. Each export covers every brand in the seller account. An owner or admin can use the
links for 24 hours after the files are ready.

For automation, call `export.run` with an admin API key over REST, MCP, or the CLI. Generate a UUIDv4
for each new export. Reuse that ID if a request is interrupted or its response is lost. If the
server reports that the same export is still being prepared, wait and retry with the same ID.

```sh
ownkey export run --run-id 2daaaa3f-59a0-4c79-8b09-91d353b95ce2 --json
```

The REST equivalent is `POST /v1/exports` with a JSON body containing `run_id`. The response
contains `export_id`, `export_started_at`, `export_finished_at`, `completed_at`, `expires_at`,
and both `json` and `csv` link objects. Use their `api_url` with the seller's admin Bearer token or
`dashboard_url` in a browser signed into the seller's dashboard. A link expires at `expires_at`.
After it expires, create a new export with a fresh ID.

## Version 1 format

JSON is UTF-8. The top-level `version` is the integer `1`. The `tables` object maps table names to
arrays of rows and includes empty arrays for empty tables. The `metadata` object contains
`export_started_at` and `export_finished_at`, the interval over which the rows were read. Both files
use the same reads. Changes made while an export is running can appear in some tables before
others. Pause writes before a cutover that needs a consistent copy.

The CSV ZIP contains one UTF-8 CSV per table, with a header even for empty tables. The
`metadata.csv` file contains `schema_version` and the same timestamps as JSON. Text uses CSV quoting and embedded
quotes are doubled. Nulls and empty strings use empty cells, booleans use `true` or `false`, and
arrays and objects use JSON inside the cell. Text that a spreadsheet could interpret as a formula
gets a leading apostrophe. Use the JSON file when the distinction matters.

Dates use UTC ISO 8601 timestamps unless a field denotes a calendar date, such as `usage_daily.date`.
Money uses integer minor units with an ISO 4217 currency. Every table below includes `id`,
`created_at`, and `updated_at` in addition to the listed fields. The seller is identified by the
single record in `sellers`; other rows belong to that seller. IDs and references use the same
values as the dashboard and API. Preserve them, or keep a mapping when importing.

| Table | Other fields |
|---|---|
| `sellers` | `name`, `plan`, `trial_ends_at` |
| `seller_users` | `user_id`, `role`, `notify_sales`, `notify_renewals`, `notify_refunds`, `notify_subscriptions` |
| `brands` | `slug`, `name`, `domain`, `account_url`, `from_email`, `from_name`, `logo_url`, `colors`, `embed_origins`, `checkout_connection_id` |
| `connections` | `brand_id`, `provider`, `mode`, `state`, `closes_at`, `external_store_id`, `external_store_slug`, `tax_behavior` |
| `products` | `brand_id`, `slug`, `name`, `key_prefix`, `key_visible`, `logo_url`, `install_instructions`, `activate_instructions` |
| `plans` | `product_id`, `name`, `kind`, `activation_limit`, `free_sites`, `interval`, `interval_count`, `downloads`, `support_interval`, `support_interval_count`, `price_amount`, `renewal_amount`, `currency` |
| `plan_grants` | `plan_id`, `product_id` |
| `provider_prices` | `connection_id`, `plan_id`, `kind`, `amount`, `currency`, `interval`, `interval_count`, `external_product_id`, `external_price_id` |
| `customers` | `email`, `name`, `country` |
| `customer_accounts` | `customer_id`, `connection_id`, `external_customer_id` |
| `licenses` | `key`, `product_id`, `plan_id`, `customer_id`, `disabled_at`, `disabled_reason`, `paid_until`, `support_until`, `activation_limit`, `external_limit`, `free_sites`, `site_exemption`, `locked_renewal_amount`, `locked_renewal_currency`, `source`, `external_license_id`, `external_order_id`, `enabled_at`, `reminders_opted_out_at` |
| `subscriptions` | `license_id`, `connection_id`, `external_subscription_id`, `migrated_from_id`, `status`, `cancel_at_period_end`, `amount`, `currency`, `current_period_end`, `provider_updated_at`, `external_order_id` |
| `checkouts` | `brand_id`, `connection_id`, `customer_id`, `license_id`, `plan_id`, `kind`, `amount`, `currency`, `status`, `expires_at` |
| `checkout_offers` | `offers` |
| `payments` | `customer_id`, `license_id`, `connection_id`, `checkout_id`, `external_payment_id`, `external_subscription_id`, `external_order_id`, `kind`, `amount`, `currency`, `tax_amount`, `fee_amount`, `net_amount`, `tax_behavior`, `paid_at`, `imported_at` |
| `refunds` | `payment_id`, `connection_id`, `external_refund_id`, `kind`, `amount`, `currency`, `tax_amount`, `fee_amount`, `net_amount`, `tax_behavior`, `refunded_at` |
| `historical_paddle_adjustments` | `payment_id`, `connection_id`, `external_refund_id`, `external_order_id`, `kind`, `amount`, `currency`, `tax_amount`, `refunded_at` |
| `license_periods` | `license_id`, `payment_id`, `starts_at`, `ends_at`, `interval`, `interval_count`, `voided_at`, `edd_observed_at`, `edd_payment_covered_through` |
| `activations` | `license_id`, `product_id`, `instance_id`, `site_url_normalized`, `kind`, `reported_environment`, `first_seen_at`, `last_seen_at`, `deactivated_at` |
| `lemon_instance_ids` | `license_id`, `instance_id`, `activation_id`, `release_id` |
| `releases` | `product_id`, `version`, `channel`, `notes`, `released_at`, `yanked_at` |
| `release_assets` | `release_id`, `filename`, `sha256`, `size`, `plan_ids`, `replaces`, `platform`, `arch` |
| `site_patterns` | `pattern`, `kind` |
| `match_queue` | `connection_id`, `external_subscription_id`, `reason`, `candidates`, `resolved_license_id`, `resolved_at` |
| `provider_events` | `connection_id`, `external_event_id`, `type`, `status`, `attempts`, `received_at`, `processed_at` |
| `emails` | `customer_id`, `brand_id`, `license_id`, `template`, `status`, `sent_at`, `attempts`, `delivery_status`, `delivered_at` |
| `webhook_endpoints` | `events` |
| `webhook_deliveries` | `endpoint_id`, `event`, `status`, `attempts`, `next_attempt_at` |
| `usage_daily` | `date`, `valid_licenses` |
| `import_runs` | `connection_id`, `source`, `part`, `status`, `counts`, `started_at`, `finished_at` |
| `external_refs` | `connection_id`, `kind`, `external_id`, `target_id` |

Connection credentials, webhook signing secrets, API keys and their hashes, sign-in state,
push credentials, and machine fingerprint hashes stay private. The license key itself is part
of the export so a migrated license can keep working. Provider event bodies, checkout and receipt
links, provider reconciliation state, match payloads, and delivery errors are omitted. The
checkout offer snapshot preserves the JSON fields `productId`, `planId`, `amount`, and
`currency`. Machine activations retain their record and instance ID with a null site. Brand and
product URLs that include credentials, a query, or a fragment are replaced with null.

Provider-side addresses, tax identifiers, card details, and invoices are outside this dataset.
The export preserves recorded tax amounts, tax policy, fees, and proceeds. It includes release
file metadata and checksums. Download the release files separately from the dashboard. Global
team identities, personal notification state, and temporary upload and cleanup records are
outside the portable seller dataset.

## Move data to another service or a self-hosted installation

1. Download the JSON and keep it somewhere you can restrict access to. It contains customer
   information and active license keys.
2. Load brands, products, plans, and plan grants first. Then map customers, licenses, and the
   related subscriptions, license periods, activations, payments, and refunds. Some tables link
   to one another in both directions. Import their rows before resolving those links.
3. Reconnect each payment provider in the destination and map the external IDs there. Download
   release files from the dashboard and upload them against the matching release and filename.
   Compare the SHA-256 checksum if the destination allows it.
4. Verify a sample of active, expired, disabled, and lifetime licenses and their granted products
   before switching your checkout, account portal, or updater URL.

The archive is a portable data format. Use the destination's import tools or a migration script
to apply its schema and configure access.
