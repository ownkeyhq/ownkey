# Backfill Lemon Squeezy receipts

Apply the migration that adds `payments.receipt_url` before running the backfill. From the repository root, run this against local staging D1 first.

```sh
pnpm --filter @ownkey/worker exec wrangler d1 execute ownkey-staging --env staging --local --file ../../scripts/backfill-lemon-receipts.sql
```

For a separately authorized remote run, supply the target D1 binding, the matching Wrangler environment, and `--remote` in place of `--local`.

The script fills blank receipt URLs from processed Lemon Squeezy events whose payment belongs to the same connection and seller. It accepts the provider's HTTPS My Orders links and prefers the order receipt for the initial payment. It leaves existing URLs in place. Run it again safely after an interruption. Payments whose receipt events are past the retention window can get their URLs from a new Lemon Squeezy payments import.
