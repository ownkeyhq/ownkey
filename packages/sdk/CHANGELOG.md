# Changelog

## Unreleased

- Use `licenses.list`, `payments.list`, `payments.get` and `customers.search` for seller support, and read the license state and renewal eligibility in the `state` and `renewal` fields of `licenses.get`.
- Read one provider event with `providerEvents.get`.
- Link a match queue item to a license with `matchQueue.resolve`.

## 0.1.0

- Use a typed client for the Ownkey API and import the OpenAPI document from `@ownkey/sdk/openapi.json`.
- Check for a product update with `releases.checkUpdate` without a seller API key.
