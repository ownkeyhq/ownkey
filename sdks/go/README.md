# Ownkey desktop client for Go

From a Go 1.22 or later module, run:

```sh
go get github.com/ownkeyhq/ownkey/sdks/go@v0.2.1
```

Import `"github.com/ownkeyhq/ownkey/sdks/go"` as `ownkey`. The client uses only the
standard library. For local development, point a `replace` directive at this directory
and run `go test ./...` here.

The Go client and its examples are [MIT licensed](LICENSE). Include this notice with your app.

Generate one random installation ID, not a hardware serial number. Persist it unchanged.
Use your trusted HTTPS origin, never a seller key. For browser sign-in:

```go
func signIn(ctx context.Context, installationID string) (ownkey.Device, error) {
    c := ownkey.Client{BaseURL: "https://api.ownkey.dev", ProductID: "prd_example", Fingerprint: installationID}
    ch, err := c.Start(ctx)
    if err != nil { return ownkey.Device{}, err }
    fmt.Println(ch.VerificationURI, ch.UserCode) // Never display the private device code.
    ctx, cancel := context.WithDeadline(ctx, ch.ExpiresAt)
    defer cancel()
    for {
        select {
        case <-ctx.Done(): return ownkey.Device{}, ctx.Err()
        case <-time.After(time.Duration(ch.Interval) * time.Second):
            d, err := c.Poll(ctx, ch.DeviceCode)
            if !errors.Is(err, ownkey.ErrPending) { return d, err }
        }
    }
}
```

Alternatively use `d, err := c.Activate(ctx, licenseKey)`. Securely store the resulting
`Device` and discard the key. `result, err := c.Check(ctx, d)` returns current access and
`result.OfflineLicense`. Replace the saved license on every success, **including nil**.
Clear it on an API refusal (`*ownkey.APIError`) or `c.Deactivate(ctx, d)` and remove the
device credentials on release. Never use old rights after a refusal.

Only on a network outage (`errors.As(err, &transport)` with `var transport *ownkey.TransportError`)
and a saved license, call `c.VerifyOffline(pinnedKey, saved, d.InstanceID, time.Now())`.
Use its `Access` only if the error is nil. Pin the raw, unpadded base64url Ed25519 public key
out of band in the app, never from a response. The SDK stores nothing. Offline machines
learn of revocation or removed features on next contact or at signed expiry.
