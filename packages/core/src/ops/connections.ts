import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { open, seal } from "../crypto/secretbox";
import { hasColumn } from "../db/migrated";
import {
  type ConnectionRow,
  connectionColumns,
  connections,
  connectionTaxBehaviors,
} from "../db/schema";
import { newId } from "../ids";
import { log } from "../log";
import { adapterFor, capabilitiesOf } from "../providers/adapter";
import { LemonSqueezy } from "../providers/lemonsqueezy/client";
import {
  PaddleBilling,
  paddleAccountPattern,
  paddleKeyFor,
} from "../providers/paddle-billing/client";
import { classicPaymentReceipt } from "../providers/paddle-classic/adapter";
import { importPaddleClassicPublicKey } from "../providers/paddle-classic/webhook";
import { Polar } from "../providers/polar/client";
import { restrictedKeyFor, Stripe, StripeError, stripeModes } from "../providers/stripe/client";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import {
  findBrand,
  findPaymentConnection,
  hostname,
  id,
  isForeignKeyViolation,
  isoTime,
  nowIso,
  ref,
  timestamps,
  unique,
} from "./shared";

const provider = z.enum(["lemonsqueezy", "polar", "paddle_classic", "paddle_billing", "stripe"]);
const storeShape = {
  paddle_billing: paddleAccountPattern,
  paddle_classic: /^[1-9][0-9]{0,19}$/,
  lemonsqueezy: /^\d{1,12}$/,
  polar: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  stripe: /^acct_[A-Za-z0-9]{1,90}$/,
};
const state = z.enum(["active", "legacy", "closed"]);
const stripeMode = z.enum(stripeModes);
type StripeMode = z.output<typeof stripeMode>;

const connectionOut = z.object({
  id: z.string(),
  brand_id: z.string(),
  provider: z.string(),
  mode: z.enum(["live", "sandbox"]),
  state,
  closes_at: z.string().nullable(),
  external_store_id: z.string().nullable(),
  has_webhook_secret: z.boolean(),
  webhook_url: z
    .string()
    .nullable()
    .describe(
      "The URL to register as this connection's webhook endpoint with the provider. Null when the provider sends no webhooks or this deployment refuses its events: the connection is closed, or it is live on a sandbox-only deployment.",
    ),
  stripe_mode: stripeMode.nullable().optional(),
  capabilities: z.object({
    new_payments: z.boolean(),
    renewals: z.boolean(),
    price_mapping: z.enum(["product", "price"]).nullable(),
  }),
  ...timestamps,
});

function webhookUrl(ctx: OpContext, row: ConnectionRow): string | null {
  const webhook = adapterFor(row).webhook;
  if (!webhook || row.state === "closed") return null;
  if (ctx.providerMode !== undefined && row.mode !== ctx.providerMode) return null;
  return new URL(`/webhooks/${webhook.path}/${row.id}`, ctx.apiOrigin).href;
}

function toConnection(
  ctx: OpContext,
  row: ConnectionRow & { stripeMode?: StripeMode | null | undefined },
): z.input<typeof connectionOut> {
  return {
    id: row.id,
    brand_id: row.brandId,
    provider: row.provider,
    mode: row.mode,
    state: row.state,
    closes_at: row.closesAt,
    external_store_id: row.externalStoreId,
    has_webhook_secret: row.webhookSecret !== null,
    webhook_url: webhookUrl(ctx, row),
    ...(row.provider === "stripe" ? { stripe_mode: row.stripeMode ?? null } : {}),
    capabilities: capabilitiesOf(row),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function sealContext(row: Pick<ConnectionRow, "sellerId" | "id">, field: string): string {
  return `${row.sellerId}:${row.id}:${field}`;
}

export interface LemonSqueezyCredentials {
  api_key: string;
}

export async function connectionCredentials(
  ctx: OpContext,
  row: ConnectionRow,
): Promise<LemonSqueezyCredentials> {
  return JSON.parse(
    await open(ctx.secrets.credentialsKey, row.credentials, sealContext(row, "credentials")),
  ) as LemonSqueezyCredentials;
}

export async function webhookSecretOf(
  credentialsKey: string,
  row: ConnectionRow,
): Promise<string | null> {
  if (row.webhookSecret === null) return null;
  return open(credentialsKey, row.webhookSecret, sealContext(row, "webhook_secret"));
}

export async function lemonSqueezyFor(ctx: OpContext, row: ConnectionRow): Promise<LemonSqueezy> {
  if (row.provider !== "lemonsqueezy") {
    throw new Refusal(
      "invalid_input",
      `Connection ${row.id} is not a Lemon Squeezy connection`,
      400,
    );
  }
  return new LemonSqueezy((await connectionCredentials(ctx, row)).api_key, ctx.fetch);
}

export async function polarFor(ctx: OpContext, row: ConnectionRow): Promise<Polar> {
  if (row.provider !== "polar") {
    throw new Refusal("invalid_input", `Connection ${row.id} is not a Polar connection`, 400);
  }
  return new Polar((await connectionCredentials(ctx, row)).api_key, row.mode, ctx.fetch);
}

export async function paddleBillingFor(ctx: OpContext, row: ConnectionRow): Promise<PaddleBilling> {
  const { api_key } = await connectionCredentials(ctx, row);
  return paddleBillingClient(ctx, api_key, row.mode);
}

function paddleBillingClient(ctx: OpContext, key: string, mode: ConnectionRow["mode"]) {
  if (!paddleKeyFor(key, mode)) {
    throw new Refusal(
      "invalid_input",
      "api_key: Supply a Paddle Billing API key for this mode",
      400,
    );
  }
  return new PaddleBilling(key, mode, ctx.fetch);
}

export async function stripeFor(ctx: OpContext, row: ConnectionRow): Promise<Stripe> {
  const { api_key } = await connectionCredentials(ctx, row);
  if (!restrictedKeyFor(api_key, row.mode)) {
    throw new Refusal(
      "provider_unauthorized",
      "Stripe requires a restricted key for this mode",
      409,
    );
  }
  return new Stripe(api_key, ctx.fetch);
}

export async function paddleClassicReceiptFor(
  ctx: OpContext,
  row: ConnectionRow,
  subscription: string,
  payment: string,
) {
  return classicPaymentReceipt(
    ctx.fetch,
    row,
    (await connectionCredentials(ctx, row)).api_key,
    subscription,
    payment,
  );
}

const paddlePublicKey = z.string().min(1).max(8000);
const connectionApiKey = z.string().min(20).max(4000);

async function validatePaddlePublicKey(publicKey: string | undefined) {
  if (!publicKey || !(await importPaddleClassicPublicKey(publicKey).catch(() => null))) {
    throw new Refusal("invalid_input", "Supply a Paddle Classic RSA public key", 400);
  }
}

const storeOut = z.object({ id: z.string(), name: z.string(), url: z.string().nullable() });
const storeDetails = storeOut.omit({ id: true }).partial({ url: true });
const taxBehavior = z.enum(connectionTaxBehaviors);
const stripeAccount = z.object({
  id: z.string().regex(storeShape.stripe),
  business_profile: z.object({ name: z.string().nullish(), url: z.string().nullish() }).nullish(),
});
const stripeTaxSettings = z.object({
  status: z.string(),
  defaults: z.object({
    tax_behavior: z.enum(["inclusive", "exclusive", "inferred_by_currency"]).nullish(),
  }),
});

async function stripeTaxBehavior(stripe: Stripe, mode: StripeMode) {
  if (mode === "managed_payments") return "location";
  const settings = await stripe
    .request("GET", "tax/settings", stripeTaxSettings, {}, undefined, 2000)
    .catch((error: unknown) => {
      if (error instanceof StripeError && error.providerStatus === 403) return undefined;
      throw error;
    });
  if (settings === undefined) return undefined;
  if (settings.status !== "active") return null;
  const behavior = settings.defaults.tax_behavior;
  return behavior === "inclusive" || behavior === "exclusive" ? behavior : "location";
}

async function verifiedStripeTaxBehavior(
  stripe: Stripe,
  accountId: string | null,
  mode: StripeMode,
) {
  const account = await stripe.request("GET", "account", stripeAccount, {}, undefined, 2000);
  if (account.id !== accountId) {
    throw new Refusal(
      "invalid_input",
      "store_id: This restricted key belongs to a different Stripe account",
      400,
    );
  }
  return stripeTaxBehavior(stripe, mode);
}
const polarOrganization = z.object({
  id: z.string(),
  name: z.string(),
  website: storeDetails.shape.url,
  slug: z.string().min(1).nullish().catch(null),
  default_tax_behavior: taxBehavior.nullish().catch(null),
});
const lemonSqueezyStore = z.object({
  data: z.object({
    type: z.literal("stores"),
    id: z.string().regex(storeShape.lemonsqueezy),
    attributes: storeDetails,
  }),
});

async function readProviderStore(
  client: Polar | LemonSqueezy,
  storeId: string | null,
  signal?: AbortSignal,
): Promise<{
  store: z.output<typeof storeOut>;
  taxBehavior: z.output<typeof taxBehavior> | null;
  slug: string | null;
}> {
  const unavailable = () =>
    new Refusal("provider_error", "Could not verify the provider account", 502);
  if (storeId === null) throw unavailable();
  try {
    if (client instanceof Polar) {
      const org = polarOrganization.safeParse(
        await client.request<unknown>(
          "GET",
          `/v1/organizations/${encodeURIComponent(storeId)}`,
          undefined,
          signal,
        ),
      );
      if (!org.success || org.data.id !== storeId) throw unavailable();
      return {
        store: { id: org.data.id, name: org.data.name, url: org.data.website ?? null },
        taxBehavior: org.data.default_tax_behavior ?? null,
        slug: org.data.slug ?? null,
      };
    }
    const result = lemonSqueezyStore.safeParse(
      await client.get<unknown>(`/v1/stores/${encodeURIComponent(storeId)}`),
    );
    if (!result.success || Number(result.data.data.id) !== Number(storeId)) throw unavailable();
    const { id, attributes } = result.data.data;
    return {
      store: { id, name: attributes.name, url: attributes.url ?? null },
      taxBehavior: null,
      slug: null,
    };
  } catch (error) {
    if (
      error instanceof Refusal &&
      (!(client instanceof Polar) || error.code === "provider_unauthorized")
    ) {
      throw error;
    }
    throw unavailable();
  }
}

async function connectionColumnNames(ctx: OpContext): Promise<string[]> {
  const { results } = await ctx.d1
    .prepare("PRAGMA table_info(connections)")
    .all<{ name: string }>();
  return results.map(({ name }) => name);
}

export async function stripeModeOf(ctx: OpContext, row: ConnectionRow): Promise<StripeMode> {
  const { stripeMode } = connections;
  const [stored] = (await hasColumn(ctx.d1, "connections", "stripe_mode"))
    ? await ctx.db.select({ stripeMode }).from(connections).where(eq(connections.id, row.id))
    : [];
  if (!stored?.stripeMode) {
    throw new Refusal("stripe_mode_unavailable", "The Stripe connection mode is unavailable", 503);
  }
  return stored.stripeMode;
}

async function connectionWithMode(ctx: OpContext, id: string) {
  const row = await findPaymentConnection(ctx, id);
  return row.provider === "stripe"
    ? toConnection(ctx, { ...row, stripeMode: await stripeModeOf(ctx, row) })
    : toConnection(ctx, row);
}

function validateStripeKey(
  key: string | undefined,
  mode: "sandbox" | "live",
  secret: string | undefined,
) {
  if (key !== undefined && !restrictedKeyFor(key, mode)) {
    throw new Refusal(
      "invalid_input",
      "api_key: Supply a restricted Stripe key for the selected mode",
      400,
    );
  }
  if (secret !== undefined && !/^whsec_[A-Za-z0-9]+$/.test(secret)) {
    throw new Refusal(
      "invalid_input",
      "webhook_secret: Supply a Stripe endpoint signing secret",
      400,
    );
  }
}
export function hasConnectionTaxBehavior(ctx: OpContext): Promise<boolean> {
  return hasColumn(ctx.d1, "connections", "tax_behavior");
}

export function hasConnectionStoreSlug(ctx: OpContext): Promise<boolean> {
  return hasColumn(ctx.d1, "connections", "external_store_slug");
}

export async function fillStoreSlug(ctx: OpContext, row: ConnectionRow): Promise<string | null> {
  if (row.provider !== "polar") return null;
  try {
    const { slug } = await readProviderStore(
      await polarFor(ctx, row),
      row.externalStoreId,
      AbortSignal.timeout(2000),
    );
    if (slug !== null) {
      await ctx.db
        .update(connections)
        .set({ externalStoreSlug: slug })
        .where(
          and(
            eq(connections.sellerId, row.sellerId),
            eq(connections.id, row.id),
            isNull(connections.externalStoreSlug),
          ),
        );
    }
    return slug;
  } catch (error) {
    log("warn", "Polar organization slug unavailable", { connectionId: row.id, error });
    return null;
  }
}

export const dashboardConnectionOps = [
  defineOp({
    name: "connections.listPriceWarnings",
    summary: "List active checkout connections with a recorded inclusive tax policy.",
    scope: "read",
    input: z.object({}),
    output: z.object({ connection_ids: z.array(z.string()) }),
    http: { method: "POST", path: "/app/ops/connections.listPriceWarnings" },
    handler: async (ctx) => {
      if (!(await hasConnectionTaxBehavior(ctx))) return { connection_ids: [] };
      const rows = await ctx.db
        .select({ id: connections.id })
        .from(connections)
        .where(
          and(
            eq(connections.sellerId, ctx.auth.sellerId),
            eq(connections.provider, "polar"),
            eq(connections.state, "active"),
            eq(connections.taxBehavior, "inclusive"),
          ),
        );
      return { connection_ids: rows.map(({ id }) => id) };
    },
  }),
];

export const connectionOps = [
  defineOp({
    name: "connections.list",
    summary: "List provider connections, optionally of one brand. Credentials are never returned.",
    scope: "read",
    input: z.object({
      brand: ref("brand").optional(),
      include_shared: z
        .boolean()
        .optional()
        .describe("Include shared accounts when filtering by brand."),
    }),
    output: z.object({ connections: z.array(connectionOut) }),
    http: { method: "GET", path: "/v1/connections" },
    handler: async (ctx, input) => {
      const brandId = input.brand === undefined ? null : (await findBrand(ctx, input.brand)).id;
      const includeShared = brandId !== null && input.include_shared;
      const hasStripeMode = await hasColumn(ctx.d1, "connections", "stripe_mode");
      const rows = await ctx.db
        .select({
          ...connectionColumns,
          stripeMode: hasStripeMode ? connections.stripeMode : sql<null>`null`,
        })
        .from(connections)
        .where(
          and(
            eq(connections.sellerId, ctx.auth.sellerId),
            brandId === null || includeShared ? undefined : eq(connections.brandId, brandId),
            ne(connections.provider, "edd"),
          ),
        )
        .orderBy(asc(connections.createdAt));
      return {
        connections: rows
          .filter(
            (row) =>
              !includeShared || row.brandId === brandId || adapterFor(row).sharedAcrossBrands,
          )
          .map((row) => toConnection(ctx, row)),
      };
    },
  }),
  defineOp({
    name: "connections.create",
    summary:
      "Connect a brand to a provider account. Lemon Squeezy takes an API key and a store id; Polar takes an organization access token, the organization id as store_id and the webhook endpoint's secret. Paddle Classic takes the vendor ID as store_id, vendor auth code as api_key and the RSA public key as public_key. Paddle Billing takes the account ID, API key and webhook secret. Stripe takes a restricted key, account ID, endpoint signing secret and stripe_mode. Credentials are stored encrypted and never returned.",
    scope: "admin",
    input: z
      .object({
        brand: ref("brand"),
        provider,
        mode: z.enum(["live", "sandbox"]),
        api_key: connectionApiKey,
        store_id: z.string().max(100),
        webhook_secret: z.string().min(6).max(200).optional(),
        public_key: paddlePublicKey.optional(),
        stripe_mode: stripeMode.optional(),
      })
      .refine((i) => storeShape[i.provider].test(i.store_id), {
        message: "store_id: enter the account, organization, store or vendor ID for this provider",
        path: ["store_id"],
      })
      .refine((i) => (i.provider === "stripe") === (i.stripe_mode !== undefined), {
        message: "stripe_mode: Select Stripe Billing or Managed Payments for a Stripe connection",
        path: ["stripe_mode"],
      }),
    output: connectionOut,
    http: { method: "POST", path: "/v1/connections" },
    handler: async (ctx, input) => {
      const classic = input.provider === "paddle_classic";
      if (input.provider === "stripe") {
        validateStripeKey(input.api_key, input.mode, input.webhook_secret);
      }
      if (classic) await validatePaddlePublicKey(input.public_key);
      if ((classic && input.webhook_secret) || (!classic && input.public_key)) {
        throw new Refusal("invalid_input", "The verification key must match the provider", 400);
      }
      const verificationKey = input.public_key ?? input.webhook_secret;
      const brand = await findBrand(ctx, input.brand);
      const row = { id: newId("con"), sellerId: ctx.auth.sellerId };
      const duplicate = `Store ${input.store_id} is connected already`;
      const [existing] = await ctx.db
        .select({ id: connections.id })
        .from(connections)
        .where(
          and(
            eq(connections.sellerId, row.sellerId),
            eq(connections.provider, input.provider),
            eq(connections.mode, input.mode),
            eq(connections.externalStoreId, input.store_id),
          ),
        )
        .limit(1);
      if (existing) throw new Refusal("conflict", duplicate, 409);

      const columns = await connectionColumnNames(ctx);
      const hasTaxBehavior = columns.includes("tax_behavior");
      const hasStoreSlug = columns.includes("external_store_slug");
      if (input.stripe_mode && (!hasTaxBehavior || !columns.includes("stripe_mode"))) {
        throw new Refusal(
          "stripe_mode_unavailable",
          "Stripe connections are temporarily unavailable",
          503,
        );
      }
      const checked =
        (hasTaxBehavior || hasStoreSlug) && input.provider === "polar"
          ? await readProviderStore(
              new Polar(input.api_key, input.mode, ctx.fetch),
              input.store_id,
              AbortSignal.timeout(2000),
            ).catch(() => null)
          : null;
      const stripeTax = input.stripe_mode
        ? await verifiedStripeTaxBehavior(
            new Stripe(input.api_key, ctx.fetch),
            input.store_id,
            input.stripe_mode,
          )
        : null;
      let paddleTax = null;
      if (input.provider === "paddle_billing") {
        const paddle = paddleBillingClient(ctx, input.api_key, input.mode);
        await paddle.account(input.store_id);
        if (hasTaxBehavior) paddleTax = await paddle.defaultTaxBehavior();
      }
      const credentials: LemonSqueezyCredentials = { api_key: input.api_key };
      const encryptedCredentials = await seal(
        ctx.secrets.credentialsKey,
        JSON.stringify(credentials),
        sealContext(row, "credentials"),
      );
      const webhookSecret =
        verificationKey === undefined
          ? null
          : await seal(
              ctx.secrets.credentialsKey,
              verificationKey,
              sealContext(row, "webhook_secret"),
            );
      const policyColumn = hasTaxBehavior ? sql`, tax_behavior` : sql``;
      const policyValue = hasTaxBehavior
        ? sql`, ${checked?.taxBehavior ?? paddleTax ?? stripeTax ?? null}`
        : sql``;
      const slugColumn = hasStoreSlug ? sql`, external_store_slug` : sql``;
      const slugValue = hasStoreSlug ? sql`, ${checked?.slug ?? null}` : sql``;
      const stripeColumn = input.stripe_mode ? sql`, stripe_mode` : sql``;
      const stripeValue = input.stripe_mode ? sql`, ${input.stripe_mode}` : sql``;
      await unique(
        ctx.db.run(sql`
          INSERT INTO connections
            (id, seller_id, brand_id, provider, mode, credentials, webhook_secret, external_store_id${policyColumn}${slugColumn}${stripeColumn})
          VALUES (${row.id}, ${row.sellerId}, ${brand.id}, ${input.provider}, ${input.mode},
                  ${encryptedCredentials}, ${webhookSecret}, ${input.store_id}${policyValue}${slugValue}${stripeValue})
        `),
        duplicate,
      );
      return connectionWithMode(ctx, row.id);
    },
  }),
  defineOp({
    name: "connections.setEddDashboardHost",
    summary: "Set the hostname used for links to a WordPress store's imported EDD orders.",
    scope: "admin",
    input: z.object({ connection: id("connection"), host: hostname }),
    output: z.object({ host: hostname }),
    http: { method: "PUT", path: "/v1/connections/{connection}/edd-dashboard-host" },
    handler: async (ctx, { connection, host }) => {
      const [updated] = await ctx.db
        .update(connections)
        .set({ externalStoreSlug: host, updatedAt: nowIso(ctx) })
        .where(
          and(
            eq(connections.id, connection),
            eq(connections.sellerId, ctx.auth.sellerId),
            eq(connections.provider, "edd"),
          ),
        )
        .returning({ host: connections.externalStoreSlug });
      if (!updated) throw new Refusal("not_found", `No EDD connection "${connection}"`, 404);
      return { host };
    },
  }),
  defineOp({
    name: "connections.setCredentials",
    summary:
      "Replace a connection's API key, its webhook secret, or both. The old values are overwritten and never returned.",
    scope: "admin",
    input: z
      .object({
        connection: id("connection"),
        api_key: connectionApiKey.optional(),
        webhook_secret: z.string().min(6).max(200).optional(),
        public_key: paddlePublicKey.optional(),
      })
      .refine(
        (i) =>
          i.api_key !== undefined || i.webhook_secret !== undefined || i.public_key !== undefined,
        {
          message: "give api_key, webhook_secret or public_key",
        },
      ),
    output: connectionOut,
    http: { method: "PUT", path: "/v1/connections/{connection}/credentials" },
    handler: async (ctx, input) => {
      const row = await findPaymentConnection(ctx, input.connection);
      const classic = row.provider === "paddle_classic";
      if (row.provider === "stripe")
        validateStripeKey(input.api_key, row.mode, input.webhook_secret);
      if ((classic && input.webhook_secret) || (!classic && input.public_key)) {
        throw new Refusal("invalid_input", "The verification key must match the provider", 400);
      }
      if (input.public_key !== undefined) await validatePaddlePublicKey(input.public_key);
      const verificationKey = input.public_key ?? input.webhook_secret;
      const credentials: LemonSqueezyCredentials | null =
        input.api_key === undefined ? null : { api_key: input.api_key };
      const stripeTax =
        row.provider === "stripe" && credentials
          ? await verifiedStripeTaxBehavior(
              new Stripe(credentials.api_key, ctx.fetch),
              row.externalStoreId,
              await stripeModeOf(ctx, row),
            )
          : undefined;
      let paddleTax: Awaited<ReturnType<PaddleBilling["defaultTaxBehavior"]>> | undefined;
      if (row.provider === "paddle_billing" && credentials) {
        const paddle = paddleBillingClient(ctx, credentials.api_key, row.mode);
        await paddle.account(row.externalStoreId);
        paddleTax = await paddle.defaultTaxBehavior();
      }
      await ctx.db
        .update(connections)
        .set({
          ...(credentials === null
            ? {}
            : {
                credentials: await seal(
                  ctx.secrets.credentialsKey,
                  JSON.stringify(credentials),
                  sealContext(row, "credentials"),
                ),
              }),
          ...(verificationKey === undefined
            ? {}
            : {
                webhookSecret: await seal(
                  ctx.secrets.credentialsKey,
                  verificationKey,
                  sealContext(row, "webhook_secret"),
                ),
              }),
          ...((stripeTax !== undefined || paddleTax !== undefined) &&
          (await hasConnectionTaxBehavior(ctx))
            ? { taxBehavior: stripeTax ?? paddleTax ?? null }
            : {}),
          updatedAt: nowIso(ctx),
        })
        .where(eq(connections.id, row.id));
      return connectionWithMode(ctx, row.id);
    },
  }),
  defineOp({
    name: "connections.test",
    summary: "Check a connection's credentials by reading its provider account.",
    scope: "admin",
    input: z.object({ connection: id("connection") }),
    output: z.object({
      ok: z.boolean(),
      store: storeOut.nullable(),
      error: z.string().nullable(),
    }),
    http: { method: "POST", path: "/v1/connections/{connection}/test" },
    handler: async (ctx, input) => {
      const row = await findPaymentConnection(ctx, input.connection);
      if (row.provider === "paddle_billing") {
        try {
          const paddle = await paddleBillingFor(ctx, row);
          const account = await paddle.account(row.externalStoreId);
          if (await hasConnectionTaxBehavior(ctx)) {
            const behavior = await paddle.defaultTaxBehavior();
            await ctx.db
              .update(connections)
              .set({ taxBehavior: behavior, updatedAt: nowIso(ctx) })
              .where(
                and(
                  eq(connections.id, row.id),
                  eq(connections.sellerId, row.sellerId),
                  eq(connections.credentials, row.credentials),
                ),
              );
          }
          return {
            ok: true,
            store: {
              id: account.id,
              name: account.display_name ?? account.legal_name ?? "Paddle Billing",
              url: account.website ?? null,
            },
            error: null,
          };
        } catch {
          return { ok: false, store: null, error: "Could not verify the Paddle Billing account" };
        }
      }
      if (row.provider === "stripe") {
        const failure = { ok: false, store: null, error: "Could not verify the Stripe account" };
        try {
          const stripe = await stripeFor(ctx, row);
          const account = await stripe.request(
            "GET",
            "account",
            stripeAccount,
            {},
            undefined,
            2000,
          );
          if (account.id !== row.externalStoreId) return failure;
          const mode = await stripeModeOf(ctx, row);
          const behavior = await stripeTaxBehavior(stripe, mode);
          if (behavior !== undefined) {
            await ctx.db
              .update(connections)
              .set({ taxBehavior: behavior, updatedAt: nowIso(ctx) })
              .where(and(eq(connections.id, row.id), eq(connections.credentials, row.credentials)));
          }
          return {
            ok: true,
            store: {
              id: account.id,
              name: account.business_profile?.name ?? "Stripe",
              url: account.business_profile?.url ?? null,
            },
            error: null,
          };
        } catch {
          return failure;
        }
      }
      if (row.provider === "paddle_classic") {
        const { api_key } = await connectionCredentials(ctx, row);
        const vendorId = row.externalStoreId;
        const host = row.mode === "sandbox" ? "sandbox-vendors.paddle.com" : "vendors.paddle.com";
        const failure = {
          ok: false,
          store: null,
          error: "Could not verify the Paddle Classic vendor",
        };
        if (!vendorId) return failure;
        try {
          const response = await ctx.fetch(`https://${host}/api/2.0/subscription/users`, {
            method: "POST",
            body: new URLSearchParams({
              vendor_id: vendorId,
              vendor_auth_code: api_key,
              results_per_page: "1",
              page: "1",
            }),
            redirect: "manual",
            signal: AbortSignal.timeout(2000),
          });
          if (!response.ok) return failure;
          const result = z
            .object({ success: z.literal(true), response: z.array(z.unknown()) })
            .safeParse(await response.json());
          if (!result.success) return failure;
          return {
            ok: true,
            store: { id: vendorId, name: "Paddle Classic", url: null },
            error: null,
          };
        } catch {
          return failure;
        }
      }
      const client =
        row.provider === "polar" ? await polarFor(ctx, row) : await lemonSqueezyFor(ctx, row);
      let checked: Awaited<ReturnType<typeof readProviderStore>>;
      try {
        checked = await readProviderStore(client, row.externalStoreId);
      } catch (error) {
        if (error instanceof Refusal) return { ok: false, store: null, error: error.message };
        throw error;
      }
      if (await hasConnectionTaxBehavior(ctx)) {
        await ctx.db
          .update(connections)
          .set({ taxBehavior: checked.taxBehavior, updatedAt: nowIso(ctx) })
          .where(
            and(
              eq(connections.sellerId, row.sellerId),
              eq(connections.id, row.id),
              eq(connections.credentials, row.credentials),
              sql`${connections.taxBehavior} IS NOT ${checked.taxBehavior}`,
            ),
          );
      }
      if (checked.slug !== null && (await hasConnectionStoreSlug(ctx))) {
        await ctx.db
          .update(connections)
          .set({ externalStoreSlug: checked.slug })
          .where(
            and(
              eq(connections.sellerId, row.sellerId),
              eq(connections.id, row.id),
              sql`${connections.externalStoreSlug} IS NOT ${checked.slug}`,
            ),
          );
      }
      return { ok: true, store: checked.store, error: null };
    },
  }),
  defineOp({
    name: "connections.setState",
    summary:
      "Set a connection active, legacy (keeps receiving events for what it still bills) or closed, with the date the provider stops charging.",
    scope: "admin",
    input: z.object({
      connection: id("connection"),
      state,
      closes_at: isoTime.nullable().optional(),
    }),
    output: connectionOut,
    http: { method: "PUT", path: "/v1/connections/{connection}/state" },
    handler: async (ctx, input) => {
      const row = await findPaymentConnection(ctx, input.connection);
      await ctx.db
        .update(connections)
        .set({
          state: input.state,
          ...(input.closes_at === undefined ? {} : { closesAt: input.closes_at }),
          updatedAt: nowIso(ctx),
        })
        .where(eq(connections.id, row.id));
      return connectionWithMode(ctx, row.id);
    },
  }),
  defineOp({
    name: "connections.delete",
    summary:
      "Delete a connection that nothing refers to yet. One with prices, imports, events or payments is set closed instead.",
    scope: "admin",
    input: z.object({ connection: id("connection") }),
    output: z.object({ deleted: z.literal(true), id: z.string() }),
    http: { method: "DELETE", path: "/v1/connections/{connection}" },
    handler: async (ctx, input) => {
      const row = await findPaymentConnection(ctx, input.connection);
      try {
        await ctx.db.delete(connections).where(eq(connections.id, row.id));
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          throw new Refusal(
            "conflict",
            "This connection is in use; set its state to closed instead",
            409,
          );
        }
        throw error;
      }
      return { deleted: true as const, id: row.id };
    },
  }),
];
