// Run against the unzipped CLI build, not the source modules. See README.md.
import assert from "node:assert/strict";
import nock from "nock";
import { handler } from "./extracted/zapierwrapper.js";

nock.disableNetConnect();
const mode = process.argv[2];
assert.ok(mode === "test" || mode === "live");
const host = mode === "test" ? "https://api-staging.ownkey.dev" : "https://api.ownkey.dev";
const authData = { api_key: `ok_${mode}_${"a".repeat(32)}` };
const targetUrl = "https://hooks.zapier.com/hooks/standard/9912/for-tests-only/";
const email = "mapped-input@example.invalid";
const marker = "unexpected-response-field";
const logs = [];

async function execute(method, bundle) {
  try {
    const result = await handler({
      command: "execute",
      method,
      environment: { OWNKEY_ENVIRONMENT: mode },
      bundle: { authData, ...bundle },
      customLogger: (message, data) => logs.push([message, data]),
    });
    return result.results;
  } catch (error) {
    logs.push(error.message, error.stack);
    throw error;
  }
}

const api = nock(`${host}/v1/automation`, {
  reqheaders: { authorization: `Bearer ${authData.api_key}`, "content-type": "application/json" },
});
api.get("/connection").reply(200, { seller_name: "Studio", mode, scope: "automation_read" });
assert.deepEqual(await execute("authentication.test", {}), {
  seller_name: "Studio",
  environment: mode === "test" ? "Test" : "Live",
});

const subscribe = "triggers.license_created.operation.performSubscribe";
const body = { event: "license.created", target_url: targetUrl };
api.post("/hooks/subscribe", body).reply(201, { id: "whe_demo", target_url: targetUrl });
assert.deepEqual(await execute(subscribe, { targetUrl }), { id: "whe_demo" });

// The SDK normally appends the entire input bundle to authentication errors.
api.post("/hooks/subscribe", body).reply(401, { error: { message: marker } });
await assert.rejects(execute(subscribe, { targetUrl }), { name: "ExpiredAuthError" });
api.post("/find-customer", { email }).reply(401, {});
await assert.rejects(
  execute("searches.find_customer.operation.perform", { inputData: { email } }),
  {
    name: "ExpiredAuthError",
  },
);

api.post("/hooks/subscribe", body).reply(429, {}, { "Retry-After": "37" });
await assert.rejects(
  execute(subscribe, { targetUrl }),
  (error) => error.name === "ThrottledError" && JSON.parse(error.message).delay === 37,
);
const redirected = nock("https://other.example.invalid")
  .post("/hook")
  .reply(200, { id: "whe_bad" });
api
  .post("/hooks/subscribe", body)
  .reply(307, {}, { location: "https://other.example.invalid/hook" });
await assert.rejects(execute(subscribe, { targetUrl }), { name: "AppError" });
assert.equal(redirected.isDone(), false);
api.done();
assert.ok(logs.some((entry) => entry[1]?.log_type === "http"));
for (const secret of [authData.api_key, targetUrl, email, marker]) {
  assert.ok(!JSON.stringify(logs).includes(secret), "Sensitive data reached the SDK log or error");
}
