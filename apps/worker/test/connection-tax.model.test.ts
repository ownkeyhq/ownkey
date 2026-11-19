import { env } from "cloudflare:test";
import { registry, runOp } from "@ownkey/core";
import { beforeAll, expect, it, vi } from "vitest";
import { backgroundContext } from "../src/background";
import { explore } from "./explore";
import { api, createFixtureConnection, type Seller, seedSeller } from "./helpers";

const storeId = "00000000-0000-4000-8000-000000000001";
const originalToken = "synthetic_polar_model_original";
const rotatedToken = "synthetic_polar_model_replacement";
let seller: Seller;
let connection: string;
let credentials: string;

beforeAll(async () => {
  seller = await seedSeller();
  const brand = await api(seller.admin, "POST", "/v1/brands", {
    slug: "connection-model",
    name: "Connection model",
  });
  const created = await createFixtureConnection(seller.admin, {
    brand: brand.body.id,
    store_id: storeId,
    provider: "polar",
    mode: "sandbox",
    api_key: originalToken,
  });
  expect(created.status, created.text).toBe(200);
  connection = created.body.id;
  credentials = (await connectionState()).credentials;
});

async function connectionState() {
  const row = await env.DB.prepare("SELECT tax_behavior, credentials FROM connections WHERE id = ?")
    .bind(connection)
    .first<{ tax_behavior: string | null; credentials: string }>();
  if (!row) throw new Error("Missing connection fixture");
  return row;
}

function response(behavior?: string) {
  return Response.json({ id: storeId, name: "Fixture", default_tax_behavior: behavior });
}

it("keeps the last successful policy through repeat checks, failures and credential rotation", async () => {
  const provider = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected fetch"));
  const ctx = { ...backgroundContext(env, seller.sellerId, () => {}), fetch: provider };
  const testConnection = () => runOp(registry, ctx, "connections.test", { connection });
  const result = await explore(async () => {
    await env.DB.prepare("UPDATE connections SET tax_behavior = NULL, credentials = ? WHERE id = ?")
      .bind(credentials, connection)
      .run();
    let expected: string | null = null;
    let actual: string | null = null;
    let rotated = false;

    const finish = async (body: () => Response, ok: boolean, policy: string | null) => {
      provider.mockImplementationOnce(async () => body());
      const check = await testConnection();
      expect(check).toMatchObject({ ok: true, data: { ok } });
      expected = policy;
      actual = (await connectionState()).tax_behavior;
    };

    return {
      steps: {
        "read location": () => finish(() => response("location"), true, "location"),
        "read missing policy": () => finish(() => response(), true, null),
        "provider refuses": () =>
          finish(() => new Response(null, { status: 401 }), false, expected),
        "rotate during a pending check": async () => {
          let signalStart!: () => void;
          let signalReply!: () => void;
          const started = new Promise<void>((resolve) => {
            signalStart = resolve;
          });
          const reply = new Promise<void>((resolve) => {
            signalReply = resolve;
          });
          provider.mockImplementationOnce(async () => {
            signalStart();
            await reply;
            return response("inclusive");
          });
          const stale = testConnection();
          await started;
          try {
            const replaced = await runOp(registry, ctx, "connections.setCredentials", {
              connection,
              api_key: rotatedToken,
            });
            expect(replaced.ok).toBe(true);
            rotated = true;
            await finish(() => response("exclusive"), true, "exclusive");
          } finally {
            signalReply();
            await stale;
          }
          actual = (await connectionState()).tax_behavior;
        },
      },
      checks: {
        "policy equals the latest successful observation with current credentials": () =>
          actual === expected,
      },
      fingerprint: () => JSON.stringify({ expected, actual, rotated }),
    };
  }, 4);

  expect(result).toEqual({ ok: true, states: 5, paths: 21 });
});
