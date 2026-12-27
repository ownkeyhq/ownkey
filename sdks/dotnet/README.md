# Ownkey desktop client for C#

Download [Ownkey.0.2.1.nupkg](https://github.com/ownkeyhq/ownkey/releases/download/v0.2.1/Ownkey.0.2.1.nupkg)
to a `packages` directory in your .NET 10 project. Register that directory as a local
NuGet source in your project's `NuGet.Config` so other machines can restore the package:

```xml
<configuration>
  <packageSources>
    <add key="Ownkey" value="./packages" />
  </packageSources>
  <packageSourceMapping>
    <packageSource key="Ownkey"><package pattern="Ownkey" /></packageSource>
    <packageSource key="nuget.org"><package pattern="*" /></packageSource>
  </packageSourceMapping>
</configuration>
```

This example assumes the default `nuget.org` source for other packages. If you already
have a configuration, keep your existing sources and mappings and map `Ownkey` only to
the local source. Keep the package alongside that configuration on your build machines.
From the project directory, run:

```sh
dotnet package add Ownkey --version 0.2.1 --source ./packages
```

For local development, reference `Ownkey/Ownkey.csproj` instead. There are no NuGet dependencies.
Run `dotnet run --project Tests` here on Linux with system OpenSSL 3.

The C# client and its examples are [MIT licensed](LICENSE). Include this notice with your app.

Use a trusted HTTPS origin. Generate and persist one case-sensitive random installation
ID, not a hardware serial number. Reuse the client and dispose it when the app closes.

```csharp
using Ownkey;

using var client = new Client(new Uri("https://api.ownkey.dev"), "prd_example", installationId);
var challenge = await client.StartAsync();
Console.WriteLine($"Open {challenge.VerificationUri} and enter {challenge.UserCode}");
Device? device = null;
while (device is null)
{
    await Task.Delay(TimeSpan.FromSeconds(challenge.Interval));
    if (DateTimeOffset.UtcNow >= challenge.ExpiresAt) return;
    device = await client.PollAsync(challenge.DeviceCode); // null only while pending
}
var result = await client.CheckAsync(device);
Console.WriteLine(string.Join(", ", result.Features));
```

Alternatively use `await client.ActivateAsync(licenseKey)`. Keep the device code private,
store the returned `Device` securely and discard the key. Never include seller credentials.
Replace your saved license with `result.OfflineLicense` on each successful check, even if
null. On `ApiException` discard it. After `await client.DeactivateAsync(device)` clear
both the license and device. The SDK keeps no cache.

Only on a network outage (`TransportException`) use
`client.VerifyOffline(pinnedKey, savedLicense, device.InstanceId, DateTimeOffset.UtcNow)`.
Null denies access. Pin the unpadded base64url raw Ed25519 public key in the app, never
from a response. Revocation and removed features reach offline users on next contact
or signed expiry.

The default verifier calls Linux `libcrypto.so.3` and fails closed if unavailable.
On other platforms pass `verifyEd25519:` to `Client` using the app's trusted native
Ed25519 implementation. It must verify the supplied 64-byte signature over the exact
message bytes with the supplied 32-byte public key, without an additional hash. Online
operations work without an offline verifier.
