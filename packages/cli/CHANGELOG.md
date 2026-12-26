# Changelog

## 0.7.0

- Test sign-in with `ownkey devices start` and `ownkey devices poll`, or exchange a license key with `ownkey devices activate`.
- Check access with `ownkey devices check` and sign out with `ownkey devices deactivate`.
- List a license's active devices with `ownkey devices list` and free a slot with `ownkey devices release`.
- Read plan features and offline days with `ownkey plans desktop` and change them with `ownkey plans set-desktop`.
- Give a buyer a fixed trial with `ownkey licenses issue-trial`.
- Configure an uploaded build for Electron, Tauri or Sparkle with `ownkey releases set-native-update`.
- Switch a release file to a prepared replacement with `ownkey releases replace-asset`.
- Import Polar orders for sales-only products with `ownkey products import-polar-sales` and list their subscriptions with `ownkey customers list-subscriptions`.
- Connect a Polar checkout opt-in to Poise with `ownkey connections set-mailing-opt-in` or disconnect it with `ownkey connections remove-mailing-opt-in`.
- Delete a customer's copies of Lemon Squeezy receipts from Ownkey with `ownkey lemon-receipts delete`.

## 0.6.0

- Connect a Stripe account with `ownkey connections create --provider stripe` and choose Stripe Billing or Managed Payments with `--stripe-mode billing` or `--stripe-mode managed_payments`.
- Filter payments by Stripe with `ownkey payments list --provider stripe` or combine it with other providers using `--providers`.
- Include shared accounts in a brand's connection list with `ownkey connections list --brand <brand> --include-shared`.

## 0.5.1

- Ships with SDK 0.5.1, which fixes TypeScript input types for operations that only take a path parameter.

## 0.5.0

- Connect a brand to Paddle Billing with `ownkey connections create --provider paddle_billing` and filter payments by that provider.
- Read the requirements for Paddle Billing and Polar in `ownkey checkouts create-for-plan --help`.
- Run public license and update commands without signing in with a seller key.
- Read the exact webhook endpoint in the `webhook_url` field in `ownkey connections list --json`.
- Export seller data as JSON or CSV, and scan and upload archived Lemon Squeezy receipts.

## 0.4.0

- Includes SDK support for product key visibility and the buyer account view.

## 0.3.0

- Breaking: `overview.summary` reports `valid_licenses.tier` on the eight-tier hosted ladder, `start`, `indie`, `grow`, `studio`, `pro`, `business`, `scale` and `scale_100k`. Above 100,000 valid licenses it reports `custom`, which replaces `above_scale`.
- `releases.storageUsage` reports the new `indie`, `studio`, `business` and `scale_100k` tiers in `tier`.
- Remove a product logo with `ownkey products remove-logo <product>`.
- Read what a connection supports in `capabilities`: new payments, renewals, and whether prices map by product or by price.
- List differences from a Lemon Squeezy reconciliation with `ownkey lemon-reconciliation list <connection>`.
- Count the records to check before switching from Lemon Squeezy with `ownkey imports lemonsqueezy readiness`, and link Ownkey customers to a Polar organization with `ownkey imports polar link-customers`.
- Apply a Polar discount with `--discount-id` and pass up to 5 attribution values with `--metadata` to `ownkey checkouts create-for-plan`.
- `ownkey releases remove-asset` removes a file from a yanked release without a replacement. A release that is not yanked still needs a newer stable release with a verified equivalent file.
- A repeated `ownkey licenses activate` on a site returns the site's current `instance_id`.

## 0.2.0

- Run the Ownkey CLI with `npx @ownkeyhq/cli`.
- Products now have an optional `install_instructions` field. The `kind` and `wp_slug` fields were removed.
- Use `licenses.list`, `payments.list`, `payments.get` and `customers.search` for seller support, and read the license state and renewal eligibility in the `state` and `renewal` fields of `licenses.get`.
- Read `periods[].origin` in `licenses.get` to see whether a payment, a person, or an EDD or Lemon Squeezy import created the period.
- Bundle download responses include `bundle_downloads[].source` to distinguish the bundle's own ZIP files from those of included products.
- Read one provider event with `providerEvents.get`.
- Link a match queue item to a license with `matchQueue.resolve`.
- Read a revenue and license summary with `overview.summary` and the items that need attention with `overview.attention`.
- Sort customers by their latest payment or renewal with `customers.list` and `sort=activity`. Customers without payments use their registration date.
- List saved EDD import jobs by source with `imports.edd.listJobs`. Lemon Squeezy import responses report progress and distinguish a skipped phase from a failure.
- Correct provider product and price IDs, replace the mapped plan, or remove a provider price mapping.
- Remove a brand logo with `ownkey brands remove-logo <brand>`.

## 0.1.0

- Install the Ownkey CLI from npm and sign in with `npx @ownkeyhq/cli login`.
