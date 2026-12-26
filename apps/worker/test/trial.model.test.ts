import { log, newId } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import { explore } from "./explore";
import { api, seedCatalog, seedSeller } from "./helpers";

afterEach(() => vi.useRealTimers());

it("model: retries never replace, extend or revive a trial", async () => {
  const seller = await seedSeller();
  const { plan, product } = await seedCatalog(seller);
  const depth = 4;
  const day = 86_400_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  const verdict = await explore(() => {
    vi.setSystemTime(Date.parse("2031-06-01T12:00:00.000Z"));
    const email = `${newId("cus")}@example.test`;
    let first: { days: number; id: string; key: string; end: number } | undefined;
    let disabled = false;
    let same = true;
    let valid = false;
    const refresh = async () => {
      if (!first) return;
      const result = await api(null, "POST", `/v1/products/${product.id}/licenses/validate`, {
        key: first.key,
      });
      if (result.status !== 200) throw new Error("Could not validate the original trial");
      valid = result.body.valid;
      same &&= Date.parse(result.body.paid_until) === first.end;
    };
    const request = async (days: number) => {
      const { status, body } = await api(seller.admin, "POST", "/v1/licenses/trials", {
        plan_id: plan.id,
        email,
        days,
      });
      first ??= { days, id: body.license_id, key: body.key, end: Date.now() + days * day };
      same &&=
        first.days === days
          ? status === 200 &&
            body.license_id === first.id &&
            body.key === first.key &&
            Date.parse(body.paid_until) === first.end
          : status === 409 && body.error.code === "trial_exists";
      await refresh();
    };
    return {
      steps: {
        "one-day request": () => request(1),
        "two-day request": () => request(2),
        "a day passes": async () => {
          vi.setSystemTime(Date.now() + day);
          await refresh();
        },
        disable: async () => {
          if (!first) return;
          const response = await api(seller.admin, "POST", `/v1/licenses/${first.id}/disable`);
          if (response.status !== 200) throw new Error("Could not disable trial");
          disabled = true;
          await refresh();
        },
      },
      checks: {
        "only identical requests recover the original key and end": () => same,
        "only valid before expiry and while enabled": () =>
          valid === (!!first && !disabled && Date.now() < first.end),
      },
      fingerprint: () =>
        JSON.stringify([first?.days, first && Math.max(0, first.end - Date.now()), disabled]),
    };
  }, depth);
  expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
  if (verdict.ok) log("info", "trial model completed", { depth, ...verdict });
});
