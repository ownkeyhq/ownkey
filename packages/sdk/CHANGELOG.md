# Changelog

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
