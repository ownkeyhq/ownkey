import { isEddPaddleClassicGateway } from "./gateways";
import type { planEddImport } from "./plan";
import type { EddExport } from "./source";
import { eddAmountBeforeTax, eddOrderTotalsMatch, eddUtcDate } from "./values";

type Plan<T> = ReturnType<typeof planEddImport<T>>;
type Order<T> = Plan<T>["orders"][number];
type Payment = NonNullable<Order<unknown>["payment"]>;
export type EddHistoricalSale<T = string> = Payment & {
  sourceId: string;
  customerId: T;
  sourceLicenseIds: string[];
};

const completed = new Set(["complete", "completed", "publish", "edd_subscription"]);
const adjustments = new Set(["refunded", "partially_refunded", "on_hold", "revoked"]);
const gateways = new Set(["paypal", "paypal_commerce", "square", "stripe"]);
const itemFlags = {
  renewal: "_option_is_renewal",
  upgrade: "_option_is_upgrade",
};

function indexRows<T>(rows: T[], key: (row: T) => string) {
  const index = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const matches = index.get(id);
    if (matches) matches.push(row);
    else index.set(id, [row]);
  }
  return index;
}

export function projectEddHistoricalSales<T>(snapshot: EddExport, plan: Plan<T>, at?: string) {
  const items = indexRows(snapshot.order_items, (row) => row.order_id);
  const metadata = indexRows(snapshot.order_item_meta, (row) => row.order_item_id);
  const transactions = indexRows(snapshot.transactions, (row) => row.order_id);
  const sourceLicenses = new Map(snapshot.licenses.map((row) => [row.id, row]));
  const adjustedOrders = new Set(
    snapshot.orders.flatMap((row) => (row.type !== "sale" && row.parent ? [row.parent] : [])),
  );
  const orderIssues = new Map<string, string>();
  const undatedRenewalConflicts = new Set<string>();
  const itemIssues = new Map<string, string>();
  const duplicateHistoryOrders = new Set<string>();
  for (const { entity, id, code, relatedIds } of plan.issues) {
    if (entity === "order" && code === "reused_transaction_id") {
      for (const orderId of relatedIds) {
        orderIssues.set(orderId, code);
        undatedRenewalConflicts.add(orderId);
      }
    } else if (entity === "order" && code !== "multiple_order_licenses") {
      if (!orderIssues.has(id)) orderIssues.set(id, code);
      if (code !== "unresolved_payment_date") undatedRenewalConflicts.add(id);
    } else if (entity === "order_item" && !itemIssues.has(id)) {
      itemIssues.set(id, code);
    } else if (entity === "license" && code === "duplicate_order_reference") {
      for (const orderId of relatedIds) duplicateHistoryOrders.add(orderId);
    }
  }

  function verifyOrder(
    { source, customerId, itemIds }: Order<T>,
    issue: string | undefined,
  ): { customerId: T } | { code: string } {
    const { id, type, status, mode } = source;
    if (type === "refund" || adjustments.has(status) || adjustedOrders.has(id))
      return { code: "unresolved_order_adjustment" };
    if (type !== "sale" || !["live", "test"].includes(mode))
      return { code: "unsupported_order_state" };
    if (mode === "test") return { code: "test_order" };
    if (!completed.has(status))
      return {
        code:
          issue === "unsupported_order_state" ? "unsupported_order_state" : "order_not_completed",
      };
    if (!eddUtcDate(source.date_created)) return { code: "unresolved_payment_date" };
    if (!customerId) return { code: "missing_customer_mapping" };

    if (issue) return { code: issue };
    for (const itemId of itemIds) {
      const itemIssue = itemIssues.get(itemId);
      if (itemIssue) return { code: itemIssue };
    }
    return { customerId };
  }

  function verifyEvidence(
    { source, licenseLinks, transactionIds }: Order<T>,
    { amount, kind }: Pick<Payment, "amount" | "kind">,
    hasLaterRenewal?: (licenseId: string) => boolean,
  ): { sourceLicenseIds: string[] } | { code: string } {
    const { id, status, gateway, subtotal, discount, tax, currency } = source;
    if (licenseLinks.length === 0) return { code: "unresolved_payment_evidence" };
    const charged = eddAmountBeforeTax(subtotal, discount, currency);
    if (amount <= 0 || charged?.amount !== amount) return { code: "unresolved_payment_amount" };

    const [transaction, ...otherTransactions] = transactions.get(id) ?? [];
    if (
      (!gateways.has(gateway) && !isEddPaddleClassicGateway(gateway)) ||
      !transaction ||
      otherTransactions.length !== 0 ||
      transaction.gateway !== gateway ||
      !transaction.transaction_id ||
      /[\s\p{Cc}]/u.test(transaction.transaction_id) ||
      transactionIds.length !== 1
    )
      return { code: "unresolved_payment_gateway" };
    if (transaction.status !== "complete") return { code: "unresolved_payment_evidence" };
    if (eddAmountBeforeTax(transaction.total, tax, currency)?.amount !== amount)
      return { code: "unresolved_payment_amount" };

    const orderItems = items.get(id) ?? [];
    if (
      orderItems.length === 0 ||
      orderItems.some((item) => {
        if (
          item.type !== "download" ||
          item.status !== "complete" ||
          !/^[1-9][0-9]*$/.test(item.quantity)
        )
          return true;
        if (kind === "new" || status === "edd_subscription") return false;
        return !metadata
          .get(item.id)
          ?.some((meta) => meta.meta_key === itemFlags[kind] && meta.meta_value === "1");
      })
    )
      return { code: "unresolved_payment_evidence" };
    if (!eddOrderTotalsMatch(source, orderItems)) return { code: "unresolved_payment_amount" };

    const sourceLicenseIds = licenseLinks.map(({ licenseId }) => licenseId);
    const attached = new Set(sourceLicenseIds);
    const assigned = new Map<string, number>();
    for (const { licenseId, via } of licenseLinks) {
      const license = sourceLicenses.get(licenseId);
      if (!license) return { code: "unresolved_order_licenses" };

      const matches = orderItems.filter((item) => {
        if (item.product_id !== license.download_id) return false;
        if (kind === "new" && item.cart_index !== license.cart_index) return false;
        const itemLicense = metadata
          .get(item.id)
          ?.find((meta) => meta.meta_key === "_option_license_id");
        const linked = itemLicense
          ? itemLicense.meta_value === licenseId
          : kind === "new" || via.includes("license_history");
        if (!linked) return false;
        if ((item.price_id || null) === (license.price_id || null)) return true;
        return (
          kind === "new" &&
          license.payment_id === id &&
          licenseLinks.length === 1 &&
          orderItems.length === 1 &&
          item.quantity === "1" &&
          Boolean(item.price_id && license.price_id && hasLaterRenewal?.(licenseId))
        );
      });
      const bundleChild =
        kind === "new" &&
        license.parent !== null &&
        attached.has(license.parent) &&
        via.includes("purchase");
      if (
        (kind === "new") !== via.includes("purchase") ||
        (matches.length !== 1 && !(matches.length === 0 && bundleChild))
      )
        return { code: "unresolved_order_licenses" };
      const [matched] = matches;
      if (matched) {
        const count = (assigned.get(matched.id) ?? 0) + 1;
        if (count > Number(matched.quantity)) return { code: "unresolved_order_licenses" };
        assigned.set(matched.id, count);
      }
    }
    if (assigned.size !== orderItems.length) return { code: "unresolved_order_licenses" };
    return { sourceLicenseIds };
  }

  const renewalCandidates = indexRows(
    plan.orders.flatMap((order) => {
      if (!at) return [];
      const { source, payment, licenseLinks } = order;
      const [link] = licenseLinks;
      const orderItems = items.get(source.id);
      const eligible = payment
        ? payment.kind === "renewal" && payment.paidAt <= at
        : source.date_completed === null && !undatedRenewalConflicts.has(source.id);
      return eligible &&
        licenseLinks.length === 1 &&
        link?.via.includes("license_history") &&
        !duplicateHistoryOrders.has(source.id) &&
        orderItems?.length === 1 &&
        orderItems[0]?.quantity === "1"
        ? [{ licenseId: link.licenseId, order }]
        : [];
    }),
    ({ licenseId }) => licenseId,
  );
  const hasLaterRenewal = (licenseId: string, paidAt: string) => {
    if (at === undefined) return false;
    return (
      renewalCandidates.get(licenseId)?.some(({ order }) => {
        const { source, payment } = order;
        const createdAt = eddUtcDate(source.date_created);
        if (createdAt === null || createdAt <= paidAt || createdAt > at) return false;
        if (payment) {
          return (
            "customerId" in verifyOrder(order, orderIssues.get(source.id)) &&
            "sourceLicenseIds" in verifyEvidence(order, payment)
          );
        }

        const transaction = transactions.get(source.id)?.[0];
        const recordedAt = eddUtcDate(transaction?.date_created ?? null);
        const money = eddAmountBeforeTax(source.total, source.tax, source.currency);
        return (
          recordedAt !== null &&
          recordedAt > paidAt &&
          recordedAt <= at &&
          money !== null &&
          "customerId" in verifyOrder(order, undefined) &&
          "sourceLicenseIds" in verifyEvidence(order, { amount: money.amount, kind: "renewal" })
        );
      }) ?? false
    );
  };

  return plan.orders.map((order, index) => {
    const orderIndex = index + 1;
    const { source, payment } = order;
    const checked = verifyOrder(order, orderIssues.get(source.id));
    if ("code" in checked) return { orderIndex, ...checked };
    if (!payment) return { orderIndex, code: "unresolved_payment_evidence" };
    const evidence = verifyEvidence(order, payment, (licenseId) =>
      hasLaterRenewal(licenseId, payment.paidAt),
    );
    if ("code" in evidence) return { orderIndex, ...evidence };
    return { orderIndex, sale: { ...payment, sourceId: source.id, ...checked, ...evidence } };
  });
}
