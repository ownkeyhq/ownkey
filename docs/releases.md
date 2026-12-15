# Releases and downloads

A release belongs to a product. Its assets can be shared across plans or restricted to
specific plans. See [catalog grants](licensing.md#keys-and-catalog) and
[rule-12](../SPEC.md#rule-12) for buyer access.

* Published assets are immutable in private R2. Their database rows hold the storage keys. New uploads
  get attempt-specific keys. Legacy keys at `{seller}/{product}/{version}/{filename}` remain readable
  and can be adopted after SHA-256 verification. The server computes SHA-256 on upload.
* Binary, MCP and provider-import writes reserve the exact file size before writing to R2. An import
  reserves the new files it downloaded for a version together before writing them. If Lemon Squeezy
  rate-limits a file, the importer defers that entire version until the provider delay has passed and
  continues with other versions. A committed asset replaces its reservation atomically. The ten-minute
  Cron reconciles expired attempts. Quota remains reserved until their bytes are cleared and any late
  write is fenced. Published assets and legacy keys are outside this cleanup.
* The asset a license gets for a release: its plan's own build of the unrestricted file if there is one (an asset restricted to the plan that names the file it `replaces`; the importer marks a per-variant build this way), otherwise the unrestricted one. Any other asset restricted to the plan is an extra the plan can download, never its update.
* `releases latest` picks the highest semver in the `stable` channel without `yanked_at`.
* `download_link` = `https://api.ownkey.dev/download/{token}`, where the token is base64url(asset_id, license_id or null, exp) plus an HMAC. Update links and the release download-link operation include the same Unix expiry as `?expires={exp}` so installed WordPress clients can refresh a cached link. The download route uses the signed expiry. For a key checked by Ownkey, the link carries the license. The registered [compatibility proxy](architecture.md#access) can use the seller-scoped `releases.downloadLink` operation (`POST /v1/assets/{asset}/download-link`) to request a link without `license_id` after validating a key through a legacy backend.
* The latest-release metadata is cached in the Cache API for 5 minutes and purged on a new release.
* A signed-in buyer with a valid single-product license can list the stable releases that have
  an asset for its plan and request a download link for one of those versions. Yanked releases
  and beta releases are excluded. The ordinary latest-download path keeps the plan's download policy.
* Yanking a release keeps its files in storage. A seller admin can permanently remove one file
  with explicit confirmation via `releases.removeAsset`. On a release that has not been yanked,
  every affected buyer must have a verified equivalent file in a newer stable release. A seller
  can remove a file from a yanked release without a replacement. Each removal keeps the release
  record and its other files.

## Uploads and storage

See [upload and reservation limits](billing.md#release-storage) and the
[direct upload protocol](runbooks/direct-release-upload.md). The dashboard creates a release
on `beta` while uploading its files, then moves it to the chosen channel once all files are
stored.
