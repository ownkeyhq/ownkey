import { createScheduledController, env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  consumeEvents,
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  seedPolarWorld,
  subscription,
} from "./polar";

afterEach(() => vi.restoreAllMocks());

it("rule-05: Polar chargeback voids its own period once, including a promoted old warning", async () => {
  const world = await seedPolarWorld();
  const providers = fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
  const organizationId = await env.DB.prepare(
    "SELECT external_store_id FROM connections WHERE id = ?",
  )
    .bind(world.connection)
    .first<string>("external_store_id");
  if (!organizationId) throw new Error("missing Polar organization");
  const orderId = crypto.randomUUID();
  const sub = subscription(crypto.randomUUID(), {});
  await deliverPolar(world.connection, event("order.paid", order(orderId, { subscription: sub })));
  const historical = {
    id: crypto.randomUUID(),
    order_id: orderId,
    status: "lost",
    created_at: "2026-01-01T00:00:00Z",
    amount: 1000,
    currency: "usd",
    customer: { organization_id: organizationId },
  };
  const warning = { ...historical, id: crypto.randomUUID(), status: "early_warning" };
  const resolvedWarning = { ...warning, id: crypto.randomUUID() };
  const removedWarning = { ...warning, id: crypto.randomUUID() };
  const prevented = { ...historical, id: crypto.randomUUID(), status: "prevented" };
  const poll = () => worker.scheduled(createScheduledController({ cron: "*/10 * * * *" }), env);
  const chargebacks = async () =>
    (
      await env.DB.prepare(
        "SELECT id, external_event_id FROM provider_events WHERE connection_id = ? AND type = 'chargeback.created' ORDER BY external_event_id",
      )
        .bind(world.connection)
        .all<{ id: string; external_event_id: string }>()
    ).results;
  const readLicense = () => licenseOfOrder(world.seller.sellerId, orderId);
  providers.disputePages.set(organizationId, [
    [historical],
    [warning, removedWarning, resolvedWarning, prevented],
  ]);
  await poll();
  expect(await chargebacks()).toEqual([]);

  const won = {
    ...historical,
    id: crypto.randomUUID(),
    status: "won",
    created_at: new Date().toISOString(),
  };
  providers.disputePages.set(organizationId, [
    [won, historical],
    [warning, removedWarning, { ...resolvedWarning, status: "prevented" }, prevented],
  ]);
  await poll();
  const [recordedWin] = await chargebacks();
  expect(recordedWin?.external_event_id).toBe(`polar-dispute:${won.id}`);
  if (!recordedWin) throw new Error("missing won dispute");
  await consumeEvents([recordedWin.id]);
  expect((await readLicense()).disabled_at).toBeNull();

  await deliverPolar(
    world.connection,
    event("order.refunded", { ...order(orderId, { subscription: sub }), refunded_amount: 600 }),
  );
  const promoted = { ...warning, status: "needs_response" };
  providers.disputePages.set(organizationId, [[historical], [promoted, prevented]]);
  const fetchProvider = providers.spy.getMockImplementation();
  if (!fetchProvider) throw new Error("missing Polar fixture");
  let malformed = true;
  providers.spy.mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (malformed && url.pathname === `/v1/disputes/${warning.id}`) {
      malformed = false;
      return Response.json(null);
    }
    return fetchProvider(input, init);
  });
  await poll();
  expect(await chargebacks()).toHaveLength(1);
  await poll();
  const disputed = (await chargebacks()).find(
    (e) => e.external_event_id === `polar-dispute:${warning.id}`,
  );
  if (!disputed) throw new Error("missing promoted dispute");
  await consumeEvents([disputed.id, disputed.id]);
  await poll();
  expect(await chargebacks()).toHaveLength(2);
  expect(
    (
      await env.DB.prepare(
        "SELECT external_id FROM external_refs WHERE connection_id = ? AND kind = 'polar_dispute_warning'",
      )
        .bind(world.connection)
        .all()
    ).results,
  ).toEqual([]);
  const license = await readLicense();
  expect(license.disabled_reason).toBe("chargeback");
  expect(
    await env.DB.prepare("SELECT voided_at IS NOT NULL FROM license_periods WHERE license_id = ?")
      .bind(license.id)
      .first(),
  ).toEqual({ "voided_at IS NOT NULL": 1 });
  expect(
    (
      await env.DB.prepare(
        "SELECT amount, kind FROM refunds WHERE connection_id = ? ORDER BY amount",
      )
        .bind(world.connection)
        .all()
    ).results,
  ).toEqual([
    { amount: 600, kind: "refund" },
    { amount: 1000, kind: "chargeback" },
  ]);
  const cancel = await env.DB.prepare(
    "SELECT id FROM provider_events WHERE connection_id = ? AND type = 'subscription.cancel_after_refund'",
  )
    .bind(world.connection)
    .first<string>("id");
  if (!cancel) throw new Error("missing chargeback cancellation");
  await consumeEvents([cancel]);
  expect(providers.subs.get(sub.id)?.status).toBe("canceled");
});
