# Desktop update feeds

Use a native feed when your app already uses electron-updater, Sparkle 2 or Tauri 2. Each
updater checks for a new version and downloads the file from the same Ownkey API origin.
The existing `POST /v1/products/{product_id}/update` API remains separate.

## Publish a build

1. Build and sign the final installer or archive in your release pipeline. Keep your signing
   keys there. Distribute the verification keys with the app, never in the feed.
2. Create a [release](releases.md) with a three-part version such as `1.10.0` on `beta`.
   Upload a file for each target. For plan-specific builds, set `plan_ids` and name the
   shared file in `replaces`, or the file itself when the plans have no shared file. A plan-only
   extra is not an update.
3. Call `releases.setNativeUpdate` for each uploaded asset with a seller **admin** key.
   Use the asset ID returned by the upload and the lowercase SHA-256 of the exact file
   you signed. For example, for a macOS ZIP signed with Sparkle's `sign_update`:

   ```sh
   file=Example-arm64.zip
   sha256=$(shasum -a 256 "$file" | cut -d' ' -f1)
   signature=$(./bin/sign_update "$file" | sed -n 's/.*sparkle:edSignature="\([^"]*\)".*/\1/p')
   curl --fail-with-body -X PUT "https://api.ownkey.dev/v1/assets/$ASSET_ID/native-update" \
     -H "Authorization: Bearer $OWNKEY_ADMIN_KEY" -H 'Content-Type: application/json' \
     --data "{\"sha256\":\"$sha256\",\"platform\":\"darwin\",\"arch\":\"arm64\",\"sparkle_signature\":\"$signature\",\"sparkle_version\":\"273\"}"
   ```

   A successful write returns `{"updated":true}`. Each PUT replaces the whole set of
   updater fields for this file. Include all applicable fields on every write.
4. Publish the release to `stable` after all files are ready. Test with an older installed
   version and a synthetic buyer. Check that the app verifies the downloaded bytes and
   refuses a build signed by a different key.

| Updater | Files | Fields in addition to `sha256`, `platform`, `arch` |
| --- | --- | --- |
| electron-updater | Windows NSIS `.exe`, macOS `.zip`, Linux `.AppImage` | `electron_sha512`: the file's base64 SHA-512 from electron-builder's `files[].sha512`, or `openssl dgst -sha512 -binary "$file" \| openssl base64 -A` |
| Sparkle | macOS `.zip`, `.dmg`, `.tar.gz` | `sparkle_signature`: just the base64 `sparkle:edSignature` value. `sparkle_version`: the archive's increasing `CFBundleVersion` as a string, e.g. `"273"`. The release version becomes `sparkle:shortVersionString`. |
| Tauri | Windows `.exe` or `.msi`, macOS `.app.tar.gz`, Linux `.AppImage` | `tauri_signature`: the complete base64 text **inside** the matching `.sig` file, without the trailing newline. Do not decode it or pass a path. |

Ownkey compares `sha256` to the stored digest, checks the Electron checksum against the
file and validates the Sparkle and Tauri signature formats. It does not sign binaries or
verify publisher signatures for the app. A digest mismatch returns `409`. After
[replacing a file](releases.md#replace-a-published-file) with different bytes, submit
the new digest and metadata again. The new bytes cannot use the old metadata.

## Authenticate both requests

Get a `device_token` from `devices.activate` or `devices.poll`. Send these headers on
the feed and on the download, including retries:

```http
Authorization: Bearer <device_token>
X-Ownkey-Fingerprint: <unpadded base64url of the original UTF-8 installation fingerprint>
```

Don't put credentials, a license key or the fingerprint in a URL, a log or the app's
static configuration. Keep device credentials in OS-protected storage. Replace the
headers when activation rotates the token and remove them on sign-out. Configure only
your trusted HTTPS API origin; don't add mirrors or forward headers across redirects.

Feed URLs start with `https://api.ownkey.dev/v1/products/{product_id}/updates/{platform}/{arch}/`.
Use `windows`, `darwin` or `linux`. Architecture names are exact: `x64`, `arm64`, `ia32`,
`arm`, `x86_64`, `aarch64`, `i686` and `armv7` are distinct. The operation sets the asset's
existing platform and architecture tags, so these also affect target selection by other
clients. Untagged assets are never native updates. Publish one build per updater, target,
version and audience.

Ownkey selects the highest stable, non-yanked version with a matching build for the
device's plan. A matching plan build takes precedence over the shared one. While its
signature or checksum is missing or stale, Ownkey skips that version for the plan
instead of offering the shared file.

Each file URL expires after 15 minutes and works only with the original device headers. Ownkey checks
the live license, activation, plan, current build and digest again before streaming.
An offline license is not an update credential. Native updates require an active license
even if the plan allows lifetime file downloads. Download promptly. If the user leaves an
update prompt open past the deadline, start a new update check instead of retrying the
same URL. On `401` or `403` from the feed, check the device session before retrying. `429` means
back off for a minute. Downloads support the usual [range requests](releases.md) and
delivery limits. Publish complete installers, not differential patches.

## Electron

Use [electron-updater](https://www.electron.build/docs/features/auto-update/), not Electron's built-in
updater. Configure a generic `publish` provider in `electron-builder.yml` so the packaged app
includes `resources/app-update.yml`. Even when you call `setFeedURL`, the updater reads this
file to find its download cache. Keep credentials out of the build configuration.

```yaml
publish:
  provider: generic
  url: https://api.ownkey.dev/
```

In the main process, set the feed **directory** URL, not a YAML filename. With native ES
modules, use the default import for this CommonJS package. Use a signed macOS app and keep
platform code-signature checks enabled. SHA-512 is an integrity check, not a publisher signature.

```js
import electronUpdater from "electron-updater";

const { autoUpdater } = electronUpdater;
const platform = process.platform === "win32" ? "windows" : process.platform;
autoUpdater.setFeedURL({
  provider: "generic",
  url: `https://api.ownkey.dev/v1/products/${productId}/updates/${platform}/${process.arch}/`,
});
autoUpdater.disableDifferentialDownload = true;
autoUpdater.requestHeaders = {
  Authorization: `Bearer ${deviceToken}`,
  "X-Ownkey-Fingerprint": Buffer.from(fingerprint, "utf8").toString("base64url"),
};
await autoUpdater.checkForUpdates();
```

The default channel requests `latest.yml` on Windows, `latest-mac.yml` on macOS,
`latest-linux.yml` on Linux x64 or `latest-linux-{arch}.yml` on other Linux builds.
No matching channel file returns `404`. The YAML supplies `files`, `path` and `sha512`.
The download path ends in the real filename; changing the cache-busting query doesn't
change authorization.

## Sparkle

Set `SUFeedURL` and `SUPublicEDKey` in the signed app's `Info.plist`. This example is
for an arm64 build with [Sparkle 2.4+](https://sparkle-project.org/documentation/publishing/).
The appcast contains plain-text notes and one signed enclosure, or no item if no build
matches. It is generated per request and doesn't support `SURequireSignedFeed`.

```xml
<key>SUFeedURL</key>
<string>https://api.ownkey.dev/v1/products/prd_example/updates/darwin/arm64/appcast.xml</string>
<key>SUPublicEDKey</key>
<string>REPLACE_WITH_SPARKLE_PUBLIC_KEY</string>
```

Retain the controller in the app. Set the updater's [HTTP headers](https://sparkle-project.org/documentation/api-reference/Classes/SPUUpdater.html)
on the main thread before starting it. If migrating from `setFeedURL`, clear any old
feed override with `clearFeedURLFromUserDefaults()` before sending credentials.

```swift
import Sparkle

let controller = SPUStandardUpdaterController(startingUpdater: false,
    updaterDelegate: nil, userDriverDelegate: nil)
let encoded = Data(fingerprint.utf8).base64EncodedString()
    .replacingOccurrences(of: "+", with: "-")
    .replacingOccurrences(of: "/", with: "_")
    .replacingOccurrences(of: "=", with: "")
controller.updater.httpHeaders = [
    "Authorization": "Bearer \(deviceToken)",
    "X-Ownkey-Fingerprint": encoded
]
controller.startUpdater()
```

## Tauri

Configure the [Tauri 2 updater plugin](https://v2.tauri.app/plugin/updater/) in
`tauri.conf.json`. Use the default target names (`darwin`, `linux`, `windows`) and
architecture strings (`x86_64`, `aarch64`, `i686`, `armv7`) when publishing.

```json
{
  "bundle": { "createUpdaterArtifacts": true },
  "plugins": {
    "updater": {
      "pubkey": "REPLACE_WITH_TAURI_PUBLIC_KEY_CONTENTS",
      "endpoints": [
        "https://api.ownkey.dev/v1/products/prd_example/updates/{{target}}/{{arch}}/tauri.json?current_version={{current_version}}"
      ]
    }
  }
}
```

Pass the headers through the plugin in Rust. Here `encoded_fingerprint` is the unpadded
base64url text described above. The plugin uses these headers for the download too.

```rust
use tauri_plugin_updater::UpdaterExt;

let updater = app.updater_builder()
    .header("Authorization", format!("Bearer {device_token}"))?
    .header("X-Ownkey-Fingerprint", encoded_fingerprint)?
    .build()?;
if let Some(update) = updater.check().await? {
    update.download_and_install(|_, _| {}, || {}).await?;
}
```

On Linux and macOS the running process still uses the old code. After a successful install,
let the user save their work, then call `app.restart()` to run the new build. On Windows the
installer exits the app, so save any pending changes before starting the install.

This is the dynamic JSON protocol: `version`, `pub_date`, `notes`, `url` and `signature`
at the top level. A missing matching build or an up-to-date client gets `204 No Content`.
Tauri can report a refused feed as `ReleaseNotFound` without exposing the HTTP status.
On an update-check error, wait a minute and call `devices.check` before retrying. Only
an explicit denial from the license check should prompt the buyer to sign in again.
