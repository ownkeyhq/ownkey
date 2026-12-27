# Daily D1 backup and restore

Production CI enables the 03:05 UTC backup when the dedicated `D1_BACKUP_API_TOKEN` is
configured. The token needs D1 Write on the account that owns production. The Workflow writes
one SQL export per UTC date to `ownkey-backups-production/d1/YYYY-MM-DD.sql`. Keep the bucket
private and expire the `d1/` prefix after 30 days. Backups include sensitive D1 data. Store the
D1 credentials encryption key separately through the existing secret store.

Cloudflare can block D1 queries during an export. The Workflow stops
requesting export results after 30 seconds. It can retry copying a finished export to R2 using
the same signed URL. Cloudflare controls when D1 resumes serving queries. HTTP requests repeat
refused reads for up to eight seconds. Writes are never repeated, because the refusal does not say
whether they ran.

## Check the first scheduled copy

After 03:05 UTC, use the R2 console to confirm the expected date has a nonempty SQL object and
the corresponding Workflow instance completed. Let the scheduled invocation create the copy.

## Respond to a failure

The regular reconciliation cron sends the grouped `Ownkey production alert` when scheduling
fails, the backup Workflow errors or terminates, or a run is missing after the schedule has
had time to propagate. Check the instance for the affected UTC date
and confirm whether the expected R2 object exists. Check the D1 binding, export token permissions,
and bucket binding for that deployment. Treat an ambiguous initial request as potentially
accepted by Cloudflare. Leave the next export to the daily schedule.

If an export exceeds the approved D1 interruption, disable the backup on the next approved CI
deployment by removing the backup input from that deployment. Verify that the 03:05 UTC trigger
is removed and the regular reconciliation trigger is still present.

## Restore into an empty D1 database

1. Create a new empty D1 database in the approved recovery environment. Verify the account and
   the destination name before importing.
2. In `apps/worker`, select the source bucket to download the copy into a restricted local
   temporary file. Use the same shell after selecting the recovery account for the import.

   ```sh
   set -eu
   umask 077
   backup_file=$(mktemp)
   trap 'rm -f "$backup_file"' EXIT
   pnpm exec wrangler r2 object get "ownkey-backups-production/d1/${BACKUP_DAY:?}.sql" \
     --remote --file "$backup_file"
   test -s "$backup_file"
   wc -c "$backup_file"
   ```

   Compare the size with the object in the R2 console. A copy cut between two statements looks
   complete to the next steps.

3. Prepare the copy for import in the same shell. D1 refuses its own export with `no such table`,
   because it puts rows before the tables they refer to. The script writes the same data in an order
   and in statement sizes that D1 accepts, and prints how many objects the restored database must
   have.

   ```sh
   set -eu
   import_file=$(mktemp)
   trap 'rm -f "$backup_file" "$import_file"' EXIT
   node ../../scripts/prepare-d1-restore.mjs "$backup_file" "$import_file"
   ```

4. Import the prepared file and check the result.

   ```sh
   set -eu
   pnpm exec wrangler d1 execute "${RESTORE_DB:?}" --remote --json \
     --command "SELECT count(*) AS objects FROM sqlite_schema WHERE name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*';" |
     python3 -c 'import json, sys; sys.exit(json.load(sys.stdin)[0]["results"] != [{"objects": 0}])'
   pnpm exec wrangler d1 execute "${RESTORE_DB:?}" --remote --file "$import_file"
   pnpm exec wrangler d1 execute "$RESTORE_DB" --remote \
     --command "SELECT count(*) AS objects FROM sqlite_schema WHERE name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*';"
   pnpm exec wrangler d1 execute "$RESTORE_DB" --remote --command 'PRAGMA quick_check;'
   pnpm exec wrangler d1 execute "$RESTORE_DB" --remote --command 'PRAGMA foreign_key_check;'
   ```

5. Confirm the number of objects matches the one the script printed, `quick_check` returns `ok`
   and `foreign_key_check` returns zero rows. Verify migration history and representative records
   in the recovery environment. Use a Worker compatible with the restored data. Do not roll back
   to `v0.1.0` after [issuing trials](../desktop.md#rollout-and-rollback) or creating a
   [Zapier key](../../apps/zapier/README.md#stop-and-recover). That version lacks the new access
   rules. A production traffic switch requires its own approval.

[D1 export API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/export/)
[Cloudflare D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)

## Restore offline signing

D1 exports contain no Worker secrets. Restoring D1 alone does not require replacing a working
signer. For a new Worker, recover the original Ed25519 private key from the protected backup.
Cloudflare lists the secret name, not its value. The public key in an app cannot replace it.

On a trusted machine outside the checkout, restore the backup to a restricted `offline.pem`.
Set `APP_PIN` to the public key from a shipped app, independently of the backup. Check it with
OpenSSL 3 before installing anything. A mismatch or read error must stop recovery.

```bash
set -euo pipefail
pin=$(openssl pkey -in offline.pem -pubout -outform DER | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '=')
test "$pin" = "${APP_PIN:?Set the pin from the shipped app}"
```

After approval, [install the matching key](../desktop.md#enable-offline-checks) as
`OFFLINE_SIGNING_KEY` on the recovery Worker. Use a synthetic installation with offline days
enabled. Check online, disconnect, and verify the returned license with the shipped pin.
Remove the temporary key file. Never print the private key or put it in a log or ticket.

If the key is lost, keep any working signer in place. If no signer remains, keep checks
online only. Before switching to a new key, back it up, test recovery and distribute an app
that trusts the new pin. Older apps will reject newly signed licenses.
