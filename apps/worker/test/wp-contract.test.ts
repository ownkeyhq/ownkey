import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import intendedJson from "./fixtures/wp-intended.json";
import { api, clientIp, type Json, origin, upload } from "./helpers";
import { seedLicense, seedWorld, type World } from "./lemonsqueezy";

// The requests the Pro plugins send and what plugins-api answered, recorded by
// scripts/record-fixtures.mjs from the live hosts.
const recorded = Object.values(
  import.meta.glob<Json>("./fixtures/wp/*.json", { eager: true, import: "default" }),
).sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));

const intended: Record<string, { status: number; body: Json; why: string }> = intendedJson;

const names: Record<string, string> = {
  "lazy-blocks-pro": "Lazy Blocks Pro",
  "ghost-kit-pro": "Ghost Kit Pro",
  "visual-portfolio-pro": "Visual Portfolio Pro",
};

let world: World;
const products: Record<string, string> = {};
const keys: Record<string, string> = {};

async function product(slug: string): Promise<string> {
  if (slug === "lazy-blocks-pro") return world.product.id;
  const brand = (await api(world.seller.read, "GET", "/v1/brands")).body.brands[0].id;
  const res = await api(world.seller.admin, "POST", "/v1/products", {
    brand,
    slug,
    name: names[slug],
    kind: "plugin",
  });
  await api(world.seller.admin, "POST", "/v1/plans", {
    product: res.body.id,
    name: "Personal",
    activation_limit: 1,
    interval: "year",
  });
  return res.body.id;
}

beforeAll(async () => {
  world = await seedWorld();
  for (const slug of Object.keys(names)) {
    products[slug] = await product(slug);
    const version = recorded.find((f) => f.product === slug && f.response.body?.version)?.response
      .body.version;
    if (!version) continue;
    const rel = await api(world.seller.admin, "POST", "/v1/releases", {
      product: products[slug],
      version,
    });
    await upload(world.seller.admin, rel.body.id, `${slug}.zip`, new TextEncoder().encode(slug));
  }
  keys["<LSQ_KEY>"] = (
    await seedLicense(world, {
      key: "3F2504E0-4F89-41D3-9A0C-0305E82C3301",
      plan: world.agency,
      limit: null,
    })
  ).key;
  keys["<EDD_KEY>"] = (await seedLicense(world, { key: "0123456789abcdef0123456789abcdef" })).key;
  keys["<LSQ_EXPIRED_KEY>"] = (
    await seedLicense(world, {
      key: "9B2E1C3D-0A4F-4B6E-8D7C-1A2B3C4D5E6F",
      paidUntil: "2025-01-01T00:00:00.000Z",
    })
  ).key;
  keys["<LSQ_DISABLED_KEY>"] = (
    await seedLicense(world, { key: "7A6B5C4D-3E2F-4A1B-9C8D-7E6F5A4B3C2D", disabled: true })
  ).key;
  const full = await seedLicense(world, { key: "1E2D3C4B-5A6F-4E7D-8C9B-0A1B2C3D4E5F", limit: 1 });
  keys["<LSQ_FULL_KEY>"] = full.key;
  await api(null, "POST", `/v1/products/${world.product.id}/licenses/activate`, {
    key: full.key,
    site_url: "https://already-active.example.com",
  });
  keys["<INVALID_UUID_KEY>"] = "C56A4180-65AA-42EC-A945-5FD21DEC0538";
  keys["<INVALID_EDD_KEY>"] = "fedcba9876543210fedcba9876543210";
});

function fill(value: Json, instances: string[]): Json {
  let text = JSON.stringify(value);
  for (const [placeholder, key] of Object.entries(keys)) text = text.replaceAll(placeholder, key);
  text = text.replace(/<INSTANCE_ID_(\d+)>/g, (_, n) => instances[Number(n) - 1] ?? "none");
  return JSON.parse(text);
}

function matches(expected: Json, actual: Json): boolean {
  if (expected === "<INSTANCE_ID>") return typeof actual === "string" && actual !== "";
  if (expected === "<DOWNLOAD_LINK>") {
    return typeof actual === "string" && actual.startsWith(`${origin}/download/`);
  }
  if (typeof expected !== "object" || expected === null) return expected === actual;
  if (typeof actual !== "object" || actual === null) return false;
  const a = Object.keys(expected).sort();
  const b = Object.keys(actual).sort();
  return a.join() === b.join() && a.every((k) => matches(expected[k], actual[k]));
}

describe("rule-13: /wp/v1 keeps plugins-api's request and response shapes", () => {
  it("covers activate, deactivate and update for Lemon Squeezy, EDD, no and invalid keys", () => {
    const covered = new Set(recorded.map((f) => `${f.endpoint} ${f.key}`));
    for (const endpoint of ["activate", "deactivate", "update"]) {
      for (const key of ["lsq", "edd", "none", "invalid-uuid", "invalid-edd"]) {
        expect(covered.has(`${endpoint} ${key}`), `${endpoint} ${key}`).toBe(true);
      }
    }
  });

  it("answers every recorded request as plugins-api did, except where a rule says otherwise", async () => {
    const instances: string[] = [];
    const failures: string[] = [];
    for (const fixture of recorded) {
      const product = products[fixture.product as string];
      const request = fill(fixture.request, instances);
      const res = await SELF.fetch(`${origin}/wp/v1/${product}/${fixture.endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": clientIp() },
        body: typeof request?.raw === "string" ? request.raw : JSON.stringify(request),
      });
      const body = (await res.json()) as Json;
      if (fixture.endpoint === "activate" && fixture.key === "lsq" && body.instance_id) {
        instances.push(body.instance_id);
      }
      const want = intended[fixture.name] ?? {
        status: fixture.response.status,
        body: fill(fixture.response.body, instances),
      };
      if (res.status !== want.status || !matches(want.body, body)) {
        failures.push(
          `${fixture.name}: want ${want.status} ${JSON.stringify(want.body)}, got ${res.status} ${JSON.stringify(body)}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  it("keeps the intended differences pinned to fixtures that exist", () => {
    const present = new Set(recorded.map((f) => f.name));
    for (const name of Object.keys(intended)) expect(present.has(name), name).toBe(true);
  });

  it("refuses a production site past the limit in Lemon Squeezy's words (rule 2)", async () => {
    const res = await SELF.fetch(`${origin}/wp/v1/${world.product.id}/activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": clientIp() },
      body: JSON.stringify({
        license: keys["<LSQ_FULL_KEY>"],
        url: "https://second-site.example.com",
      }),
    });
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 400,
      body: { success: false, error: "This license key has reached the activation limit." },
    });
  });

  it("answers an unknown product like an unknown key", async () => {
    const post = async (action: string, body: Json) => {
      const res = await SELF.fetch(`${origin}/wp/v1/prd_unknown0000000000/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": clientIp() },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Json };
    };
    expect(await post("update", { license: "" })).toEqual({
      status: 200,
      body: { success: true, name: "", version: "", download_link: "" },
    });
    expect(
      await post("activate", { license: keys["<LSQ_KEY>"], url: "https://x.example.com" }),
    ).toEqual({
      status: 400,
      body: { success: false, error: "license_key not found." },
    });
    expect(await post("update", { license: keys["<LSQ_KEY>"] })).toEqual({
      status: 400,
      body: { success: false, error: "Invalid license_key" },
    });
  });
});
