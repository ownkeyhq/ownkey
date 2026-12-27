# Ownkey for Swift

In Xcode, add `https://github.com/ownkeyhq/ownkey.git` with **Exact Version** `0.2.1`
and link the `Ownkey` library. In a Swift package, use this dependency:

```swift
.package(url: "https://github.com/ownkeyhq/ownkey.git", exact: "0.2.1")
```

Add `.product(name: "Ownkey", package: "ownkey")` to your target's dependencies.
You can also add `sdks/swift` as a local package. The client uses Foundation and CryptoKit
on macOS 12 or iOS 15 and later. Run `swift test` from this directory.

The Swift client and its examples are [MIT licensed](LICENSE). Include this notice with your app.

## Activate an installation

Generate a `UUID().uuidString` once per installation and persist it. Reuse that exact string
as `fingerprint` across launches. Don't collect hardware serial numbers or ship a seller API key.

```swift
import Foundation
import Ownkey

func signIn(devices: DeviceClient, show: (URL, String) -> Void) async throws -> DeviceSession {
    let challenge = try await devices.start()
    show(challenge.verificationUri, challenge.userCode)
    while Date() < challenge.expiresAt {
        try await Task.sleep(nanoseconds: UInt64(challenge.interval) * 1_000_000_000)
        guard Date() < challenge.expiresAt else { break }
        do {
            return try await devices.poll(deviceCode: challenge.deviceCode)
        } catch let error as DeviceError where error.pending {
            continue
        }
    }
    throw URLError(.timedOut)
}

func activate(fingerprint: String, key: String?, show: (URL, String) -> Void) async throws -> DeviceSession {
    let devices = try DeviceClient(baseURL: URL(string: "https://api.ownkey.dev")!,
                                   productId: "prd_demo", fingerprint: fingerprint)
    if let key { return try await devices.activate(key: key) }
    return try await signIn(devices: devices, show: show)
}
```

Have `show` display the user code and open the verification URI in the system browser. Keep
the device code private. `pending` means `409 authorization_pending`. Stop polling on any
other response, including `403 invalid_device_code`. Store `deviceToken` and `instanceId`
together in the Keychain. Keep credentials out of logs and URLs.

## Check access at launch

Pin the operator's raw 32-byte Ed25519 public key (unpadded base64url) in the app. Never take
it from the response. Your app owns the cache. Load the last signed license for this session
and have `save(nil)` delete it, including when an online check returns no offline license.

```swift
func features(session: DeviceSession, fingerprint: String, publicKey: String,
              cached: String?, save: (String?) -> Void) async throws -> [String] {
    let productId = "prd_demo"
    let devices = try DeviceClient(baseURL: URL(string: "https://api.ownkey.dev")!,
                                   productId: productId, fingerprint: fingerprint)
    do {
        let current = try await devices.check(deviceToken: session.deviceToken)
        guard current.instanceId == session.instanceId else { throw DeviceError.invalidResponse }
        save(current.offlineLicense)
        return current.features
    } catch DeviceError.network {
        guard let cached else { throw DeviceError.network }
        let claims = try verifyOfflineLicense(cached, publicKey: publicKey, productId: productId,
                                              instanceId: session.instanceId, fingerprint: fingerprint)
        return claims.features
    } catch {
        save(nil)
        throw error
    }
}
```

Verification runs without a network connection. Use it only after a transport failure, never
after a denial. An offline installation sees revocation or feature removal at its next online
check or when the signed license expires, whichever comes first. Offline access cannot outlast
the paid or trial term, or 30 days. To release this installation, call
`try await devices.deactivate(deviceToken: session.deviceToken)` and erase the session and cache.
