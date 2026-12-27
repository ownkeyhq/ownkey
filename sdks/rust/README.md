# Ownkey desktop client for Rust

From your application's directory, run:

```sh
cargo add ownkey --git https://github.com/ownkeyhq/ownkey --tag v0.2.1
```

For local development, use `ownkey = { path = "path/to/sdks/rust" }` instead.
The Rust client and its examples are [MIT licensed](LICENSE). Include this notice with your app.

The library has no dependencies.
Implement `Host` and `Json` using your app's network, serialization and crypto stack,
or copy [the blocking adapter](examples/support/mod.rs) and its `[dev-dependencies]`
into your app. It uses `ureq`, `serde_json`, `ed25519-dalek`, `sha2`, `base64` and
`time`. Use an HTTPS origin you trust, with no redirect following or seller credentials.

The adapter uses `ureq`'s built-in trust roots. If your test server uses a private CA
trusted by the OS, enable the `platform-verifier` feature on `ureq` and set
`RootCerts::PlatformVerifier` in the agent's TLS configuration. Keep certificate verification on.

Run `cargo test --all-targets` here. For a **test** product, set `OWNKEY_ORIGIN`,
`OWNKEY_PRODUCT` and `OWNKEY_INSTALLATION` (a persistent random ID, not a serial
number), then `cargo run --example sign_in`. [The example](examples/sign_in.rs)
displays the browser code, waits for approval, checks features and releases the slot.
Keep the private device code secret. Only `Error::Pending` is a reason to poll again.

For a key exchange instead use `let device = client.activate(key)?;`. Securely store the
`Device`, not the key. `client.check(&device)` returns current access and an optional
`offline_license`. Replace the cached license on every success, even `None`. On a
refusal (`Error::Api`) discard it. After `client.deactivate(&device)` clear both.

Only on `Error::Transport` during a network outage may the app use
`client.verify_offline(pinned_key, saved_license, &device.instance_id, now_unix_seconds)`.
`None` denies access. Pin the unpadded base64url raw Ed25519 public key in the app, never
from a response. The SDK stores nothing. Offline devices see removals of rights or
features at next contact or signed expiry.
