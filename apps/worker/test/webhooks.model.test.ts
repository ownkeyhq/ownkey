// Model check of Lemon Squeezy webhook ordering, idempotency and the date rule, on the real code:
// every step posts a signed webhook to the Worker and runs the events queue's consumer on it
// (src/webhooks.ts, src/queues.ts, packages/core/src/providers/lemonsqueezy/records.ts,
// packages/core/src/licenses/ledger.ts). A hand-written part is only the reference state, taken
// from one in-order, once-only delivery of the same events.
import { env } from "cloudflare:test";
import { addInterval, eventIdOf } from "@ownkey/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { explore, type World as ModelWorld } from "./explore";
import { api, type Json, saveDatabase } from "./helpers";
import {
  consume,
  fakeLemonSqueezyApi,
  invoice,
  licenseKey,
  order,
  post,
  seedWorld,
  subscription,
  variants,
  type World,
  webhookBody,
} from "./lemonsqueezy";

let world: World;
let run = 0;

beforeAll(async () => {
  world = await seedWorld();
  fakeLemonSqueezyApi(world);
  // The step runs the consumer itself; the test queue would deliver the same event again later.
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
});
afterAll(() => vi.restoreAllMocks());

interface Snapshot {
  paidUntil: string | null;
  disabled: boolean;
  periods: string[];
  payments: string[];
  subscription: string | null;
}

function ids(n: number) {
  return {
    order: `${n}00`,
    sub: `${n}900`,
    key: `${String(n).padStart(8, "0")}-1B4F-4C6D-9E8F-0A1B2C3D4E5F`,
  };
}

function events(n: number) {
  const { order: orderId, sub, key } = ids(n);
  world.items.set(`${orderId}0`, variants.personal);
  const ord = Number(orderId);
  return {
    key,
    list: {
      "order paid": [
        "order_created",
        "orders",
        orderId,
        order(orderId, { createdAt: "2026-01-31T10:00:00.000Z" }),
      ],
      "key issued": [
        "license_key_created",
        "license-keys",
        `${n}300`,
        licenseKey({ key, order: ord }),
      ],
      "subscription created": [
        "subscription_created",
        "subscriptions",
        sub,
        subscription(sub, { order: ord, updatedAt: "2026-01-31T10:00:05.000Z" }),
      ],
      "early renewal paid": [
        "subscription_payment_success",
        "subscription-invoices",
        `${n}5001`,
        invoice({ subscription: Number(sub), createdAt: "2027-01-20T09:00:00.000Z" }),
      ],
      "late renewal paid": [
        "subscription_payment_success",
        "subscription-invoices",
        `${n}5002`,
        invoice({ subscription: Number(sub), createdAt: "2029-06-01T08:00:00.000Z" }),
      ],
      "early renewal refunded": [
        "subscription_payment_refunded",
        "subscription-invoices",
        `${n}5001`,
        invoice({
          subscription: Number(sub),
          createdAt: "2027-01-20T09:00:00.000Z",
          refunded: 5170,
        }),
      ],
      "subscription cancelled": [
        "subscription_cancelled",
        "subscriptions",
        sub,
        subscription(sub, {
          order: ord,
          status: "cancelled",
          endsAt: "2030-06-01T08:00:00.000Z",
          updatedAt: "2029-07-01T00:00:00.000Z",
        }),
      ],
    } as Record<string, [string, string, string, Json]>,
  };
}

async function snapshot(n: number): Promise<Snapshot> {
  const { key } = ids(n);
  const names: Record<string, string> = {
    [`${n}00`]: "order",
    [`invoice:${n}5001`]: "early",
    [`invoice:${n}5002`]: "late",
  };
  const named = (pay: string) => names[pay] ?? pay;
  const lic = await env.DB.prepare(
    "SELECT id, paid_until, disabled_at FROM licenses WHERE seller_id = ? AND key_normalized = ?",
  )
    .bind(world.seller.sellerId, key.toUpperCase())
    .first<Json>();
  const periods = lic
    ? (
        await env.DB.prepare(
          "SELECT x.external_payment_id AS pay, p.starts_at, p.ends_at, p.voided_at FROM license_periods p JOIN payments x ON x.id = p.payment_id WHERE p.license_id = ? ORDER BY x.external_payment_id",
        )
          .bind(lic.id)
          .all<Json>()
      ).results
        .filter((p) => p.voided_at === null)
        .map((p) => `${named(p.pay)} ${p.starts_at} ${p.ends_at}`)
        .sort()
    : [];
  const payments = (
    await env.DB.prepare(
      "SELECT external_payment_id AS pay, license_id IS NOT NULL AS linked, (SELECT coalesce(sum(r.amount), 0) FROM refunds r WHERE r.payment_id = payments.id) AS refunded FROM payments WHERE connection_id = ? AND (external_order_id = ? OR external_subscription_id = ?) ORDER BY external_payment_id",
    )
      .bind(world.connection, ids(n).order, ids(n).sub)
      .all<Json>()
  ).results.map(
    (p) =>
      `${named(p.pay)}${p.linked ? "" : " unlinked"}${p.refunded ? ` refunded ${p.refunded}` : ""}`,
  );
  const sub = await env.DB.prepare(
    "SELECT status FROM subscriptions WHERE connection_id = ? AND external_subscription_id = ?",
  )
    .bind(world.connection, ids(n).sub)
    .first<Json>();
  return {
    paidUntil: lic?.paid_until ?? null,
    disabled: lic ? lic.disabled_at !== null : false,
    periods,
    payments,
    subscription: sub?.status ?? null,
  };
}

const fingerprint = (s: Snapshot) => JSON.stringify(s);

async function deliver(e: [string, string, string, Json]) {
  const raw = webhookBody(...e);
  const res = await post(world.connection, raw);
  if (res.status !== 200) throw new Error(`webhook answered ${res.status}`);
  const row = await env.DB.prepare(
    "SELECT id, status FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
  )
    .bind(world.connection, await eventIdOf(raw))
    .first<{ id: string; status: string }>();
  if (row && row.status !== "processed") await consume([row.id]);
}

let reference: Snapshot;

describe("model: Lemon Squeezy webhooks in any order, any number of times", () => {
  beforeAll(async () => {
    run += 1;
    const { list } = events(run);
    for (const e of Object.values(list)) await deliver(e);
    reference = await snapshot(run);
  });

  it("the in-order delivery gives the date rule's periods", () => {
    expect(reference.periods).toEqual([
      `late 2029-06-01T08:00:00.000Z ${addInterval("2029-06-01T08:00:00.000Z", "year", 1)}`,
      "order 2026-01-31T10:00:00.000Z 2027-01-31T10:00:00.000Z",
    ]);
    expect(reference.subscription).toBe("canceled");
  });

  it("converges to the in-order state, never lowers paid_until on a payment or a replay, never applies an event twice", async () => {
    const make = async (): Promise<ModelWorld> => {
      run += 1;
      const n = run;
      const { list } = events(n);
      const delivered = new Set<string>();
      let state = await snapshot(n);
      let lowered = false;
      let revived = false;
      let duplicated = false;
      const steps: ModelWorld["steps"] = {};
      for (const [name, e] of Object.entries(list)) {
        steps[name] = async () => {
          const before = state;
          const replay = delivered.has(name);
          delivered.add(name);
          await deliver(e);
          state = await snapshot(n);
          const payment = name.endsWith("paid");
          if (
            (payment || replay) &&
            before.paidUntil !== null &&
            (state.paidUntil === null ? false : state.paidUntil < before.paidUntil)
          ) {
            lowered = true;
          }
          if (before.disabled && !state.disabled) revived = true;
          if (replay && fingerprint(state) !== fingerprint(before)) duplicated = true;
        };
        // A person replays a delivered event: it is applied again by the consumer.
        steps[`replay ${name}`] = async () => {
          if (!delivered.has(name)) return;
          const before = state;
          const row = await env.DB.prepare(
            "SELECT id FROM provider_events WHERE connection_id = ? AND external_event_id = ?",
          )
            .bind(world.connection, await eventIdOf(webhookBody(...e)))
            .first<{ id: string }>();
          if (!row) throw new Error(`no stored event for ${name}`);
          const res = await api(world.seller.admin, "POST", `/v1/provider-events/${row.id}/replay`);
          if (res.status !== 200) throw new Error(`replay answered ${res.status}`);
          await consume([row.id]);
          state = await snapshot(n);
          if (
            before.paidUntil !== null &&
            state.paidUntil !== null &&
            state.paidUntil < before.paidUntil
          ) {
            lowered = true;
          }
          if (before.disabled && !state.disabled) revived = true;
          if (fingerprint(state) !== fingerprint(before)) duplicated = true;
        };
      }
      return {
        steps,
        checks: {
          "paid_until never decreases on a payment or a replay": () => !lowered,
          "a disabled license is never revived": () => !revived,
          "a replayed event changes nothing": () => !duplicated,
          "an older subscription snapshot never overwrites a newer one": () =>
            !(delivered.has("subscription cancelled") && state.subscription !== "canceled"),
          "every payment adds exactly one interval": () =>
            state.periods.every((p) => {
              const [, starts, ends] = p.split(" ");
              return ends === addInterval(starts as string, "year", 1);
            }),
          "all events delivered give the in-order state": () =>
            delivered.size < Object.keys(list).length ||
            fingerprint(state) === fingerprint(reference),
        },
        fingerprint: () => `${[...delivered].sort().join(",")}|${fingerprint(state)}`,
        save: async () => {
          const restore = await saveDatabase();
          const names = [...delivered];
          const flags = [state, lowered, revived, duplicated] as const;
          return async () => {
            await restore();
            delivered.clear();
            for (const name of names) delivered.add(name);
            [state, lowered, revived, duplicated] = flags;
          };
        },
      };
    };
    const verdict = await explore(make, 7);
    expect(verdict).toEqual({ ok: true, states: expect.any(Number), paths: expect.any(Number) });
    expect(verdict.ok && verdict.states).toBeGreaterThan(120);
  }, 600_000);
});
