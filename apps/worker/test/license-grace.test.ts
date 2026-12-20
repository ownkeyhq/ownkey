import { env, SELF } from "cloudflare:test";
import { newId, signDownload } from "@ownkey/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { confirmedRenewalRef } from "../../../packages/core/src/providers/paddle-classic/refs";
import { api, origin, upload } from "./helpers";
import { type PolarWorld, seedPolarWorld } from "./polar";

const day = 86_400_000;
const paidUntil = "2031-04-03T12:34:56.789Z";
const paidEnd = Date.parse(paidUntil);
let world: PolarWorld;
let assetId: string;

beforeAll(async () => {
  world = await seedPolarWorld();
  const { body: release } = await api(world.seller.admin, "POST", "/v1/releases", {
    product: world.product.id,
    version: "1.0.0",
  });
  const { body: asset } = await upload(
    world.seller.admin,
    release.id,
    "plugin.zip",
    new TextEncoder().encode("plugin"),
  );
  assetId = asset.id;
});

afterEach(() => vi.useRealTimers());

async function purchase(
  status: string | null,
  options: { disabled?: boolean; cancelAtPeriodEnd?: boolean } = {},
) {
  const customerId = newId("cus");
  const licenseId = newId("lic");
  const key = crypto.randomUUID();
  const writes = [
    env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)").bind(
      customerId,
      world.seller.sellerId,
      `${customerId}@example.test`,
    ),
    env.DB.prepare(`INSERT INTO licenses
      (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source, paid_until, disabled_at)
      VALUES (?, ?, ?, upper(?), ?, ?, ?, 'polar', ?, ?)`).bind(
      licenseId,
      world.seller.sellerId,
      key,
      key,
      world.product.id,
      world.plan.id,
      customerId,
      paidUntil,
      options.disabled ? paidUntil : null,
    ),
  ];
  if (status !== null) {
    const sub = newId("sub");
    writes.push(
      env.DB.prepare(`INSERT INTO subscriptions
        (id, seller_id, license_id, connection_id, external_subscription_id, status, cancel_at_period_end)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(
        sub,
        world.seller.sellerId,
        licenseId,
        world.connection,
        sub,
        status,
        options.cancelAtPeriodEnd ?? false,
      ),
    );
  }
  await env.DB.batch(writes);
  return { customerId, licenseId, key };
}

describe("rule-12: subscription grace period", () => {
  it.each([
    ["day 0", "past_due", 0, true],
    ["the last millisecond of day 14", "past_due", 14 * day - 1, true],
    ["exactly 14 days elapsed", "past_due", 14 * day, false],
    ["day 15", "past_due", 15 * day, false],
    ["ended inside grace", "ended", 3 * day, false],
    ["canceled inside grace", "canceled", 3 * day, false],
    ["paused inside grace", "paused", 3 * day, false],
    ["no subscription", null, 3 * day, false],
    ["awaiting the next active payment", "active", 15 * 60_000, true],
  ])(
    "%s agrees across updates, validation, account and streaming",
    async (_case, status, offset, allowed) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(paidEnd + offset);
      const { customerId, licenseId, key } = await purchase(status);
      const path = `/v1/products/${world.product.id}`;
      const update = await api(null, "POST", `${path}/update`, { key });
      expect(update.status).toBe(200);
      if (allowed) expect(update.body.download_link).toMatch(/\/download\//);
      else expect(update.body.download_link).toBeNull();

      const validate = await api(null, "POST", `${path}/licenses/validate`, { key });
      expect(validate.body).toMatchObject({
        valid: allowed,
        status: allowed ? "valid" : "expired",
        paid_until: paidUntil,
      });

      const session = await api(world.seller.admin, "POST", `/v1/customers/${customerId}/sessions`);
      expect(session.status).toBe(200);
      const account = await api(session.body.token, "GET", `/v1/account?brand=${world.brand.slug}`);
      expect(account.body.licenses).toMatchObject([
        {
          id: licenseId,
          status: allowed ? "valid" : "expired",
          latest_version: allowed ? "1.0.0" : null,
        },
      ]);
      const deadline = allowed && status === "past_due" ? "2031-04-17T12:34:56.789Z" : undefined;
      expect(account.body.licenses[0].payment_grace_until).toBe(deadline);
      const sellerLicense = await api(world.seller.read, "GET", `/v1/licenses/${licenseId}`);
      expect(sellerLicense.status).toBe(200);
      expect(sellerLicense.body.payment_grace_until).toBe(deadline);
      const link = await api(
        session.body.token,
        "POST",
        `/v1/account/licenses/${licenseId}/download-link`,
      );
      expect(link.status).toBe(allowed ? 200 : 403);

      const token = await signDownload(env.DOWNLOAD_HMAC_KEY, {
        assetId,
        licenseId,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
      });
      const download = await SELF.fetch(`${origin}/download/${token}`);
      expect(download.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(new TextDecoder().decode(await download.arrayBuffer())).toBe("plugin");
    },
  );

  it("rechecks a link issued in grace after the subscription ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(paidEnd + 3 * day);
    const { licenseId, key } = await purchase("past_due");
    const update = await api(null, "POST", `/v1/products/${world.product.id}/update`, { key });
    expect(update.body.download_link).toMatch(/\/download\//);
    expect((await SELF.fetch(update.body.download_link)).status).toBe(200);

    await env.DB.prepare("UPDATE subscriptions SET status = 'ended' WHERE license_id = ?")
      .bind(licenseId)
      .run();
    expect((await SELF.fetch(update.body.download_link)).status).toBe(403);
  });

  it.each([
    ["direct", false],
    ["bound", true],
  ])("uses a voided %s renewal when a refund has no cancellation job", async (_case, bound) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(paidEnd + 3 * day);
    const { licenseId, key } = await purchase("active");
    const payment = newId("pay");
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO payments
        (id, seller_id, connection_id, license_id, external_payment_id, external_subscription_id,
         kind, amount, currency, paid_at)
        SELECT ?, seller_id, connection_id, license_id, ?, external_subscription_id,
          'renewal', 1000, 'USD', ? FROM subscriptions WHERE license_id = ?`).bind(
        payment,
        payment,
        paidUntil,
        licenseId,
      ),
      env.DB.prepare(`INSERT INTO license_periods
        (id, seller_id, license_id, payment_id, starts_at, ends_at, voided_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(
        newId("per"),
        world.seller.sellerId,
        licenseId,
        payment,
        paidUntil,
        "2031-05-03T12:34:56.789Z",
        "2031-04-04T12:34:56.789Z",
      ),
      env.DB.prepare(`INSERT INTO refunds
        (id, seller_id, payment_id, connection_id, external_refund_id, kind, amount, currency, refunded_at)
        VALUES (?, ?, ?, ?, ?, 'refund', 1000, 'USD', ?)`).bind(
        newId("ref"),
        world.seller.sellerId,
        payment,
        world.connection,
        payment,
        "2031-04-04T12:34:56.789Z",
      ),
    ]);
    if (bound) {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE payments SET connection_id = ?, external_subscription_id = NULL WHERE id = ?",
        ).bind(world.lsConnection, payment),
        env.DB.prepare(`INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id)
          VALUES (?, ?, ?, ?, ?, ?)`).bind(
          newId("xrf"),
          world.seller.sellerId,
          world.connection,
          confirmedRenewalRef,
          payment,
          payment,
        ),
      ]);
    }
    const validate = () =>
      api(null, "POST", `/v1/products/${world.product.id}/licenses/validate`, { key });
    expect((await validate()).body).toMatchObject({ valid: false, status: "expired" });
    await env.DB.prepare("UPDATE subscriptions SET provider_updated_at = ? WHERE license_id = ?")
      .bind("2031-04-05T12:34:56.789Z", licenseId)
      .run();
    expect((await validate()).body).toMatchObject({ valid: false, status: "expired" });
  });

  it("keeps a disabled license and an active license set to cancel out of grace", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(paidEnd + 3 * day);
    for (const [fixture, state] of [
      [await purchase("past_due", { disabled: true }), "disabled"],
      [await purchase("active", { cancelAtPeriodEnd: true }), "expired"],
    ] as const) {
      const validation = await api(
        null,
        "POST",
        `/v1/products/${world.product.id}/licenses/validate`,
        {
          key: fixture.key,
        },
      );
      expect(validation.body).toMatchObject({ valid: false, status: state });
    }
  });
});
