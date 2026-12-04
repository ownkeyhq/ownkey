import { and, desc, eq, gt, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  activations,
  type ConnectionRow,
  connectionColumns,
  connections,
  licenses,
  plans,
  products,
  lemonReconciliationRuns as runs,
  subscriptions,
} from "../../db/schema";
import { newId } from "../../ids";
import { isoOf } from "../../licenses/dates";
import { fullyRefunded, statement } from "../../licenses/ledger";
import {
  lemonInstanceIdsAvailable,
  recordLemonInstanceIds,
} from "../../licenses/lemon-instance-ids";
import { log } from "../../log";
import { lemonSqueezyFor } from "../../ops/connections";
import type { OpContext } from "../../ops/context";
import { normalizeSiteUrl } from "../../sites/patterns";
import { fetchStore } from "./catalog";
import type { LemonSqueezy } from "./client";
import { hasPolarSuccessor } from "./polar-successor";
import { lsLicenseKey, lsSubscription, subscriptionState } from "./records";

const resources = ["license-keys", "subscriptions", "license-key-instances"] as const;
type Resource = (typeof resources)[number];
const instanceFirst = [resources[2], resources[0], resources[1]] as const;
type Run = typeof runs.$inferSelect;
type ActiveRun = Run & { hasExplanations: boolean };
type Value = string | number | boolean | null;
type Difference = {
  id: string;
  externalId: string;
  externalLicenseId?: string | null;
  field: string;
  ownkey: Value;
  lemonSqueezy: Value;
};

const page = z.object({
  data: z.array(
    z.object({ type: z.string(), id: z.string(), attributes: z.record(z.string(), z.unknown()) }),
  ),
  links: z.object({ next: z.string().nullish() }).optional(),
  meta: z.object({ page: z.object({ total: z.int().nonnegative() }) }).optional(),
});
const resource = z.object({ data: page.shape.data.element });
const instance = z.object({
  license_key_id: z.int(),
  identifier: z.string().min(1),
  name: z.string().nullish(),
});
const remoteKey = lsLicenseKey.pick({ expires_at: true, activation_limit: true }).extend({
  disabled: z.union([z.boolean(), z.literal(0), z.literal(1)]).transform(Boolean),
  status: z.enum(["active", "inactive", "expired", "disabled"]),
  instances_count: z.int().nonnegative(),
});
const cursor = z.object({
  url: z.string(),
  instancesFirst: z.boolean().optional(),
  previous: z.object({ url: z.string(), ids: z.array(z.string()) }).optional(),
  total: z.int().nonnegative().optional(),
});
const priceResponse = z.object({
  data: z.object({
    attributes: z.object({
      unit_price: z.int().nullable(),
      unit_price_decimal: z.string().nullish(),
      scheme: z.string().optional(),
      usage_aggregation: z.string().nullish(),
    }),
  }),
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
  amounts: Map<number, number | string>,
  currency: () => Promise<string>,
  hasLemonIds: boolean,
) {
  const differences: Difference[] = [];
  function compare(
    externalId: string,
    field: string,
    ownkey: Value,
    lemonSqueezy: Value,
    externalLicenseId: string | null = null,
  ) {
    if (ownkey !== lemonSqueezy)
      differences.push({
        id: newId("lrm"),
        externalId,
        field,
        ownkey,
        lemonSqueezy,
        externalLicenseId,
      });
  }
  if (rows.some((row) => row.type !== run.resource))
    throw new Error("Unexpected Lemon Squeezy resource");
  if (rows.length === 0) return differences;

  if (run.resource === "subscriptions") {
    const ids = JSON.stringify(rows.map(({ id }) => id));
    const local = await ctx.db
      .select({
        externalSubscriptionId: subscriptions.externalSubscriptionId,
        status: subscriptions.status,
        cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        amount: subscriptions.amount,
        currency: subscriptions.currency,
        migrated: hasPolarSuccessor(connection, {
          subscription: sql`${subscriptions.externalSubscriptionId}`,
        }).mapWith(Boolean),
      })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.connectionId, connection.id),
          sql`${subscriptions.externalSubscriptionId} IN (SELECT value FROM json_each(${ids}))`,
        ),
      );
    const byId = new Map(local.map((row) => [row.externalSubscriptionId, row]));
    for (const row of rows) {
      const parsed = lsSubscription.safeParse({ ...row.attributes, id: row.id });
      const own = byId.get(row.id);
      if (own?.migrated) continue;
      if (!own) {
        compare(row.id, "present", false, true);
        continue;
      }
      if (!parsed.success) {
        compare(row.id, "comparable", true, false);
        continue;
      }
      const source = parsed.data;
      const projected = subscriptionState(source);
      compare(row.id, "status", own.status, projected.status);
      compare(row.id, "cancel_at_period_end", own.cancelAtPeriodEnd, projected.cancelAtPeriodEnd);
      compare(row.id, "current_period_end", own.currentPeriodEnd, projected.currentPeriodEnd);
      const item = source.first_subscription_item;
      if (item) {
        if (!amounts.has(item.price_id)) {
          const price = priceResponse.parse(await client.get(`/v1/prices/${item.price_id}`));
          const value = price.data.attributes;
          if (value.usage_aggregation || value.unit_price_decimal)
            amounts.set(item.price_id, "Usage-based");
          else if (value.scheme && value.scheme !== "standard")
            amounts.set(item.price_id, value.scheme);
          else amounts.set(item.price_id, value.unit_price ?? "Unavailable");
        }
        const unit = amounts.get(item.price_id);
        if (typeof unit === "number") {
          compare(row.id, "amount", own.amount, unit * Math.max(1, item.quantity));
          compare(row.id, "currency", own.currency, await currency());
        } else {
          compare(row.id, "pricing_model", "Fixed", unit ?? "Unavailable");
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
        migrated: hasPolarSuccessor(connection, { license: sql`${licenses.id}` }).mapWith(Boolean),
        disabledAt: licenses.disabledAt,
        disabledForRefund: sql<boolean>`CASE
          WHEN ${licenses.disabledAt} IS NOT NULL AND ${licenses.disabledReason} = 'refund'
          THEN ${fullyRefunded(sql`(SELECT p.id FROM payments p WHERE p.license_id = ${licenses.id}
            AND p.kind = 'new' ORDER BY p.paid_at, p.id LIMIT 1)`)} ELSE 0 END`.mapWith(Boolean),
        limit: licenses.activationLimit,
        interval: plans.interval,
        paidUntil: licenses.paidUntil,
        periodEnd: sql<string | null>`(
        SELECT s.current_period_end FROM subscriptions s
        WHERE s.connection_id = ${connection.id} AND s.external_order_id = ${licenses.externalOrderId}
        ORDER BY s.updated_at DESC, s.id DESC LIMIT 1
      )`,
        instances: sql<number>`(
        SELECT ${
          hasLemonIds
            ? sql`count(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM lemon_instance_ids i WHERE i.license_id = a.license_id AND i.activation_id = a.id
              )) + (SELECT count(*) FROM lemon_instance_ids i
              JOIN activations site ON site.id = i.activation_id
              WHERE i.license_id = ${licenses.id} AND i.release_id IS NULL
                AND site.product_id = ${licenses.productId} AND site.deactivated_at IS NULL)`
            : sql`count(*)`
        } FROM activations a
        WHERE a.license_id = ${licenses.id} AND a.product_id = ${licenses.productId}
          AND a.deactivated_at IS NULL
      )`,
      })
      .from(licenses)
      .innerJoin(products, eq(licenses.productId, products.id))
      .innerJoin(plans, eq(licenses.planId, plans.id))
      .where(
        and(
          licenseScope(connection),
          sql`${licenses.externalLicenseId} IN (SELECT value FROM json_each(${ids}))`,
        ),
      );
    const byId = new Map(local.map((row) => [row.externalId, row]));
    for (const row of rows) {
      const parsed = remoteKey.safeParse(row.attributes);
      const own = byId.get(row.id);
      if (own?.migrated) continue;
      if (!own) {
        compare(row.id, "present", false, true);
        continue;
      }
      if (!parsed.success) {
        compare(row.id, "comparable", true, false);
        continue;
      }
      const source = parsed.data;
      const expiry = source.expires_at ?? own.periodEnd;
      const ownStatus =
        own.disabledAt !== null
          ? "disabled"
          : own.paidUntil !== null && Date.parse(own.paidUntil) <= ctx.now().getTime()
            ? "expired"
            : "valid";
      const sourceStatus =
        source.disabled || source.status === "disabled"
          ? "disabled"
          : source.status === "expired"
            ? "expired"
            : "valid";
      if (!own.disabledForRefund) {
        compare(row.id, "status", ownStatus, sourceStatus);
        if (expiry !== null || own.interval === null) {
          compare(row.id, "paid_until", own.paidUntil, expiry === null ? null : isoOf(expiry));
        }
      }
      compare(row.id, "activation_limit", own.limit, source.activation_limit);
      compare(row.id, "active_instances", own.instances, source.instances_count);
    }
    return differences;
  }

  const items = rows.flatMap((row) => {
    const parsed = instance.safeParse(row.attributes);
    if (!parsed.success) {
      const keyId = instance.shape.license_key_id.safeParse(row.attributes.license_key_id);
      compare(row.id, "comparable", true, false, keyId.success ? String(keyId.data) : null);
      return [];
    }
    return [
      {
        id: row.id,
        localId: newId("lai"),
        license: String(parsed.data.license_key_id),
        instance: parsed.data.identifier,
        site: normalizeSiteUrl(parsed.data.name ?? ""),
      },
    ];
  });
  const source = sql`FROM json_each(${JSON.stringify(items)}) AS item
    JOIN ${licenses} ON ${licenses.externalLicenseId} = json_extract(item.value, '$.license')
    JOIN ${products} ON ${products.id} = ${licenses.productId}`;
  const instanceId = sql`json_extract(item.value, '$.instance')`;
  const site = sql`json_extract(item.value, '$.site')`;
  const scopedActivation = sql`${activations.licenseId} = ${licenses.id}
    AND ${activations.productId} = ${licenses.productId} AND ${activations.deactivatedAt} IS NULL
    AND ${activations.kind} <> 'machine'`;
  const scope = and(
    licenseScope(connection),
    sql`NOT ${hasPolarSuccessor(connection, { license: sql`${licenses.id}` })}`,
  );
  const select = statement(
    ctx.d1,
    sql`SELECT json_extract(item.value, '$.id') AS id, json_extract(item.value, '$.license') AS license,
      max(${activations.id} IS NOT NULL) AS active
      ${source}
      ${
        hasLemonIds
          ? sql`LEFT JOIN lemon_instance_ids AS external
        ON external.license_id = ${licenses.id} AND external.instance_id = ${instanceId}`
          : sql``
      }
      LEFT JOIN ${activations} ON ${scopedActivation} AND ${
        hasLemonIds
          ? sql`(${site} = '' OR ${activations.siteUrlNormalized} = ${site}) AND (
          (${activations.id} = external.activation_id AND external.release_id IS NULL)
          OR (external.license_id IS NULL AND ${activations.instanceId} = ${instanceId})
        )`
          : sql`${activations.instanceId} = ${instanceId}`
      }
      WHERE ${scope}
      GROUP BY item.key`,
  );
  type ComparedInstance = { id: string; active: number; license: string };
  const local = hasLemonIds
    ? (
        await ctx.d1.batch<ComparedInstance>([
          recordLemonInstanceIds(
            ctx.d1,
            sql`SELECT json_extract(item.value, '$.localId'), ${licenses.sellerId},
              ${licenses.id}, ${instanceId}, ${activations.id}, NULL
            ${source}
            JOIN ${activations} ON ${scopedActivation} AND ${activations.siteUrlNormalized} = ${site}
            WHERE ${scope} AND ${site} <> ''
              AND EXISTS (SELECT 1 FROM lemon_reconciliation_runs WHERE ${scanPosition(run)})
              AND NOT EXISTS (SELECT 1 FROM activations other WHERE other.license_id = ${licenses.id}
                AND other.instance_id = ${instanceId}
                AND (other.site_url_normalized <> ${site} OR other.kind = 'machine'))
            GROUP BY item.key HAVING count(*) = 1`,
          ),
          select,
        ])
      )[1]
    : await select.all<ComparedInstance>();
  for (const row of local?.results ?? [])
    compare(row.id, "active", row.active === 1, true, row.license);
  return differences;
}

function scanPosition(run: Run) {
  return sql`connection_id = ${run.connectionId} AND started_on = ${run.startedOn}
    AND attempted_on = ${run.attemptedOn} AND completed_on IS NULL
    AND resource = ${run.resource} AND next = ${run.next}`;
}

function sourceRows(run: Run) {
  return sql`connection_id = ${run.connectionId} AND started_on = ${run.startedOn}
    AND resource = ${run.resource}`;
}

function missingLocalRows(run: Run, connection: ConnectionRow) {
  if (run.resource === "subscriptions")
    return sql`SELECT s.external_subscription_id AS external_id FROM subscriptions s
      WHERE s.seller_id = ${run.sellerId} AND s.connection_id = ${run.connectionId}
        AND NOT ${hasPolarSuccessor(connection, { subscription: sql`s.external_subscription_id` })}`;
  return sql`SELECT l.external_license_id AS external_id FROM licenses l
    JOIN products p ON p.id = l.product_id
    WHERE l.seller_id = ${run.sellerId} AND l.source = 'lemonsqueezy'
      AND l.external_license_id IS NOT NULL AND p.brand_id = ${connection.brandId}
      AND NOT ${hasPolarSuccessor(connection, { license: sql`l.id` })}
      AND (
        (SELECT count(*) FROM connections c WHERE c.seller_id = l.seller_id
          AND c.brand_id = p.brand_id AND c.provider = 'lemonsqueezy') = 1
        OR EXISTS (SELECT 1 FROM payments pay WHERE pay.connection_id = ${connection.id}
          AND pay.license_id = l.id AND pay.kind = 'new')
        OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.connection_id = ${connection.id}
          AND s.license_id = l.id)
      )`;
}

async function restartResource(ctx: OpContext, connection: ConnectionRow, run: ActiveRun) {
  const position = scanPosition(run);
  const { instancesFirst } = cursor.parse(JSON.parse(run.next));
  const next = JSON.stringify({ url: first(run.resource, connection), instancesFirst });
  const result = await ctx.d1.batch([
    statement(
      ctx.d1,
      sql`DELETE FROM lemon_reconciliation_mismatches WHERE ${sourceRows(run)}
      AND EXISTS (SELECT 1 FROM lemon_reconciliation_runs WHERE ${position})`,
    ),
    statement(
      ctx.d1,
      sql`UPDATE lemon_reconciliation_runs SET next = ${next}
      WHERE ${position}`,
    ),
  ]);
  return result[1]?.meta.changes ? { ...run, next } : null;
}

function recordDifferences(ctx: OpContext, run: ActiveRun, differences: Difference[]) {
  const connection = { id: run.connectionId, sellerId: run.sellerId };
  const externalId = sql`json_extract(diff.value, '$.externalId')`;
  const migrated =
    run.resource === "subscriptions"
      ? hasPolarSuccessor(connection, { subscription: externalId })
      : sql`EXISTS (
          SELECT 1 FROM licenses l JOIN products p ON p.id = l.product_id
          JOIN connections c ON c.id = ${connection.id} AND c.brand_id = p.brand_id
          WHERE l.seller_id = ${connection.sellerId} AND l.source = 'lemonsqueezy'
            AND l.external_license_id = ${run.resource === "license-keys" ? externalId : sql`json_extract(diff.value, '$.externalLicenseId')`}
            AND ${hasPolarSuccessor(connection, { license: sql`l.id` })}
        )`;
  return statement(
    ctx.d1,
    sql`
    INSERT OR IGNORE INTO lemon_reconciliation_mismatches
      (id, seller_id, connection_id, started_on, resource, external_id, field, ownkey, lemon_squeezy)
    SELECT json_extract(diff.value, '$.id'), ${run.sellerId}, ${run.connectionId}, ${run.startedOn}, ${run.resource},
      json_extract(diff.value, '$.externalId'), json_extract(diff.value, '$.field'),
      diff.value -> '$.ownkey', diff.value -> '$.lemonSqueezy'
    FROM json_each(${JSON.stringify(differences)}) diff
    WHERE EXISTS (SELECT 1 FROM lemon_reconciliation_runs WHERE ${scanPosition(run)})
      AND NOT ${migrated}
    ${
      run.hasExplanations
        ? sql`AND NOT EXISTS (
          SELECT 1 FROM lemon_reconciliation_explanations e
          WHERE e.connection_id = ${run.connectionId} AND e.seller_id = ${run.sellerId}
            AND e.resource = ${run.resource}
            AND e.external_id = json_extract(diff.value, '$.externalId')
            AND e.field = json_extract(diff.value, '$.field') AND e.field <> 'observed'
            AND e.ownkey = diff.value -> '$.ownkey'
            AND e.lemon_squeezy = diff.value -> '$.lemonSqueezy'
        )`
        : sql``
    }
  `,
  );
}

async function confirmUnobserved(
  ctx: OpContext,
  client: LemonSqueezy,
  connection: ConnectionRow,
  run: ActiveRun,
  sourceIds: string[],
  hasLemonIds: boolean,
  amounts: Map<number, number | string>,
  currency: () => Promise<string>,
) {
  const missing = await statement(
    ctx.d1,
    sql`
    SELECT DISTINCT local.external_id FROM (${missingLocalRows(run, connection)}) local
    WHERE local.external_id NOT IN (SELECT value FROM json_each(${JSON.stringify(sourceIds)}))
      AND NOT EXISTS (SELECT 1 FROM lemon_reconciliation_mismatches seen WHERE ${sourceRows(run)}
        AND seen.external_id = local.external_id AND seen.field = 'observed')
    ORDER BY local.external_id
  `,
  ).all<{ external_id: string }>();
  for (const { external_id: id } of missing.results) {
    const result = await client.get<unknown>(`/v1/${run.resource}/${encodeURIComponent(id)}`, null);
    const differences: Difference[] = [
      { id: newId("lrm"), externalId: id, field: "observed", ownkey: null, lemonSqueezy: null },
    ];
    if (result === null) {
      differences.push({
        id: newId("lrm"),
        externalId: id,
        field: "present",
        ownkey: true,
        lemonSqueezy: false,
      });
    } else {
      const parsed = resource.safeParse(result);
      if (!parsed.success || parsed.data.data.id !== id || parsed.data.data.type !== run.resource) {
        differences.push({
          id: newId("lrm"),
          externalId: id,
          field: "comparable",
          ownkey: true,
          lemonSqueezy: false,
        });
      } else {
        differences.push(
          { id: newId("lrm"), externalId: id, field: "listed", ownkey: true, lemonSqueezy: false },
          ...(await comparePage(
            ctx,
            connection,
            client,
            run,
            [parsed.data.data],
            amounts,
            currency,
            hasLemonIds,
          )),
        );
      }
    }
    const stored = await recordDifferences(ctx, run, differences).run();
    if (
      !stored.meta.changes &&
      !(await statement(
        ctx.d1,
        sql`SELECT 1 FROM lemon_reconciliation_runs WHERE ${scanPosition(run)}`,
      ).first())
    )
      break;
  }
}

async function savePage(
  ctx: OpContext,
  run: ActiveRun,
  day: string,
  yesterday: string,
  sourceIds: string[],
  following: { resource: Resource; next: string } | undefined,
  differences: Difference[],
) {
  const current = scanPosition(run);
  const writes = [];
  if (run.resource !== "license-key-instances") {
    if (following?.resource === run.resource) {
      writes.push(
        recordDifferences(
          ctx,
          run,
          sourceIds.map((externalId) => ({
            id: newId("lrm"),
            externalId,
            field: "observed",
            ownkey: null,
            lemonSqueezy: null,
          })),
        ),
      );
    } else {
      writes.push(
        statement(
          ctx.d1,
          sql`
        DELETE FROM lemon_reconciliation_mismatches WHERE ${sourceRows(run)} AND field = 'observed'
          AND EXISTS (SELECT 1 FROM lemon_reconciliation_runs WHERE ${current})
      `,
        ),
      );
    }
  }
  if (differences.length) writes.push(recordDifferences(ctx, run, differences));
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

export async function reconcileLemonSqueezy(
  ctx: OpContext,
  scheduledTime: number,
  mode?: "sandbox",
) {
  const scheduledAt = new Date(scheduledTime).toISOString();
  const day = scheduledAt.slice(0, 10);
  if (day >= "2027-03-31" || !(await lemonReconciliationAvailable(ctx))) return;
  const hasLemonIds = await lemonInstanceIdsAvailable(ctx.d1);
  const hasExplanations = Boolean(
    await ctx.d1
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lemon_reconciliation_explanations'",
      )
      .first(),
  );
  const initialResource = hasLemonIds ? instanceFirst[0] : resources[0];
  const yesterday = new Date(scheduledTime - 86_400_000).toISOString().slice(0, 10);
  const rows = await ctx.db
    .select(connectionColumns)
    .from(connections)
    .where(
      and(
        eq(connections.provider, "lemonsqueezy"),
        mode === undefined ? undefined : eq(connections.mode, mode),
        ne(connections.state, "closed"),
        or(isNull(connections.closesAt), gt(connections.closesAt, scheduledAt)),
        isNotNull(connections.externalStoreId),
      ),
    )
    .orderBy(
      sql`(
    SELECT max(attempted_on) FROM lemon_reconciliation_runs
    WHERE connection_id = ${connections.id}
  )`,
      connections.id,
    );

  // Lemon Squeezy allows 300 requests per minute. Cron has a 15-minute wall limit.
  const sent: number[] = [];
  const deadline = Date.now() + 12 * 60_000;
  const exhausted = new Set<string>();
  for (const connection of rows) {
    if (Date.now() >= deadline) break;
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
            resource: initialResource,
            next: JSON.stringify({
              url: first(initialResource, connection),
              instancesFirst: hasLemonIds,
            }),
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
    let deferred = false;
    try {
      const client = await lemonSqueezyFor(
        {
          ...ctx,
          fetch: async (input, init) => {
            const key = new Headers(init?.headers).get("Authorization") ?? "";
            const earliest = sent.length === 250 ? (sent[0] ?? 0) + 60_000 : 0;
            if (Math.max(Date.now(), earliest) >= deadline || exhausted.has(key)) {
              deferred = true;
              throw new Error("Lemon Squeezy request budget exhausted");
            }
            const wait = earliest - Date.now();
            if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
            while (sent.length && (sent[0] ?? 0) <= Date.now() - 60_000) sent.shift();
            sent.push(Date.now());
            const response = await ctx.fetch(input, {
              ...init,
              redirect: "manual",
              signal: AbortSignal.timeout(Math.max(1, Math.min(30_000, deadline - Date.now()))),
            });
            if (response.status === 429 || response.headers.get("X-Ratelimit-Remaining") === "0")
              exhausted.add(key);
            return response;
          },
        },
        connection,
      );
      const amounts = new Map<number, number | string>();
      let storeCurrency: string | undefined;
      const currency = async () => {
        storeCurrency ??= z
          .string()
          .length(3)
          .parse((await fetchStore(client, connection.externalStoreId ?? "")).currency);
        return storeCurrency;
      };
      const visited = new Set<string>();
      let current = { ...run, attemptedOn: day, hasExplanations };
      const checkpoint = cursor.parse(JSON.parse(current.next));
      if (checkpoint.previous) {
        const prior = page.parse(await client.get(checkpoint.previous.url));
        if (
          JSON.stringify(prior.data.map(({ id }) => id)) !== JSON.stringify(checkpoint.previous.ids)
        ) {
          const restarted = await restartResource(ctx, connection, current);
          if (!restarted) continue;
          current = restarted;
        }
      }
      while (Date.now() < deadline) {
        const position = cursor.parse(JSON.parse(current.next));
        visited.add(new URL(position.url, "https://api.lemonsqueezy.com").href);
        const result = page.parse(await client.get(position.url));
        const ids = result.data.map(({ id }) => id);
        const total = result.meta?.page.total;
        if (position.total !== undefined && total !== undefined && position.total !== total) {
          await restartResource(ctx, connection, current);
          break;
        }
        const order = position.instancesFirst ? instanceFirst : resources;
        const nextResource = order[order.indexOf(current.resource) + 1];
        const nextUrl = result.links?.next;
        const following = nextUrl
          ? {
              resource: current.resource,
              next: JSON.stringify({
                url: nextUrl,
                instancesFirst: position.instancesFirst,
                previous: { url: position.url, ids },
                total,
              }),
            }
          : nextResource && {
              resource: nextResource,
              next: JSON.stringify({
                url: first(nextResource, connection),
                instancesFirst: position.instancesFirst,
              }),
            };
        if (nextUrl && visited.has(new URL(nextUrl, "https://api.lemonsqueezy.com").href)) {
          await restartResource(ctx, connection, current);
          break;
        }
        const differences = await comparePage(
          ctx,
          connection,
          client,
          current,
          result.data,
          amounts,
          currency,
          hasLemonIds,
        );
        if (
          current.resource !== "license-key-instances" &&
          following?.resource !== current.resource
        )
          await confirmUnobserved(
            ctx,
            client,
            connection,
            current,
            ids,
            hasLemonIds,
            amounts,
            currency,
          );
        if (
          !(await savePage(ctx, current, day, yesterday, ids, following, differences)) ||
          !following
        )
          break;
        current = { ...current, ...following };
      }
    } catch {
      if (!deferred && Date.now() < deadline)
        log("warn", "lemon_reconciliation_deferred", { connection_id: connection.id });
    }
  }
}
