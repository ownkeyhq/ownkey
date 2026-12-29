import { and, asc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import {
  brandLogoPath,
  changeBrandLogo,
  discardBrandLogo,
  managedLogoVersion,
} from "../brands/logo";
import { readsAsOwnkey } from "../brands/reserved-name";
import { brands, connections } from "../db/schema";
import { newId } from "../ids";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { definedOnly, findBrand, hostname, nowIso, ref, slug, timestamps, unique } from "./shared";

const origin = z
  .string()
  .max(200)
  .regex(/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/, "an origin such as https://example.com");
const httpsUrl = z.url({ protocol: /^https$/ }).max(500);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "a hex color such as #1a2b3c");

const editable = {
  name: z.string().min(1).max(120),
  domain: hostname.nullable(),
  account_url: httpsUrl.nullable(),
  from_email: z.email().max(254).nullable(),
  from_name: z.string().min(1).max(120).nullable(),
  logo_url: httpsUrl.nullable(),
  colors: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), color).nullable(),
  embed_origins: z.array(origin).max(20),
};

const brandOut = z.object({
  id: z.string(),
  slug: z.string(),
  ...editable,
  logo_url: z
    .url()
    .max(500)
    .refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" ||
        (url.protocol === "http:" &&
          url.hostname.endsWith(".localhost") &&
          url.pathname.startsWith(`${brandLogoPath}/`))
      );
    })
    .nullable(),
  colors: z.record(z.string(), z.string()).nullable(),
  checkout_connection_id: z.string().nullable(),
  ...timestamps,
});

type BrandRow = typeof brands.$inferSelect;

function toBrand(row: BrandRow): z.input<typeof brandOut> {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    domain: row.domain,
    account_url: row.accountUrl,
    from_email: row.fromEmail,
    from_name: row.fromName,
    logo_url: row.logoUrl,
    colors: row.colors,
    embed_origins: row.embedOrigins,
    checkout_connection_id: row.checkoutConnectionId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function columns(input: Partial<Record<keyof typeof editable, unknown>>) {
  return definedOnly({
    name: input.name as string | undefined,
    domain: input.domain as string | null | undefined,
    accountUrl: input.account_url as string | null | undefined,
    fromEmail: input.from_email as string | null | undefined,
    fromName: input.from_name as string | null | undefined,
    logoUrl: input.logo_url as string | null | undefined,
    colors: input.colors as Record<string, string> | null | undefined,
    embedOrigins: input.embed_origins as string[] | undefined,
  });
}

function refuseOwnkeyNames(...names: (string | null | undefined)[]) {
  if (names.some((name) => name && readsAsOwnkey(name))) {
    throw new Refusal("invalid_input", "This name is reserved for Ownkey. Choose another.", 400);
  }
}

async function reload(ctx: OpContext, id: string) {
  return toBrand(await findBrand(ctx, id));
}

export const brandOps = [
  defineOp({
    name: "brands.list",
    summary: "List the seller's brands.",
    scope: "read",
    input: z.object({}),
    output: z.object({ brands: z.array(brandOut) }),
    http: { method: "GET", path: "/v1/brands" },
    handler: async (ctx) => {
      const rows = await ctx.db
        .select()
        .from(brands)
        .where(eq(brands.sellerId, ctx.auth.sellerId))
        .orderBy(asc(brands.slug));
      return { brands: rows.map(toBrand) };
    },
  }),
  defineOp({
    name: "brands.get",
    summary: "Get one brand by id or slug.",
    scope: "read",
    input: z.object({ brand: ref("brand") }),
    output: brandOut,
    http: { method: "GET", path: "/v1/brands/{brand}" },
    handler: async (ctx, input) => reload(ctx, input.brand),
  }),
  defineOp({
    name: "brands.create",
    summary: "Create a brand. The slug is unique per seller.",
    scope: "admin",
    input: z.object({
      slug,
      ...editable,
      domain: editable.domain.optional(),
      account_url: editable.account_url.optional(),
      from_email: editable.from_email.optional(),
      from_name: editable.from_name.optional(),
      logo_url: editable.logo_url.optional(),
      colors: editable.colors.optional(),
      embed_origins: editable.embed_origins.default([]),
    }),
    output: brandOut,
    http: { method: "POST", path: "/v1/brands" },
    handler: async (ctx, input) => {
      refuseOwnkeyNames(input.slug, input.name, input.from_name);
      const id = newId("brd");
      await unique(
        ctx.db.insert(brands).values({
          id,
          sellerId: ctx.auth.sellerId,
          slug: input.slug,
          ...columns(input),
          name: input.name,
        }),
        `A brand with slug "${input.slug}" already exists`,
      );
      return reload(ctx, id);
    },
  }),
  defineOp({
    name: "brands.update",
    summary: "Change a brand's name, domain, account page, sender, look or embed origins.",
    scope: "admin",
    input: z.object({ brand: ref("brand"), ...z.object(editable).partial().shape }),
    output: brandOut,
    http: { method: "PATCH", path: "/v1/brands/{brand}" },
    handler: async (ctx, input) => {
      const row = await findBrand(ctx, input.brand);
      // The dashboard sends every field, so a brand can still save the name it has.
      refuseOwnkeyNames(
        input.name === row.name ? null : input.name,
        input.from_name === row.fromName ? null : input.from_name,
      );
      const set = columns(input);
      if (set.logoUrl && managedLogoVersion(ctx.apiOrigin, row.id, set.logoUrl)) {
        if (set.logoUrl !== row.logoUrl) {
          throw new Refusal("logo_conflict", "Upload a new file to change this brand logo.", 409);
        }
        delete set.logoUrl;
      }
      if (Object.keys(set).length > 0) {
        const owned = and(eq(brands.id, row.id), eq(brands.sellerId, ctx.auth.sellerId));
        const update = ctx.db
          .update(brands)
          .set({ ...set, updatedAt: nowIso(ctx) })
          .where(owned);
        if (set.logoUrl === undefined) {
          await update;
        } else {
          const [[previous]] = await ctx.db.batch([
            ctx.db.select({ logoUrl: brands.logoUrl }).from(brands).where(owned),
            update,
          ]);
          if (previous) discardBrandLogo(ctx, { ...row, logoUrl: previous.logoUrl });
        }
      }
      return reload(ctx, row.id);
    },
  }),
  defineOp({
    name: "brands.uploadLogo",
    summary:
      "Upload a PNG, JPEG or WebP logo, up to 1 MB, if the brand still has the supplied updated_at.",
    scope: "admin",
    input: z.object({ brand: ref("brand"), expected_updated_at: z.string().min(1).max(50) }),
    output: brandOut,
    http: { method: "PUT", path: "/v1/brands/{brand}/logo" },
    upload: true,
    mcp: false,
    handler: async (ctx, input, upload) =>
      toBrand(
        await changeBrandLogo(
          ctx,
          await findBrand(ctx, input.brand),
          input.expected_updated_at,
          upload,
        ),
      ),
  }),
  defineOp({
    name: "brands.removeLogo",
    summary: "Remove the current brand logo if the brand still has the supplied updated_at.",
    scope: "admin",
    input: z.object({ brand: ref("brand"), expected_updated_at: z.string().min(1).max(50) }),
    output: brandOut,
    http: { method: "DELETE", path: "/v1/brands/{brand}/logo" },
    handler: async (ctx, input) =>
      toBrand(
        await changeBrandLogo(
          ctx,
          await findBrand(ctx, input.brand),
          input.expected_updated_at,
          null,
        ),
      ),
  }),
  defineOp({
    name: "brands.setCheckoutConnection",
    summary:
      "Set the connection a brand uses for new payments and renewals, or null to clear it. The connection must belong to the brand.",
    scope: "admin",
    input: z.object({ brand: ref("brand"), connection_id: z.string().min(1).max(80).nullable() }),
    output: brandOut,
    http: { method: "PUT", path: "/v1/brands/{brand}/checkout-connection" },
    handler: async (ctx, input) => {
      const row = await findBrand(ctx, input.brand);
      if (input.connection_id !== null) {
        const [connection] = await ctx.db
          .select({ id: connections.id, state: connections.state })
          .from(connections)
          .where(
            and(
              eq(connections.id, input.connection_id),
              eq(connections.brandId, row.id),
              eq(connections.sellerId, ctx.auth.sellerId),
              ne(connections.provider, "edd"),
              ne(connections.provider, "paddle_classic"),
            ),
          );
        if (!connection) {
          throw new Refusal(
            "not_found",
            `No connection "${input.connection_id}" on this brand`,
            404,
          );
        }
        if (connection.state !== "active") {
          throw new Refusal("conflict", "Only an active connection takes new payments", 409);
        }
      }
      await ctx.db
        .update(brands)
        .set({ checkoutConnectionId: input.connection_id, updatedAt: nowIso(ctx) })
        .where(eq(brands.id, row.id));
      return reload(ctx, row.id);
    },
  }),
];
