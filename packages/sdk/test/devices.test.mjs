import assert from "node:assert/strict";
import test from "node:test";
import { createDeviceClient, DeviceError, verifyOfflineLicense } from "@ownkeyhq/sdk/devices";

const context = {
  publicKey: "l-LIz8EVkML-WamN7Bg1-BEjxhpePGuezxkDK0Am4yU",
  productId: "prd_demo",
  instanceId: "d030b872-4200-4d6d-b273-2981b03ca932",
  fingerprint: "demo-Installation-42",
  now: 1800000000,
};
const license =
  "eyJ2IjoxLCJwcm9kdWN0X2lkIjoicHJkX2RlbW8iLCJwbGFuX2lkIjoicGxuX3RlYW0iLCJpbnN0YW5jZV9pZCI6ImQwMzBiODcyLTQyMDAtNGQ2ZC1iMjczLTI5ODFiMDNjYTkzMiIsImZlYXR1cmVzIjpbImV4cG9ydC5wZGYiLCJzeW5jIl0sInBhaWRfdW50aWwiOm51bGwsInRyaWFsIjpmYWxzZSwiZmluZ2VycHJpbnRfaGFzaCI6IjgwNjZmNTljOTFjMzk1MTMxOTlhZjQ1ZmJjODMwNDE4MGU0ZWY2ZDRlMzYwMWI0ZDY3Y2U1NTQ4ZmEwYjgyOWYiLCJpYXQiOjE3OTk5OTk0MDAsImV4cCI6MTgwMDAwMzYwMH0.CEPsIqa8x91gLv7jlj47iK3X4EzZqca2MjWaOGT-jt19PRFNr30MsW225ZZM2l64pzKmjWtGMe3KfzezNxPYAA";

const options = {
  baseUrl: "https://api.example.test/",
  productId: context.productId,
  fingerprint: context.fingerprint,
};
const session = { device_token: "private token", instance_id: context.instanceId };
const access = {
  product_id: context.productId,
  plan_id: "pln_team",
  instance_id: context.instanceId,
  features: ["export.pdf", "sync"],
  paid_until: null,
  trial: false,
  offline_license: license,
};

test("rule-21: all five operations send credentials only in the JSON body", async () => {
  const challenge = {
    user_code: "SHOW-ME",
    device_code: "private code",
    verification_uri: "https://account.example.test/?device=1",
    expires_at: "2027-01-01T00:00:00Z",
    interval: 5,
  };
  const requests = [];
  const replies = [challenge, session, session, access, { deactivated: true }];
  const devices = createDeviceClient({
    ...options,
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json(replies.shift());
    },
  });
  assert.deepEqual(await devices.start(), challenge);
  assert.deepEqual(await devices.poll(challenge.device_code), session);
  assert.deepEqual(await devices.activate("user key"), session);
  assert.deepEqual(await devices.check(session.device_token), access);
  assert.deepEqual(await devices.deactivate(session.device_token), { deactivated: true });

  for (const [action, fields] of [
    ["start", {}],
    ["poll", { device_code: challenge.device_code }],
    ["activate", { key: "user key" }],
    ["check", { device_token: session.device_token }],
    ["deactivate", { device_token: session.device_token }],
  ]) {
    const request = requests.shift();
    assert.equal(request.url, `https://api.example.test/v1/products/prd_demo/devices/${action}`);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("content-type"), "application/json");
    assert.equal(request.headers.has("authorization"), false);
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "manual");
    assert.deepEqual(await request.json(), { fingerprint: context.fingerprint, ...fields });
  }
  assert.equal(requests.length, 0);
});

test("rule-21: only 409 authorization_pending allows another poll", async () => {
  for (const [status, code, pending] of [
    [409, "authorization_pending", true],
    [409, "conflict", false],
    [403, "invalid_device_code", false],
  ]) {
    const devices = createDeviceClient({
      ...options,
      fetch: async () => Response.json({ error: { code, message: "Wait or restart" } }, { status }),
    });
    await assert.rejects(devices.poll("code"), (error) => {
      assert.ok(error instanceof DeviceError);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      assert.equal(error.pending, pending);
      assert.equal(error.message, "Wait or restart");
      return true;
    });
  }
});

test("rule-22: no cached fallback on refusal, bad response or transport failure", async () => {
  const replies = [
    Response.json(access),
    Response.json({ error: { code: "denied", message: "Released" } }, { status: 403 }),
    new Response("Unavailable", { status: 503 }),
    Response.json({ ...access, product_id: "other" }),
    new Response("{}"),
  ];
  const devices = createDeviceClient({
    ...options,
    fetch: async () => {
      const next = replies.shift();
      if (!next) throw new TypeError("offline");
      return next;
    },
  });
  assert.deepEqual(await devices.check(session.device_token), access);
  for (const [status, code] of [
    [403, "denied"],
    [503, "http_503"],
    [200, "invalid_response"],
    [200, "invalid_response"],
    [0, "network"],
  ]) {
    await assert.rejects(devices.check(session.device_token), { status, code });
  }
});

test("rule-22: the shared Ed25519 license verifies offline, including exactly at iat", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected request"));
  const claims = await verifyOfflineLicense(license, context);
  assert.deepEqual(claims.features, access.features);
  assert.equal(claims.plan_id, access.plan_id);
  assert.equal(claims.trial, false);
  assert.equal(claims.paid_until, null);
  assert.equal(claims.exp, 1800003600);
  assert.deepEqual(await verifyOfflineLicense(license, { ...context, now: 1799999400 }), claims);
  assert.equal(network.mock.callCount(), 0);
});

test("rule-22: rejects wrong pin, product, instance, device, early use and expiry", async () => {
  for (const change of [
    { publicKey: `A${context.publicKey.slice(1)}` },
    { productId: "prd_other" },
    { instanceId: "another" },
    { fingerprint: context.fingerprint.toLowerCase() },
    { now: 1799999399 },
    { now: 1800003600 },
    { now: Number.NaN },
  ]) {
    await assert.rejects(verifyOfflineLicense(license, { ...context, ...change }), {
      code: "invalid_offline_license",
    });
  }
});

test("rule-22: rejects edited claims, tampered signatures and noncanonical encodings", async () => {
  const [payload, signature] = license.split(".");
  const claims = JSON.parse(Buffer.from(payload, "base64url"));
  claims.features.push("admin");
  const edited = Buffer.from(JSON.stringify(claims)).toString("base64url");
  for (const malformed of [
    `${edited}.${signature}`,
    `${payload}.A${signature.slice(1)}`,
    `${license.slice(0, -1)}B`,
    `${license}=`,
    `${license}.`,
    payload,
  ]) {
    await assert.rejects(verifyOfflineLicense(malformed, context), {
      code: "invalid_offline_license",
    });
  }
});
