import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "../src/main.ts";

async function invoke(args, { env = {}, config = null, response = {} } = {}) {
  const requests = [];
  let stdout = "";
  let stderr = "";
  const code = await run([...args, "--json"], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    env,
    readConfig: async () => config,
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json(response);
    },
  });
  return { code, stdout, stderr, requests };
}

test("validates a buyer key without a seller key", async () => {
  const result = await invoke(["licenses", "validate", "prd_example", "--key", "synthetic"], {
    env: { OWNKEY_API_URL: "https://ownkey.example" },
    response: { valid: false },
  });
  assert.equal(result.stderr, "");
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { valid: false });
  assert.equal(result.requests.length, 1);
  const [request] = result.requests;
  assert.equal(request.url, "https://ownkey.example/v1/products/prd_example/licenses/validate");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("authorization"), null);
  assert.deepEqual(await request.json(), { key: "synthetic" });
});

test("checks for updates without a buyer or seller key", async () => {
  const result = await invoke(["releases", "check-update", "prd_example"]);
  assert.equal(result.stderr, "");
  assert.equal(result.code, 0);
  assert.equal(result.requests.length, 1);
  const [request] = result.requests;
  assert.equal(request.url, "https://api.ownkey.dev/v1/products/prd_example/update");
  assert.equal(request.headers.get("authorization"), null);
});

test("requires a seller key before sending a seller command", async () => {
  const result = await invoke(["brands", "list"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /^error no_key:/);
  assert.deepEqual(result.requests, []);
});

test("sends the configured seller key with generated commands", async () => {
  const config = { url: "https://ownkey.example", key: "ok_test_synthetic" };
  for (const args of [
    ["brands", "list"],
    ["licenses", "validate", "prd_example", "--key", "synthetic"],
  ]) {
    const result = await invoke(args, { config });
    assert.equal(result.stderr, "");
    assert.equal(result.code, 0);
    assert.equal(result.requests.length, 1);
    assert.equal(result.requests[0].headers.get("authorization"), "Bearer ok_test_synthetic");
    assert.equal(new URL(result.requests[0].url).origin, config.url);
  }
});
