# Direct release uploads

Ownkey reserves the declared byte length before issuing a private R2 PUT grant. The URL is a
temporary credential for one object. Keep it in the transfer client and out of shell arguments,
logs, screenshots, and error reports. Each grant includes a signed `Content-Length`,
`Content-Type` and `If-None-Match: *`. Send the returned headers with the exact file length.
Browsers supply `Content-Length` when sending a File as the request body.

Create a release on beta to upload several files before publication. Prepare each file with
`releases.prepareUpload`, its SHA-256 and a caller-generated UUID. Retry the same preparation
with the same UUID and metadata. Send bytes to R2 separately from the API or MCP request.
When prepare returns no transfer, call `releases.confirmUpload` directly. A 412 on a PUT retry
also means an object is present. Confirmation validates the stored object. Confirmation reads the private object and checks its exact size and full SHA-256 against
the original intent. Keep the returned asset IDs and pass them to `releases.publish` when all
expected files have been confirmed. Only include files selected for publication. Upload the
shared file before any file that replaces it.

The dashboard and `ownkey releases push` use direct transfer above 100 MB. The hosted plan
sets the file and storage limits. The dashboard can cancel a transfer and retry it with the
same file and settings. A grant accepts new PUTs for 30 minutes. The reservation lasts for
24 hours so a PUT that has started can finish on a slow connection. Prepare again with the same
UUID to refresh the grant while the reservation is active. The dashboard and CLI derive the
same request ID when the seller retries the same file, release and settings. Use
`releases.cancelUpload` with that UUID to abandon an upload. A size or checksum mismatch fences the rejected object before
reclaiming its reservation.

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
recreate the upload. Use the existing [cutover runbook](release-file-cutover.md) for the active
writer check.
