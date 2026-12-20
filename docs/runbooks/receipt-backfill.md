# Backfill Lemon Squeezy receipts

Apply the migration that adds `payments.receipt_url` before running the backfill. From the repository root, run this against local staging D1 first.

```sh
pnpm --filter @ownkey/worker exec wrangler d1 execute ownkey-staging --env staging --local --file ../../scripts/backfill-lemon-receipts.sql
```

For a separately authorized remote run, supply the target D1 binding, the matching Wrangler environment, and `--remote` in place of `--local`.

The script fills blank receipt URLs from processed Lemon Squeezy events whose payment belongs to the same connection and seller. It accepts the provider's HTTPS My Orders links and prefers the order receipt for the initial payment. It leaves existing URLs in place. Run it again safely after an interruption. Payments whose receipt events are past the retention window can get their URLs from a new Lemon Squeezy payments import.

## Archive the receipts before closing a connection

Run the local script from the repository root with Node and Google Chrome installed. Set
`OWNKEY_API_KEY` from the admin key for the target environment. Pass the environment's Ownkey
API origin and the ID of the Lemon Squeezy connection you intend to archive.

```sh
node scripts/copy-lemon-receipts.mjs --origin <api-origin> --connection <connection-id>
node scripts/copy-lemon-receipts.mjs --origin <api-origin> --connection <connection-id> --apply
```

The first command reports existing and missing copies. The second copies PDF receipts from Lemon Squeezy to private Ownkey storage. It uses local
headless Chrome to print receipts Lemon Squeezy serves as web pages. Use
`--chrome /path/to/chrome` if Chrome is installed somewhere other than its default macOS path.
The script reports counts and exits with an error if any receipt could not be copied.
Lemon Squeezy allows 300 API calls a minute per key, and the Worker uses the same key, so the
script copies at most one receipt every 3 seconds. A scan stops asking Lemon Squeezy for the rest
of its page once Lemon Squeezy rate-limits it, cannot be reached, or refuses the key. The script
then stops with `"stopped":true`, as it does when three receipts in a row fail. Wait before
restarting it.
An interrupted run can be restarted with the same command. Existing copies stay in place.

## Keep copies for 10 years and delete them on request

Copies are kept for 10 years after the end of the year the buyer paid. That covers the longest
invoice retention most buyers' countries require. When a buyer asks to delete their data, delete
their copies with `lemonReceipts.delete` (`DELETE /v1/customers/{customer}/lemon-receipts`).
It removes every copied Lemon Squeezy receipt of that customer and records the deletion, so a
later copy run skips those payments and an upload for them is refused with `receipt_deleted`.

After the final Lemon Squeezy payment import, run the copy again from the beginning. Before
closing the connection, verify that another dry run reports zero missing receipts and zero
failures, then open a receipt from the Ownkey buyer account.
