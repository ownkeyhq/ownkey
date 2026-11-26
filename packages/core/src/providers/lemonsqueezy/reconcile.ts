import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  activations,
  type ConnectionRow,
  connectionColumns,
  connections,
  licenses,
  products,
  lemonReconciliationRuns as runs,
  subscriptions,
} from "../../db/schema";
import { newId } from "../../ids";
import { isoOf } from "../../licenses/dates";
import { statement } from "../../licenses/ledger";
import { log } from "../../log";
import { lemonSqueezyFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { fetchStore } from "./catalog";
import { type LemonSqueezy, LemonSqueezyRateLimited } from "./client";
import { lsLicenseKey, lsSubscription, subscriptionState } from "./records";

const resources = ["license-keys", "subscriptions", "license-key-instances"] as const;
type Resource = (typeof resources)[number];
type Run = typeof runs.$inferSelect;
type Value = string | number | boolean | null;
type Difference = { externalId: string; field: string; ownkey: Value; lemonSqueezy: Value };

const page = z.object({
  data: z.array(
    z.object({ type: z.string(), id: z.string(), attributes: z.record(z.string(), z.unknown()) }),
  ),
  links: z.object({ next: z.string().nullish() }).optional(),
});
const instance = z.object({ license_key_id: z.int(), identifier: z.string() });
const instanceCount = z.int().nonnegative();
const priceResponse = z.object({
  data: z.object({ attributes: z.object({ unit_price: z.int().nullable() }) }),
});

function first(resource: Resource, connection: ConnectionRow) {
  const query = new URLSearchParams({ "page[size]": "100" });
  if (resource !== "license-key-instances")
    query.set("filter[store_id]", connection.externalStoreId ?? "");
  return `/v1/${resource}?${query}`;
}

export async function lemonReconciliationAvailable(ctx: Pick<OpContext, "d1">) {
  return Boolean(
    await ctx.d1
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lemon_reconciliation_runs'",
      )
      .first(),
  );
}

function licenseScope(connection: ConnectionRow) {
  return and(
    eq(licenses.sellerId, connection.sellerId),
    eq(licenses.source, "lemonsqueezy"),
    eq(products.brandId, connection.brandId),
  );
}

async function comparePage(
  ctx: OpContext,
  connection: ConnectionRow,
  client: LemonSqueezy,
  run: Run,
  rows: z.output<typeof page>["data"],
  amounts: Map<number, number | null>,
  currency: () => Promise<string>,
) {
  const differences: Difference[] = [];
  function compare(externalId: string, field: string, ownkey: Value, lemonSqueezy: Value) {
    if (ownkey !== lemonSqueezy)
      differences.push({ id: newId("lrm"), externalId, field, ownkey, lemonSqueezy });
  }
  if (rows.some((row) => row.type !== run.resource))
    throw new Error("Unexpected Lemon Squeezy resource");
  if (rows.length === 0) return differences;

  if (run.resource === "subscriptions") {
    const ids = JSON.stringify(rows.map(({ id }) => id));
    const local = await ctx.db
      .select()
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.connectionId, connection.id),
          sql`${subscriptions.externalSubscriptionId} IN (SELECT value FROM json_each(${ids}))`,
        ),
      );
    const byId = new Map(local.map((row) => [row.externalSubscriptionId, row]));
    for (const row of rows) {
      const source = lsSubscription.parse({ ...row.attributes, id: row.id });
      const own = byId.get(row.id);
      if (!own) {
        compare(row.id, "present", false, true);
        continue;
      }
      const projected = subscriptionState(source);
      compare(row.id, "status", own.status, projected.status);
      compare(row.id, "cancel_at_period_end", own.cancelAtPeriodEnd, projected.cancelAtPeriodEnd);
      compare(row.id, "current_period_end", own.currentPeriodEnd, projected.currentPeriodEnd);
      const item = source.first_subscription_item;
      if (item) {
        if (!amounts.has(item.price_id)) {
          const price = priceResponse.parse(await client.get(`/v1/prices/${item.price_id}`));
          amounts.set(item.price_id, price.data.attributes.unit_price);
        }
        const unit = amounts.get(item.price_id);
        if (unit != null) {
          compare(row.id, "amount", own.amount, unit * Math.max(1, item.quantity));
          compare(row.id, "currency", own.currency, await currency());
        }
      }
    }
    return differences;
  }

  if (run.resource === "license-keys") {
    const ids = JSON.stringify(rows.map(({ id }) => id));
    const local = await ctx.db
      .select({
        externalId: licenses.externalLicenseId,
        disabledAt: licenses.disabledAt,
        limit: licenses.externalLimit,
        paidUntil: licenses.paidUntil,
        periodEnd: sql<string | null>`(
        SELECT s.current_period_end FROM subscriptions s
        WHERE s.connection_id = ${connection.id} AND s.external_order_id = ${licenses.externalOrderId}
        ORDER BY s.updated_at DESC, s.id DESC LIMIT 1
      )`,
        instances: sql<number>`(
        SELECT count(*) FROM activations a
        WHERE a.license_id = ${licenses.id} AND a.product_id = ${licenses.productId}
          AND a.deactivated_at IS NULL
      )`,
      })
      .from(licenses)
      .innerJoin(products, eq(licenses.productId, products.id))
      .where(
        and(
          licenseScope(connection),
          sql`${licenses.externalLicenseId} IN (SELECT value FROM json_each(${ids}))`,
        ),
      );
    const byId = new Map(local.map((row) => [row.externalId, row]));
    for (const row of rows) {
      const source = lsLicenseKey.parse({ ...row.attributes, id: row.id });
      const own = byId.get(row.id);
      if (!own) {
        compare(row.id, "present", false, true);
        continue;
      }
      const expiry = source.expires_at ?? own.periodEnd;
      compare(row.id, "disabled", own.disabledAt !== null, source.disabled);
      compare(row.id, "activation_limit", own.limit, source.activation_limit);
      compare(row.id, "paid_until", own.paidUntil, expiry === null ? null : isoOf(expiry));
      compare(
        row.id,
        "active_instances",
        own.instances,
        instanceCount.parse(row.attributes.instances_count),
      );
    }
    return differences;
  }

  const items = rows.map((row) => ({ id: row.id, ...instance.parse(row.attributes) }));
  const local = await ctx.db
    .select({
      externalId: licenses.externalLicenseId,
      instanceId: activations.instanceId,
    })
    .from(licenses)
    .innerJoin(products, eq(licenses.productId, products.id))
    .leftJoin(
      activations,
      and(
        eq(activations.licenseId, licenses.id),
        eq(activations.productId, licenses.productId),
        isNull(activations.deactivatedAt),
        sql`${activations.instanceId} IN (SELECT value FROM json_each(${JSON.stringify(items.map((item) => item.identifier))}))`,
      ),
    )
    .where(
      and(
        licenseScope(connection),
        sql`${licenses.externalLicenseId} IN (SELECT value FROM json_each(${JSON.stringify(items.map((item) => String(item.license_key_id)))}))`,
      ),
    );
  const owned = new Set(local.map((row) => row.externalId));
  const active = new Set(local.map((row) => JSON.stringify([row.externalId, row.instanceId])));
  for (const item of items) {
    const keyId = String(item.license_key_id);
    if (owned.has(keyId))
      compare(item.id, "active", active.has(JSON.stringify([keyId, item.identifier])), true);
  }
  return differences;
}

async function savePage(
  ctx: OpContext,
  run: Run,
  day: string,
  yesterday: string,
  following: { resource: Resource; next: string } | undefined,
  differences: Difference[],
) {
  const current = sql`connection_id = ${run.connectionId} AND started_on = ${run.startedOn}
    AND completed_on IS NULL AND resource = ${run.resource} AND next = ${run.next}`;
  const writes = [];
  if (differences.length) {
    writes.push(
      statement(
        ctx.d1,
        sql`
      INSERT OR IGNORE INTO lemon_reconciliation_mismatches
        (id, seller_id, connection_id, started_on, resource, external_id, field, ownkey, lemon_squeezy)
      SELECT json_extract(value, '$.id'), ${run.sellerId}, ${run.connectionId}, ${run.startedOn}, ${run.resource},
        json_extract(value, '$.externalId'), json_extract(value, '$.field'),
        value -> '$.ownkey', value -> '$.lemonSqueezy'
      FROM json_each(${JSON.stringify(differences)})
      WHERE EXISTS (SELECT 1 FROM lemon_reconciliation_runs WHERE ${current})
    `,
      ),
    );
  }
  writes.push(
    statement(
      ctx.d1,
      following
        ? sql`
    UPDATE lemon_reconciliation_runs SET resource = ${following.resource}, next = ${following.next}
    WHERE ${current}
  `
        : sql`
    UPDATE lemon_reconciliation_runs AS scan SET completed_on = ${day},
      clean_days = CASE WHEN started_on = ${day} AND NOT EXISTS (
        SELECT 1 FROM lemon_reconciliation_mismatches AS mismatch
        WHERE mismatch.connection_id = scan.connection_id AND mismatch.started_on = scan.started_on
      ) THEN 1 + coalesce((
        SELECT max(previous.clean_days) FROM lemon_reconciliation_runs AS previous
        WHERE previous.connection_id = scan.connection_id AND previous.completed_on = ${yesterday}
      ), 0) ELSE 0 END
    WHERE ${current}
  `,
    ),
  );
  const result = await ctx.d1.batch(writes);
  return Boolean(result.at(-1)?.meta.changes);
}

export async function reconcileLemonSqueezy(ctx: OpContext, scheduledTime: number) {
  const day = new Date(scheduledTime).toISOString().slice(0, 10);
  if (day >= "2027-03-31" || !(await lemonReconciliationAvailable(ctx))) return;
  const yesterday = new Date(scheduledTime - 86_400_000).toISOString().slice(0, 10);
  const rows = await ctx.db
    .select(connectionColumns)
    .from(connections)
    .where(
      and(
        eq(connections.provider, "lemonsqueezy"),
        ne(connections.state, "closed"),
        sql`${connections.closesAt} IS NULL OR ${connections.closesAt} > ${day}`,
        sql`${connections.externalStoreId} IS NOT NULL`,
      ),
    )
    .orderBy(
      sql`(
    SELECT max(attempted_on) FROM lemon_reconciliation_runs
    WHERE connection_id = ${connections.id}
  )`,
      connections.id,
    );

  // The catalog API allows 300 requests per minute. Count actual fetches, including retries.
  let budget = 250;
  const exhausted = new Set<string>();
  for (const connection of rows) {
    if (budget === 0) break;
    const [previous] = await ctx.db
      .select()
      .from(runs)
      .where(eq(runs.connectionId, connection.id))
      .orderBy(desc(runs.startedOn))
      .limit(1);
    if (previous && previous.attemptedOn >= day) continue;
    const run =
      previous && previous.completedOn === null
        ? previous
        : {
            id: newId("lrr"),
            sellerId: connection.sellerId,
            createdAt: ctx.now().toISOString(),
            updatedAt: ctx.now().toISOString(),
            connectionId: connection.id,
            startedOn: day,
            attemptedOn: day,
            completedOn: null,
            resource: resources[0],
            next: first(resources[0], connection),
            cleanDays: 0,
          };
    const claim =
      previous && previous.completedOn === null
        ? await ctx.db
            .update(runs)
            .set({ attemptedOn: day })
            .where(
              and(
                eq(runs.connectionId, connection.id),
                eq(runs.startedOn, run.startedOn),
                eq(runs.attemptedOn, previous.attemptedOn),
              ),
            )
            .run()
        : await ctx.db.insert(runs).values(run).onConflictDoNothing().run();
    if (!claim.meta.changes) continue;
    try {
      const client = await lemonSqueezyFor(
        {
          ...ctx,
          fetch: async (input, init) => {
            const key = new Headers(init?.headers).get("Authorization") ?? "";
            if (budget === 0 || exhausted.has(key))
              throw new Error("Lemon Squeezy request budget exhausted");
            budget--;
            const response = await ctx.fetch(input, init);
            if (response.status === 429 || response.headers.get("X-Ratelimit-Remaining") === "0")
              exhausted.add(key);
            return response;
          },
        },
        connection,
      );
      const amounts = new Map<number, number | null>();
      let storeCurrency: string | undefined;
      const currency = async () => {
        storeCurrency ??= (await fetchStore(client, connection.externalStoreId ?? "")).currency;
        return storeCurrency;
      };
      const visited = new Set<string>();
      let current = run;
      while (budget > 0) {
        visited.add(new URL(current.next, "https://api.lemonsqueezy.com").href);
        const result = page.parse(await client.get(current.next));
        const nextResource = resources[resources.indexOf(current.resource) + 1];
        const following = result.links?.next
          ? { resource: current.resource, next: result.links.next }
          : nextResource && { resource: nextResource, next: first(nextResource, connection) };
        if (following && visited.has(new URL(following.next, "https://api.lemonsqueezy.com").href))
          throw new Error("Repeated Lemon Squeezy pagination cursor");
        const differences = await comparePage(
          ctx,
          connection,
          client,
          current,
          result.data,
          amounts,
          currency,
        );
        if (!(await savePage(ctx, current, day, yesterday, following, differences)) || !following)
          break;
        current = { ...current, ...following };
      }
    } catch (error) {
      if (!(error instanceof LemonSqueezyRateLimited) && budget > 0)
        log("warn", "lemon_reconciliation_deferred", { connection_id: connection.id });
    }
  }
}
