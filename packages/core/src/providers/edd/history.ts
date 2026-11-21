import { isEddPaddleClassicGateway } from "./gateways";
import type { planEddImport } from "./plan";
import type { EddExport } from "./source";
import { eddAmountBeforeTax, eddOrderTotalsMatch, eddUtcDate } from "./values";

type Plan<T> = ReturnType<typeof planEddImport<T>>;
type Order<T> = Plan<T>["orders"][number];
export type EddHistoricalSale<T = string> = NonNullable<Order<T>["payment"]> & {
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

export function projectEddHistoricalSales<T>(snapshot: EddExport, plan: Plan<T>) {
  const items = indexRows(snapshot.order_items, (row) => row.order_id);
  const metadata = indexRows(snapshot.order_item_meta, (row) => row.order_item_id);
  const transactions = indexRows(snapshot.transactions, (row) => row.order_id);
  const sourceLicenses = new Map(snapshot.licenses.map((row) => [row.id, row]));
  const adjustedOrders = new Set(
    snapshot.orders.flatMap((row) => (row.type !== "sale" && row.parent ? [row.parent] : [])),
  );
  const orderIssues = new Map<string, string>();
  const itemIssues = new Map<string, string>();
  for (const { entity, id, code, relatedIds } of plan.issues) {
    if (entity === "order" && code === "reused_transaction_id") {
      for (const orderId of relatedIds) orderIssues.set(orderId, code);
    } else if (entity === "order" && code !== "multiple_order_licenses") {
      if (!orderIssues.has(id)) orderIssues.set(id, code);
    } else if (entity === "order_item" && !itemIssues.has(id)) {
      itemIssues.set(id, code);
    }
  }

  function verify({
    source,
    payment,
    customerId,
    licenseLinks,
    transactionIds,
    itemIds,
  }: Order<T>): { sale: EddHistoricalSale<T> } | { code: string } {
    const { id, type, status, mode, gateway, subtotal, discount, tax, currency } = source;
    if (type === "refund" || adjustments.has(status) || adjustedOrders.has(id))
      return { code: "unresolved_order_adjustment" };
    if (type !== "sale" || !["live", "test"].includes(mode))
      return { code: "unsupported_order_state" };
    if (mode === "test") return { code: "test_order" };
    if (!completed.has(status))
      return {
        code:
          orderIssues.get(id) === "unsupported_order_state"
            ? "unsupported_order_state"
            : "order_not_completed",
      };
    if (!eddUtcDate(source.date_created)) return { code: "unresolved_payment_date" };
    if (!customerId) return { code: "missing_customer_mapping" };

    const issue = orderIssues.get(id);
    if (issue) return { code: issue };
    for (const itemId of itemIds) {
      const itemIssue = itemIssues.get(itemId);
      if (itemIssue) return { code: itemIssue };
    }
    if (!payment || licenseLinks.length === 0) return { code: "unresolved_payment_evidence" };

    const charged = eddAmountBeforeTax(subtotal, discount, currency);
    if (payment.amount <= 0 || charged?.amount !== payment.amount)
      return { code: "unresolved_payment_amount" };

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
    if (eddAmountBeforeTax(transaction.total, tax, currency)?.amount !== payment.amount)
      return { code: "unresolved_payment_amount" };

    const orderItems = items.get(id) ?? [];
    const { kind } = payment;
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
        if (
          item.product_id !== license.download_id ||
          (item.price_id || null) !== (license.price_id || null)
        )
          return false;
        const itemLicense = metadata
          .get(item.id)
          ?.find((meta) => meta.meta_key === "_option_license_id");
        if (kind === "new" && item.cart_index !== license.cart_index) return false;
        return itemLicense
          ? itemLicense.meta_value === licenseId
          : kind === "new" || via.includes("license_history");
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
    return { sale: { ...payment, sourceId: id, customerId, sourceLicenseIds } };
  }

  return plan.orders.map((order, index) => ({ orderIndex: index + 1, ...verify(order) }));
}
