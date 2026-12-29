# Releases and downloads

A release belongs to a product. Its assets can be shared across plans or restricted to
specific plans. See [catalog grants](licensing.md#keys-and-catalog) and
[rule-12](../SPEC.md#rule-12) for buyer access.

For electron-updater, Tauri and Sparkle, register each build's target and publisher metadata
before publishing it to a [native feed](native-updates.md).

* Stored objects in private R2 are never overwritten. Asset rows hold the storage keys. New uploads
  get attempt-specific keys. Legacy keys at `{seller}/{product}/{version}/{filename}` remain readable
  and can be adopted after SHA-256 verification. The server computes SHA-256 on upload.
* Binary, MCP and provider-import writes reserve the exact file size before writing to R2. An import
  reserves the new files it downloaded for a version together before writing them. If Lemon Squeezy
  rate-limits a file, the importer defers that entire version until the provider delay has passed and
  continues with other versions. A committed asset replaces its reservation atomically. The ten-minute
  Cron reconciles expired attempts. Quota remains reserved until their bytes are cleared and any late
  write is fenced. Published assets and legacy keys are outside this cleanup until
  [a replacement](#replace-a-published-file) retires them.
* The asset a license gets for a release: its plan's own build of the unrestricted file if there is one (an asset restricted to the plan that names the file it `replaces`; the importer marks a per-variant build this way), otherwise the unrestricted one. When plans have different builds and no unrestricted file, each build names itself in `replaces` and is the update of its plans; the importer does this for each new file that is the only one its plans have in the version. A plan that a later import adds to such a file gets it as its update too, until the seller chooses another. Any other asset restricted to the plan is an extra the plan can download, never its update.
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

## Replace a published file

Use this when a published file is wrong and a new version is not worth it, for example minutes after
the release. Publish a new version when buyers may already have installed it: **a site that has this
version is not offered an update**, because the version number stays the same. Its owner gets the new
file only by downloading and installing it again.

In the dashboard, open the product, expand the release and choose **Replace** beside the file. The
form uploads the new file and switches to it. Buyers get the old file until the upload finishes. If
the upload fails or is canceled, they keep getting it, and submitting the form again retries. The
button appears for owners and admins when direct uploads are enabled.

Through the API or MCP:

1. Call `releases.prepareUpload` with the release, `replace_asset` (the ID of the stored file), its
   `filename`, a new `request_id`, and the new `size` and `sha256`. Leave out `plan_ids` and
   `replaces`. The file keeps its own.
2. `PUT` the bytes to `transfer.url` with `transfer.headers`.
3. Call `releases.replaceAsset` with the release, `asset` (the stored file), `upload` (the `asset_id`
   from step 1) and `confirm: true`. Buyers get the old file until this call succeeds.

`releases.replaceAsset` checks the size and SHA-256, then switches the asset to the new object in one
transaction. Any failure before that leaves the old file in place, and the call is safe to retry. The
asset keeps its ID, so download links issued earlier serve the new file. `releases.latest` compares its
cached checksums with the stored ones and shows the new SHA-256 in every data center at once. The data
export carries the new checksum and size.

The old object stays stored for one hour so that downloads in progress can finish, then the
reservation sweep clears it. Until then it counts as reserved bytes, so a replacement needs free
storage for both files. A plan-only file that `replaces` the shared one keeps its own bytes. Replace
it separately.

A download that breaks off before the switch never ends up with parts of both files. A client that
resumes with `If-Range`, as browsers do, gets the whole new file. A client that resumes without it,
such as `curl -C -` or `wget -c`, gets `428` with the code `file_replaced` and has to download the
file from the start. This applies to a replaced file from then on, because Ownkey cannot tell which
file the client's part came from. Files that were never replaced resume without `If-Range`.

## Uploads and storage

See [upload and reservation limits](billing.md#release-storage) and the
[direct upload protocol](runbooks/direct-release-upload.md). The dashboard creates a release
on `beta` while uploading its files, then moves it to the chosen channel once all files are
stored.
