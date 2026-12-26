import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { connections, customers, externalRefs, licenses, plans, products } from "../../db/schema";
import type { Auth, Db } from "../../ops/context";
import { Refusal } from "../../ops/registry";
import { chunks, id, withProductFields } from "../../ops/shared";
import { type EddBuyer, selectEddBuyers } from "./buyers";
import { eddLicenseRef, eddSource, selectEddSources } from "./connection";
import { projectEddHistoricalSales } from "./history";
import { type EddPlanIssue, normalizeEddEmail, planEddImport } from "./plan";
import { parseEddExport } from "./source";

const sourceId = z.string().regex(/^[1-9][0-9]*$/);
const planRequest = z.strictObject({
  connectionId: id("connection"),
  snapshot: z.string(),
  customers: z
    .array(z.strictObject({ sourceCustomerId: sourceId, customerId: id("customer") }))
    .default([]),
  provisionCustomers: z.array(sourceId).default([]),
  products: z
    .array(
      z.strictObject({
        downloadId: sourceId,
        priceId: z
          .string()
          .regex(/^[0-9]+$/)
          .nullable(),
        productId: id("product"),
        planId: id("plan"),
      }),
    )
    .default([]),
  licenseDates: z
    .strictObject({
      timeZone: z.string().min(1),
      expiration: z.enum(["wordpress-local", "unix"]),
    })
    .optional(),
});

export const maxEddMappingQueries = 160;

type PlanningContext = { db: Db; auth: Pick<Auth, "sellerId" | "scope"> };

async function verifyMappings(
  db: Db,
  sellerId: string,
  brandId: string,
  mappings: Pick<z.output<typeof planRequest>, "customers" | "products">,
  maxQueries = Infinity,
) {
  const customerGroups = chunks([...new Set(mappings.customers.map((row) => row.customerId))], 1);
  const planGroups = chunks([...new Set(mappings.products.map((row) => row.planId))], 1);
  if (customerGroups.length + planGroups.length > maxQueries) {
    throw new Refusal("mapping_query_limit", "EDD mappings exceed the writer query limit", 422);
  }
  const mappedEmails = new Set<string>();
  for (const ids of customerGroups) {
    const owned = await db
      .select({ email: customers.email })
      .from(customers)
      .where(and(eq(customers.sellerId, sellerId), inArray(customers.id, ids)));
    if (owned.length !== ids.length) {
      throw new Refusal(
        "invalid_input",
        "EDD customer mapping must target a seller-owned customer",
        400,
      );
    }
    for (const { email } of owned) mappedEmails.add(normalizeEddEmail(email));
  }

  const mappedProducts = new Map<string, string>();
  for (const ids of planGroups) {
    const owned = await withProductFields(({ salesOnly }) =>
      db
        .select({ id: plans.id, productId: plans.productId, salesOnly })
        .from(plans)
        .innerJoin(products, eq(products.id, plans.productId))
        .where(
          and(
            eq(plans.sellerId, sellerId),
            eq(products.sellerId, sellerId),
            eq(products.brandId, brandId),
            inArray(plans.id, ids),
          ),
        ),
    );
    for (const plan of owned) {
      if (plan.salesOnly) {
        throw new Refusal(
          "invalid_input",
          "EDD product mapping cannot target a sales-only product, because it issues no licenses",
          400,
        );
      }
      mappedProducts.set(plan.id, plan.productId);
    }
  }
  if (mappings.products.some((row) => mappedProducts.get(row.planId) !== row.productId)) {
    throw new Refusal(
      "invalid_input",
      "EDD product mapping must target a seller-owned plan of the mapped product on the connection's brand",
      400,
    );
  }
  return mappedEmails;
}

async function licenseConflicts(
  db: Db,
  sellerId: string,
  connectionId: string,
  candidates: ReturnType<typeof planEddImport<string | EddBuyer>>["licenses"],
  maxQueries: number,
) {
  const keyGroups = chunks([...new Set(candidates.map((row) => row.keyNormalized))], 1);
  const idGroups = chunks(
    candidates.map((row) => row.source.id),
    1,
  );
  if (keyGroups.length + idGroups.length > maxQueries) {
    throw new Refusal("conflict_query_limit", "EDD licenses exceed the preflight query limit", 422);
  }
  const existingKeys = new Map<string, string>();
  for (const keys of keyGroups) {
    const existing = await db
      .select({ id: licenses.id, key: licenses.keyNormalized })
      .from(licenses)
      .where(and(eq(licenses.sellerId, sellerId), inArray(licenses.keyNormalized, keys)));
    for (const row of existing) existingKeys.set(row.key, row.id);
  }

  const bindings = new Map<string, string | null>();
  for (const ids of idGroups) {
    const existing = await db
      .select({ sourceId: externalRefs.externalId, targetId: licenses.id })
      .from(externalRefs)
      .leftJoin(
        licenses,
        and(
          eq(licenses.id, externalRefs.targetId),
          eq(licenses.sellerId, sellerId),
          eq(licenses.source, "edd"),
        ),
      )
      .where(
        and(
          eq(externalRefs.sellerId, sellerId),
          eq(externalRefs.connectionId, connectionId),
          eq(externalRefs.kind, eddLicenseRef),
          inArray(externalRefs.externalId, ids),
        ),
      );
    for (const row of existing) bindings.set(row.sourceId, row.targetId);
  }

  const issues: EddPlanIssue[] = [];
  for (const row of candidates) {
    const id = row.source.id;
    const existing = existingKeys.get(row.keyNormalized);
    const bound = bindings.get(id);
    if (bound !== undefined && (bound === null || bound !== existing)) {
      issues.push({
        entity: "license",
        id,
        code: "source_license_binding_conflict",
        relatedIds: [],
      });
    }
    if (existing !== undefined && existing !== bound) {
      issues.push({
        entity: "license",
        id,
        code: "existing_normalized_key",
        relatedIds: [existing],
      });
    }
  }
  return issues;
}

export async function planEddImportForSeller(
  { db, auth }: PlanningContext,
  request: unknown,
  {
    checkConflicts = true,
    maxMappingQueries,
    maxConflictQueries = Infinity,
    expectedSource,
    historyAt,
  }: {
    checkConflicts?: boolean;
    maxMappingQueries?: number;
    maxConflictQueries?: number;
    expectedSource?: { connectionId: string; brandId: string; storeSlug: string };
    historyAt?: string;
  } = {},
) {
  if (auth.scope !== "admin") {
    throw new Refusal("forbidden", "Planning an EDD import needs an admin key", 403);
  }
  const input = planRequest.parse(request);
  const { sellerId } = auth;
  if (expectedSource && input.connectionId !== expectedSource.connectionId) {
    throw new Refusal("source_or_mapping_changed", "EDD import source changed", 409);
  }
  const [row] = await selectEddSources(db, sellerId, eq(connections.id, input.connectionId));
  const source = eddSource.safeParse(row);
  if (!source.success) {
    throw new Refusal("not_found", "No such EDD import source", 404);
  }
  if (
    expectedSource &&
    (expectedSource.brandId !== source.data.brand_id ||
      expectedSource.storeSlug !== source.data.slug)
  ) {
    throw new Refusal("source_or_mapping_changed", "EDD import source changed", 409);
  }

  let snapshot: ReturnType<typeof parseEddExport>;
  try {
    snapshot = parseEddExport(input.snapshot);
  } catch {
    throw new Refusal("invalid_input", "Invalid EDD export JSON or schema");
  }
  const mappedEmails = await verifyMappings(
    db,
    sellerId,
    source.data.brand_id,
    input,
    maxMappingQueries,
  );
  const buyers = selectEddBuyers(
    snapshot.customers,
    input.provisionCustomers,
    new Set(input.customers.map(({ sourceCustomerId }) => sourceCustomerId)),
    mappedEmails,
  );
  const plan = planEddImport<string | EddBuyer>(snapshot, {
    customers: [...input.customers, ...buyers],
    products: input.products,
    ...(input.licenseDates && { licenseDates: input.licenseDates }),
  });
  const conflicts = checkConflicts
    ? await licenseConflicts(db, sellerId, source.data.id, plan.licenses, maxConflictQueries)
    : [];
  return {
    connectionId: source.data.id,
    brandId: source.data.brand_id,
    storeSlug: source.data.slug,
    ...plan,
    buyers: buyers.map(({ customerId }) => customerId),
    historicalSales: projectEddHistoricalSales(snapshot, plan, historyAt),
    issues: [...plan.issues, ...conflicts],
  };
}
