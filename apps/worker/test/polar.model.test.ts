// Model check of Polar webhook ordering and idempotency, and of the renewal date rule through the
// checkout path, on the real code: every step posts a signed webhook to the Worker and runs the
// events consumer (src/webhooks.ts, src/queues.ts, packages/core/src/providers/polar/*,
// packages/core/src/licenses/ledger.ts). Only the reference state is taken by hand: one in-order,
// once-only delivery of the same events.
import { createScheduledController, env } from "cloudflare:test";
import { addInterval } from "@ownkey/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { explore, type World as ModelWorld } from "./explore";
import { api, type Json, saveDatabase } from "./helpers";
import {
  consumeEvents,
  event,
  fakeProviders,
  order,
  type PolarWorld,
  postPolar,
  seedPolarWorld,
  subscription,
} from "./polar";

let world: PolarWorld;
let providers: ReturnType<typeof fakeProviders>;
let run = 0;

beforeAll(async () => {
  world = await seedPolarWorld();
  providers = fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockResolvedValue(undefined as never);
});
afterAll(() => vi.restoreAllMocks());

const importedEnd = "2027-03-20T00:00:00.000Z";
const renewedAt = "2026-11-20T09:00:00.000Z";
const cycleAt = "2028-03-20T00:10:00.000Z";

interface Snapshot {
  paidUntil: string | null;
  disabled: boolean;
  periods: string[];
  payments: string[];
  subscription: string | null;
  checkout: string | null;
}

async function seedLicense(n: number) {
  const licenseId = `lic_model${n}`;
  const customerId = `cus_model${n}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customerId,
      world.seller.sellerId,
      `model${n}@example.com`,
    ),
    env.DB.prepare(
      `INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, paid_until, activation_limit, locked_renewal_amount, locked_renewal_currency, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 3900, 'USD', 'lemonsqueezy')`,
    ).bind(
      licenseId,
      world.seller.sellerId,
      `MODEL-${n}`,
      `MODEL-${n}`,
      world.product.id,
      world.plan.id,
      customerId,
      importedEnd,
    ),
    env.DB.prepare(
      "INSERT INTO license_periods (id, seller_id, license_id, starts_at, ends_at, created_at) VALUES (?, ?, ?, '2026-03-20T00:00:00.000Z', ?, '2026-11-01T00:00:00.000Z')",
    ).bind(`per_${licenseId.slice(4)}`, world.seller.sellerId, licenseId, importedEnd),
  ]);
  const checkout = await api(
    world.seller.admin,
    "POST",
    `/v1/licenses/${licenseId}/renewal-checkout`,
  );
  if (checkout.status !== 200)
    throw new Error(`renewal checkout: ${JSON.stringify(checkout.body)}`);
  return { licenseId, checkoutId: checkout.body.id as string };
}

function events(n: number, checkoutId: string) {
  const sub = `sub_model${n}`;
  const meta = { ownkey_checkout_id: checkoutId };
  const created = subscription(sub, {
    amount: 3900,
    metadata: meta,
    modifiedAt: renewedAt,
    periodEnd: addInterval(renewedAt, "year", 1),
  });
  providers.subs.set(sub, created);
  const renewal = order(`ord_model${n}_r`, {
    subscription: created,
    metadata: meta,
    createdAt: renewedAt,
    net: 3277,
    externalId: `cus_model${n}`,
    customerId: `pcus_model${n}`,
  });
  const cycleSub = {
    ...created,
    modified_at: cycleAt,
    current_period_end: addInterval(cycleAt, "year", 1),
  };
  const cycle = {
    ...order(`ord_model${n}_c`, {
      subscription: cycleSub,
      reason: "subscription_cycle",
      createdAt: cycleAt,
      net: 3277,
      customerId: `pcus_model${n}`,
    }),
    platform_fee_amount: 200,
    platform_fee_currency: "usd",
    applied_balance_amount: 0,
  };
  const list: Record<string, { id: string; raw: string }> = {
    "renewal paid": event("order.paid", renewal),
    "cycle paid": event("order.paid", cycle),
    "cycle refunded": event("order.refunded", {
      ...cycle,
      refunded_amount: 3277,
      modified_at: "2028-03-25T00:00:00Z",
    }),
    "subscription canceled": event("subscription.canceled", {
      ...created,
      status: "canceled",
      modified_at: "2028-04-01T00:00:00Z",
    }),
    "older update": event("subscription.updated", {
      ...created,
      status: "past_due",
      modified_at: "2027-06-01T00:00:00Z",
    }),
  };
  return { list, sub };
}

async function snapshot(
  n: number,
  licenseId: string,
  checkoutId: string,
  sub: string,
): Promise<Snapshot> {
  const lic = await env.DB.prepare("SELECT paid_until, disabled_at FROM licenses WHERE id = ?")
    .bind(licenseId)
    .first<Json>();
  const name = (pay: string | null) =>
    pay === null ? "imported" : pay.endsWith("_r") ? "renewal" : pay.endsWith("_c") ? "cycle" : pay;
  const periods = (
    await env.DB.prepare(
      "SELECT x.external_payment_id AS pay, p.starts_at, p.ends_at FROM license_periods p LEFT JOIN payments x ON x.id = p.payment_id WHERE p.license_id = ? AND p.voided_at IS NULL",
    )
      .bind(licenseId)
      .all<Json>()
  ).results
    .map((p) => `${name(p.pay)} ${p.starts_at} ${p.ends_at}`)
    .sort();
  const payments = (
    await env.DB.prepare(
      "SELECT external_payment_id AS pay, kind, license_id IS NOT NULL AS linked, tax_amount, fee_amount, net_amount, (SELECT coalesce(sum(r.amount), 0) FROM refunds r WHERE r.payment_id = payments.id) AS refunded FROM payments WHERE connection_id = ? AND external_payment_id LIKE ?",
    )
      .bind(world.connection, `ord_model${n}_%`)
      .all<Json>()
  ).results
    .map(
      (p) =>
        `${name(p.pay)} ${p.kind}${p.linked ? "" : " unlinked"}${p.refunded ? ` refunded ${p.refunded}` : ""} tax=${p.tax_amount} fee=${p.fee_amount} net=${p.net_amount}`,
    )
    .sort();
  const s = await env.DB.prepare(
    "SELECT status FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
  )
    .bind(world.connection, sub)
    .first<Json>();
  const c = await env.DB.prepare("SELECT status FROM checkouts WHERE id = ?")
    .bind(checkoutId)
    .first<Json>();
  return {
    paidUntil: lic?.paid_until ?? null,
    disabled: lic ? lic.disabled_at !== null : false,
    periods,
    payments,
    subscription: s?.status ?? null,
    checkout: c?.status ?? null,
  };
}

const fingerprint = (s: Snapshot) => JSON.stringify(s);

async function eventRow(e: { id: string }) {
  return env.DB.prepare(
    "SELECT id, status FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
  )
    .bind(world.connection, e.id)
    .first<{ id: string; status: string }>();
}

async function deliver(e: { id: string; raw: string }) {
  const res = await postPolar(world.connection, e);
  if (res.status !== 200) throw new Error(`webhook answered ${res.status}`);
  const row = await eventRow(e);
  if (row && row.status !== "processed") await consumeEvents([row.id]);
}

it("model: a settled fee is recovered once across repeating refreshes", async () => {
  const id = "pay_model_pending_fee";
  const external = "ord_model_pending_fee";
  const paid = order(external, { net: 3900 });
  const setFee = (fee: number | null) => {
    providers.orderDetails.set(external, {
      ...paid,
      applied_balance_amount: 0,
      platform_fee_amount: fee ?? 0,
      platform_fee_currency: fee === null ? null : "usd",
    });
    return fee;
  };
  const verdict = await explore(async () => {
    await env.DB.prepare(`
      INSERT INTO payments (id, seller_id, connection_id, external_payment_id, kind, amount, currency, paid_at)
      VALUES (?, ?, ?, ?, 'new', 3900, 'USD', ?)
      ON CONFLICT (id) DO UPDATE SET fee_amount = NULL, net_amount = NULL`)
      .bind(id, world.seller.sellerId, world.connection, external, paid.created_at)
      .run();
    let fee = setFee(null);
    let confirmed: number | null = null;
    return {
      steps: {
        "Polar reports settlement pending": () => {
          fee = setFee(null);
        },
        "Polar reports the fee": () => {
          fee = setFee(175);
        },
        "Polar revises the fee": () => {
          fee = setFee(200);
        },
        "scheduled refresh": async () => {
          const expected = confirmed ?? (fee === null ? null : 3900 - fee);
          await worker.scheduled(createScheduledController({ cron: "*/10 * * * *" }), env);
          const row = await env.DB.prepare("SELECT net_amount FROM payments WHERE id = ?")
            .bind(id)
            .first<{ net_amount: number | null }>();
          expect(row).toEqual({ net_amount: expected });
          confirmed = row?.net_amount ?? null;
        },
      },
      checks: {},
      fingerprint: () => JSON.stringify({ fee, confirmed }),
      home: () => confirmed !== null,
    };
  }, 4);
  await env.DB.prepare("DELETE FROM payments WHERE id = ?").bind(id).run();
  providers.orderDetails.delete(external);
  expect(verdict).toMatchObject({ ok: true });
});

describe("model: Polar webhooks in any order, any number of times", () => {
  let reference: Snapshot;

  beforeAll(async () => {
    run += 1;
    const { licenseId, checkoutId } = await seedLicense(run);
    const { list, sub } = events(run, checkoutId);
    for (const e of Object.values(list)) await deliver(e);
    reference = await snapshot(run, licenseId, checkoutId, sub);
  });

  it("the in-order delivery renews the imported key from its paid_until and voids only the refunded cycle", () => {
    expect(reference).toEqual({
      paidUntil: "2028-03-20T00:00:00.000Z",
      disabled: false,
      periods: [
        `imported 2026-03-20T00:00:00.000Z ${importedEnd}`,
        `renewal ${importedEnd} 2028-03-20T00:00:00.000Z`,
      ],
      payments: [
        "cycle renewal refunded 3277 tax=1623 fee=200 net=3077",
        "renewal renewal tax=1623 fee=null net=null",
      ],
      subscription: "ended",
      checkout: "paid",
    });
  });

  it("converges to the in-order state; paid_until never drops on a payment or a replay; nothing applies twice", async () => {
    const make = async (): Promise<ModelWorld> => {
      run += 1;
      const n = run;
      const { licenseId, checkoutId } = await seedLicense(n);
      const { list, sub } = events(n, checkoutId);
      const delivered = new Set<string>();
      let state = await snapshot(n, licenseId, checkoutId, sub);
      let lowered = false;
      let duplicated = false;
      const steps: ModelWorld["steps"] = {};
      const lower = (before: Snapshot) =>
        before.paidUntil !== null && state.paidUntil !== null && state.paidUntil < before.paidUntil;
      for (const [name, e] of Object.entries(list)) {
        steps[name] = async () => {
          const before = state;
          const replay = delivered.has(name);
          const wasProcessed = replay && (await eventRow(e))?.status === "processed";
          delivered.add(name);
          await deliver(e);
          state = await snapshot(n, licenseId, checkoutId, sub);
          if ((name.endsWith("paid") || wasProcessed) && lower(before)) lowered = true;
          if (wasProcessed && fingerprint(state) !== fingerprint(before)) duplicated = true;
        };
        // A person replays a processed event from the dashboard.
        steps[`replay ${name}`] = async () => {
          const row = await eventRow(e);
          if (row?.status !== "processed") return;
          const before = state;
          const res = await api(world.seller.admin, "POST", `/v1/provider-events/${row.id}/replay`);
          if (res.status !== 200) throw new Error(`replay answered ${res.status}`);
          await consumeEvents([row.id]);
          state = await snapshot(n, licenseId, checkoutId, sub);
          if (lower(before)) lowered = true;
          if (fingerprint(state) !== fingerprint(before)) duplicated = true;
        };
      }
      // The queue retries every delivered event that did not apply yet.
      steps["queue retry"] = async () => {
        for (const name of delivered) {
          const row = await eventRow(list[name] as { id: string });
          if (row && row.status !== "processed") await consumeEvents([row.id]);
        }
        state = await snapshot(n, licenseId, checkoutId, sub);
      };
      return {
        steps,
        checks: {
          "paid_until never decreases on a payment or a replay": () => !lowered,
          "a processed event applied again changes nothing": () => !duplicated,
          "an older snapshot never overwrites the newer canceled one": () =>
            !(delivered.has("subscription canceled") && state.subscription !== "ended"),
          "every payment adds exactly one interval": () =>
            state.periods.every((p) => {
              const [what, starts, ends] = p.split(" ");
              return what === "imported" || ends === addInterval(starts as string, "year", 1);
            }),
          "the renewal starts at the imported paid_until": () =>
            state.periods.every(
              (p) => !p.startsWith("renewal ") || p.startsWith(`renewal ${importedEnd} `),
            ),
          "a refund removes exactly its own period": () =>
            !state.payments.some((p) => p.startsWith("cycle renewal refunded 3277 ")) ||
            (state.periods.every((p) => !p.startsWith("cycle ")) &&
              (!state.payments.some((p) => p.startsWith("renewal renewal tax=")) ||
                state.periods.some((p) => p.startsWith("renewal ")))),
          "refund or retry leaves the cycle's payment money intact": () =>
            state.payments
              .filter((p) => p.startsWith("cycle "))
              .every((p) => p.endsWith("tax=1623 fee=200 net=3077")),
        },
        fingerprint: () => `${[...delivered].sort().join(",")}|${fingerprint(state)}`,
        save: async () => {
          const restore = await saveDatabase();
          const names = [...delivered];
          const flags = [state, lowered, duplicated] as const;
          const atPolar = providers.subs.get(sub);
          return async () => {
            await restore();
            providers.subs.set(sub, atPolar);
            delivered.clear();
            for (const name of names) delivered.add(name);
            [state, lowered, duplicated] = flags;
          };
        },
      };
    };
    const verdict = await explore(make, 7);
    expect(verdict).toEqual({ ok: true, states: expect.any(Number), paths: expect.any(Number) });
    // Every subset of the five events was reached (2^5), each with its outcomes.
    expect(verdict.ok && verdict.states).toBeGreaterThanOrEqual(32);
  }, 900_000);

  it("every order of delivery, once all events and retries ran, gives the in-order state", async () => {
    const names = [
      "renewal paid",
      "cycle paid",
      "cycle refunded",
      "subscription canceled",
      "older update",
    ];
    const perms = (xs: string[]): string[][] =>
      xs.length <= 1
        ? [xs]
        : xs.flatMap((x, i) =>
            perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
          );
    for (const order of perms(names)) {
      run += 1;
      const { licenseId, checkoutId } = await seedLicense(run);
      const { list, sub } = events(run, checkoutId);
      for (const name of order) await deliver(list[name] as { id: string; raw: string });
      for (const name of names) {
        const row = await eventRow(list[name] as { id: string });
        if (row && row.status !== "processed") await consumeEvents([row.id]);
      }
      expect({ order, state: await snapshot(run, licenseId, checkoutId, sub) }).toEqual({
        order,
        state: reference,
      });
    }
  }, 900_000);
});

it("model: renewal during grace preserves access and adds the paid interval once", async () => {
  const day = 86_400_000;
  const paidEnd = Date.parse("2028-03-20T00:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const verdict = await explore(async () => {
      vi.setSystemTime(paidEnd + 3 * day);
      run += 1;
      const n = run;
      const { licenseId, checkoutId } = await seedLicense(n);
      const { list, sub } = events(n, checkoutId);
      const initial = list["renewal paid"];
      const cycle = list["cycle paid"];
      if (!initial || !cycle) throw new Error("Missing renewal event fixtures");
      const retrying = event(
        "subscription.past_due",
        subscription(sub, {
          status: "past_due",
          modifiedAt: "2028-03-20T00:05:00.000Z",
        }),
      );
      const ended = event(
        "subscription.revoked",
        subscription(sub, {
          status: "canceled",
          modifiedAt: "2028-03-21T00:00:00.000Z",
        }),
      );
      await deliver(initial);
      let paid = false;
      let stopped = false;
      let failed = false;
      let afterGrace = false;
      let valid = false;
      let paidUntil: string | null = null;
      let periodCount = 0;
      const observe = async () => {
        const validation = await api(
          null,
          "POST",
          `/v1/products/${world.product.id}/licenses/validate`,
          { key: `MODEL-${n}` },
        );
        valid = validation.body.valid;
        paidUntil = validation.body.paid_until;
        const state = await snapshot(n, licenseId, checkoutId, sub);
        periodCount = state.periods.length;
      };
      await observe();
      return {
        steps: {
          "payment fails": async () => {
            await deliver(retrying);
            failed = true;
            await observe();
          },
          "renewal payment arrives": async () => {
            await deliver(cycle);
            paid = true;
            await observe();
          },
          "subscription ends": async () => {
            await deliver(ended);
            stopped = true;
            await observe();
          },
          "grace elapses": async () => {
            afterGrace = true;
            vi.setSystemTime(paidEnd + 15 * day);
            await observe();
          },
        },
        checks: {
          "access continues through grace or the renewed term": () =>
            valid === (paid || (!stopped && !afterGrace)),
          "grace and retries do not move the paid term": () =>
            paidUntil === (paid ? "2029-03-20T00:10:00.000Z" : "2028-03-20T00:00:00.000Z"),
          "a repeated renewal payment adds exactly one period": () =>
            periodCount === (paid ? 3 : 2),
        },
        fingerprint: () => JSON.stringify({ paid, stopped, failed, afterGrace }),
      };
    }, 5);
    expect(verdict).toMatchObject({ ok: true, states: 16 });
  } finally {
    vi.useRealTimers();
  }
}, 60_000);
