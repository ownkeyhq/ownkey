using System.Buffers.Text;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Ownkey;

public sealed record Challenge(string UserCode, string DeviceCode, Uri VerificationUri, DateTimeOffset ExpiresAt, int Interval)
{
    public override string ToString() => $"{VerificationUri} ({UserCode})";
}

public sealed record Device(string DeviceToken, string InstanceId)
{
    public override string ToString() => InstanceId;
}

public class Access
{
    public required string ProductId { get; init; }
    public required string PlanId { get; init; }
    public required string InstanceId { get; init; }
    public required string[] Features { get; init; }
    public required DateTimeOffset? PaidUntil { get; init; }
    public required bool Trial { get; init; }
}

public sealed class CheckResult : Access
{
    public required string? OfflineLicense { get; init; }
}

public sealed class ApiException(HttpStatusCode status, string? code) : Exception($"Ownkey: HTTP {(int)status} ({code})")
{
    public HttpStatusCode Status { get; } = status;
    public string? Code { get; } = code;
}

public sealed class TransportException(Exception cause) : Exception("No response from Ownkey", cause);

public delegate bool Ed25519Verifier(byte[] publicKey, byte[] message, byte[] signature);

public sealed class Client(Uri origin, string productId, string fingerprint,
    Ed25519Verifier? verifyEd25519 = null, HttpMessageHandler? handler = null) : IDisposable
{
    private readonly HttpClient http = new(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false })
    {
        BaseAddress = origin,
        Timeout = TimeSpan.FromSeconds(15)
    };

    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        AllowDuplicateProperties = false
    };

    private sealed record Failure(Problem Error);
    private sealed record Problem(string Code);
    private sealed record Release(bool Deactivated);

    private bool ValidContext => !string.IsNullOrEmpty(productId) && productId is not ("." or "..") && !string.IsNullOrEmpty(fingerprint);

    private async Task<T> Post<T>(string action, object body, CancellationToken ct) where T : class
    {
        if (!ValidContext) throw new ArgumentException("Product ID and fingerprint required");
        var path = $"/v1/products/{Uri.EscapeDataString(productId)}/devices/{action}";
        using var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body, options: Json) };
        HttpResponseMessage response;
        try
        {
            response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        }
        catch (HttpRequestException e) when (e.HttpRequestError is HttpRequestError.ConnectionError or HttpRequestError.NameResolutionError)
        {
            throw new TransportException(e);
        }
        catch (OperationCanceledException e) when (!ct.IsCancellationRequested)
        {
            throw new TransportException(e);
        }

        using (response)
        {
            using var read = CancellationTokenSource.CreateLinkedTokenSource(ct);
            read.CancelAfter(http.Timeout);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                string? code = null;
                try { code = (await response.Content.ReadFromJsonAsync<Failure>(Json, read.Token))?.Error.Code; }
                catch (Exception e) when (e is JsonException or IOException or HttpRequestException or OperationCanceledException) { }
                throw new ApiException(response.StatusCode, code);
            }
            return await response.Content.ReadFromJsonAsync<T>(Json, read.Token) ?? throw new JsonException();
        }
    }

    public async Task<Challenge> StartAsync(CancellationToken ct = default)
    {
        var ch = await Post<Challenge>("start", new { fingerprint }, ct);
        if (ch.Interval <= 0 || ch.DeviceCode.Length == 0 || ch.UserCode.Length == 0 || !ch.VerificationUri.IsAbsoluteUri)
            throw new JsonException();
        return ch;
    }

    private async Task<Device> Claim(string action, object body, CancellationToken ct)
    {
        var device = await Post<Device>(action, body, ct);
        if (device.InstanceId.Length == 0 || device.DeviceToken.Length == 0) throw new JsonException();
        return device;
    }

    /// <summary>One attempt. Null means pending; wait the challenge interval before retrying.</summary>
    public async Task<Device?> PollAsync(string deviceCode, CancellationToken ct = default)
    {
        try { return await Claim("poll", new { fingerprint, deviceCode }, ct); }
        catch (ApiException e) when (e.Status == HttpStatusCode.Conflict && e.Code == "authorization_pending")
        {
            return null;
        }
    }

    public Task<Device> ActivateAsync(string key, CancellationToken ct = default) =>
        Claim("activate", new { fingerprint, key }, ct);

    private bool Matches(Access access, string instanceId) =>
        access.ProductId == productId && access.InstanceId == instanceId && !string.IsNullOrEmpty(instanceId) &&
        access.PlanId.Length > 0 && !access.Features.Any(string.IsNullOrEmpty) && (!access.Trial || access.PaidUntil != null);

    public async Task<CheckResult> CheckAsync(Device device, CancellationToken ct = default)
    {
        var result = await Post<CheckResult>("check", new { fingerprint, device.DeviceToken }, ct);
        return Matches(result, device.InstanceId) && result.OfflineLicense != "" ? result : throw new JsonException();
    }

    public async Task DeactivateAsync(Device device, CancellationToken ct = default)
    {
        var result = await Post<Release>("deactivate", new { fingerprint, device.DeviceToken }, ct);
        if (!result.Deactivated) throw new JsonException();
    }

    private sealed class Claims : Access
    {
        public required int V { get; init; }
        public required string FingerprintHash { get; init; }
        public required long Iat { get; init; }
        public required long Exp { get; init; }
    }

    private static byte[] Decode(string encoded)
    {
        var bytes = Base64Url.DecodeFromChars(encoded);
        if (Base64Url.EncodeToString(bytes) != encoded) throw new FormatException();
        return bytes;
    }

    /// <summary>Checks a saved license locally with an independently pinned raw Ed25519 public key.</summary>
    public Access? VerifyOffline(string publicKey, string license, string instanceId, DateTimeOffset now)
    {
        try
        {
            var parts = license.Split('.', 2);
            if (!ValidContext || parts.Length != 2 || publicKey.Length != 43 || parts[1].Length != 86) return null;
            var key = Decode(publicKey);
            var sig = Decode(parts[1]);
            var payload = Decode(parts[0]);
            Ed25519Verifier verify = verifyEd25519 ?? OpenSsl.Verify;
            if (key.Length != 32 || sig.Length != 64 || !verify(key, Encoding.ASCII.GetBytes(parts[0]), sig)) return null;

            var claims = JsonSerializer.Deserialize<Claims>(payload, Json);
            var hash = SHA256.HashData(Encoding.UTF8.GetBytes($"{instanceId}:{fingerprint}"));
            long seconds = now.ToUnixTimeSeconds();
            if (claims is not { V: 1 } || !Matches(claims, instanceId) || claims.FingerprintHash != Convert.ToHexStringLower(hash) ||
                claims.Iat <= 0 || seconds < claims.Iat || seconds >= claims.Exp || claims.Exp - claims.Iat > 30 * 86400 ||
                claims.Exp > claims.PaidUntil?.ToUnixTimeSeconds()) return null;
            return claims;
        }
        catch (Exception e) when (e is FormatException or JsonException or CryptographicException) { return null; }
    }

    public void Dispose() => http.Dispose();
}
