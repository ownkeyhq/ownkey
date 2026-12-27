# License a desktop app

Use account sign-in if you don't want buyers to handle license keys. An app can also exchange
a key for the same kind of device session. Neither method needs a seller API key in the app.

1. Create a licensed product and a plan. In **Products → Plans**, open the plan to edit
   [features and offline days](desktop-plans.md) or issue a trial to a test buyer.
2. Use the product ID and the public API origin in the app. Generate a random installation ID
   once. Keep that exact string as `fingerprint` across restarts. Never use a hardware serial.
3. Integrate a client: [TypeScript](../packages/sdk/README.md), [Swift](../sdks/swift/README.md),
   [Go](../sdks/go/README.md), [Rust](../sdks/rust/README.md) or [C#](../sdks/dotnet/README.md).
   Each guide includes installation instructions and examples. All five clients are
   [MIT licensed](../LICENSING.md) and can ship in closed-source apps. Include the client's
   copyright and permission notice. For native clients, use `v0.2.1` or later.
4. Configure [native updates](native-updates.md) separately. The publisher still signs each
   build. An offline license cannot fetch updates.

## Sign in and check access

Send JSON POSTs to `https://api.ownkey.dev/v1/products/{product_id}/devices/{action}` with
`fingerprint` in every body. See the [OpenAPI document](../packages/sdk/openapi.json) for fields.

| Action | Other inputs | What the app does |
| --- | --- | --- |
| `start` | None | Show `user_code`, open `verification_uri` in the system browser and keep `device_code` private. |
| `poll` | `device_code` | Wait `interval` seconds between attempts. Only `409 authorization_pending` means wait. Stop at `expires_at` (10 minutes). |
| `activate` | `key` | Instead of starting a code flow, exchange the key and discard it. This rotates the token on repeat. |
| `check` | `device_token` | Check the returned product and instance, apply `features`, and replace any saved offline license, including with `null`. |
| `deactivate` | `device_token` | Release the slot. Delete the session and saved license. |

The hosted account asks the buyer to type the code, select an eligible license and approve.
Use the app's brand page, even if a different brand of the same seller sold the bundle that
grants access to this app.
Approval alone does not occupy a slot. `poll` or `activate` returns `device_token` and
`instance_id` when a slot is available. Save both in OS-protected storage. Retrying a lost
poll response within the window returns the same session while it remains active. Don't put
keys, codes, tokens or installation IDs in links, logs or analytics.

Sites and devices share the per-product activation limit. If it is full, the buyer can release
a device in their account. In **Licenses → Devices**, the seller sees the same device label and
the first and last activity. An admin can release it. This invalidates its token; a later
activation can reuse the instance ID without restoring that token. An expired or disabled
license still lets the app release its own slot, but grants no device access. The original online
`licenses/machines` API still works with license keys.

## Enable offline checks

Offline access is off by default. First sign-in and the first check need a connection. The
operator needs a dedicated Ed25519 key pair for each environment. Store the standard base64
PKCS#8 DER private key as the Worker secret `OFFLINE_SIGNING_KEY`. Never reuse download,
provider or installer keys. For a **new** deployment only, in an empty private directory
outside the checkout on a trusted operator machine with OpenSSL 3:

```sh
umask 077
openssl genpkey -algorithm Ed25519 -out offline.pem
openssl pkey -in offline.pem -pubout -outform DER | tail -c 32 | openssl base64 -A | tr '+/' '-_' | tr -d '='
```

The output is the public pin. Transfer it independently to app developers and bundle it with
the app. Pipe `openssl pkcs8 -topk8 -nocrypt -in offline.pem -outform DER | openssl base64 -A`
directly into the secret manager, never a console or source control. Keep a protected backup
of `offline.pem` and [test recovery](runbooks/d1-backup.md#restore-offline-signing) before distributing the pin.
Without the secret, checks still work online and return `offline_license: null`. Before rotating
the key, ship the new pin. An app with only the old pin will reject newly signed licenses.

The signed string is `payload.signature`. Both segments are unpadded base64url. Verify the
Ed25519 signature over the ASCII first segment before reading its UTF-8 JSON. Version 1 binds
`product_id`, `plan_id`, `instance_id`, `fingerprint_hash` (lowercase SHA-256 hex of UTF-8
`instance_id:fingerprint`), `features`, `trial`, `paid_until`, `iat` and `exp`. Accept only
`iat <= now < exp` in Unix seconds and a matching product and installation. The SDKs check
these conditions. The app owns storage and feature enforcement.

Use cached rights only on transport failure. Clear them on server refusal. Offline devices see
revocation or removed features at the next check or expiry, whichever comes first. The maximum
window is 30 days and ends no later than the paid or trial deadline, even during payment grace.
This assumes a trustworthy system clock. It does not prevent copying all installation data.

## Rollout and rollback

Apply migration `0045_desktop_licensing` before admitting desktop clients. It adds four tables,
a partial trial index and a trigger that revokes device sessions on machine release. It does not
rewrite licenses. Leave those objects in place for rollback. Once trials exist, retain their
expiry, billing and renewal checks even if you disable the other features. A pre-trial Worker
cannot safely serve trial licenses. Test the complete sign-in, disconnect and release cycle
with a synthetic buyer before distributing an app.
