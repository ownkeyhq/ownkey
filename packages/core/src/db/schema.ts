import { getTableColumns, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  index,
  integer,
  type SQLiteColumnBuilderBase,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { type IdPrefix, newId } from "../ids";
import { nowIso } from "../time";

const sqlNow = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

function timestamps() {
  return {
    createdAt: text("created_at").notNull().default(sqlNow),
    updatedAt: text("updated_at")
      .notNull()
      .default(sqlNow)
      .$onUpdate(() => nowIso()),
  };
}

function owned(prefix: IdPrefix) {
  return {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => newId(prefix)),
    sellerId: text("seller_id")
      .notNull()
      .references(() => sellers.id),
    ...timestamps(),
  };
}

export const sellers = sqliteTable("sellers", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => newId("sel")),
  name: text("name").notNull(),
  plan: text("plan"),
  trialEndsAt: text("trial_ends_at"),
  ...timestamps(),
});

export const sellerHostedBilling = sqliteTable(
  "seller_hosted_billing",
  {
    ...owned("shb"),
    checkoutId: text("checkout_id"),
    checkoutStartedAt: text("checkout_started_at"),
    subscriptionId: text("subscription_id"),
    subscriptionStatus: text("subscription_status"),
    subscriptionVersion: text("subscription_version"),
    interval: text("interval", { enum: ["month", "year"] }),
    upgradeAttemptedOn: text("upgrade_attempted_on"),
  },
  (t) => [uniqueIndex("seller_hosted_billing_seller_unique").on(t.sellerId)],
);

export const users = sqliteTable(
  "users",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => newId("usr")),
    email: text("email").notNull(),
    name: text("name"),
    ...timestamps(),
  },
  (t) => [uniqueIndex("users_email_unique").on(t.email)],
);

export const sellerUsers = sqliteTable("seller_users", {
  ...owned("sus"),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  role: text("role", { enum: ["owner", "admin", "support"] }).notNull(),
  notifySales: integer("notify_sales", { mode: "boolean" }).notNull().default(true),
  notifyRenewals: integer("notify_renewals", { mode: "boolean" }).notNull().default(true),
  notifyRefunds: integer("notify_refunds", { mode: "boolean" }).notNull().default(true),
  notifySubscriptions: integer("notify_subscriptions", { mode: "boolean" }).notNull().default(true),
});

export const sellerSignupLinks = sqliteTable(
  "seller_signup_links",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => newId("sgn")),
    email: text("email").notNull(),
    sellerName: text("seller_name").notNull(),
    hash: text("hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    sendingAt: text("sending_at"),
    sentAt: text("sent_at"),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("seller_signup_links_hash_unique").on(t.hash),
    index("seller_signup_links_expires_idx").on(t.expiresAt),
  ],
);

export const brands = sqliteTable(
  "brands",
  {
    ...owned("brd"),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    domain: text("domain"),
    accountUrl: text("account_url"),
    fromEmail: text("from_email"),
    fromName: text("from_name"),
    logoUrl: text("logo_url"),
    colors: text("colors", { mode: "json" }).$type<Record<string, string>>(),
    embedOrigins: text("embed_origins", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    checkoutConnectionId: text("checkout_connection_id").references(
      (): AnySQLiteColumn => connections.id,
    ),
  },
  (t) => [uniqueIndex("brands_seller_slug_unique").on(t.sellerId, t.slug)],
);

export const connectionTaxBehaviors = ["location", "inclusive", "exclusive"] as const;

export const connections = sqliteTable(
  "connections",
  {
    ...owned("con"),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    provider: text("provider").notNull(),
    mode: text("mode", { enum: ["live", "sandbox"] }).notNull(),
    state: text("state", { enum: ["active", "legacy", "closed"] })
      .notNull()
      .default("active"),
    closesAt: text("closes_at"),
    credentials: text("credentials").notNull(),
    webhookSecret: text("webhook_secret"),
    externalStoreId: text("external_store_id"),
    taxBehavior: text("tax_behavior", { enum: connectionTaxBehaviors }),
    externalStoreSlug: text("external_store_slug"),
    stripeMode: text("stripe_mode", { enum: ["billing", "managed_payments"] }),
  },
  (t) => [
    uniqueIndex("connections_store_unique").on(t.sellerId, t.provider, t.mode, t.externalStoreId),
  ],
);

// Existing connection queries also run before these columns are migrated.
export const {
  taxBehavior: _connectionTaxBehavior,
  externalStoreSlug: _connectionExternalStoreSlug,
  stripeMode: _connectionStripeMode,
  ...connectionColumns
} = getTableColumns(connections);
export type ConnectionRow = Omit<
  typeof connections.$inferSelect,
  "taxBehavior" | "externalStoreSlug" | "stripeMode"
>;

export const mailingOptIns = sqliteTable(
  "mailing_opt_ins",
  {
    ...owned("moi"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    apiKey: text("api_key").notNull(),
    field: text("field").notNull(),
    noticeVersion: text("notice_version").notNull(),
  },
  (t) => [uniqueIndex("mailing_opt_ins_connection_unique").on(t.connectionId)],
);

export const products = sqliteTable(
  "products",
  {
    ...owned("prd"),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix"),
    keyVisible: integer("key_visible", { mode: "boolean" }).notNull().default(true),
    installInstructions: text("install_instructions"),
    activateInstructions: text("activate_instructions"),
    logoUrl: text("logo_url"),
    salesOnly: integer("sales_only", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [uniqueIndex("products_seller_slug_unique").on(t.sellerId, t.slug)],
);

const planColumns = {
  ...owned("pln"),
  productId: text("product_id")
    .notNull()
    .references(() => products.id),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["single", "bundle"] })
    .notNull()
    .default("single"),
  activationLimit: integer("activation_limit"),
  freeSites: integer("free_sites").notNull().default(10),
  interval: text("interval", { enum: ["month", "year"] }),
  intervalCount: integer("interval_count").notNull().default(1),
  downloads: text("downloads", { enum: ["while_paid", "lifetime"] })
    .notNull()
    .default("while_paid"),
  supportInterval: text("support_interval", { enum: ["month", "year"] }),
  supportIntervalCount: integer("support_interval_count"),
  priceAmount: integer("price_amount"),
  renewalAmount: integer("renewal_amount"),
  currency: text("currency"),
};

export const plans = sqliteTable("plans", planColumns);

export const desktopPlans = sqliteTable("desktop_plans", {
  ...owned("dpl"),
  planId: text("plan_id")
    .notNull()
    .unique()
    .references(() => plans.id, { onDelete: "cascade" }),
  offlineDays: integer("offline_days").notNull(),
  features: text("features", { mode: "json" }).$type<string[]>().notNull(),
});

export function migratedPlanTable() {
  return sqliteTable("plans", {
    ...planColumns,
    graceDays: integer("grace_days").notNull().default(14),
  });
}

export const planGrants = sqliteTable(
  "plan_grants",
  {
    ...owned("pgr"),
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
  },
  (t) => [uniqueIndex("plan_grants_plan_product_unique").on(t.planId, t.productId)],
);

export const providerPrices = sqliteTable(
  "provider_prices",
  {
    ...owned("ppr"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id),
    kind: text("kind", { enum: ["new", "renewal", "locked"] }).notNull(),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    interval: text("interval", { enum: ["month", "year"] }),
    intervalCount: integer("interval_count"),
    externalProductId: text("external_product_id"),
    externalPriceId: text("external_price_id"),
  },
  (t) => [
    uniqueIndex("provider_prices_connection_kind_price_unique").on(
      t.connectionId,
      t.kind,
      t.externalPriceId,
    ),
  ],
);

export const customers = sqliteTable(
  "customers",
  {
    ...owned("cus"),
    email: text("email").notNull(),
    name: text("name"),
    country: text("country"),
  },
  (t) => [uniqueIndex("customers_seller_email_unique").on(t.sellerId, t.email)],
);

export const customerAccounts = sqliteTable(
  "customer_accounts",
  {
    ...owned("cac"),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    externalCustomerId: text("external_customer_id").notNull(),
  },
  (t) => [
    uniqueIndex("customer_accounts_connection_external_unique").on(
      t.connectionId,
      t.externalCustomerId,
    ),
  ],
);

function licenseTable<T extends Record<string, SQLiteColumnBuilderBase>>(extra: T) {
  return sqliteTable(
    "licenses",
    {
      ...owned("lic"),
      key: text("key").notNull(),
      keyNormalized: text("key_normalized").notNull(),
      productId: text("product_id")
        .notNull()
        .references(() => products.id),
      planId: text("plan_id")
        .notNull()
        .references(() => plans.id),
      customerId: text("customer_id")
        .notNull()
        .references(() => customers.id),
      disabledAt: text("disabled_at"),
      disabledReason: text("disabled_reason", { enum: ["chargeback", "refund", "manual"] }),
      paidUntil: text("paid_until"),
      supportUntil: text("support_until"),
      activationLimit: integer("activation_limit"),
      externalLimit: integer("external_limit"),
      freeSites: integer("free_sites"),
      siteExemption: integer("site_exemption", { mode: "boolean" }).notNull().default(true),
      lockedRenewalAmount: integer("locked_renewal_amount"),
      lockedRenewalCurrency: text("locked_renewal_currency"),
      source: text("source").notNull(),
      externalLicenseId: text("external_license_id"),
      externalOrderId: text("external_order_id"),
      enabledAt: text("enabled_at"),
      ...extra,
    },
    (t) => [
      uniqueIndex("licenses_seller_key_unique").on(t.sellerId, t.keyNormalized),
      uniqueIndex("licenses_trial_unique")
        .on(t.customerId, t.productId)
        .where(sql`${t.source} = 'trial'`),
      index("licenses_seller_order_idx").on(t.sellerId, t.externalOrderId),
      index("licenses_seller_external_idx").on(t.sellerId, t.externalLicenseId),
      index("licenses_customer_idx").on(t.customerId),
      index("licenses_seller_created_idx").on(t.sellerId, t.createdAt, t.id),
      index("licenses_seller_term_idx")
        .on(t.sellerId, t.paidUntil)
        .where(sql`${t.disabledAt} IS NULL`),
    ],
  );
}

export const licenses = licenseTable({});

export function migratedLicenseTable() {
  return licenseTable({
    remindersOptedOutAt: text("reminders_opted_out_at"),
    disabledSpans: text("disabled_spans", { mode: "json" }).$type<[string, string][]>(),
    manualLimitAt: text("manual_limit_at"),
    automationGraceSeenAt: text("automation_grace_seen_at"),
  });
}

function paymentTable<T extends Record<string, SQLiteColumnBuilderBase>>(extra: T) {
  return sqliteTable(
    "payments",
    {
      ...owned("pay"),
      customerId: text("customer_id").references(() => customers.id),
      licenseId: text("license_id").references(() => licenses.id),
      connectionId: text("connection_id")
        .notNull()
        .references(() => connections.id),
      checkoutId: text("checkout_id").references(() => checkouts.id),
      externalPaymentId: text("external_payment_id").notNull(),
      externalSubscriptionId: text("external_subscription_id"),
      externalOrderId: text("external_order_id"),
      kind: text("kind", { enum: ["new", "renewal", "upgrade"] }).notNull(),
      amount: integer("amount").notNull(),
      currency: text("currency").notNull(),
      taxAmount: integer("tax_amount"),
      feeAmount: integer("fee_amount"),
      netAmount: integer("net_amount"),
      taxBehavior: text("tax_behavior", { enum: ["exclusive", "inclusive"] }),
      receiptUrl: text("receipt_url"),
      paidAt: text("paid_at").notNull(),
      importedAt: text("imported_at"),
      ...extra,
    },
    (t) => [
      uniqueIndex("payments_connection_external_unique").on(t.connectionId, t.externalPaymentId),
      index("payments_connection_order_idx").on(t.connectionId, t.externalOrderId),
      index("payments_connection_subscription_idx").on(t.connectionId, t.externalSubscriptionId),
      index("payments_license_idx").on(t.licenseId),
      index("payments_customer_idx").on(t.customerId),
      index("payments_seller_paid_idx").on(t.sellerId, t.paidAt, t.id),
    ],
  );
}

export const payments = paymentTable({});

export function migratedPaymentTable() {
  return paymentTable({
    /** The plan of a sales-only product. Such a payment has no license. */
    planId: text("plan_id").references(() => plans.id),
  });
}

export const licensePeriods = sqliteTable(
  "license_periods",
  {
    ...owned("per"),
    licenseId: text("license_id")
      .notNull()
      .references(() => licenses.id),
    paymentId: text("payment_id").references(() => payments.id),
    startsAt: text("starts_at").notNull(),
    endsAt: text("ends_at"),
    interval: text("interval", { enum: ["month", "year"] }),
    intervalCount: integer("interval_count"),
    voidedAt: text("voided_at"),
    eddObservedAt: text("edd_observed_at"),
    eddPaymentCoveredThrough: text("edd_payment_covered_through"),
  },
  (t) => [
    uniqueIndex("license_periods_payment_unique").on(t.paymentId),
    index("license_periods_license_idx").on(t.licenseId),
  ],
);

export const refunds = sqliteTable(
  "refunds",
  {
    ...owned("ref"),
    paymentId: text("payment_id")
      .notNull()
      .references(() => payments.id),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    externalRefundId: text("external_refund_id").notNull(),
    kind: text("kind", { enum: ["refund", "chargeback"] }).notNull(),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    taxAmount: integer("tax_amount"),
    feeAmount: integer("fee_amount"),
    netAmount: integer("net_amount"),
    taxBehavior: text("tax_behavior", { enum: ["exclusive", "inclusive"] }),
    refundedAt: text("refunded_at").notNull(),
  },
  (t) => [
    uniqueIndex("refunds_connection_external_unique").on(t.connectionId, t.externalRefundId),
    index("refunds_payment_idx").on(t.paymentId),
    index("refunds_seller_refunded_idx").on(t.sellerId, t.refundedAt),
  ],
);

export const historicalPaddleAdjustments = sqliteTable(
  "historical_paddle_adjustments",
  {
    ...owned("ref"),
    paymentId: text("payment_id")
      .notNull()
      .references(() => payments.id),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    externalRefundId: text("external_refund_id").notNull(),
    externalOrderId: text("external_order_id").notNull(),
    kind: text("kind", { enum: ["refund", "chargeback"] }).notNull(),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    taxAmount: integer("tax_amount"),
    refundedAt: text("refunded_at").notNull(),
  },
  (t) => [
    uniqueIndex("historical_paddle_adjustments_external_unique").on(
      t.connectionId,
      t.kind,
      t.externalRefundId,
    ),
    index("historical_paddle_adjustments_payment_idx").on(t.paymentId),
  ],
);

function subscriptionTable<T extends Record<string, SQLiteColumnBuilderBase>>(extra: T) {
  return sqliteTable(
    "subscriptions",
    {
      ...owned("sub"),
      licenseId: text("license_id").references(() => licenses.id),
      connectionId: text("connection_id")
        .notNull()
        .references(() => connections.id),
      externalSubscriptionId: text("external_subscription_id").notNull(),
      migratedFromId: text("migrated_from_id").references((): AnySQLiteColumn => subscriptions.id),
      status: text("status", {
        enum: ["active", "past_due", "canceled", "ended", "paused"],
      }).notNull(),
      cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" })
        .notNull()
        .default(false),
      amount: integer("amount"),
      currency: text("currency"),
      currentPeriodEnd: text("current_period_end"),
      providerUpdatedAt: text("provider_updated_at"),
      paymentMethod: text("payment_method"),
      externalOrderId: text("external_order_id"),
      ...extra,
    },
    (t) => [
      uniqueIndex("subscriptions_connection_external_unique").on(
        t.connectionId,
        t.externalSubscriptionId,
      ),
      index("subscriptions_connection_order_idx").on(t.connectionId, t.externalOrderId),
      index("subscriptions_license_idx").on(t.licenseId),
    ],
  );
}

export const subscriptions = subscriptionTable({});

export function migratedSubscriptionTable() {
  return subscriptionTable({
    graceBlocked: integer("grace_blocked", { mode: "boolean" }).notNull().default(false),
    graceSnapshotAt: text("grace_snapshot_at"),
    graceInvoiceFloorAt: text("grace_invoice_floor_at"),
    /** The sales-only plan in the newest snapshot. Such a subscription renews no license. */
    planId: text("plan_id").references(() => plans.id),
  });
}

export const checkouts = sqliteTable(
  "checkouts",
  {
    ...owned("chk"),
    brandId: text("brand_id")
      .notNull()
      .references(() => brands.id),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    customerId: text("customer_id").references(() => customers.id),
    licenseId: text("license_id").references(() => licenses.id),
    planId: text("plan_id")
      .notNull()
      .references(() => plans.id),
    kind: text("kind", { enum: ["new", "renewal", "upgrade"] }).notNull(),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    externalCheckoutId: text("external_checkout_id"),
    url: text("url"),
    status: text("status", { enum: ["open", "paid", "expired"] })
      .notNull()
      .default("open"),
    expiresAt: text("expires_at"),
  },
  (t) => [
    uniqueIndex("checkouts_open_license_unique").on(t.licenseId).where(sql`${t.status} = 'open'`),
    index("checkouts_connection_external_idx").on(t.connectionId, t.externalCheckoutId),
  ],
);

export interface CheckoutOffer {
  productId: string;
  planId: string;
  amount: number;
  currency: string;
  billingCycle?: { interval: "month" | "year"; count: number } | null;
}

export const checkoutOffers = sqliteTable("checkout_offers", {
  ...owned("chk"),
  id: text("id")
    .primaryKey()
    .references(() => checkouts.id),
  offers: text("offers", { mode: "json" }).$type<CheckoutOffer[]>().notNull(),
});

export const matchQueue = sqliteTable(
  "match_queue",
  {
    ...owned("mtq"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    externalSubscriptionId: text("external_subscription_id").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    reason: text("reason").notNull(),
    candidates: text("candidates", { mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
    resolvedLicenseId: text("resolved_license_id").references(() => licenses.id),
    resolvedAt: text("resolved_at"),
  },
  (t) => [index("match_queue_seller_resolved_idx").on(t.sellerId, t.resolvedAt)],
);

function activationTable<T extends Record<string, SQLiteColumnBuilderBase>>(extra: T) {
  return sqliteTable(
    "activations",
    {
      ...owned("act"),
      licenseId: text("license_id")
        .notNull()
        .references(() => licenses.id),
      productId: text("product_id")
        .notNull()
        .references(() => products.id),
      instanceId: text("instance_id").notNull(),
      siteUrl: text("site_url").notNull(),
      siteUrlNormalized: text("site_url_normalized").notNull(),
      kind: text("kind", { enum: ["production", "staging", "local", "machine"] }).notNull(),
      fingerprintHash: text("fingerprint_hash"),
      reportedEnvironment: text("reported_environment"),
      firstSeenAt: text("first_seen_at").notNull(),
      lastSeenAt: text("last_seen_at").notNull(),
      deactivatedAt: text("deactivated_at"),
      ...extra,
    },
    (t) => [
      uniqueIndex("activations_active_site_unique")
        .on(t.licenseId, t.productId, t.siteUrlNormalized)
        .where(sql`${t.deactivatedAt} IS NULL`),
      uniqueIndex("activations_active_machine_unique")
        .on(t.licenseId, t.productId, t.fingerprintHash)
        .where(
          sql`${t.kind} = 'machine' AND ${t.deactivatedAt} IS NULL AND ${t.fingerprintHash} IS NOT NULL`,
        ),
      uniqueIndex("activations_license_instance_unique").on(t.licenseId, t.instanceId),
      index("activations_seller_kind_idx").on(t.sellerId, t.kind, t.deactivatedAt),
    ],
  );
}

export const activations = activationTable({});

export const deviceChallenges = sqliteTable(
  "device_challenges",
  {
    ...owned("dch"),
    codeHash: text("code_hash").notNull().unique(),
    userCodeHash: text("user_code_hash").notNull().unique(),
    fingerprintHash: text("fingerprint_hash").notNull(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    licenseId: text("license_id").references(() => licenses.id, { onDelete: "cascade" }),
    expiresAt: text("expires_at").notNull(),
    claimedAt: text("claimed_at"),
  },
  (t) => [index("device_challenges_expiry_idx").on(t.expiresAt)],
);

export const deviceSessions = sqliteTable("device_sessions", {
  ...owned("dss"),
  activationId: text("activation_id")
    .notNull()
    .unique()
    .references(() => activations.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
});

export function migratedActivationTable() {
  return activationTable({
    inactiveSpans: text("inactive_spans", { mode: "json" }).$type<[string, string][]>(),
  });
}

export const lemonInstanceIds = sqliteTable(
  "lemon_instance_ids",
  {
    ...owned("lai"),
    licenseId: text("license_id")
      .notNull()
      .references(() => licenses.id),
    instanceId: text("instance_id").notNull(),
    activationId: text("activation_id")
      .notNull()
      .references(() => activations.id, { onDelete: "cascade" }),
    releaseId: text("release_id"),
  },
  (t) => [uniqueIndex("lemon_instance_ids_license_instance_unique").on(t.licenseId, t.instanceId)],
);

export const releases = sqliteTable(
  "releases",
  {
    ...owned("rel"),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    version: text("version").notNull(),
    channel: text("channel", { enum: ["stable", "beta"] })
      .notNull()
      .default("stable"),
    notes: text("notes"),
    releasedAt: text("released_at").notNull(),
    yankedAt: text("yanked_at"),
  },
  (t) => [uniqueIndex("releases_product_version_unique").on(t.productId, t.version)],
);

export const releaseAssets = sqliteTable(
  "release_assets",
  {
    ...owned("ast"),
    releaseId: text("release_id")
      .notNull()
      .references(() => releases.id),
    filename: text("filename").notNull(),
    r2Key: text("r2_key").notNull(),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    planIds: text("plan_ids", { mode: "json" }).$type<string[]>(),
    replaces: text("replaces"),
    platform: text("platform"),
    arch: text("arch"),
  },
  (t) => [
    uniqueIndex("release_assets_release_filename_unique").on(t.releaseId, t.filename),
    uniqueIndex("release_assets_r2_key_unique").on(t.r2Key),
    index("release_assets_seller_idx").on(t.sellerId),
  ],
);

export const nativeUpdateAssets = sqliteTable("native_update_assets", {
  ...owned("nua"),
  assetId: text("asset_id")
    .notNull()
    .unique()
    .references(() => releaseAssets.id, { onDelete: "cascade" }),
  sha256: text("sha256").notNull(),
  electronSha512: text("electron_sha512"),
  tauriSignature: text("tauri_signature"),
  sparkleSignature: text("sparkle_signature"),
  sparkleVersion: text("sparkle_version"),
});

export const releaseAssetRemovals = sqliteTable(
  "release_asset_removals",
  {
    ...owned("ast"),
    releaseId: text("release_id").notNull(),
    productId: text("product_id").notNull(),
    completedAt: text("completed_at"),
  },
  (t) => [
    uniqueIndex("release_asset_removals_pending_product")
      .on(t.productId)
      .where(sql`${t.completedAt} IS NULL`),
  ],
);

export const storageReservations = sqliteTable(
  "storage_reservations",
  {
    ...owned("ast"),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    r2Key: text("r2_key").notNull(),
    size: integer("size").notNull(),
    expiresAt: text("expires_at").notNull(),
    reclaiming: integer("reclaiming", { mode: "boolean" }).notNull().default(false),
    directUpload: text("direct_upload"),
  },
  (t) => [
    index("storage_reservations_seller_idx").on(t.sellerId),
    index("storage_reservations_expiry_idx").on(t.expiresAt),
  ],
);

export const providerEvents = sqliteTable(
  "provider_events",
  {
    ...owned("evt"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    externalEventId: text("external_event_id").notNull(),
    type: text("type").notNull(),
    status: text("status", { enum: ["pending", "processed", "failed"] })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    receivedAt: text("received_at").notNull(),
    processedAt: text("processed_at"),
    error: text("error"),
    body: text("body"),
  },
  (t) => [
    uniqueIndex("provider_events_connection_external_unique").on(t.connectionId, t.externalEventId),
    index("provider_events_status_received_idx").on(t.status, t.receivedAt),
  ],
);

export const emails = sqliteTable(
  "emails",
  {
    ...owned("eml"),
    customerId: text("customer_id").references(() => customers.id),
    template: text("template").notNull(),
    to: text("to").notNull(),
    status: text("status").notNull(),
    error: text("error"),
    sentAt: text("sent_at"),
    dedupeKey: text("dedupe_key"),
    brandId: text("brand_id").references(() => brands.id),
    licenseId: text("license_id").references(() => licenses.id),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    uniqueIndex("emails_seller_dedupe_unique").on(t.sellerId, t.dedupeKey),
    index("emails_customer_idx").on(t.customerId),
    index("emails_seller_license_idx").on(t.sellerId, t.licenseId),
    index("emails_status_created_idx").on(t.status, t.createdAt),
    index("emails_seller_sent_idx").on(t.sellerId, t.sentAt),
    index("emails_to_created_idx").on(t.to, t.createdAt),
  ],
);

export const emailDeliveryStatuses = [
  "deferred",
  "delivered",
  "bounced",
  "failed",
  "rejected",
  "complained",
] as const;

export const emailDeliveries = sqliteTable(
  "email_deliveries",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => newId("emd")),
    ...timestamps(),
    messageId: text("message_id").notNull(),
    emailId: text("email_id").references(() => emails.id, { onDelete: "cascade" }),
    attempt: integer("attempt"),
    status: text("status", { enum: emailDeliveryStatuses }),
    statusAt: text("status_at"),
    deliveredAt: text("delivered_at"),
    error: text("error"),
    errorAt: text("error_at"),
  },
  (t) => [
    uniqueIndex("email_deliveries_message_unique").on(t.messageId),
    index("email_deliveries_email_idx").on(t.emailId),
  ],
);

export const notificationKinds = [
  "sale",
  "renewal",
  "refund",
  "chargeback",
  "subscription_canceled",
  "renewal_failed",
] as const;

export const notifications = sqliteTable(
  "notifications",
  {
    ...owned("ntf"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind", { enum: notificationKinds }).notNull(),
    subjectId: text("subject_id").notNull(),
    amount: integer("amount"),
    currency: text("currency"),
    dedupeKey: text("dedupe_key").notNull(),
    readAt: text("read_at"),
    pushedAt: text("pushed_at"),
  },
  (t) => [
    uniqueIndex("notifications_user_dedupe_unique").on(t.userId, t.dedupeKey),
    index("notifications_seller_user_created_idx").on(t.sellerId, t.userId, t.createdAt, t.id),
    index("notifications_pushed_created_idx").on(t.pushedAt, t.createdAt),
  ],
);

export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    ...owned("psb"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
  },
  (t) => [
    uniqueIndex("push_subscriptions_seller_endpoint_unique").on(t.sellerId, t.endpoint),
    index("push_subscriptions_seller_user_idx").on(t.sellerId, t.userId),
  ],
);

export const apiKeys = sqliteTable(
  "api_keys",
  {
    ...owned("apk"),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    hash: text("hash").notNull(),
    scope: text("scope", {
      enum: ["admin", "read", "proxy", "automation_read", "automation_write"],
    }).notNull(),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
  },
  (t) => [
    uniqueIndex("api_keys_hash_unique").on(t.hash),
    index("api_keys_automation_idx")
      .on(t.sellerId)
      .where(sql`${t.revokedAt} IS NULL AND ${t.scope} IN ('automation_read', 'automation_write')`),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    ...owned("ses"),
    kind: text("kind", {
      enum: ["user", "customer", "embed", "signin_code", "browser_customer"],
    }).notNull(),
    subjectId: text("subject_id").notNull(),
    hash: text("hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
  },
  (t) => [uniqueIndex("sessions_hash_unique").on(t.hash)],
);

export const automationOrders = sqliteTable(
  "automation_orders",
  {
    ...owned("aor"),
    source: text("source").notNull(),
    storeId: text("store_id").notNull(),
    orderId: text("order_id").notNull(),
    lineId: text("line_id").notNull(),
    subscriptionId: text("subscription_id"),
    licenseId: text("license_id")
      .notNull()
      .references(() => licenses.id),
  },
  (t) => [
    uniqueIndex("automation_orders_line_unique").on(
      t.sellerId,
      t.source,
      t.storeId,
      t.orderId,
      t.lineId,
    ),
    index("automation_orders_subscription_idx").on(
      t.sellerId,
      t.source,
      t.storeId,
      t.subscriptionId,
    ),
    uniqueIndex("automation_orders_license_unique").on(t.licenseId),
  ],
);

export const automationCommands = sqliteTable(
  "automation_commands",
  {
    ...owned("acm"),
    action: text("action").notNull(),
    reference: text("reference").notNull(),
    targetId: text("target_id").notNull(),
    occurredAt: text("occurred_at").notNull(),
    inputHash: text("input_hash").notNull(),
    response: text("response", { mode: "json" }).notNull(),
  },
  (t) => [
    uniqueIndex("automation_commands_reference_unique").on(t.sellerId, t.reference),
    index("automation_commands_target_idx").on(t.sellerId, t.targetId, t.action, t.occurredAt),
  ],
);

export const automationEvents = sqliteTable(
  "automation_events",
  {
    ...owned("evt"),
    event: text("event").notNull(),
    brandId: text("brand_id"),
    productId: text("product_id"),
    payload: text("payload", { mode: "json" })
      .$type<Record<string, string | number | null>>()
      .notNull(),
    deadlineKey: text("deadline_key"),
  },
  (t) => [
    uniqueIndex("automation_deadline_unique").on(t.deadlineKey),
    index("automation_recent_idx").on(t.sellerId, t.event, t.createdAt),
    index("automation_expiry_idx").on(t.createdAt),
  ],
);

export const webhookEndpoints = sqliteTable(
  "webhook_endpoints",
  {
    ...owned("whe"),
    url: text("url").notNull(),
    secret: text("secret").notNull(),
    events: text("events", { mode: "json" }).$type<string[]>().notNull(),
    apiKeyId: text("api_key_id").references(() => apiKeys.id),
    brandId: text("brand_id"),
    productId: text("product_id"),
    disabledAt: text("disabled_at"),
  },
  (t) => [
    uniqueIndex("webhook_active_target_unique")
      .on(t.apiKeyId, t.secret)
      .where(sql`${t.disabledAt} IS NULL`),
    index("webhook_seller_idx").on(t.sellerId, t.disabledAt),
  ],
);

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    ...owned("whd"),
    endpointId: text("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id),
    eventId: text("event_id").references(() => automationEvents.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: text("next_attempt_at"),
  },
  (t) => [
    index("webhook_event_idx").on(t.eventId),
    index("webhook_endpoint_idx").on(t.endpointId),
    index("webhook_schedule_idx").on(t.status, t.nextAttemptAt),
    index("webhook_history_idx").on(t.sellerId, t.createdAt, t.id),
  ],
);

export const usageDaily = sqliteTable(
  "usage_daily",
  {
    ...owned("usd"),
    date: text("date").notNull(),
    validLicenses: integer("valid_licenses").notNull(),
  },
  (t) => [index("usage_daily_seller_date_idx").on(t.sellerId, t.date)],
);

export const sellerUsageLimits = sqliteTable(
  "seller_usage_limits",
  {
    ...owned("usl"),
    tier: text("tier").notNull(),
    validLicenses: integer("valid_licenses").notNull(),
    emailId: text("email_id").notNull(),
    advancedOn: text("advanced_on"),
  },
  (t) => [uniqueIndex("seller_usage_limits_seller_unique").on(t.sellerId)],
);

/** What a trial seller's payment events still take of its allowance, as of `updated_at`. */
export const sellerEventUsage = sqliteTable(
  "seller_event_usage",
  { ...owned("seu"), bytes: integer("bytes").notNull() },
  (t) => [uniqueIndex("seller_event_usage_seller_unique").on(t.sellerId)],
);

export const sitePatterns = sqliteTable("site_patterns", {
  ...owned("sip"),
  pattern: text("pattern").notNull(),
  kind: text("kind", { enum: ["local", "staging"] }).notNull(),
});

export const importRuns = sqliteTable("import_runs", {
  ...owned("imp"),
  connectionId: text("connection_id")
    .notNull()
    .references(() => connections.id),
  source: text("source").notNull(),
  part: text("part").notNull(),
  status: text("status").notNull(),
  cursor: text("cursor"),
  counts: text("counts", { mode: "json" })
    .$type<Record<string, number>>()
    .notNull()
    .default(sql`'{}'`),
  report: text("report", { mode: "json" }),
  error: text("error"),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at"),
});

export const externalRefs = sqliteTable(
  "external_refs",
  {
    ...owned("xrf"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id),
    kind: text("kind").notNull(),
    externalId: text("external_id").notNull(),
    targetId: text("target_id"),
    note: text("note"),
  },
  (t) => [
    index("external_refs_target_seller_kind_idx").on(t.targetId, t.sellerId, t.kind),
    uniqueIndex("external_refs_connection_kind_external_unique").on(
      t.connectionId,
      t.kind,
      t.externalId,
    ),
  ],
);

const lemonReconciliationResources = [
  "license-keys",
  "subscriptions",
  "license-key-instances",
] as const;

export const lemonReconciliationRuns = sqliteTable(
  "lemon_reconciliation_runs",
  {
    ...owned("lrr"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    startedOn: text("started_on").notNull(),
    attemptedOn: text("attempted_on").notNull(),
    completedOn: text("completed_on"),
    resource: text("resource", { enum: lemonReconciliationResources }).notNull(),
    next: text("next").notNull(),
    cleanDays: integer("clean_days").notNull().default(0),
  },
  (t) => [uniqueIndex("lemon_reconciliation_runs_scan").on(t.connectionId, t.startedOn)],
);

export const lemonReconciliationMismatches = sqliteTable(
  "lemon_reconciliation_mismatches",
  {
    ...owned("lrm"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    startedOn: text("started_on").notNull(),
    resource: text("resource", { enum: lemonReconciliationResources }).notNull(),
    externalId: text("external_id").notNull(),
    field: text("field").notNull(),
    ownkey: text("ownkey"),
    lemonSqueezy: text("lemon_squeezy"),
  },
  (t) => [
    uniqueIndex("lemon_reconciliation_mismatches_record").on(
      t.connectionId,
      t.startedOn,
      t.resource,
      t.externalId,
      t.field,
    ),
  ],
);

export const lemonReconciliationExplanations = sqliteTable(
  "lemon_reconciliation_explanations",
  {
    ...owned("lre"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    resource: text("resource", { enum: lemonReconciliationResources }).notNull(),
    externalId: text("external_id").notNull(),
    field: text("field").notNull(),
    ownkey: text("ownkey").notNull(),
    lemonSqueezy: text("lemon_squeezy").notNull(),
  },
  (t) => [
    uniqueIndex("lemon_reconciliation_explanations_record").on(
      t.connectionId,
      t.resource,
      t.externalId,
      t.field,
    ),
  ],
);
