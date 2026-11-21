import { z } from "zod";
import { normalizeKey } from "../../licenses/access";
import { normalizeSiteUrl, siteKind } from "../../sites/patterns";
import { eddGatewayIdentity, isEddPaddleClassicGateway } from "./gateways";
import type { EddExport } from "./source";
import { eddAmountBeforeTax, eddEpochDate, eddLocalDateConverter, eddUtcDate } from "./values";

type CustomerMapping<T> = { sourceCustomerId: string; customerId: T };
type ProductMapping = {
  downloadId: string;
  priceId: string | null;
  productId: string;
  planId: string;
};

interface PlanOptions<T> {
  customers?: readonly CustomerMapping<T>[];
  products?: readonly ProductMapping[];
  licenseDates?: { timeZone: string; expiration: "wordpress-local" | "unix" };
}

type Entity = "license" | "customer" | "activation" | "order" | "order_item" | "subscription";
export type EddPlanIssue = { entity: Entity; id: string; code: string; relatedIds: string[] };
type PaymentKind = "new" | "renewal" | "upgrade";
type LicenseLink = "purchase" | "license_history" | "order_item";

const emailSchema = z.email();
export const normalizeEddEmail = (email: string) => email.trim().toLowerCase();
const paidStatuses = new Set([
  "complete",
  "completed",
  "publish",
  "edd_subscription",
  "partially_refunded",
  "refunded",
  "revoked",
  "on_hold",
]);
const unpaidStatuses = new Set(["pending", "abandoned", "processing", "failed", "cancelled"]);

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function byId(left: string, right: string): number {
  return left.length - right.length || compare(left, right);
}

function ids(values: Iterable<string>) {
  return [...new Set(values)].sort(byId);
}

function ordered<T extends { id: string }>(rows: readonly T[]) {
  return [...rows].sort((left, right) => byId(left.id, right.id));
}

function reference(value: string | null): string | null {
  return value !== null && /^[1-9][0-9]*$/.test(value) ? value : null;
}

function price(value: string | null): string | null {
  return value === "" ? null : value;
}

function productKey(downloadId: string | null, priceId: string | null): string {
  return JSON.stringify([downloadId, price(priceId)]);
}

function add<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const rows = map.get(key);
  if (rows) rows.push(value);
  else map.set(key, [value]);
}

function group<T, K>(rows: readonly T[], key: (row: T) => K): Map<K, T[]> {
  const result = new Map<K, T[]>();
  for (const row of rows) add(result, key(row), row);
  return result;
}

function bySourceId<T extends { id: string }>(rows: readonly T[]) {
  return new Map(rows.map((row) => [row.id, row]));
}

export function projectSite(raw: string) {
  const siteUrl = raw.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(siteUrl)?.[0];
  const authority = siteUrl.slice(scheme?.length ?? 0);
  if (/[\p{Cc}\s\\]/u.test(siteUrl) || authority === "" || authority.startsWith("/")) return null;
  const address = scheme ? siteUrl : `http://${siteUrl}`;
  const url = URL.parse(address);
  if (!url?.hostname || url.username || url.password || !["http:", "https:"].includes(url.protocol))
    return null;
  const normalized = normalizeSiteUrl(siteUrl);
  if (normalized === "" || normalized.length > 500) return null;
  return { siteUrl, normalized, kind: siteKind(siteUrl) };
}

export function planEddImport<T = string>(snapshot: EddExport, options: PlanOptions<T> = {}) {
  const issues: EddPlanIssue[] = [];
  const billingIssues: EddPlanIssue[] = [];
  function report(entity: Entity, id: string, code: string, related: Iterable<string> = []) {
    issues.push({ entity, id, code, relatedIds: ids(related) });
  }
  function reportBilling(entity: Entity, id: string, code: string) {
    billingIssues.push({ entity, id, code, relatedIds: [] });
  }

  const licenseRows = ordered(snapshot.licenses);
  const ordersById = bySourceId(snapshot.orders);
  const licensesById = bySourceId(licenseRows);
  const licenseMeta = group(snapshot.license_meta, (row) => row.license_id);
  const keys = group(licenseRows, (row) => normalizeKey(row.license_key));
  const customerMappings = group(options.customers ?? [], (row) => row.sourceCustomerId);
  const productMappings = group(options.products ?? [], (row) =>
    productKey(row.downloadId, row.priceId),
  );
  const convertLocal = options.licenseDates && eddLocalDateConverter(options.licenseDates.timeZone);

  const customerRows = ordered(snapshot.customers);
  const customerEmails = group(customerRows, (row) => normalizeEddEmail(row.email));
  const customers = customerRows.map((row) => {
    const email = normalizeEddEmail(row.email);
    const matches = customerMappings.get(row.id) ?? [];
    const sameEmail = customerEmails.get(email) ?? [];
    if (!emailSchema.safeParse(email).success) report("customer", row.id, "invalid_email");
    if (email && sameEmail.length > 1 && sameEmail[0]?.id === row.id)
      report(
        "customer",
        row.id,
        "duplicate_email",
        sameEmail.map((other) => other.id),
      );
    if (matches.length > 1) report("customer", row.id, "ambiguous_customer_mapping");
    return {
      id: row.id,
      email,
      name: row.name,
      customerId: matches.length === 1 ? (matches[0]?.customerId ?? null) : null,
    };
  });
  const customersById = bySourceId(customers);

  function mappedCustomer(
    entity: "license" | "order" | "subscription",
    id: string,
    rawId: string | null,
  ) {
    const sourceId = reference(rawId);
    const customer = sourceId === null ? undefined : customersById.get(sourceId);
    if (customer === undefined)
      report(entity, id, "missing_source_customer", sourceId === null ? [] : [sourceId]);
    if (!customer?.customerId)
      report(entity, id, "missing_customer_mapping", sourceId === null ? [] : [sourceId]);
    return customer?.customerId ?? null;
  }

  const links = new Map<string, Map<string, Set<LicenseLink>>>();
  function link(orderId: string, licenseId: string, via: LicenseLink) {
    let orderLinks = links.get(orderId);
    if (orderLinks === undefined) {
      orderLinks = new Map();
      links.set(orderId, orderLinks);
    }
    const sources = orderLinks.get(licenseId) ?? new Set<LicenseLink>();
    sources.add(via);
    orderLinks.set(licenseId, sources);
  }

  const purchaseLicenses = group(licenseRows, (row) => reference(row.payment_id));
  const licenses = licenseRows.map((row) => {
    const { id } = row;
    const keyNormalized = normalizeKey(row.license_key);
    const sharedKey = keys.get(keyNormalized) ?? [];
    if (sharedKey.length > 1 && sharedKey[0]?.id === id)
      report(
        "license",
        id,
        "duplicate_key",
        sharedKey.map((other) => other.id),
      );
    const parentId = reference(row.parent);
    const parent = parentId === null ? undefined : licensesById.get(parentId);
    if (parentId !== null && parent === undefined)
      report("license", id, "missing_parent_license", [parentId]);
    if (
      parent &&
      (parent.customer_id !== row.customer_id || parent.expiration !== row.expiration)
    ) {
      report("license", id, "conflicting_parent_license", [parent.id]);
    }

    const downloadId = reference(row.download_id);
    const targets =
      downloadId === null ? [] : (productMappings.get(productKey(downloadId, row.price_id)) ?? []);
    if (targets.length !== 1) {
      report(
        "license",
        id,
        targets.length ? "ambiguous_product_mapping" : "missing_product_mapping",
        downloadId === null ? [] : [downloadId],
      );
    }
    const target = targets.length === 1 ? targets[0] : undefined;
    const customerId = mappedCustomer("license", id, row.customer_id);

    const created = eddUtcDate(row.date_created);
    const createdAt = created && convertLocal ? convertLocal(created) : null;
    if (createdAt === null) report("license", id, "unresolved_creation_date");

    const epoch = row.expiration === null ? null : eddEpochDate(row.expiration);
    const endsAt =
      epoch && options.licenseDates?.expiration === "unix"
        ? epoch
        : epoch && convertLocal
          ? convertLocal(epoch)
          : null;
    let period: { endsAt: string | null; paymentId: null } | null = null;
    if (row.expiration === "0" || endsAt !== null) {
      period = { endsAt, paymentId: null };
    } else {
      report("license", id, "unresolved_expiration");
    }
    if (row.expiration !== "0") reportBilling("license", id, "unverified_renewal_billing");
    if (createdAt && endsAt && endsAt < createdAt)
      report("license", id, "expiration_before_creation");
    if (!["active", "inactive", "expired", "disabled"].includes(row.status)) {
      report("license", id, "unresolved_license_status");
    }

    const limit = row.activation_limit === null ? null : Number(row.activation_limit);
    const activationLimit =
      limit !== null && Number.isSafeInteger(limit) && limit >= 0
        ? { maximum: limit === 0 ? null : limit }
        : null;
    if (activationLimit === null) report("license", id, "unresolved_activation_limit");

    const purchaseId = reference(row.payment_id);
    if (purchaseId !== null) {
      if (ordersById.has(purchaseId)) link(purchaseId, id, "purchase");
      else report("license", id, "missing_source_order", [purchaseId]);
    }
    const history = new Set<string>();
    for (const meta of ordered(licenseMeta.get(id) ?? [])) {
      if (meta.meta_key !== "_edd_sl_payment_id") continue;
      const orderId = reference(meta.meta_value);
      if (orderId === null) report("license", id, "invalid_order_reference", [meta.id]);
      else if (history.has(orderId)) report("license", id, "duplicate_order_reference", [orderId]);
      else if (!ordersById.has(orderId)) report("license", id, "missing_source_order", [orderId]);
      else link(orderId, id, "license_history");
      if (orderId !== null) history.add(orderId);
    }
    return {
      source: row,
      key: row.license_key,
      keyNormalized,
      customerId,
      productId: target?.productId ?? null,
      planId: target?.planId ?? null,
      createdAt,
      period,
      activationLimit,
    };
  });

  const examinedParents = new Set<string>();
  for (const row of licenseRows) {
    const path = new Set<string>();
    let parent = licensesById.get(row.id);
    while (parent && !examinedParents.has(parent.id) && !path.has(parent.id)) {
      path.add(parent.id);
      parent = parent.parent === null ? undefined : licensesById.get(parent.parent);
    }
    if (parent && path.has(parent.id)) {
      const chain = [...path];
      report("license", parent.id, "cyclic_parent_license", chain.slice(chain.indexOf(parent.id)));
    }
    for (const id of path) examinedParents.add(id);
  }

  const activations = ordered(snapshot.activations).map((row) => {
    const site = projectSite(row.site_name);
    if (site === null) report("activation", row.id, "invalid_site_url");
    return { source: row, active: row.activated === "1", instanceId: `edd-${row.id}`, site };
  });
  const activeSites = group(
    activations.filter((row) => row.active && row.site !== null),
    (row) => JSON.stringify([row.source.license_id, row.site?.normalized]),
  );
  for (const rows of activeSites.values()) {
    const [first] = rows;
    if (first && rows.length > 1) {
      report(
        "activation",
        first.source.id,
        "duplicate_active_site",
        rows.map((row) => row.source.id),
      );
    }
  }

  const itemsByOrder = group(ordered(snapshot.order_items), (row) => row.order_id);
  const itemsById = bySourceId(snapshot.order_items);
  const itemKinds = new Map<string, Set<PaymentKind>>();
  const ambiguousItems = new Set<string>();
  const itemMeta = group(ordered(snapshot.order_item_meta), (row) => row.order_item_id);
  for (const [id, metadata] of itemMeta) {
    const item = itemsById.get(id);
    if (!item) continue;
    const byKey = group(metadata, (row) => row.meta_key);
    const kinds = new Set<PaymentKind>();
    for (const [key, kind] of [
      ["_option_is_renewal", "renewal"],
      ["_option_is_upgrade", "upgrade"],
    ] as const) {
      const flags = byKey.get(key) ?? [];
      if (flags.some((row) => row.meta_value === "1")) kinds.add(kind);
      if (flags.some((row) => !["1", "0", "", null].includes(row.meta_value))) {
        report(
          "order_item",
          id,
          "unsupported_order_item_flag",
          flags.map((row) => row.id),
        );
        ambiguousItems.add(id);
      }
      if (flags.length > 1) {
        report(
          "order_item",
          id,
          "duplicate_order_item_flag",
          flags.map((row) => row.id),
        );
        if (
          flags.some((row) => row.meta_value === "1") &&
          flags.some((row) => row.meta_value !== "1")
        )
          ambiguousItems.add(id);
      }
    }
    itemKinds.set(id, kinds);
    const metadataLinks = byKey.get("_option_license_id") ?? [];
    const targets = ids(metadataLinks.flatMap((row) => reference(row.meta_value) ?? []));
    if (metadataLinks.length > 1)
      report(
        "order_item",
        id,
        targets.length > 1 ? "ambiguous_license_reference" : "duplicate_license_reference",
        targets,
      );
    for (const target of targets) {
      if (licensesById.has(target)) link(item.order_id, target, "order_item");
      else report("order_item", id, "missing_linked_license", [target]);
    }
    if (metadataLinks.some((row) => reference(row.meta_value) === null)) {
      report("order_item", id, "invalid_license_reference");
    }
  }

  const upgradesFrom = new Map<string, string[]>();
  const invalidUpgrades = new Set<string>();
  const orderMeta = group(ordered(snapshot.order_meta), (row) => row.order_id);
  for (const [id, metadata] of orderMeta) {
    for (const key of ["_edd_sl_upgraded_payment_id", "_edd_sl_upgraded_to_payment_id"]) {
      const refs = metadata.filter((row) => row.meta_key === key);
      if (refs.length > 1)
        report(
          "order",
          id,
          "multiple_upgrade_references",
          refs.map((row) => row.id),
        );
      for (const meta of refs) {
        const other = reference(meta.meta_value);
        if (other === null || other === id || !ordersById.has(other)) {
          report("order", id, "unresolved_upgrade_reference", other === null ? [] : [other]);
          if (key === "_edd_sl_upgraded_payment_id") invalidUpgrades.add(id);
          continue;
        }
        if (key === "_edd_sl_upgraded_payment_id") add(upgradesFrom, id, other);
        else add(upgradesFrom, other, id);
      }
    }
  }

  const txByOrder = group(ordered(snapshot.transactions), (row) => row.order_id);
  const transactionOrders = new Map<string, string[]>();
  const orders = ordered(snapshot.orders).map((row) => {
    const { id } = row;
    const orderLinks = links.get(id) ?? new Map<string, Set<LicenseLink>>();
    const licenseIds = ids(orderLinks.keys());
    const licenseLinks = licenseIds.map((licenseId) => ({
      licenseId,
      via: [...(orderLinks.get(licenseId) ?? [])].sort(compare),
    }));
    const items = itemsByOrder.get(id) ?? [];
    const previousOrderIds = ids(upgradesFrom.get(id) ?? []);
    if (previousOrderIds.length > 1)
      report("order", id, "ambiguous_upgrade_source", previousOrderIds);
    const parentId = reference(row.parent);
    if (parentId !== null && (parentId === id || !ordersById.has(parentId)))
      report("order", id, "unresolved_order_parent", [parentId]);
    const relatedOrders = ids(
      parentId === null ? previousOrderIds : [...previousOrderIds, parentId],
    );
    const candidateLicenseIds = ids(
      relatedOrders.flatMap((orderId) => [...(links.get(orderId)?.keys() ?? [])]),
    ).filter((licenseId) => !orderLinks.has(licenseId));

    const customerId = mappedCustomer("order", id, row.customer_id);
    const customerConflicts = licenseIds.filter(
      (licenseId) => licensesById.get(licenseId)?.customer_id !== row.customer_id,
    );
    if (customerConflicts.length)
      report("order", id, "conflicting_license_customers", customerConflicts);
    if (row.type === "sale" && licenseIds.length === 0)
      report("order", id, "unresolved_order_licenses", candidateLicenseIds);
    if (licenseIds.length > 1) report("order", id, "multiple_order_licenses", licenseIds);

    const itemIds = items.map((item) => item.id);
    const kinds = new Set(items.flatMap((item) => [...(itemKinds.get(item.id) ?? [])]));
    if (row.status === "edd_subscription") kinds.add("renewal");
    if (previousOrderIds.length > 0) kinds.add("upgrade");
    const directPurchases = purchaseLicenses.get(id) ?? [];
    const purchasedItems = group(
      items.filter((item) => item.type === "download"),
      (item) => item.cart_index,
    );
    for (const [index, lines] of purchasedItems) {
      if (lines.length > 1)
        report(
          "order",
          id,
          "duplicate_cart_index",
          lines.map((item) => item.id),
        );
      const hasNewLicense = directPurchases.some(
        (license) =>
          reference(license.parent) === null &&
          license.cart_index === index &&
          lines.some(
            (item) =>
              productKey(item.product_id, item.price_id) ===
              productKey(license.download_id, license.price_id),
          ),
      );
      if (
        hasNewLicense &&
        lines.some((item) => (itemKinds.get(item.id)?.size ?? 0) === 0) &&
        parentId === null &&
        row.status !== "edd_subscription"
      )
        kinds.add("new");
    }
    if (
      kinds.size === 0 &&
      directPurchases.length > 0 &&
      parentId === null &&
      licenseLinks.every((entry) => entry.via.includes("purchase"))
    )
      kinds.add("new");
    const kindUnresolved =
      kinds.size !== 1 ||
      items.some((item) => ambiguousItems.has(item.id)) ||
      previousOrderIds.length > 1 ||
      invalidUpgrades.has(id);

    const transactions = txByOrder.get(id) ?? [];
    const transactionIds = [
      ...new Set(
        [
          ...transactions.map((tx) => tx.transaction_id),
          ...(orderMeta.get(id) ?? []).flatMap((meta) =>
            meta.meta_key === "_edd_payment_transaction_id" ? [meta.meta_value ?? ""] : [],
          ),
        ].filter((value) => value.trim() !== ""),
      ),
    ].sort(compare);
    if (transactionIds.length > 1)
      report(
        "order",
        id,
        "multiple_transaction_ids",
        transactions.map((tx) => tx.id),
      );
    if (row.type === "sale") {
      const gateway = eddGatewayIdentity(row.gateway);
      for (const txId of transactionIds)
        add(transactionOrders, JSON.stringify([gateway, row.mode, txId]), id);
    }

    const paidSale = row.type === "sale" && row.mode === "live" && paidStatuses.has(row.status);
    if (
      (row.type !== "sale" && row.type !== "refund") ||
      !["live", "test"].includes(row.mode) ||
      (row.type === "sale" && !paidStatuses.has(row.status) && !unpaidStatuses.has(row.status))
    ) {
      report("order", id, "unsupported_order_state");
    }
    if (
      row.type === "refund" ||
      ["refunded", "partially_refunded", "on_hold", "revoked"].includes(row.status)
    ) {
      report("order", id, "unresolved_order_adjustment", relatedOrders);
    }
    const completed = paidSale ? eddUtcDate(row.date_completed) : null;
    const orderCreated = eddUtcDate(row.date_created);
    const paidAt = completed && orderCreated && completed < orderCreated ? null : completed;
    const money = paidSale ? eddAmountBeforeTax(row.total, row.tax, row.currency) : null;
    const [kind] = kinds;
    if (paidSale && paidAt === null) report("order", id, "unresolved_payment_date");
    if (paidSale && money === null) report("order", id, "unresolved_payment_amount");
    if (paidSale && kindUnresolved) report("order", id, "unresolved_payment_kind", itemIds);

    const payment = paidAt && money && !kindUnresolved && kind ? { ...money, paidAt, kind } : null;
    return {
      source: row,
      customerId,
      itemIds,
      relatedOrders,
      licenseLinks,
      candidateLicenseIds,
      transactionIds,
      payment,
    };
  });

  for (const rows of transactionOrders.values()) {
    const [first] = rows;
    if (first && rows.length > 1) report("order", first, "reused_transaction_id", rows);
  }

  const subscriptionRows = ordered(snapshot.subscriptions ?? []);
  const profileKey = (row: (typeof subscriptionRows)[number]) =>
    JSON.stringify([eddGatewayIdentity(row.gateway), row.profile_id]);
  const profiles = group(subscriptionRows, profileKey);
  const subscriptions = subscriptionRows.map((row) => {
    const purchaseId = reference(row.parent_payment_id);
    const purchase = purchaseId === null ? undefined : ordersById.get(purchaseId);
    if (!purchase)
      report(
        "subscription",
        row.id,
        "missing_source_order",
        purchaseId === null ? [] : [purchaseId],
      );
    const customerId = mappedCustomer("subscription", row.id, row.customer_id);
    const candidates = purchaseId === null ? [] : (purchaseLicenses.get(purchaseId) ?? []);
    const customer = reference(row.customer_id);
    const product = reference(row.product_id);
    const matches = candidates.filter(
      (license) =>
        customer !== null &&
        customer === reference(license.customer_id) &&
        product !== null &&
        product === reference(license.download_id) &&
        (price(row.price_id) === null || price(row.price_id) === price(license.price_id)),
    );
    const candidateLicenseIds = matches.map((license) => license.id);
    const [match] = matches;
    const resolvedLicense =
      matches.length === 1 &&
      match &&
      price(row.price_id) === price(match.price_id) &&
      purchase?.customer_id === row.customer_id
        ? match
        : null;
    if (resolvedLicense === null) {
      report(
        "subscription",
        row.id,
        "unresolved_subscription_license",
        candidateLicenseIds.length ? candidateLicenseIds : candidates.map((license) => license.id),
      );
    }
    const sameProfile = profiles.get(profileKey(row)) ?? [];
    if (row.profile_id?.trim() && sameProfile.length > 1 && sameProfile[0]?.id === row.id) {
      report(
        "subscription",
        row.id,
        "duplicate_subscription_profile",
        sameProfile.map((other) => other.id),
      );
    }
    if (row.gateway && purchase?.gateway && row.gateway !== purchase.gateway) {
      report("subscription", row.id, "conflicting_subscription_gateway", [purchase.id]);
    }
    if ([row.gateway, purchase?.gateway].some(isEddPaddleClassicGateway)) {
      reportBilling("subscription", row.id, "missing_verified_paddle_classic_price");
    }
    return { source: row, customerId, licenseId: resolvedLicense?.id ?? null, candidateLicenseIds };
  });

  const subscriptionsByLicense = group(
    subscriptions.filter((row) => row.licenseId !== null),
    (row) => row.licenseId,
  );
  for (const [licenseId, rows] of subscriptionsByLicense) {
    if (licenseId !== null && rows.length > 1)
      report(
        "license",
        licenseId,
        "multiple_license_subscriptions",
        rows.map((row) => row.source.id),
      );
  }

  for (const { source } of orders) {
    if (source.status === "edd_subscription" && isEddPaddleClassicGateway(source.gateway)) {
      reportBilling("order", source.id, "missing_verified_paddle_classic_price");
    }
  }

  issues.sort(
    (left, right) =>
      compare(left.entity, right.entity) ||
      byId(left.id, right.id) ||
      compare(left.code, right.code) ||
      compare(left.relatedIds.join(","), right.relatedIds.join(",")),
  );
  return {
    sourceLabel: snapshot.source.home,
    customers,
    licenses,
    activations,
    orders,
    subscriptions: snapshot.subscriptions === null ? null : subscriptions,
    issues,
    billingIssues,
  };
}
