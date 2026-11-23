import { createExecutionContext, env } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../src/index";
import { clientIp, seedCatalog, seedSeller } from "./helpers";

const apiOrigin = env.API_ORIGIN;
const storefront = "https://shop.example.test";
const telemetryPath = "/app/account/sign-in-diagnostics";

function fixture() {
  const points: (AnalyticsEngineDataPoint | undefined)[] = [];
  function post(path: string, body: unknown, origin = apiOrigin) {
    return worker.fetch(
      new Request(apiOrigin + path, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "CF-Connecting-IP": clientIp(),
        },
        body: JSON.stringify(body),
      }),
      { ...env, SIGN_IN_METRICS: { writeDataPoint: (point) => points.push(point) } },
      createExecutionContext(),
    );
  }
  return { points, post };
}

it("correlates an empty storefront code with the browser report without recording the request", async () => {
  const seller = await seedSeller();
  const { brand } = await seedCatalog(seller, "-diagnostics");
  await env.DB.prepare("UPDATE brands SET embed_origins = ? WHERE id = ?")
    .bind(JSON.stringify([storefront]), brand.id)
    .run();
  const { points, post } = fixture();
  const exchange = await post(
    `/app/account/${brand.id}/browser-session`,
    { operation: "browserSession.exchange", input: { code: "" } },
    storefront,
  );
  expect(exchange.status).toBe(400);
  expect(exchange.headers.get("set-cookie")).toBeNull();
  const body = await exchange.json<{ error: { code: string }; sign_in_attempt: string }>();
  expect(body.error.code).toBe("invalid_input");
  expect(body.sign_in_attempt).toMatch(/^[0-9a-f-]{36}$/);
  expect(
    (
      await post(telemetryPath, {
        attempt: body.sign_in_attempt,
        transport: "storefront",
        failure: "empty_code",
        status: 400,
      })
    ).status,
  ).toBe(204);
  expect(points).toEqual([
    {
      indexes: [body.sign_in_attempt],
      blobs: ["worker", "storefront", "invalid_input"],
      doubles: [400],
    },
    {
      indexes: [body.sign_in_attempt],
      blobs: ["browser", "storefront", "empty_code"],
      doubles: [400],
    },
  ]);
});

it("keeps the hosted response body and records only the allowlisted failure", async () => {
  const { points, post } = fixture();
  const exchange = await post("/v1/account/sessions", { code: "sample-invalid-code" });
  expect(exchange.status).toBe(401);
  const attempt = exchange.headers.get("X-Ownkey-Sign-In-Attempt");
  expect(attempt).toMatch(/^[0-9a-f-]{36}$/);
  expect(await exchange.json()).toEqual({
    error: {
      code: "invalid_code",
      message: "This sign-in link is used or expired; ask for a new one",
    },
  });
  expect(points).toEqual([
    { indexes: [attempt], blobs: ["worker", "bearer", "invalid_code"], doubles: [401] },
  ]);
});

it("rejects extra fields, untrusted origins and oversized browser reports", async () => {
  const { points, post } = fixture();
  const report = {
    attempt: crypto.randomUUID(),
    transport: "storefront",
    failure: "network",
    status: null,
  };
  expect((await post(telemetryPath, { ...report, code: "sample-secret" })).status).toBe(400);
  expect((await post(telemetryPath, report, storefront)).status).toBe(403);
  expect((await post(telemetryPath, { ...report, extra: "a".repeat(512) })).status).toBe(413);
  expect((await post(telemetryPath, report)).status).toBe(204);
  expect(points).toEqual([
    { indexes: [report.attempt], blobs: ["browser", "storefront", "network"], doubles: [0] },
  ]);
});
