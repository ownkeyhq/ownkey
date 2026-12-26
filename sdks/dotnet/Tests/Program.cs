using System.Net;
using System.Text.Json.Nodes;
using Ownkey;

const string pin = "l-LIz8EVkML-WamN7Bg1-BEjxhpePGuezxkDK0Am4yU";
const string license = "eyJ2IjoxLCJwcm9kdWN0X2lkIjoicHJkX2RlbW8iLCJwbGFuX2lkIjoicGxuX3RlYW0iLCJpbnN0YW5jZV9pZCI6ImQwMzBiODcyLTQyMDAtNGQ2ZC1iMjczLTI5ODFiMDNjYTkzMiIsImZlYXR1cmVzIjpbImV4cG9ydC5wZGYiLCJzeW5jIl0sInBhaWRfdW50aWwiOm51bGwsInRyaWFsIjpmYWxzZSwiZmluZ2VycHJpbnRfaGFzaCI6IjgwNjZmNTljOTFjMzk1MTMxOTlhZjQ1ZmJjODMwNDE4MGU0ZWY2ZDRlMzYwMWI0ZDY3Y2U1NTQ4ZmEwYjgyOWYiLCJpYXQiOjE3OTk5OTk0MDAsImV4cCI6MTgwMDAwMzYwMH0.CEPsIqa8x91gLv7jlj47iK3X4EzZqca2MjWaOGT-jt19PRFNr30MsW225ZZM2l64pzKmjWtGMe3KfzezNxPYAA";
const string instance = "d030b872-4200-4d6d-b273-2981b03ca932";
const string fingerprint = "demo-Installation-42";
const string product = "prd_demo";
var now = DateTimeOffset.FromUnixTimeSeconds(1800000000);
var origin = new Uri("https://example.invalid");
using var client = new Client(origin, product, fingerprint, handler: new DeviceApi());

static void Assert(bool condition, string scenario)
{
    if (!condition) throw new Exception(scenario);
}

foreach (int offset in new[] { -600, 0, 3599 })
{
    var access = client.VerifyOffline(pin, license, instance, now.AddSeconds(offset));
    Assert(access is { PlanId: "pln_team", Features: ["export.pdf", "sync"] }, "disconnected launch");
}
Assert(client.VerifyOffline(pin, license, instance, now.AddSeconds(-601)) is null, "not yet issued");
Assert(client.VerifyOffline(pin, license, instance, now.AddSeconds(3600)) is null, "expired");
Assert(client.VerifyOffline(pin, license, "other", now) is null, "instance");
Assert(client.VerifyOffline("a" + pin[1..], license, instance, now) is null, "key");
Assert(client.VerifyOffline(pin, license.Replace(".C", ".D"), instance, now) is null, "tamper");
Assert(client.VerifyOffline(pin, license + "=", instance, now) is null, "padding");
Assert(client.VerifyOffline(pin, "bad.token", instance, now) is null, "encoding");
using var otherProduct = new Client(origin, "other", fingerprint);
using var otherInstallation = new Client(origin, product, fingerprint.ToLowerInvariant());
Assert(otherProduct.VerifyOffline(pin, license, instance, now) is null, "product");
Assert(otherInstallation.VerifyOffline(pin, license, instance, now) is null, "fingerprint");
Console.WriteLine("PASS offline license and rejection cases");

var challenge = await client.StartAsync();
Assert(challenge is { UserCode: "ABC", Interval: 5 }, "challenge");
Assert(await client.PollAsync(challenge.DeviceCode) is null, "pending");
var device = await client.PollAsync(challenge.DeviceCode) ?? throw new Exception("approved");
Assert(await client.ActivateAsync("test") == device, "key exchange");
var result = await client.CheckAsync(device);
Assert(result is { Trial: true, OfflineLicense: "saved", Features: [] }, "features");
try { await client.CheckAsync(device); throw new Exception("accepted a trial without an end"); }
catch (System.Text.Json.JsonException) { }
await client.DeactivateAsync(device);
try { await client.CheckAsync(device); throw new Exception("expected refusal"); }
catch (ApiException e) when (e.Status == HttpStatusCode.Forbidden && e.Code == "invalid_device") { }
try { await client.CheckAsync(device); throw new Exception("expected network failure"); }
catch (TransportException) { }
Console.WriteLine("PASS start, poll, activate, check, deactivate, refusal and disconnect");

sealed class DeviceApi : HttpMessageHandler
{
    private const string Credential = """{"device_token":"token","instance_id":"i"}""";
    private readonly Queue<(string Action, string Body, int Status, string Response)> steps = new([
        ("start", "{}", 200, """{"user_code":"ABC","device_code":"code","verification_uri":"https://example.invalid","interval":5,"expires_at":"2027-01-01T00:00:00Z"}"""),
        ("poll", """{"device_code":"code"}""", 409, """{"error":{"code":"authorization_pending"}}"""),
        ("poll", """{"device_code":"code"}""", 200, Credential),
        ("activate", """{"key":"test"}""", 200, Credential),
        ("check", """{"device_token":"token"}""", 200, """{"instance_id":"i","product_id":"prd_demo","plan_id":"p","features":[],"paid_until":"2027-02-01T00:00:00Z","trial":true,"offline_license":"saved"}"""),
        ("check", """{"device_token":"token"}""", 200, """{"instance_id":"i","product_id":"prd_demo","plan_id":"p","features":[],"paid_until":null,"trial":true,"offline_license":"saved"}"""),
        ("deactivate", """{"device_token":"token"}""", 200, """{"deactivated":true}"""),
        ("check", """{"device_token":"token"}""", 403, """{"error":{"code":"invalid_device"}}""")
    ]);

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        if (!steps.TryDequeue(out var step)) throw new HttpRequestException(HttpRequestError.ConnectionError);
        var expected = JsonNode.Parse(step.Body)!;
        expected["fingerprint"] = "demo-Installation-42";
        var actual = JsonNode.Parse(await request.Content!.ReadAsStringAsync(ct));
        if (request.Method != HttpMethod.Post || request.Headers.Authorization != null ||
            request.RequestUri?.PathAndQuery != "/v1/products/prd_demo/devices/" + step.Action || !JsonNode.DeepEquals(expected, actual))
            throw new Exception($"Unexpected {step.Action} request");
        return new HttpResponseMessage((HttpStatusCode)step.Status) { Content = new StringContent(step.Response) };
    }
}
