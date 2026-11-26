import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { licenseForProduct } from "../../../packages/core/src/licenses/access";
import {
  activateMachine as activateDevice,
  activate as activateSite,
  deactivateMachine,
  deactivate as deactivateSite,
  findActivation,
} from "../../../packages/core/src/licenses/activations";
import { explore, type World as ModelWorld } from "./explore";
import { api, type Json } from "./helpers";
import { activations, seedLicense, seedWorld } from "./lemonsqueezy";

const limit = 2;
const freeSites = 2;
const sites: Record<string, string> = {
  A: "https://a.example.com",
  B: "https://www.b.example.com/",
  C: "https://c.example.com",
  L1: "http://localhost:8001",
  L2: "https://staging.example.org",
  L3: "https://site.test",
};
const production = new Set(["A", "B", "C"]);

describe("model: activation slots", () => {
  it("never exceeds the limit or the free-site cap; concurrent requests get exactly the free slots; a site keeps its instance_id", async () => {
    const world = await seedWorld();
    const url = (action: string) => `/v1/products/${world.product.id}/licenses/${action}`;
    const make = async (): Promise<ModelWorld> => {
      const license = await seedLicense(world, { limit, freeSites });
      const instance = new Map<string, string>();
      let active: { site: string; kind: string }[] = [];
      let unfair = false;
      let renamed = false;
      const activate = async (name: string) => {
        const res = await api(null, "POST", url("activate"), {
          key: license.key,
          site_url: sites[name],
        });
        if (res.status === 200) {
          const known = instance.get(name);
          if (known !== undefined && known !== res.body.instance_id) renamed = true;
          instance.set(name, res.body.instance_id);
        }
        return res.status;
      };
      let all = "";
      const read = async () => {
        const rows = await activations(license.id);
        all = rows
          .map(
            (r: Json) =>
              `${r.site_url_normalized}:${r.kind}:${r.deactivated_at === null ? "on" : "off"}`,
          )
          .sort()
          .join(",");
        active = rows
          .filter((r: Json) => r.deactivated_at === null)
          .map((r: Json) => ({ site: r.site_url_normalized, kind: r.kind }));
      };
      const steps: ModelWorld["steps"] = {};
      for (const name of Object.keys(sites)) {
        steps[`activate ${name}`] = async () => {
          await activate(name);
          await read();
        };
      }
      steps["deactivate A"] = async () => {
        await api(null, "POST", url("deactivate"), { key: license.key, site_url: sites.A });
        await read();
      };
      for (const pair of [
        ["A", "B"],
        ["B", "C"],
        ["L1", "L3"],
        ["C", "C"],
      ] as const) {
        steps[`${pair[0]} and ${pair[1]} at once`] = async () => {
          const kind = production.has(pair[0]) ? "production" : "free";
          const used = active.filter(
            (a) => (a.kind === "production") === (kind === "production"),
          ).length;
          const cap = kind === "production" ? limit : freeSites;
          const isActive = (n: string) =>
            active.some((a) => sites[n]?.includes(a.site.split("/")[0] as string));
          const fresh = [...new Set(pair)].filter((n) => !isActive(n)).length;
          const repeats = pair.filter(isActive).length;
          const statuses = await Promise.all(pair.map(activate));
          await read();
          const after = active.filter(
            (a) => (a.kind === "production") === (kind === "production"),
          ).length;
          if (after - used !== Math.min(fresh, cap - used)) unfair = true;
          if (statuses.filter((s) => s === 200).length < repeats) unfair = true;
        };
      }
      return {
        steps,
        checks: {
          "active production sites never exceed the limit": () =>
            active.filter((a) => a.kind === "production").length <= limit,
          "local and staging sites never exceed the free-site cap": () =>
            active.filter((a) => a.kind !== "production").length <= freeSites,
          "concurrent activations get exactly the free slots": () => !unfair,
          "one active row per site": () =>
            new Set(active.map((a) => a.site)).size === active.length,
          "a site keeps its instance_id across repeats and reactivation": () => !renamed,
        },
        fingerprint: () => all,
      };
    };
    const verdict = await explore(make, 4);
    expect(verdict).toEqual({ ok: true, states: expect.any(Number), paths: expect.any(Number) });
    expect(verdict.ok && verdict.states).toBeGreaterThan(60);
  }, 600_000);

  it("preserves one paid slot, a separate free slot, and machine identity through four events", async () => {
    const world = await seedWorld();
    const productId: string = world.product.id;
    const product = { id: productId, sellerId: world.seller.sellerId, name: world.product.name };
    const d1 = env.DB;
    const db = drizzle(d1);
    const now = new Date("2027-01-01T00:00:00.000Z");
    const seeded = await seedLicense(world, { limit: 1, freeSites: 1 });
    const license = await licenseForProduct(db, product, seeded.key);
    if (!license) throw new Error("Seeded license does not grant the fixture product");
    const reset = d1.prepare("DELETE FROM activations WHERE license_id = ?").bind(license.id);
    const verify = await explore(async () => {
      await reset.run();
      const identity = new Map<string, string>();
      let rows: Json[] = [];
      const site = (siteUrl: string) => activateSite(d1, license, productId, siteUrl, null, now);
      const active = () => rows.filter((row) => row.deactivated_at === null);
      const paid = (row: Json) => row.kind === "production" || row.kind === "machine";
      const paidSite = "paid.example.com";
      const activateMachine = async (label: string) => {
        const result = await activateDevice(d1, license, productId, label, now);
        if (result.ok) {
          const previous = identity.get(label);
          if (previous !== undefined) expect(result.activation.instance_id).toBe(previous);
          identity.set(label, result.activation.instance_id);
        } else {
          expect(result.reason).toBe("limit");
        }
        return result.ok;
      };
      const events = {
        "activate machine A": () => activateMachine("A"),
        "activate machine B": () => activateMachine("B"),
        "deactivate machine A": () =>
          deactivateMachine(d1, license, productId, { fingerprint: "A" }, now),
        "activate paid site": () => site(paidSite),
        "deactivate paid site": () =>
          deactivateSite(d1, license, productId, { siteUrl: paidSite }, now),
        "activate local site": () => site("localhost"),
        "activate staging site": () => site("staging.example.com"),
        "race paid site and machine A": async () => {
          const occupied = active().filter(paid);
          const [machineActivated, siteResult] = await Promise.all([
            activateMachine("A"),
            site(paidSite),
          ]);
          if (!siteResult.ok) expect(siteResult.reason).toBe("limit");
          if (occupied.length === 0) {
            expect(machineActivated).not.toBe(siteResult.ok);
          } else {
            expect(machineActivated).toBe(occupied[0]?.instance_id === identity.get("A"));
            expect(siteResult.ok).toBe(occupied[0]?.kind === "production");
          }
        },
      };
      const steps = Object.fromEntries(
        Object.entries(events).map(([name, run]) => [
          name,
          async () => {
            await run();
            rows = await activations(license.id);
          },
        ]),
      );
      return {
        steps,
        checks: {
          "one slot for paid sites and machines": () => active().filter(paid).length <= 1,
          "one separate slot for local and staging sites": () =>
            active().filter((row) => !paid(row)).length <= 1,
          "one row per machine across reactivation": () =>
            rows.filter((row) => row.kind === "machine").length === identity.size,
        },
        fingerprint: () =>
          rows
            .map((row) => {
              const label =
                row.kind === "machine"
                  ? [...identity].find(([, id]) => id === row.instance_id)?.[0]
                  : row.site_url_normalized;
              return `${label}:${row.deactivated_at === null}`;
            })
            .sort()
            .join(","),
      };
    }, 4);
    expect(verify).toEqual({ ok: true, states: expect.any(Number), paths: expect.any(Number) });
    expect(verify.ok && verify.states).toBeGreaterThan(20);
  });
});

it("model: Lemon ID releases keep the site until the last ID and retries preserve the resulting state", async () => {
  const world = await seedWorld();
  const product = {
    id: world.product.id,
    sellerId: world.seller.sellerId,
    name: world.product.name,
  };
  const d1 = env.DB;
  const seeded = await seedLicense(world, { limit: 1 });
  await d1
    .prepare("UPDATE licenses SET source = 'lemonsqueezy' WHERE id = ?")
    .bind(seeded.id)
    .run();
  const license = await licenseForProduct(drizzle(d1), product, seeded.key);
  if (!license) throw new Error("Missing test license");
  const now = new Date("2027-01-01T00:00:00Z");
  const siteUrl = "https://lemon-model.example.com";
  const ids = ["lemon-first", "lemon-second"];
  const verdict = await explore(async () => {
    await d1.prepare("DELETE FROM activations WHERE license_id = ?").bind(license.id).run();
    const activate = () => activateSite(d1, license, product.id, siteUrl, null, now);
    const initial = await activate();
    if (!initial.ok) throw new Error("Could not activate the fixture site");
    for (const id of ids) {
      await d1
        .prepare(`INSERT INTO lemon_instance_ids (id, seller_id, license_id, instance_id, activation_id)
        SELECT 'lai_' || ?, seller_id, license_id, ?, id FROM activations WHERE license_id = ?`)
        .bind(id, id, license.id)
        .run();
    }
    let expectedActive = true;
    const expectedIds = new Set(ids);
    let actualActive = true;
    let actualIds = ids;
    let storedIds = ids;
    let returnsCorrect = true;
    const read = async () => {
      actualActive = (await findActivation(d1, license, product.id, { siteUrl })) !== null;
      const rows = await Promise.all(
        ids.map(async (instanceId) => ({
          instanceId,
          active: (await findActivation(d1, license, product.id, { instanceId })) !== null,
        })),
      );
      const stored = await d1
        .prepare(
          "SELECT instance_id FROM lemon_instance_ids WHERE license_id = ? AND release_id IS NULL ORDER BY instance_id",
        )
        .bind(license.id)
        .all<{ instance_id: string }>();
      storedIds = stored.results.map(({ instance_id }) => instance_id);
      actualIds = rows.filter(({ active }) => active).map(({ instanceId }) => instanceId);
    };
    const deactivate = (id: string) =>
      deactivateSite(d1, license, product.id, { instanceId: id }, now);
    const steps: ModelWorld["steps"] = {};
    for (const id of ids) {
      steps[`release ${id}`] = async () => {
        const expected = expectedIds.delete(id);
        if (expected && expectedIds.size === 0) expectedActive = false;
        returnsCorrect &&= (await deactivate(id)) === expected;
        await read();
      };
    }
    steps["release both IDs concurrently"] = async () => {
      const expected = expectedIds.size;
      expectedIds.clear();
      if (expected > 0) expectedActive = false;
      const released = (await Promise.all(ids.map(deactivate))).filter(Boolean);
      returnsCorrect &&= released.length === expected;
      await read();
    };
    steps["deactivate by site"] = async () => {
      expectedActive = false;
      expectedIds.clear();
      await deactivateSite(d1, license, product.id, { siteUrl }, now);
      await read();
    };
    steps["activate by site"] = async () => {
      expectedActive = true;
      const result = await activate();
      returnsCorrect &&=
        result.ok && result.activation.instanceId === initial.activation.instanceId;
      await read();
    };
    return {
      steps,
      checks: {
        "the site outlives every release but the last": () => actualActive === expectedActive,
        "a released alias cannot validate or release the site again": () =>
          returnsCorrect &&
          actualIds.join(",") === ids.filter((id) => expectedIds.has(id)).join(","),
      },
      fingerprint: () => JSON.stringify([actualActive, storedIds]),
    };
  }, 4);
  expect(verdict).toEqual({ ok: true, states: 8, paths: 41 });
});
