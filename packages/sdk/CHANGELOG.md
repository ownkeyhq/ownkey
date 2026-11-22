# Changelog

## Unreleased

- Read a revenue and license summary with `overview.summary` and the items that need attention with `overview.attention`.

## 0.2.0

- Products now have an optional `install_instructions` field. The `kind` and `wp_slug` fields were removed.
- Use `licenses.list`, `payments.list`, `payments.get` and `customers.search` for seller support, and read the license state and renewal eligibility in the `state` and `renewal` fields of `licenses.get`.
- Read one provider event with `providerEvents.get`.
- Link a match queue item to a license with `matchQueue.resolve`.

## 0.1.0

- Use a typed client for the Ownkey API and import the OpenAPI document from `@ownkey/sdk/openapi.json`.
- Check for a product update with `releases.checkUpdate` without a seller API key.
