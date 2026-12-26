import assert from "node:assert/strict";
import { json } from "node:stream/consumers";
import test from "node:test";
import app from "../index.js";

const authData = { api_key: `ok_live_${"a".repeat(32)}` };
const product = { brand_id: "brd_other", product_id: "prd_2" };
const order = {
  source: "Shopify",
  store_id: "store-A",
  order_id: "00042",
  line_id: "2",
  subscription_id: "S-2",
};
const time = { occurred_at: "2028-02-29T23:45:00+03:00" };
const change = { ...time, operation_id: "change-91" };
const license = { license_id: "lic_second" };
const email = { email: "example+buyer@example.invalid" };
const targetUrl = "https://hooks.zapier.com/1234/synthetic";

function transport(data, status = 200) {
  const calls = [];
  return {
    calls,
    errors: {
      Error,
      ThrottledError: class extends Error {},
      ExpiredAuthError: class extends Error {},
    },
    async request({ url, method, body, headers, redirect, raw }) {
      calls.push({ url, method, body: body && (await json(body)), headers, redirect, raw });
      if (data instanceof Error) throw data;
      return { status, json: async () => data };
    },
  };
}

test("authentication only reads the account, refuses the wrong mode and rejects general keys", async () => {
  const account = { seller_name: "Paper Studio", mode: "live", scope: "automation_read" };
  const z = transport({ ...account, key: "private" });
  assert.deepEqual(await app.authentication.test(z, { authData }), {
    seller_name: "Paper Studio",
    environment: "Live",
  });
  assert.deepEqual(z.calls, [
    {
      url: "https://api.ownkey.dev/v1/automation/connection",
      method: "GET",
      body: undefined,
      headers: { Authorization: `Bearer ${authData.api_key}`, "Content-Type": "application/json" },
      redirect: "error",
      raw: true,
    },
  ]);
  await assert.rejects(
    app.authentication.test(z, { authData: { api_key: "ok_test_sample" } }),
    /Reconnect/,
  );
  assert.equal(z.calls.length, 1);
  for (const scope of ["read", "admin", "proxy"]) {
    await assert.rejects(
      app.authentication.test(transport({ ...account, scope }), { authData }),
      /dedicated/,
    );
  }
  await assert.rejects(app.authentication.test(transport({}, 401), { authData }), /revoked/);
});

test("a private test version reads its environment at execution and never sends a live key", async (t) => {
  const previous = process.env.OWNKEY_ENVIRONMENT;
  t.after(() => {
    if (previous === undefined) delete process.env.OWNKEY_ENVIRONMENT;
    else process.env.OWNKEY_ENVIRONMENT = previous;
  });
  process.env.OWNKEY_ENVIRONMENT = "test";
  const z = transport({ seller_name: "Test Shop", mode: "test", scope: "automation_write" });
  await assert.rejects(app.authentication.test(z, { authData }), /Reconnect/);
  assert.equal(z.calls.length, 0);
  const testKey = `ok_test_${"b".repeat(32)}`;
  assert.deepEqual(await app.authentication.test(z, { authData: { api_key: testKey } }), {
    seller_name: "Test Shop",
    environment: "Test",
  });
  assert.equal(z.calls[0].url, "https://api-staging.ownkey.dev/v1/automation/connection");
});

test("dependent choices send only parent IDs, the filter and cursor, even for identical names", async () => {
  const plan = app.creates.create_license.operation.inputFields.find(
    (field) => field.key === "plan_id",
  );
  const z = transport({
    items: [
      { id: "pln_a", name: "Équipe" },
      { id: "pln_b", name: "Équipe" },
    ],
    next: "p3",
  });
  assert.deepEqual(await plan.choices.perform(z, { authData, inputData: { brand_id: "brd_a" } }), {
    results: [],
    paging_token: null,
  });
  assert.equal(z.calls.length, 0);
  const options = await plan.choices.perform(z, {
    authData,
    inputData: { ...product, ...email },
    meta: { search: "Éq", paging_token: "p2" },
  });
  assert.deepEqual(z.calls[0].body, { kind: "plan", ...product, query: "Éq", cursor: "p2" });
  assert.deepEqual(options, {
    results: [
      { id: "pln_a", label: "Équipe (pln_a)" },
      { id: "pln_b", label: "Équipe (pln_b)" },
    ],
    paging_token: "p3",
  });
});

const inputs = {
  find_customer: email,
  find_license: order,
  find_activation: { ...license, ...product, site_url: "https://example.invalid/subsite" },
  find_release: { ...product, version: "2.1.0" },
  find_release_asset: { release_id: "rel_9", filename: "example.zip" },
  list_license_entitlements: license,
  create_customer: email,
  create_license: { ...order, ...product, ...email, ...time, plan_id: "pln_b", send_email: false },
  renew_license: { ...license, ...time, invoice_id: "INV-322" },
  suspend_license: { ...license, ...change },
  reinstate_license: { ...license, ...change },
  update_license_limit: { ...license, ...change, activation_limit: 0, unlimited: false },
  deactivate_site: { ...product, ...change, activation_id: "act_3" },
};

for (const [key, input] of Object.entries(inputs)) {
  test(`${key}: maps the public inputs without echoing private fields or changing references`, async () => {
    const search = app.searches[key];
    const { perform, sample } = (search ?? app.creates[key]).operation;
    const row = {
      ...sample,
      key: "private",
      download_link: "private",
      fingerprint_hash: "private",
    };
    if (row.products) row.products = row.products.map((p) => ({ ...p, key: "private" }));
    const z = transport(search ? { items: [row] } : row);
    const bundle = { authData, inputData: { ...input, key: "private", seller_id: "sel_other" } };
    assert.deepEqual(await perform(z, bundle), search ? [sample] : sample);
    assert.deepEqual(z.calls[0].body, input);
    if (search) assert.deepEqual(await perform(transport({ items: [] }), bundle), []);
  });
}

test("an ambiguous lookup or a conflict stops the Zap without echoing the provider's message", async () => {
  const { perform, sample } = app.searches.find_license.operation;
  const bundle = { authData, inputData: order };
  await assert.rejects(perform(transport({ items: [sample, sample] }), bundle), /More than one/);
  await assert.rejects(
    perform(transport({ error: { code: "ambiguous_license", message: targetUrl } }, 409), bundle),
    (error) => error.message.includes("line item") && !error.message.includes(targetUrl),
  );
  await assert.rejects(
    perform(transport(new Error(targetUrl)), bundle),
    (error) => error.message.includes("same references") && !error.message.includes(targetUrl),
  );
});

const notification = {
  authData,
  subscribeData: { id: "whe_1" },
  cleanedRequest: { delivery_id: "whd_3", license_id: "lic_forged" },
};
test("an instant trigger resolves only its own subscription and never trusts an inbound record", async () => {
  const trigger = app.triggers.license_created.operation;
  const bundle = { ...notification, inputData: product, targetUrl };
  const z = transport({ id: "whe_1", target_url: targetUrl });
  assert.deepEqual(await trigger.performSubscribe(z, bundle), { id: "whe_1" });
  assert.deepEqual(z.calls[0].body, {
    event: "license.created",
    ...product,
    target_url: targetUrl,
  });
  await trigger.performUnsubscribe(z, bundle);
  assert.deepEqual(z.calls[1].body, { id: "whe_1" });
  for (const url of [
    "http://hooks.zapier.com/a/b",
    "https://hooks.zapier.com.evil.invalid/a/b",
    "https://hooks.zapier.com@evil.invalid/a/b",
    `${targetUrl}?next=x`,
  ]) {
    await assert.rejects(trigger.performSubscribe(z, { ...bundle, targetUrl: url }), /callback/);
  }
  for (const delivery_id of [null, ["whd_fake"], "../any"]) {
    assert.deepEqual(await trigger.perform(z, { ...bundle, cleanedRequest: { delivery_id } }), []);
  }
  assert.equal(z.calls.length, 2);
  await assert.rejects(
    trigger.perform(transport({ items: [trigger.sample] }), bundle),
    /unexpected/,
  );
  assert.deepEqual(await trigger.perform(transport({ items: [] }), bundle), []);
});

for (const { key, operation } of Object.values(app.triggers)) {
  test(`${key}: live mapping and editor list expose the same fields`, async () => {
    const row = { ...operation.sample, id: "evt_fresh", ...product };
    const z = transport({ items: [{ ...row, target_url: targetUrl, key: "private" }] });
    assert.deepEqual(await operation.perform(z, notification), [row]);
    assert.deepEqual(z.calls[0].body, { delivery_id: "whd_3", id: "whe_1" });
    assert.deepEqual(await operation.performList(z, notification), [row]);
    assert.deepEqual(z.calls[1].body, { event: key.replace("_", ".") });
    assert.deepEqual(await operation.performList(transport({ items: [] }), notification), []);
  });
}
