import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { connections } from "../db/schema";
import { newId } from "../ids";
import { eddSource, eddSourceFields, selectEddSources } from "../providers/edd/connection";
import { defineOp, Refusal } from "./registry";
import { findBrand, ref, slug } from "./shared";

export const eddSourceOps = [
  defineOp({
    name: "imports.edd.registerSource",
    summary: "Register an EDD import source for a brand by its stable seller-chosen slug.",
    scope: "admin",
    input: z.object({ brand: ref("brand"), slug }),
    output: eddSource,
    http: { method: "POST", path: "/v1/imports/edd/sources" },
    handler: async (ctx, input) => {
      const brand = await findBrand(ctx, input.brand);
      const sellerId = ctx.auth.sellerId;
      await ctx.db.run(sql`
        INSERT INTO connections (id, seller_id, brand_id, provider, mode, state, credentials, external_store_id)
        VALUES (${newId("con")}, ${sellerId}, ${brand.id}, ${eddSourceFields.provider},
                ${eddSourceFields.mode}, ${eddSourceFields.state}, ${eddSourceFields.credentials}, ${input.slug})
        ON CONFLICT (seller_id, provider, mode, external_store_id) DO NOTHING
      `);
      const [source] = await selectEddSources(
        ctx.db,
        sellerId,
        and(eq(connections.brandId, brand.id), eq(connections.externalStoreId, input.slug)),
      );
      if (!source) throw new Refusal("conflict", "This EDD source slug is already in use", 409);
      return eddSource.parse(source);
    },
  }),
  defineOp({
    name: "imports.edd.listSources",
    summary: "List the seller's EDD import sources, optionally for one brand.",
    scope: "read",
    input: z.object({ brand: ref("brand").optional() }),
    output: z.object({ sources: z.array(eddSource) }),
    http: { method: "GET", path: "/v1/imports/edd/sources" },
    handler: async (ctx, input) => {
      const brand = input.brand === undefined ? null : await findBrand(ctx, input.brand);
      const rows = await selectEddSources(
        ctx.db,
        ctx.auth.sellerId,
        brand === null ? undefined : eq(connections.brandId, brand.id),
      ).orderBy(asc(connections.createdAt), asc(connections.id));
      const sources = rows.flatMap((row) => {
        const parsed = eddSource.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      });
      return { sources };
    },
  }),
];
