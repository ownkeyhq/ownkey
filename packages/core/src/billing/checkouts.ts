import { and, eq, ne, type SQL, sql } from "drizzle-orm";
import { accountUrlOf, buyerStorefront } from "../account/brand";
import {
  brands,
  type CheckoutOffer,
  checkoutOffers,
  checkouts,
  connectionColumns,
  connections,
  customers,
  licenses,
  plans,
  products,
  providerPrices,
  subscriptions,
} from "../db/schema";
import { newId } from "../ids";
import { log } from "../log";
import { hasConnectionTaxBehavior } from "../ops/connections";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { findProduct, isUniqueViolation } from "../ops/shared";
import { adapterFor, type CheckoutKind, type ProviderAdapter } from "../providers/adapter";
import { eddBillingProvider } from "../providers/edd/gateways";
import { currencyCode, minorUnits } from "../providers/money";
import { hasCheckoutOffers } from "./checkout-offers";
import { eddLicenseBinding } from "./import-bindings";

export type CheckoutRow = typeof checkouts.$inferSelect;
type Checkout = NonNullable<ProviderAdapter["checkout"]>;
type PriceKey = ProviderAdapter["priceKey"];

function mappedId(
  price: Pick<typeof providerPrices.$inferSelect, "externalProductId" | "externalPriceId">,
  priceKey: PriceKey,
) {
  return priceKey === "price" ? price.externalPriceId : price.externalProductId;
}

export type Renewability =
  | { renewable: true; reason: null }
  | {
      renewable: false;
      reason:
        | "disabled"
        | "lifetime"
        | "subscription_active"
        | "subscription_paused"
        | "past_due"
        | "edd_billing_unverified";
    };

export type RenewalSubscription = Pick<
  typeof subscriptions.$inferSelect,
  "status" | "cancelAtPeriodEnd" | "currentPeriodEnd"
> &
  Pick<typeof connections.$inferSelect, "provider" | "closesAt" | "state">;

export function eligibleAtCutoff(s: RenewalSubscription): boolean {
  return (
    s.closesAt !== null &&
    s.currentPeriodEnd !== null &&
    Date.parse(s.closesAt) < Date.parse(s.currentPeriodEnd)
  );
}

export function cancellationHoldUntil(
  sub: Pick<RenewalSubscription, "provider" | "status" | "cancelAtPeriodEnd"> &
    Pick<typeof subscriptions.$inferSelect, "providerUpdatedAt">,
): number {
  const { cancelHoldMs } = adapterFor(sub).subscriptionRules;
  if (
    cancelHoldMs > 0 &&
    (sub.status === "canceled" || sub.cancelAtPeriodEnd) &&
    sub.providerUpdatedAt !== null
  ) {
    return Date.parse(sub.providerUpdatedAt) + cancelHoldMs;
  }
  return 0;
}

export function subscriptionRenewability(subs: RenewalSubscription[], now: Date): Renewability {
  const retrying = subs.some(
    (s) =>
      s.status === "past_due" &&
      !(
        adapterFor(s).subscriptionRules.pastDueEndsAtClose &&
        s.state === "closed" &&
        s.closesAt !== null &&
        Date.parse(s.closesAt) < now.getTime() &&
        eligibleAtCutoff(s)
      ),
  );
  if (retrying) return { renewable: false, reason: "past_due" };
  if (subs.some((s) => s.status === "paused")) {
    return { renewable: false, reason: "subscription_paused" };
  }
  const charging = subs.some(
    (s) => s.status === "active" && !s.cancelAtPeriodEnd && !eligibleAtCutoff(s),
  );
  return charging
    ? { renewable: false, reason: "subscription_active" }
    : { renewable: true, reason: null };
}

export async function renewability(
  ctx: OpContext,
  licenseId: string,
): Promise<Renewability | { renewable: false; reason: null }> {
  const [license] = await ctx.db
    .select({
      disabledAt: licenses.disabledAt,
      productId: licenses.productId,
      source: licenses.source,
      interval: plans.interval,
      eddBound: eddLicenseBinding(ctx.db, ctx.auth.sellerId),
    })
    .from(licenses)
    .innerJoin(plans, eq(plans.id, licenses.planId))
    .where(and(eq(licenses.sellerId, ctx.auth.sellerId), eq(licenses.id, licenseId)))
    .limit(1);
  if (!license) throw new Refusal("not_found", `No license "${licenseId}"`, 404);
  if (license.source === "trial" || license.source === "automation") {
    return { renewable: false, reason: null };
  }
  const result = await renewabilityFor(ctx, licenseId, license);
  if (!result.renewable || ctx.providerMode === undefined || license.eddBound) return result;
  try {
    await checkoutConnection(ctx, await brandOfProduct(ctx, license.productId), "renewal");
    return result;
  } catch (error) {
    if (!(error instanceof Refusal) || error.code !== "no_checkout_connection") throw error;
    return { renewable: false, reason: null };
  }
}

type RenewalLicense = {
  disabledAt: string | null;
  interval: (typeof plans.$inferSelect)["interval"];
  eddBound: number;
};

export function licenseRenewability(
  license: RenewalLicense,
  subs: (RenewalSubscription & Pick<typeof subscriptions.$inferSelect, "providerUpdatedAt">)[],
  now: Date,
): Renewability {
  if (license.disabledAt !== null) return { renewable: false, reason: "disabled" };
  if (license.interval === null) return { renewable: false, reason: "lifetime" };
  const eligibility = subscriptionRenewability(subs, now);
  if (!eligibility.renewable) return eligibility;
  if (
    subs.some(
      (sub) =>
        sub.currentPeriodEnd !== null &&
        Date.parse(sub.currentPeriodEnd) > now.getTime() &&
        cancellationHoldUntil(sub) > now.getTime(),
    )
  ) {
    return { renewable: false, reason: "subscription_active" };
  }
  if (license.eddBound) return { renewable: false, reason: "edd_billing_unverified" };
  return eligibility;
}

async function renewabilityFor(
  ctx: OpContext,
  licenseId: string,
  license: RenewalLicense,
): Promise<Renewability> {
  const held = await subscriptionRenewabilityFor(ctx, licenseId, license);
  if (held.reason !== "edd_billing_unverified") return held;
  return (await eddRenewalRoute(ctx, licenseId)) ? { renewable: true, reason: null } : held;
}

async function subscriptionRenewabilityFor(
  ctx: OpContext,
  licenseId: string,
  license: RenewalLicense,
): Promise<Renewability> {
  if (license.disabledAt !== null || license.interval === null) {
    return licenseRenewability(license, [], ctx.now());
  }
  const subs = await ctx.db
    .select({
      status: subscriptions.status,
      cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      providerUpdatedAt: subscriptions.providerUpdatedAt,
      provider: connections.provider,
      closesAt: connections.closesAt,
      state: connections.state,
    })
    .from(subscriptions)
    .innerJoin(connections, eq(connections.id, subscriptions.connectionId))
    .where(
      and(
        eq(subscriptions.sellerId, ctx.auth.sellerId),
        sql`(${subscriptions.licenseId} = ${licenseId} OR (
          ${subscriptions.licenseId} IS NULL AND ${connections.provider} = 'paddle_billing'
          AND (${ctx.providerMode ?? null} IS NULL OR ${connections.mode} = ${ctx.providerMode ?? null})
          AND EXISTS (
            SELECT 1 FROM match_queue m, json_each(m.candidates) candidate
            WHERE m.seller_id = ${ctx.auth.sellerId} AND m.connection_id = ${subscriptions.connectionId}
              AND m.external_subscription_id = ${subscriptions.externalSubscriptionId} AND m.resolved_at IS NULL
              AND candidate.value = ${licenseId}
          )
        ))`,
      ),
    );
  return licenseRenewability(license, subs, ctx.now());
}

const reasonText: Record<Exclude<Renewability["reason"], null>, string> = {
  disabled: "This license is disabled",
  lifetime: "This license never expires; there is nothing to renew",
  edd_billing_unverified: "Billing for this EDD license has not been verified",
  subscription_active: "A subscription on this license will charge again; it renews by itself",
  subscription_paused: "A paused subscription on this license can still resume",
  past_due:
    "The provider is still retrying this license's payment; update the payment method instead",
};

async function brandRow(ctx: OpContext, brandId: string) {
  const [brand] = await ctx.db
    .select()
    .from(brands)
    .where(and(eq(brands.sellerId, ctx.auth.sellerId), eq(brands.id, brandId)))
    .limit(1);
  if (!brand) throw new Refusal("not_found", "No such brand", 404);
  return brand;
}

async function connectionRow(ctx: OpContext, where: SQL) {
  const [connection] = await ctx.db
    .select({
      ...connectionColumns,
      taxBehavior: (await hasConnectionTaxBehavior(ctx))
        ? connections.taxBehavior
        : sql<null>`null`,
    })
    .from(connections)
    .where(
      and(
        eq(connections.sellerId, ctx.auth.sellerId),
        ctx.providerMode === undefined ? undefined : eq(connections.mode, ctx.providerMode),
        where,
      ),
    )
    .limit(1);
  return connection;
}

type CheckoutConnectionRow = NonNullable<Awaited<ReturnType<typeof connectionRow>>>;

function checkoutOf(connection: CheckoutConnectionRow | undefined, kind: CheckoutKind) {
  const adapter = connection ? adapterFor(connection) : undefined;
  const checkout = adapter?.checkout;
  if (connection?.state !== "active" || !adapter || !checkout?.kinds.includes(kind)) {
    return null;
  }
  return { connection, checkout, priceKey: adapter.priceKey };
}

async function checkoutConnection(ctx: OpContext, brandId: string, kind: CheckoutKind) {
  const brand = await brandRow(ctx, brandId);
  if (brand.checkoutConnectionId === null) {
    throw new Refusal("no_checkout_connection", "This brand has no checkout connection yet", 409);
  }
  const connection = await connectionRow(
    ctx,
    and(eq(connections.id, brand.checkoutConnectionId), eq(connections.brandId, brandId)) as SQL,
  );
  const usable = checkoutOf(connection, kind);
  if (!usable) {
    throw new Refusal(
      "no_checkout_connection",
      "The brand's checkout connection cannot accept this checkout",
      409,
    );
  }
  return { brand, ...usable };
}

async function mappedProduct(
  ctx: OpContext,
  connectionId: string,
  planId: string,
  priceKey: PriceKey,
) {
  const [price] = await ctx.db
    .select()
    .from(providerPrices)
    .where(
      and(
        eq(providerPrices.connectionId, connectionId),
        eq(providerPrices.planId, planId),
        eq(providerPrices.kind, "new"),
      ),
    )
    .limit(1);
  const productId = price ? mappedId(price, priceKey) : null;
  return price && productId ? { productId, amount: price.amount, currency: price.currency } : null;
}

async function productMapping(
  ctx: OpContext,
  connectionId: string,
  planId: string,
  priceKey: PriceKey,
) {
  const mapping = await mappedProduct(ctx, connectionId, planId, priceKey);
  if (!mapping) throw unmappedPlan();
  return mapping;
}

function unmappedPlan() {
  return new Refusal(
    "plan_not_mapped",
    "The plan has no product on the brand's checkout connection",
    409,
  );
}

async function equivalentRenewalProduct(
  ctx: OpContext,
  connectionId: string,
  plan: typeof plans.$inferSelect,
) {
  const [candidate, other] = await ctx.db
    .select({
      productId: providerPrices.externalProductId,
      differentCadence: sql<number>`EXISTS (
        SELECT 1 FROM provider_prices other JOIN plans other_plan ON other_plan.id = other.plan_id
        WHERE other.connection_id = ${providerPrices.connectionId}
          AND other.kind = 'new' AND other.external_product_id = ${providerPrices.externalProductId}
          AND (other.interval IS NOT ${providerPrices.interval}
            OR other.interval_count IS NOT ${providerPrices.intervalCount}
            OR other_plan.interval IS NOT ${plans.interval}
            OR other_plan.interval_count IS NOT ${plans.intervalCount})
      )`,
    })
    .from(providerPrices)
    .innerJoin(plans, eq(plans.id, providerPrices.planId))
    .where(
      and(
        eq(providerPrices.connectionId, connectionId),
        eq(providerPrices.sellerId, ctx.auth.sellerId),
        eq(providerPrices.kind, "new"),
        sql`length(${providerPrices.externalProductId}) > 0`,
        eq(plans.sellerId, ctx.auth.sellerId),
        eq(plans.productId, plan.productId),
        sql`lower(trim(${plans.name})) = lower(trim(${plan.name}))`,
        eq(plans.kind, plan.kind),
        sql`${plans.interval} IS ${plan.interval}`,
        eq(plans.intervalCount, plan.intervalCount),
        sql`${providerPrices.interval} IS ${plan.interval}`,
        eq(providerPrices.intervalCount, plan.intervalCount),
      ),
    )
    .groupBy(plans.id, providerPrices.externalProductId)
    .limit(2);
  if (other || candidate?.differentCadence) {
    throw new Refusal(
      "ambiguous_plan_mapping",
      "More than one Polar mapping matches this license's plan",
      409,
    );
  }
  return candidate?.productId ?? null;
}

type Price = { amount: number; currency: string };

async function agreedPrice(ctx: OpContext, licenseId: string): Promise<Price | null> {
  const { sellerId } = ctx.auth;
  const row = await ctx.d1
    .prepare(
      `SELECT amount, currency FROM (
         SELECT 0 AS rank, s.amount, s.currency, coalesce(s.provider_updated_at, s.created_at) AS at
           FROM subscriptions s
           WHERE s.seller_id = ?1 AND s.license_id = ?2 AND s.amount IS NOT NULL AND s.currency IS NOT NULL
         UNION ALL
         SELECT CASE p.kind WHEN 'renewal' THEN 1 ELSE 2 END, p.amount, p.currency, p.paid_at
           FROM payments p
           WHERE p.seller_id = ?1 AND p.license_id = ?2 AND p.kind IN ('renewal', 'new'))
       ORDER BY rank, at DESC LIMIT 1`,
    )
    .bind(sellerId, licenseId)
    .first<Price>();
  return row ?? null;
}

async function lastBillingConnection(ctx: OpContext, licenseId: string) {
  const row = await ctx.d1
    .prepare(
      `WITH last AS (
         SELECT p.id, p.connection_id FROM payments p
         WHERE p.seller_id = ?1 AND p.license_id = ?2 AND p.kind IN ('new', 'renewal', 'upgrade')
         ORDER BY p.paid_at DESC, p.id DESC LIMIT 1)
       SELECT CASE WHEN c.provider <> 'edd' THEN c.id ELSE coalesce(
           (SELECT r.connection_id FROM external_refs r JOIN connections rc ON rc.id = r.connection_id
             WHERE r.seller_id = ?1 AND r.target_id = last.id AND rc.provider <> 'edd'
             ORDER BY r.created_at DESC LIMIT 1),
           (SELECT s.connection_id FROM subscriptions s JOIN connections sc ON sc.id = s.connection_id
             WHERE s.seller_id = ?1 AND s.license_id = ?2 AND sc.provider <> 'edd'
             ORDER BY s.created_at DESC LIMIT 1)) END AS id
       FROM last JOIN connections c ON c.id = last.connection_id AND c.seller_id = ?1`,
    )
    .bind(ctx.auth.sellerId, licenseId)
    .first<{ id: string | null }>();
  return row?.id ?? null;
}

async function eddBillingConnection(ctx: OpContext, licenseId: string) {
  const row = await ctx.d1
    .prepare(
      `SELECT CASE WHEN count(*) = 1 THEN min(c.id) END AS id FROM connections c
       WHERE c.seller_id = ?1 AND c.provider = ?3 AND c.mode = 'live'
         AND EXISTS (SELECT 1 FROM payments p WHERE p.seller_id = ?1 AND p.license_id = ?2)
         AND NOT EXISTS (SELECT 1 FROM payments p JOIN connections pc ON pc.id = p.connection_id
           WHERE p.seller_id = ?1 AND p.license_id = ?2
             AND (pc.provider <> 'edd' OR p.imported_at IS NULL))`,
    )
    .bind(ctx.auth.sellerId, licenseId, eddBillingProvider)
    .first<{ id: string | null }>();
  return row?.id ?? null;
}

async function renewalConnection(ctx: OpContext, where: SQL) {
  const connection = await connectionRow(ctx, where);
  const usable = checkoutOf(connection, "renewal");
  const closing =
    usable?.connection.closesAt != null &&
    Date.parse(usable.connection.closesAt) <= ctx.now().getTime();
  return usable && !closing ? usable : null;
}

const eddRoutes = new WeakMap<OpContext, Map<string, ReturnType<typeof findEddRenewalRoute>>>();

function eddRenewalRoute(ctx: OpContext, licenseId: string) {
  const routes = eddRoutes.get(ctx) ?? new Map();
  eddRoutes.set(ctx, routes);
  const route = routes.get(licenseId) ?? findEddRenewalRoute(ctx, licenseId);
  routes.set(licenseId, route);
  return route;
}

async function findEddRenewalRoute(ctx: OpContext, licenseId: string) {
  const [row] = await ctx.db
    .select({ license: licenses, brandId: products.brandId })
    .from(licenses)
    .innerJoin(products, eq(products.id, licenses.productId))
    .where(and(eq(licenses.sellerId, ctx.auth.sellerId), eq(licenses.id, licenseId)))
    .limit(1);
  if (!row) return null;
  const { license } = row;
  if (license.paidUntil === null) return null;
  const price =
    license.lockedRenewalAmount !== null && license.lockedRenewalCurrency !== null
      ? { amount: license.lockedRenewalAmount, currency: license.lockedRenewalCurrency }
      : await agreedPrice(ctx, licenseId);
  const billing =
    (await lastBillingConnection(ctx, licenseId)) ?? (await eddBillingConnection(ctx, licenseId));
  if (price === null || billing === null) return null;
  if (ctx.providerMode !== undefined && !(await connectionRow(ctx, eq(connections.id, billing)))) {
    return null;
  }
  const brand = await brandRow(ctx, row.brandId);
  const route =
    (await renewalConnection(ctx, eq(connections.id, billing))) ??
    (brand.checkoutConnectionId === null
      ? null
      : await renewalConnection(
          ctx,
          and(
            eq(connections.id, brand.checkoutConnectionId),
            eq(connections.brandId, brand.id),
          ) as SQL,
        ));
  if (!route) return null;
  const mapping = await mappedProduct(ctx, route.connection.id, license.planId, route.priceKey);
  return mapping ? { brand, ...route, mapping, price } : null;
}

export async function renewalPrice(
  ctx: OpContext,
  license: Pick<
    typeof licenses.$inferSelect,
    "id" | "source" | "lockedRenewalAmount" | "lockedRenewalCurrency"
  >,
  plan: Pick<typeof plans.$inferSelect, "renewalAmount" | "currency">,
  eddBound: boolean,
): Promise<Price | null> {
  if (license.source === "trial" || license.source === "automation") return null;
  if (eddBound) return (await eddRenewalRoute(ctx, license.id))?.price ?? null;
  const amount = license.lockedRenewalAmount ?? plan.renewalAmount;
  const currency = license.lockedRenewalCurrency ?? plan.currency;
  return amount === null || currency === null ? null : { amount, currency };
}

async function openCheckout(ctx: OpContext, licenseId: string): Promise<CheckoutRow | null> {
  const [row] = await ctx.db
    .select()
    .from(checkouts)
    .where(
      and(
        eq(checkouts.sellerId, ctx.auth.sellerId),
        eq(checkouts.licenseId, licenseId),
        eq(checkouts.status, "open"),
      ),
    )
    .limit(1);
  return row ?? null;
}

const reuseMarginMs = 10 * 60 * 1000;

function checkoutPending() {
  return new Refusal("checkout_pending", "A renewal checkout is still open or processing", 409);
}

async function expireCheckout(ctx: OpContext, checkoutId: string) {
  await ctx.db
    .update(checkouts)
    .set({ status: "expired", updatedAt: ctx.now().toISOString() })
    .where(and(eq(checkouts.id, checkoutId), eq(checkouts.status, "open")));
}

function successUrl(ctx: OpContext, brand: typeof brands.$inferSelect, id: string) {
  const storefront = buyerStorefront(brand);
  if (storefront === null) return accountUrlOf(ctx, brand);
  const url = new URL(storefront.purchaseUrl);
  url.searchParams.set("checkout", id);
  return url.href;
}

async function licenseAccountUrl(
  ctx: OpContext,
  brand: typeof brands.$inferSelect,
  licenseId: string,
) {
  const url = new URL(buyerStorefront(brand)?.accountUrl ?? (await accountUrlOf(ctx, brand)));
  url.searchParams.set("license", licenseId);
  return url;
}

async function renewalSuccessUrl(
  ctx: OpContext,
  brand: typeof brands.$inferSelect,
  licenseId: string,
  id: string,
) {
  const url = await licenseAccountUrl(ctx, brand, licenseId);
  url.searchParams.set("checkout", id);
  return url.href;
}

/** The payment page while it sells the license's plan, and the license in the buyer's account after that. */
export async function renewalLinkTarget(ctx: OpContext, id: string): Promise<string | null> {
  const [row] = await ctx.db
    .select({ checkout: checkouts, license: licenses, brand: brands })
    .from(checkouts)
    .innerJoin(licenses, eq(licenses.id, checkouts.licenseId))
    .innerJoin(products, eq(products.id, licenses.productId))
    .innerJoin(brands, eq(brands.id, products.brandId))
    .where(and(eq(checkouts.id, id), eq(checkouts.kind, "renewal")))
    .limit(1);
  if (!row) return null;
  const { status, url, expiresAt, planId } = row.checkout;
  if (
    status === "open" &&
    url &&
    planId === row.license.planId &&
    expiresAt &&
    Date.parse(expiresAt) > ctx.now().getTime()
  ) {
    return url;
  }
  return (await licenseAccountUrl(ctx, row.brand, row.license.id)).href;
}

/** Closes the license's unpaid renewal checkout unless it sells the given plan. */
export async function closeRenewalCheckout(
  ctx: OpContext,
  sellerId: string,
  licenseId: string,
  planId: string | SQL,
): Promise<void> {
  const [row] = await ctx.db
    .select({ checkout: checkouts, connection: connectionColumns })
    .from(checkouts)
    .innerJoin(connections, eq(connections.id, checkouts.connectionId))
    .where(
      and(
        eq(checkouts.sellerId, sellerId),
        eq(checkouts.licenseId, licenseId),
        eq(checkouts.status, "open"),
        ne(checkouts.planId, planId),
      ),
    )
    .limit(1);
  const external = row?.checkout.externalCheckoutId;
  if (!row || !external) return;
  try {
    const closed = await adapterFor(row.connection).checkout?.canReplace?.(
      ctx,
      row.connection,
      external,
    );
    if (closed) await expireCheckout(ctx, row.checkout.id);
  } catch (error) {
    // The plan change matters more than the link, which the next renewal request closes.
    log("warn", "renewal checkout was not closed", { checkoutId: row.checkout.id, error });
  }
}

export async function createRenewalCheckout(
  ctx: OpContext,
  licenseId: string,
): Promise<CheckoutRow> {
  const { sellerId } = ctx.auth;
  const [row] = await ctx.db
    .select({
      license: licenses,
      plan: plans,
      customer: customers,
      eddBound: eddLicenseBinding(ctx.db, sellerId),
    })
    .from(licenses)
    .innerJoin(plans, eq(plans.id, licenses.planId))
    .innerJoin(
      customers,
      and(eq(customers.id, licenses.customerId), eq(customers.sellerId, sellerId)),
    )
    .where(and(eq(licenses.sellerId, sellerId), eq(licenses.id, licenseId)))
    .limit(1);
  if (!row) throw new Refusal("not_found", `No license "${licenseId}"`, 404);
  if (row.license.source === "trial") {
    throw new Refusal(
      "not_renewable",
      "A trial cannot be renewed. Start a new purchase instead.",
      409,
    );
  }
  if (row.license.source === "automation") {
    throw new Refusal("not_renewable", "The original store manages this renewal.", 409);
  }
  // Read the plan again: another request may have opened a checkout for a newer one.
  await closeRenewalCheckout(
    ctx,
    sellerId,
    licenseId,
    sql`(SELECT plan_id FROM licenses WHERE id = ${licenseId})`,
  );
  const assertRenewable = async () => {
    const r = await renewabilityFor(ctx, licenseId, {
      disabledAt: row.license.disabledAt,
      interval: row.plan.interval,
      eddBound: row.eddBound,
    });
    if (!r.renewable) throw new Refusal("not_renewable", reasonText[r.reason], 409);
  };
  await assertRenewable();
  const route = row.eddBound ? await eddRenewalRoute(ctx, licenseId) : null;
  if (row.eddBound && !route) {
    throw new Refusal("not_renewable", reasonText.edd_billing_unverified, 409);
  }
  const price = route?.price ?? (await renewalPrice(ctx, row.license, row.plan, false));
  if (price === null) throw new Refusal("no_price", "The license has no renewal price", 409);
  const { amount, currency } = price;
  const { brand, connection, checkout, priceKey } =
    route ??
    (await checkoutConnection(ctx, await brandOfProduct(ctx, row.license.productId), "renewal"));
  const mapping =
    route?.mapping ?? (await mappedProduct(ctx, connection.id, row.license.planId, priceKey));
  const equivalent =
    !mapping &&
    !route &&
    row.license.source === "lemonsqueezy" &&
    row.license.productId === row.plan.productId &&
    priceKey === "product"
      ? await equivalentRenewalProduct(ctx, connection.id, row.plan)
      : null;
  const productId = mapping?.productId ?? equivalent;
  if (productId === null) throw unmappedPlan();
  if (equivalent !== null) {
    if (row.license.lockedRenewalAmount === null || row.license.lockedRenewalCurrency === null) {
      throw new Refusal("no_price", "The license has no locked renewal price", 409);
    }
    if (!(await hasCheckoutOffers(ctx.d1))) {
      throw new Refusal(
        "checkout_offers_unavailable",
        "Checkout offers are temporarily unavailable",
        503,
      );
    }
  }

  if (checkout.reserveRenewals && !(await hasCheckoutOffers(ctx.d1))) {
    throw new Refusal(
      "checkout_offers_unavailable",
      "Checkout offers are temporarily unavailable",
      503,
    );
  }

  const now = ctx.now();
  const existing = await openCheckout(ctx, licenseId);
  const previous =
    existing &&
    (existing.connectionId === connection.id
      ? connection
      : await connectionRow(ctx, eq(connections.id, existing.connectionId)));
  const previousCheckout = previous && adapterFor(previous).checkout;
  const savedProduct = async (stored: CheckoutRow) =>
    await ctx.d1
      .prepare(
        "SELECT json_extract(offers, '$[0].productId') AS product_id FROM checkout_offers WHERE id = ? AND seller_id = ?",
      )
      .bind(stored.id, sellerId)
      .first<string>("product_id");
  const previousProduct =
    existing &&
    (checkout.reserveRenewals ||
      (row.license.source === "lemonsqueezy" &&
        priceKey === "product" &&
        (equivalent !== null || (await hasCheckoutOffers(ctx.d1)))))
      ? await savedProduct(existing)
      : null;
  const reserve =
    checkout.reserveRenewals ||
    previousCheckout?.reserveRenewals ||
    equivalent !== null ||
    previousProduct !== null;
  const remainingMs = (existing: CheckoutRow) =>
    existing.expiresAt === null ? 0 : Date.parse(existing.expiresAt) - now.getTime();
  const reusable = (existing: CheckoutRow, saved: string | null) =>
    existing.url !== null &&
    existing.connectionId === connection.id &&
    existing.amount === amount &&
    existing.currency === currency &&
    existing.planId === row.license.planId &&
    (!reserve || saved === productId) &&
    remainingMs(existing) > (reserve ? 0 : reuseMarginMs);
  if (existing) {
    const state =
      previous && existing.externalCheckoutId && remainingMs(existing) > 0
        ? await previousCheckout?.renewalState?.(ctx, previous, existing.externalCheckoutId)
        : undefined;
    if (state === "processing") throw checkoutPending();
    const canceled = state === "canceled";
    if (!canceled && reusable(existing, previousProduct)) return existing;
    if (reserve && !canceled) {
      const external = existing.externalCheckoutId !== null;
      if (remainingMs(existing) > 0 && (external || existing.planId === row.license.planId)) {
        throw checkoutPending();
      }
      if (existing.externalCheckoutId !== null) {
        if (
          !previous ||
          !(await previousCheckout?.canReplace?.(ctx, previous, existing.externalCheckoutId))
        ) {
          throw checkoutPending();
        }
      }
    }
    await expireCheckout(ctx, existing.id);
  }

  const id = newId("chk");
  const offer = {
    productId,
    planId: row.license.planId,
    ...checkout.price(amount, currency, connection),
    ...(checkout.reserveRenewals
      ? {
          billingCycle: row.plan.interval
            ? { interval: row.plan.interval, count: row.plan.intervalCount }
            : null,
        }
      : {}),
  };
  const values = {
    id,
    sellerId,
    brandId: brand.id,
    connectionId: connection.id,
    customerId: row.customer.id,
    licenseId,
    planId: row.license.planId,
    kind: "renewal",
    amount,
    currency,
  } as const;
  const create = async () => {
    const created = await checkout.create(ctx, connection, {
      kind: "renewal",
      offers: [offer],
      customer: row.customer,
      ownkeyCheckoutId: id,
      successUrl: await renewalSuccessUrl(ctx, brand, licenseId, id),
    });
    return {
      externalCheckoutId: created.id,
      url: created.url,
      expiresAt: new Date(created.expiresAt).toISOString(),
    };
  };
  if (reserve) {
    try {
      await ctx.db.batch([
        ctx.db
          .insert(checkouts)
          .values({ ...values, expiresAt: new Date(now.getTime() + reuseMarginMs).toISOString() }),
        ctx.db.insert(checkoutOffers).values({ id, sellerId, offers: [offer] }),
      ]);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const other = await openCheckout(ctx, licenseId);
      if (other && reusable(other, await savedProduct(other))) return other;
      throw checkoutPending();
    }
    let created: Awaited<ReturnType<typeof create>> | undefined;
    try {
      await assertRenewable();
      created = await create();
      await ctx.db
        .update(checkouts)
        .set({ externalCheckoutId: created.externalCheckoutId, expiresAt: created.expiresAt })
        .where(and(eq(checkouts.id, id), eq(checkouts.status, "open")));
      await assertRenewable();
      const [ready] = await ctx.db
        .update(checkouts)
        .set({ url: created.url, updatedAt: ctx.now().toISOString() })
        .where(
          and(
            eq(checkouts.id, id),
            eq(checkouts.status, "open"),
            sql`EXISTS (SELECT 1 FROM licenses WHERE id = ${licenseId} AND seller_id = ${sellerId}
              AND disabled_at IS NULL AND plan_id = ${row.license.planId}
              AND paid_until IS ${row.license.paidUntil}
              AND locked_renewal_amount IS ${row.license.lockedRenewalAmount}
              AND locked_renewal_currency IS ${row.license.lockedRenewalCurrency})`,
          ),
        )
        .returning();
      if (ready) return ready;
      throw checkoutPending();
    } catch (error) {
      if (!created) await expireCheckout(ctx, id);
      throw error;
    }
  }

  const created = await create();
  try {
    await ctx.db.insert(checkouts).values({ ...values, ...created });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const other = await openCheckout(ctx, licenseId);
    if (other?.url) return other;
    if (other) throw checkoutPending();
    throw error;
  }
  return (await ctx.db.select().from(checkouts).where(eq(checkouts.id, id)))[0] as CheckoutRow;
}

async function brandOfProduct(ctx: OpContext, productId: string): Promise<string> {
  const row = await ctx.d1
    .prepare("SELECT brand_id FROM products WHERE id = ? AND seller_id = ?")
    .bind(productId, ctx.auth.sellerId)
    .first<{ brand_id: string }>();
  if (!row) throw new Refusal("not_found", "No such product", 404);
  return row.brand_id;
}

async function offersForPlans(
  ctx: OpContext,
  productId: string,
  planIds: string[],
  connection: CheckoutConnectionRow,
  checkout: Checkout,
  priceKey: PriceKey,
): Promise<CheckoutOffer[]> {
  const { sellerId } = ctx.auth;
  const wanted = new Set(planIds);
  if (wanted.size !== planIds.length) {
    throw new Refusal("duplicate_plan", "Each offered plan must appear once", 400);
  }
  const rows = await ctx.db
    .select({ plan: plans, mapping: providerPrices })
    .from(plans)
    .leftJoin(
      providerPrices,
      and(
        eq(providerPrices.sellerId, sellerId),
        eq(providerPrices.connectionId, connection.id),
        eq(providerPrices.planId, plans.id),
        eq(providerPrices.kind, "new"),
      ),
    )
    .where(and(eq(plans.sellerId, sellerId), eq(plans.productId, productId)));
  const byPlan = new Map<string, (typeof rows)[number]>();
  const offeredProducts = new Set<string>();
  for (const row of rows) {
    if (!wanted.has(row.plan.id)) continue;
    if (byPlan.has(row.plan.id)) {
      throw new Refusal(
        "ambiguous_plan_mapping",
        "An offered plan has multiple new prices on Polar",
        409,
      );
    }
    byPlan.set(row.plan.id, row);
  }
  return planIds.map((planId) => {
    const row = byPlan.get(planId);
    if (!row)
      throw new Refusal("not_found", "An offered plan does not belong to this product", 404);
    const { plan, mapping } = row;
    const productId = mapping ? mappedId(mapping, priceKey) : null;
    if (!mapping || !productId) {
      throw new Refusal(
        "plan_not_mapped",
        "The plan has no product on the brand's checkout connection",
        409,
      );
    }
    if (offeredProducts.has(productId)) {
      throw new Refusal(
        "ambiguous_plan_mapping",
        "Each offered plan requires a distinct Polar product",
        409,
      );
    }
    offeredProducts.add(productId);
    return {
      productId,
      planId,
      ...offerPrice(plan, mapping, connection, checkout),
    };
  });
}

function offerPrice(
  plan: typeof plans.$inferSelect,
  mapping: Pick<typeof providerPrices.$inferSelect, "amount" | "currency">,
  connection: CheckoutConnectionRow,
  checkout: Checkout,
) {
  // Polar uses the inline price as the recurring base price, including after a coupon expires.
  if (
    plan.priceAmount !== null &&
    plan.renewalAmount !== null &&
    plan.priceAmount !== plan.renewalAmount
  ) {
    throw new Refusal(
      "price_differs",
      "The first price and renewal price must match because checkout uses one recurring price",
      409,
    );
  }
  const amount = minorUnits(
    plan.interval !== null ? plan.renewalAmount : (plan.priceAmount ?? mapping.amount),
  );
  const currency = currencyCode(plan.currency ?? mapping.currency);
  if (amount === null || currency === null) {
    throw new Refusal("no_price", "An offered plan has no fixed checkout price and currency", 409);
  }
  return {
    ...checkout.price(amount, currency, connection),
    ...(checkout.reserveRenewals
      ? {
          billingCycle: plan.interval
            ? { interval: plan.interval, count: plan.intervalCount }
            : null,
        }
      : {}),
  };
}

function checkoutReturnUrl(brand: typeof brands.$inferSelect, returnUrl: string): string {
  const url = new URL(returnUrl);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    !(
      (brand.domain !== null && url.origin === `https://${brand.domain}`) ||
      brand.embedOrigins.includes(url.origin)
    )
  ) {
    throw new Refusal(
      "invalid_return_url",
      "The return URL must be on the brand's HTTPS site",
      400,
    );
  }
  return url.href;
}

export async function createPlanCheckout(
  ctx: OpContext,
  planId: string,
  options: {
    alternatePlanIds?: string[] | undefined;
    discountId?: string | undefined;
    metadata?: Readonly<Record<string, string>> | undefined;
    returnUrl?: string | undefined;
    buyer?: { email: string; name: string | null } | undefined;
  },
): Promise<CheckoutRow> {
  const [plan] = await ctx.db
    .select()
    .from(plans)
    .where(and(eq(plans.sellerId, ctx.auth.sellerId), eq(plans.id, planId)))
    .limit(1);
  if (!plan) throw new Refusal("not_found", `No plan "${planId}"`, 404);
  const { brandId, salesOnly } = await findProduct(ctx, plan.productId);
  if (salesOnly) {
    throw new Refusal(
      "sales_only",
      "This product only records sales. Sell it through a Polar checkout",
      409,
    );
  }
  const {
    brand,
    connection,
    checkout: provider,
    priceKey,
  } = await checkoutConnection(ctx, brandId, "new");
  const { alternatePlanIds = [], buyer } = options;
  const returnUrl =
    options.returnUrl === undefined ? undefined : checkoutReturnUrl(brand, options.returnUrl);
  const snapshot = await hasCheckoutOffers(ctx.d1);
  if (!snapshot && alternatePlanIds.length > 0) {
    throw new Refusal(
      "checkout_offers_unavailable",
      "Checkout offers are temporarily unavailable",
      503,
    );
  }
  const singleMapping =
    alternatePlanIds.length === 0
      ? await productMapping(ctx, connection.id, planId, priceKey)
      : null;
  const offers = singleMapping
    ? [
        {
          productId: singleMapping.productId,
          planId,
          ...offerPrice(plan, singleMapping, connection, provider),
        },
      ]
    : await offersForPlans(
        ctx,
        plan.productId,
        [planId, ...alternatePlanIds],
        connection,
        provider,
        priceKey,
      );
  const [defaultOffer] = offers;
  if (!defaultOffer) throw new Error("checkout has no default offer");
  const { amount, currency } = defaultOffer;
  const now = ctx.now().toISOString();
  let customer: { id: string; email: string; name: string | null } | undefined;
  if (buyer) {
    await ctx.db
      .insert(customers)
      .values({
        id: newId("cus"),
        sellerId: ctx.auth.sellerId,
        email: buyer.email,
        name: buyer.name,
      })
      .onConflictDoNothing();
    const [stored] = await ctx.db
      .select()
      .from(customers)
      .where(and(eq(customers.sellerId, ctx.auth.sellerId), eq(customers.email, buyer.email)));
    if (!stored) throw new Error("customer vanished after insert");
    customer = { id: stored.id, email: stored.email, name: stored.name ?? buyer.name };
  }
  const id = newId("chk");
  const created = await provider.create(ctx, connection, {
    kind: "new",
    offers,
    snapshot,
    discountId: options.discountId,
    metadata: options.metadata,
    customer,
    ownkeyCheckoutId: id,
    successUrl: await successUrl(ctx, brand, id),
    returnUrl,
  });
  const insert = ctx.db
    .insert(checkouts)
    .values({
      id,
      sellerId: ctx.auth.sellerId,
      brandId: brand.id,
      connectionId: connection.id,
      customerId: customer?.id ?? null,
      licenseId: null,
      planId,
      kind: "new",
      amount,
      currency,
      externalCheckoutId: created.id,
      url: created.url,
      status: "open",
      expiresAt: new Date(created.expiresAt).toISOString(),
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (snapshot) {
    const [[checkout]] = await ctx.db.batch([
      insert,
      ctx.db.insert(checkoutOffers).values({ id, sellerId: ctx.auth.sellerId, offers }),
    ]);
    return checkout as CheckoutRow;
  }
  const [checkout] = await insert;
  return checkout as CheckoutRow;
}
