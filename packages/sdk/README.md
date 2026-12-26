# Ownkey TypeScript SDK

Use `@ownkeyhq/sdk/devices` in an app. It uses `fetch` and Web Crypto, without a seller API
key or a runtime import of the OpenAPI document. For server integrations, the package root
exports `createClient`, `Input` and `Output` for the full REST API.

## Activate an installation

Generate a random ID once with `crypto.randomUUID()` and save it across launches. Pass the
same case-sensitive ID as `fingerprint` on every call. Don't use a hardware serial number.

```ts
import {
  createDeviceClient, DeviceError, verifyOfflineLicense,
  type DeviceSession,
} from "@ownkeyhq/sdk/devices";

declare const fingerprint: string; // Load from this installation's storage.
const productId = "prd_demo";
const devices = createDeviceClient({ baseUrl: "https://api.ownkey.dev", productId, fingerprint });

async function signIn(show: (uri: string, code: string) => void): Promise<DeviceSession> {
  const challenge = await devices.start();
  show(challenge.verification_uri, challenge.user_code);
  while (Date.now() < Date.parse(challenge.expires_at)) {
    await new Promise(resolve => setTimeout(resolve, challenge.interval * 1000));
    if (Date.now() >= Date.parse(challenge.expires_at)) break;
    try {
      return await devices.poll(challenge.device_code);
    } catch (error) {
      if (!(error instanceof DeviceError && error.pending)) throw error;
    }
  }
  throw new Error("Start sign-in again. The code expired.");
}
```

Have `show` display the user code and open the verification URI in the system browser.
Keep the device code private. Only `409 authorization_pending` means to keep polling.
`403 invalid_device_code` ends this attempt. If the buyer has a license key, use
`const session = await devices.activate(key)` instead of `signIn(show)`. Store the resulting
`device_token` and `instance_id` together in secure storage. Keep credentials out of URLs and logs.

## Check access at launch

Pin the operator's raw 32-byte Ed25519 public key (unpadded base64url) in your app, separately
from the API response. Offline checks need a runtime with Web Crypto Ed25519 support. The SDK
does not cache or retry. Load the last signed license for this session and have `save(null)`
delete it. Replace it after every successful check, even when the server returns `null`.

```ts
async function features(
  session: DeviceSession, publicKey: string, cached: string | null,
  save: (license: string | null) => void,
) {
  try {
    const current = await devices.check(session.device_token);
    if (current.instance_id !== session.instance_id) throw new Error("Unexpected installation");
    save(current.offline_license);
    return current.features;
  } catch (error) {
    if (error instanceof DeviceError && error.status === 0 && error.code === "network" && cached) {
      const claims = await verifyOfflineLicense(cached, {
        publicKey, productId, instanceId: session.instance_id, fingerprint,
      });
      return claims.features;
    }
    save(null);
    throw error;
  }
}
```

Never use cached rights after a server denial. Verification makes no network request. A
disconnected installation learns of revocation or feature removal at its next online check
or when the signed license expires, whichever comes first. Offline access cannot outlast the
paid or trial term, or 30 days. To release this installation, call
`await devices.deactivate(session.device_token)` and erase the session and cached license.
