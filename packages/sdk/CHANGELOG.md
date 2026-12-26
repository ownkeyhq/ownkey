# Changelog

## 0.7.0

- Use `@ownkeyhq/sdk/devices` to sign in through a buyer account or license key, check plan features, verify a signed license offline and release the installation.
- List and release a buyer's devices with `devices.list` and `devices.release`.
- Read and set plan features and offline days with `plans.desktop` and `plans.setDesktop`, and issue trials with `licenses.issueTrial`.
- Configure native updates with `releases.setNativeUpdate` or replace a published file without changing its download links with `releases.replaceAsset`.
- Import Polar orders for sales-only products with `products.importPolarSales` and list their subscriptions with `customers.listSubscriptions`.
- Connect a Polar checkout opt-in to Poise with `connections.setMailingOptIn` or disconnect it with `connections.removeMailingOptIn`.
- Delete a customer's copies of Lemon Squeezy receipts from Ownkey with `lemonReceipts.delete`.
- Bundlers can now leave the API definition out when a project uses only the upload helpers.

## 0.6.0

- Create a Stripe connection with `connections.create` and set `stripe_mode` to `billing` or `managed_payments`. Read the mode on connection responses.
- Use `stripe` in the `provider` and `providers` filters for `payments.list`.
- Set `include_shared: true` in `connections.list` to include shared accounts when filtering by brand.

## 0.5.1

- Pass just the required path parameter to operations with an empty JSON body. For example, `client.call('licenses.enable', { license: 'lic_example' })` and `client.call('releases.yank', { release: 'rel_example' })` now type-check.

## 0.5.0

- TypeScript now checks optional query filters. Pass readonly arrays directly to `client.call`, or copy them with `[...values]` when assigning them to a mutable `Input`.
- Use `paddle_billing` in `connections.create` and in the `payments.list` provider filter.
- Read the requirements for Paddle Billing and Polar in the exported OpenAPI description for `checkouts.createForPlan`.
- Read the exact webhook endpoint in `webhook_url` on connection responses. The field is null when the connection cannot receive events on the current deployment.
- Export seller data as JSON or CSV with `export.run`.
- Scan and upload archived Lemon Squeezy receipts with `lemonReceipts.list` and `lemonReceipts.upload`.
- Restore an earlier Polar product mapping to the same plan with `plans.rememberPolarProduct` and `dry_run: false`.
- Read delivery outcomes from `emails.list` and payment grace deadlines from `payment_grace_until` on license responses.

## 0.4.0

- Use the new buyer account view to omit hidden keys and activation instructions. The legacy account endpoint still returns its required key. Use `X-Ownkey-Key-Visibility: 1` to read product key visibility and its effective value on seller licenses.

## 0.3.0

- Breaking: `overview.summary` reports `valid_licenses.tier` on the eight-tier hosted ladder, `start`, `indie`, `grow`, `studio`, `pro`, `business`, `scale` and `scale_100k`. Above 100,000 valid licenses it reports `custom`, which replaces `above_scale`.
- `releases.storageUsage` reports the new `indie`, `studio`, `business` and `scale_100k` tiers in `tier`.
- Upload or remove a product logo with `products.uploadLogo` and `products.removeLogo`. Products and `account.get` licenses return it in `logo_url`.
- Read what a connection supports in `capabilities`: new payments, renewals, and whether prices map by product or by price.
- List differences from a Lemon Squeezy reconciliation with `lemonReconciliation.list`.
- Count the records to check before switching from Lemon Squeezy with `imports.lemonsqueezy.readiness`, and link Ownkey customers to a Polar organization with `imports.polar.linkCustomers`.
- Apply a Polar discount with `discount_id` and pass up to 5 attribution values in `metadata` to `checkouts.createForPlan`.
- `account.get` lists a subscription's `manage_pages` and its `renew_page`, and `account.manageSubscription` opens one of them with `page`.
- `releases.removeAsset` removes a file from a yanked release without a replacement. A release that is not yanked still needs a newer stable release with a verified equivalent file.
- A repeated `licenses.activate` on a site returns the site's current `instance_id`.

## 0.2.0

- Install the Ownkey SDK from npm as `@ownkeyhq/sdk`.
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
- Upload or remove a brand logo with `brands.uploadLogo` and `brands.removeLogo`.

## 0.1.0

- Use a typed client for the Ownkey API and import the OpenAPI document from `@ownkeyhq/sdk/openapi.json`.
- Check for a product update with `releases.checkUpdate` without a seller API key.
