import { describe, expect, it } from "vitest";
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
});
