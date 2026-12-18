import { afterEach, expect, it, vi } from "vitest";
import { api } from "./helpers";
import { fakeProviders, seedPolarWorld } from "./polar";

afterEach(() => vi.restoreAllMocks());

it("keeps a single-plan checkout working with two mapped prices for the same product", async () => {
  const world = await seedPolarWorld();
  const { calls, spy } = fakeProviders();
  const path = `/v1/plans/${world.plan.id}/checkouts`;
  expect((await api(world.seller.admin, "POST", path, {})).status).toBe(200);
  // Polar returns 404 for a retired version and moves unpinned requests to each new Current.
  expect(new Headers(spy.mock.calls.at(-1)?.[1]?.headers).get("Polar-Version")).toBe("2026-10");
  const product = calls.at(-1)?.body.products[0];
  expect(product).toMatch(/^prod-personal-/);
  expect(
    (
      await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/provider-prices`, {
        connection_id: world.connection,
        kind: "new",
        amount: 4900,
        currency: "USD",
        interval: "year",
        interval_count: 1,
        external_product_id: product,
        external_price_id: "price-personal-legacy-mapping",
      })
    ).status,
  ).toBe(200);

  const checkout = await api(world.seller.admin, "POST", path, {});
  expect(checkout.status).toBe(200);
  expect(checkout.body.plan_id).toBe(world.plan.id);
  expect(calls.at(-1)?.body.products).toEqual([product]);
});
