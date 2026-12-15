# Direct release uploads

See the [publishing guide](https://ownkey.dev/docs/mcp-server-6kxtq#publish-from-your-own-script)
for the client transfer protocol. Treat the private R2 PUT URL as a temporary credential.
Browsers supply the signed `Content-Length` when sending a File as the request body.

The dashboard and CLI use direct transfer above 100 MB. Their retries reuse the request ID for
the same file, release and settings. A grant accepts new PUTs for 30 minutes and the reservation
lasts 24 hours so a transfer can finish. A size or checksum mismatch fences the rejected object
before reclaiming its reservation. The direct upload API caps files at 5 GB, including for
operator-managed accounts. Confirm a shared file before uploading a plan-specific replacement.

## Verification CPU

An R2 stream of 5,000,000,000 bytes took 59,147 ms of CPU and 69,028 ms of wall time to verify
with the Worker SHA-256 path. The default 30,000 ms CPU budget rejected the same checksum
request with Cloudflare error 1102. Staging and production allow up to 120,000 ms of CPU per
invocation for full-file confirmation and normal request overhead.

## Enable staging

1. Use a private bucket with a staging-only R2 Object Read & Write token scoped to
   `ownkey-staging`. Wrangler OAuth can inspect the bucket. SigV4 requires the R2 API token's
   Access Key ID and Secret Access Key.
2. Configure bucket CORS for the staging dashboard origin, with `PUT` and the
   `Content-Type` and `If-None-Match` request headers. Keep any existing rules needed by other
   callers. Configure the corresponding production origin separately before enabling production.
3. Load `R2_DIRECT_UPLOAD_SIGNER` from the credential store into the process environment. Its
   JSON fields are `account`, `bucket`, `accessKeyId` and `secretAccessKey`. Run the provider
   check against staging. It streams synthetic payloads, checks the signed length and create-only
   behavior, verifies the full digest, and deletes its probe objects in a `finally` block.

   ```sh
   node --import tsx scripts/check-direct-upload-r2.mjs
   ```

4. After the provider check passes, apply the staging migration and install the staging Worker
   secret through the normal authorized staging release. Use a synthetic paid seller with enough
   free storage. Submit a 500 MB file through the dashboard, push a 5 GB file through the CLI,
   and run an MCP prepare and confirm with an external PUT. Check the response from an expired
   transfer and a wrong-length or wrong-content attempt. Download each published file through
   an entitled synthetic buyer and compare its complete SHA-256 with the source. Record
   status and elapsed time without including signed URLs or seller data. Remove the synthetic
   files and release records through staging operator cleanup after the checks.

## Enable production

Apply the additive migration through CI. Enable signing only after the provider and
end-to-end checks pass on staging. Use a separate signer scoped to the private production
bucket. Save the signer JSON in the repository Actions secret `R2_DIRECT_UPLOAD_SIGNER`. The
production deploy verifies the account and bucket and deploys the secret with the Worker. A Worker
without a valid signer refuses direct grants with 503.
The existing binary and inline paths remain available under their own size limits.

Run this read-only contract check with `OWNKEY_DIRECT_ACCEPT_KEY` loaded from the credential
store for an approved admin key. It reads OpenAPI and lists MCP tools. It prints a single
PASS or FAIL and makes no storage requests.

```sh
node scripts/check-direct-upload-contract.mjs
```

## Pause and expiry

Direct transfers hold a registration under the active writer prefix until the object has been
verified or the reservation has been fenced. A pause blocks prepares and confirmations.
An already issued grant can finish until expiry. Keep the pause in place while pending grants
drain through seller cancellation or the scheduled reservation sweep. The sweep replaces abandoned bytes with an empty
object before releasing quota. Preserve that object so that a late conditional PUT cannot
recreate the upload. Use the [write pause runbook](release-file-cutover.md) for the active
writer check.
