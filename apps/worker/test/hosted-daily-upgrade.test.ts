import { createExecutionContext, createScheduledController, env } from "cloudflare:test";
import { newId } from "@ownkey/core";
import {
  type HostedBillingInterval,
  type HostedTierId,
  hostedTierIds,
} from "@ownkey/core/billing/tiers";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkerBindings } from "../src/context";
import worker from "../src/index";
import { seedCatalog, seedSeller } from "./helpers";

const noticeSent = Date.parse("2030-01-01T03:00:00Z");
const dayMs = 86_400_000;
const organization = crypto.randomUUID();
const products = Object.fromEntries(
  hostedTierIds.map((tier) => [tier, { month: crypto.randomUUID(), year: crypto.randomUUID() }]),
) as Record<HostedTierId, Record<HostedBillingInterval, string>>;
const bindings: WorkerBindings = {
  ...env,
  HOSTED_POLAR_CATALOG: JSON.stringify({ organization, products }),
  HOSTED_POLAR_TOKEN: "synthetic-hosted-token",
  HOSTED_POLAR_WEBHOOK_SECRET: "synthetic-webhook-secret",
};

afterEach(() => {
  vi.restoreAllMocks();
});

async function seedDueUpgrade() {
  const seller = await seedSeller("Hosted usage fixture");
  const { sellerId } = seller;
  const { product, plan } = await seedCatalog(seller, `-${sellerId.replaceAll("_", "-")}`);
  const customerId = newId("cus");
  const emailId = newId("eml");
  const subscriptionId = crypto.randomUUID();
  const sentAt = new Date(noticeSent).toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE sellers SET plan = 'start', trial_ends_at = ? WHERE id = ?").bind(
      sentAt,
      sellerId,
    ),
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customerId,
      sellerId,
      `${customerId}@example.test`,
    ),
    env.DB.prepare(`
      WITH RECURSIVE keys(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM keys WHERE n < 501)
      INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source)
      SELECT ? || '_' || n, ?, 'TST-' || n, 'TST-' || n, ?, ?, ?, 'manual' FROM keys
    `).bind(newId("lic"), sellerId, product.id, plan.id, customerId),
    env.DB.prepare(`
      INSERT INTO emails (id, seller_id, template, "to", status, sent_at)
      VALUES (?, ?, 'usage_limit', 'owner@example.test', 'sent', ?)
    `).bind(emailId, sellerId, sentAt),
    env.DB.prepare(`
      INSERT INTO seller_usage_limits (id, seller_id, tier, valid_licenses, email_id)
      VALUES (?, ?, 'start', 501, ?)
    `).bind(newId("usl"), sellerId, emailId),
    env.DB.prepare(`
      INSERT INTO seller_hosted_billing
        (id, seller_id, subscription_id, subscription_status, subscription_version, interval)
      VALUES (?, ?, ?, 'active', ?, 'month')
    `).bind(newId("shb"), sellerId, subscriptionId, sentAt),
  ]);
  return {
    sellerId,
    subscriptionId,
    plan: () =>
      env.DB.prepare("SELECT plan FROM sellers WHERE id = ?").bind(sellerId).first("plan"),
    attemptedOn: () =>
      env.DB.prepare("SELECT upgrade_attempted_on FROM seller_hosted_billing WHERE seller_id = ?")
        .bind(sellerId)
        .first("upgrade_attempted_on"),
  };
}

function tick(days: number, config: WorkerBindings = bindings) {
  return worker.scheduled(
    createScheduledController({ cron: "0 3 * * *", scheduledTime: noticeSent + days * dayMs }),
    config,
    createExecutionContext(),
  );
}

function mockPolar(
  { sellerId, subscriptionId }: Awaited<ReturnType<typeof seedDueUpgrade>>,
  { cancelAtPeriodEnd = false, rejectFirstPatch = false } = {},
) {
  const subscription = {
    id: subscriptionId,
    checkout_id: null,
    customer: { id: crypto.randomUUID(), external_id: sellerId, organization_id: organization },
    product_id: products.start.month,
    recurring_interval: "month",
    recurring_interval_count: 1,
    created_at: new Date(noticeSent).toISOString(),
    modified_at: null as string | null,
    status: "active",
    cancel_at_period_end: cancelAtPeriodEnd,
    pending_update: null,
  };
  const requests: string[] = [];
  const patches: unknown[] = [];
  const nativeFetch = globalThis.fetch;
  const aborted = new Error("Skip the network request to Polar");
  vi.spyOn(globalThis, "fetch").mockImplementation(async function (
    this: typeof globalThis,
    input,
    init,
  ) {
    // Let native fetch validate the receiver before substituting the Polar response.
    await nativeFetch.call(this, input, { signal: AbortSignal.abort(aborted) }).catch((error) => {
      if (error !== aborted) throw error;
    });
    const url = new URL(String(input));
    requests.push(`${init?.method} ${url.href}`);
    if (url.origin !== "https://sandbox-api.polar.sh") return new Response(null, { status: 404 });
    if (url.pathname === `/v1/subscriptions/${subscriptionId}`) {
      if (init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body));
        patches.push(patch);
        if (rejectFirstPatch && patches.length === 1) return new Response(null, { status: 503 });
        subscription.product_id = patch.product_id;
        subscription.modified_at = new Date(noticeSent + 30 * dayMs).toISOString();
      }
      return Response.json(subscription);
    }
    if (url.pathname === `/v1/products/${products.indie.month}`) {
      return Response.json({
        id: products.indie.month,
        organization_id: organization,
        recurring_interval: "month",
        recurring_interval_count: 1,
        is_archived: false,
        prices: [
          { is_archived: false, amount_type: "fixed", price_amount: 1500, price_currency: "usd" },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });
  return { requests, patches };
}

it("upgrades an overdue hosted seller once with prorated billing in the daily Worker", async () => {
  const seller = await seedDueUpgrade();
  const { patches } = mockPolar(seller);

  await tick(29);
  expect(await seller.plan()).toBe("start");
  await Promise.all([tick(30), tick(30)]);
  expect(await seller.plan()).toBe("indie");
  await tick(30);
  await tick(31);
  expect(patches).toEqual([{ product_id: products.indie.month, proration_behavior: "prorate" }]);
});

it("waits for Polar configuration and retries a rejected upgrade on the next day", async () => {
  const seller = await seedDueUpgrade();
  const { requests, patches } = mockPolar(seller, { rejectFirstPatch: true });

  await tick(30, env);
  expect(await seller.plan()).toBe("start");
  expect(await seller.attemptedOn()).toBeNull();
  expect(requests).toEqual([]);

  await tick(30);
  await tick(30);
  expect(await seller.plan()).toBe("start");
  const patch = { product_id: products.indie.month, proration_behavior: "prorate" };
  expect(patches).toEqual([patch]);

  await tick(31);
  await tick(32);
  expect(await seller.plan()).toBe("indie");
  expect(patches).toEqual([patch, patch]);
});

it("keeps a subscription scheduled to cancel on its existing tier", async () => {
  const seller = await seedDueUpgrade();
  const { requests, patches } = mockPolar(seller, { cancelAtPeriodEnd: true });

  await tick(30);
  expect(requests).toEqual([
    `GET https://sandbox-api.polar.sh/v1/subscriptions/${seller.subscriptionId}`,
  ]);
  expect(await seller.plan()).toBe("start");
  expect(patches).toEqual([]);
});
