import type { Output } from "../../api.ts";
import { useOp } from "../../query.ts";

type LicenseCatalogIds = Pick<Output<"licenses.get">, "product_id" | "plan_id">;

export function useLicenseRecords(customer: string, { enabled = true, showLicenses = true } = {}) {
  const connections = useOp("connections.list", {}, { enabled });
  const payments = useOp("payments.listByCustomerWithMoney", { customer }, { enabled });
  const transactions = payments.data?.payments ?? [];
  const connectionNames = new Map<string, { provider: string }>(
    connections.data?.connections.map((item) => [item.id, item]),
  );
  const needsEddSources =
    enabled &&
    connections.data !== undefined &&
    transactions.some((payment) => !connectionNames.has(payment.connection_id));
  const eddSources = useOp("imports.edd.listSources", {}, { enabled: needsEddSources });
  const catalogEnabled = enabled && showLicenses;
  const products = useOp("products.list", {}, { enabled: catalogEnabled });
  const plans = useOp("plans.list", {}, { enabled: catalogEnabled });
  const brands = useOp("brands.list", {}, { enabled: catalogEnabled });
  const warnings = useOp("connections.listPriceWarnings", {}, { enabled: catalogEnabled });

  const required = [
    connections,
    payments,
    ...(showLicenses ? [products, plans, brands, warnings] : []),
  ];
  const failed = required.find((query) => !query.data && query.error);
  const pending =
    required.some((query) => !query.data) || (needsEddSources && eddSources.isPending);

  for (const { id } of eddSources.data?.sources ?? []) {
    if (!connectionNames.has(id)) connectionNames.set(id, { provider: "edd" });
  }

  const byPayment = new Map(transactions.map((payment) => [payment.id, payment]));
  const byProduct = new Map(products.data?.products.map((product) => [product.id, product]));
  const byPlan = new Map(plans.data?.plans.map((plan) => [plan.id, plan]));
  const byBrand = new Map(brands.data?.brands.map((brand) => [brand.id, brand]));
  const warningConnections = new Set(warnings.data?.connection_ids);

  function catalog(license: LicenseCatalogIds) {
    const product = byProduct.get(license.product_id);
    const connection = product && byBrand.get(product.brand_id)?.checkout_connection_id;
    return {
      product,
      plan: byPlan.get(license.plan_id),
      priceWarning: connection != null && warningConnections.has(connection),
    };
  }

  return { transactions, connectionNames, byPayment, catalog, failed, pending };
}
