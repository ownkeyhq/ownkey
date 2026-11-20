import { env } from "cloudflare:test";
import {
  activations,
  brands,
  checkouts,
  connections,
  customerAccounts,
  customers,
  externalRefs,
  importRuns,
  licensePeriods,
  licenses,
  payments,
  plans,
  products,
  sellers,
  subscriptions,
} from "@ownkey/core/db/schema";
import { drizzle } from "drizzle-orm/d1";
import { describe, expect, it } from "vitest";
import { planEddImportForSeller } from "../../../packages/core/src/providers/edd/preflight";
import fixture from "../../../packages/core/test/fixtures/edd/source-v1.json";

const db = drizzle(env.DB);

async function seed(suffix: string) {
  const sellerId = `sel_${suffix}`;
  const brandId = `brd_${suffix}`;
  const productId = `prd_${suffix}`;
  const planId = `pln_${suffix}`;
  const customerId = `cus_${suffix}`;
  const connectionId = `con_${suffix}`;
  await db.batch([
    db.insert(sellers).values({ id: sellerId, name: suffix }),
    db.insert(brands).values({ id: brandId, sellerId, slug: suffix, name: suffix }),
    db.insert(products).values({
      id: productId,
      sellerId,
      brandId,
      slug: suffix,
      name: suffix,
      kind: "plugin",
    }),
    db.insert(plans).values({ id: planId, sellerId, productId, name: suffix }),
    db.insert(customers).values({ id: customerId, sellerId, email: "buyer@example.test" }),
    db.insert(connections).values({
      id: connectionId,
      sellerId,
      brandId,
      provider: "edd",
      mode: "live",
      state: "legacy",
      externalStoreId: "store-fixture",
      credentials: "",
    }),
  ]);
  const input = {
    connectionId,
    snapshot: JSON.stringify(fixture),
    customers: [{ sourceCustomerId: "9", customerId }],
    products: [{ downloadId: "41", priceId: "0", productId, planId }],
    licenseDates: { timeZone: "Europe/Berlin", expiration: "unix" },
  };
  return {
    sellerId,
    brandId,
    productId,
    planId,
    customerId,
    connectionId,
    input,
    plan: (request: unknown = input) => planEddImportForSeller({ db, auth: { sellerId } }, request),
  };
}

async function seedLicense(seller: Awaited<ReturnType<typeof seed>>) {
  const id = `lic_${seller.sellerId}`;
  await db.batch([
    db.insert(licenses).values({
      id,
      sellerId: seller.sellerId,
      customerId: seller.customerId,
      productId: seller.productId,
      planId: seller.planId,
      source: "edd",
      key: "ABCDEF0123456789ABCDEF0123456789",
      keyNormalized: "ABCDEF0123456789ABCDEF0123456789",
    }),
    db.insert(externalRefs).values({
      id: `xrf_${seller.sellerId}`,
      sellerId: seller.sellerId,
      connectionId: seller.connectionId,
      kind: "edd-license",
      externalId: "10",
      targetId: id,
    }),
  ]);
  return id;
}

function storedRows() {
  return db.batch([
    db.select().from(connections),
    db.select().from(customers),
    db.select().from(customerAccounts),
    db.select().from(products),
    db.select().from(plans),
    db.select().from(licenses),
    db.select().from(licensePeriods),
    db.select().from(activations),
    db.select().from(payments),
    db.select().from(subscriptions),
    db.select().from(externalRefs),
    db.select().from(importRuns),
    db.select().from(checkouts),
  ]);
}

describe("EDD seller planning", () => {
  it("requires explicit mappings even when a seller customer has the source email", async () => {
    const seller = await seed("mapping");
    const before = await storedRows();
    const result = await seller.plan();
    expect(result.licenses[0]).toMatchObject({
      key: "aBcDeF0123456789abcdef0123456789",
      customerId: seller.customerId,
      productId: seller.productId,
      planId: seller.planId,
      period: { endsAt: "2025-04-05T07:59:59.000Z", paymentId: null },
    });
    const unmapped = await seller.plan({ ...seller.input, customers: [], products: [] });
    expect(unmapped.licenses[0]).toMatchObject({ customerId: null, productId: null, planId: null });
    expect(unmapped.issues).toEqual(
      expect.arrayContaining([
        { entity: "license", id: "10", code: "missing_customer_mapping", relatedIds: ["9"] },
        { entity: "license", id: "10", code: "missing_product_mapping", relatedIds: ["41"] },
      ]),
    );
    expect(unmapped.billingIssues).toEqual(result.billingIssues);
    expect(result.billingIssues).toContainEqual({
      entity: "license",
      id: "10",
      code: "unverified_renewal_billing",
      relatedIds: [],
    });
    expect(await storedRows()).toEqual(before);
  });

  it("refuses an omitted, foreign, unbound or non-EDD connection", async () => {
    const seller = await seed("connection");
    const foreign = await seed("connection_foreign");
    await db.insert(connections).values([
      {
        id: "con_unbound",
        sellerId: seller.sellerId,
        brandId: seller.brandId,
        provider: "edd",
        mode: "live",
        credentials: "",
      },
      {
        id: "con_wrong",
        sellerId: seller.sellerId,
        brandId: seller.brandId,
        provider: "polar",
        mode: "live",
        externalStoreId: "store-fixture",
        credentials: "",
      },
    ]);
    await expect(seller.plan({ ...seller.input, connectionId: undefined })).rejects.toHaveProperty(
      "issues",
    );
    await expect(
      seller.plan({ ...seller.input, connectionId: foreign.connectionId }),
    ).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
    for (const connectionId of ["con_unbound", "con_wrong"]) {
      await expect(seller.plan({ ...seller.input, connectionId })).rejects.toMatchObject({
        code: "invalid_input",
        status: 400,
      });
    }
    await expect(seller.plan({ ...seller.input, snapshot: "invalid export" })).rejects.toThrow(
      "Invalid EDD export JSON",
    );
  });

  it("refuses foreign targets and plans that do not belong to the mapped product", async () => {
    const seller = await seed("catalog");
    const foreign = await seed("catalog_foreign");
    await db.insert(products).values({
      id: "prd_other",
      sellerId: seller.sellerId,
      brandId: seller.brandId,
      slug: "other",
      name: "Other",
      kind: "plugin",
    });
    const before = await storedRows();
    await expect(
      seller.plan({ ...seller.input, customers: foreign.input.customers }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: "EDD customer mapping must target a seller-owned customer",
    });
    for (const products of [
      foreign.input.products,
      [{ ...seller.input.products[0], productId: "prd_other" }],
    ]) {
      await expect(seller.plan({ ...seller.input, products })).rejects.toMatchObject({
        code: "invalid_input",
        message:
          "EDD product mapping must target a seller-owned plan of the mapped product on the connection's brand",
      });
    }
    expect(await storedRows()).toEqual(before);
  });

  it("preserves connection scope after a URL change and reports a case-insensitive key collision on a second store", async () => {
    const seller = await seed("original");
    const foreign = await seed("clone_foreign");
    await db.insert(connections).values({
      id: "con_clone",
      sellerId: seller.sellerId,
      brandId: seller.brandId,
      provider: "edd",
      mode: "live",
      externalStoreId: "clone-fixture",
      credentials: "",
    });
    const existingLicense = await seedLicense(seller);
    const before = await storedRows();
    const original = await seller.plan();
    const moved = await seller.plan({
      ...seller.input,
      snapshot: JSON.stringify({
        ...fixture,
        source: { ...fixture.source, home: "https://moved.example.test" },
      }),
    });
    expect(moved).toEqual({
      ...original,
      connectionId: seller.connectionId,
      sourceLabel: "https://moved.example.test",
    });

    const collision = {
      entity: "license",
      id: "10",
      code: "existing_normalized_key",
      relatedIds: [existingLicense],
    };
    const clone = await seller.plan({ ...seller.input, connectionId: "con_clone" });
    expect(clone.connectionId).toBe("con_clone");
    expect(clone.issues).toEqual([...original.issues, collision]);
    const distinct = await seller.plan({
      ...seller.input,
      connectionId: "con_clone",
      snapshot: JSON.stringify({
        ...fixture,
        licenses: fixture.licenses.map((row) =>
          row.id === "10" ? { ...row, license_key: "00000000000000000000000000000020" } : row,
        ),
      }),
    });
    expect(distinct.issues).toEqual(original.issues);
    expect((await foreign.plan()).issues).toEqual(original.issues);
    expect(await storedRows()).toEqual(before);
  });

  it("checks a source binding beyond the first D1 bind batch", async () => {
    const seller = await seed("batch");
    const existingLicense = await seedLicense(seller);
    const source = fixture.licenses.find(({ id }) => id === "10");
    if (!source) throw new Error("Missing fixture license");
    const snapshot = {
      ...fixture,
      licenses: [
        ...Array.from({ length: 101 }, (_, index) => ({
          ...source,
          id: String(index + 100),
          license_key: (index + 100).toString(16).padStart(32, "0"),
        })),
        { ...source, id: "201" },
      ],
      license_meta: [],
      activations: [],
    };
    await db.insert(externalRefs).values({
      id: "xrf_dangling",
      sellerId: seller.sellerId,
      connectionId: seller.connectionId,
      kind: "edd-license",
      externalId: "201",
      targetId: "lic_missing",
    });
    const result = await seller.plan({ ...seller.input, snapshot: JSON.stringify(snapshot) });
    expect(result.issues.slice(-2)).toEqual([
      { entity: "license", id: "201", code: "source_license_binding_conflict", relatedIds: [] },
      {
        entity: "license",
        id: "201",
        code: "existing_normalized_key",
        relatedIds: [existingLicense],
      },
    ]);
  });
});
