import type { Output } from "../../api.ts";
import { useOp } from "../../query.ts";

type LicenseCatalogIds = Pick<Output<"licenses.get">, "product_id" | "plan_id">;

/** The names and payments a license refers to, each usable as soon as it loads. */
export function useLicenseRecords(customer: string | undefined) {
  const connections = useOp("connections.list", {});
  const payments = useOp(
    "payments.listByCustomerWithMoney",
    { customer: customer ?? "" },
    { enabled: customer !== undefined },
  );
  const transactions = payments.data?.payments;
  const connectionNames = new Map<string, { provider: string }>(
    connections.data?.connections.map((item) => [item.id, item]),
  );
  const needsEddSources =
    connections.data !== undefined &&
    (transactions ?? []).some((payment) => !connectionNames.has(payment.connection_id));
  const eddSources = useOp("imports.edd.listSources", {}, { enabled: needsEddSources });
  const products = useOp("products.list", {});
  const plans = useOp("plans.list", {});
  const brands = useOp("brands.list", {});
  const warnings = useOp("connections.listPriceWarnings", {});

  for (const { id } of eddSources.data?.sources ?? []) {
    if (!connectionNames.has(id)) connectionNames.set(id, { provider: "edd" });
  }

  const byPayment = new Map(transactions?.map((payment) => [payment.id, payment]));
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

  const connectionsReady =
    connections.data !== undefined && !(needsEddSources && eddSources.isPending);
  const catalogReady = products.data !== undefined && plans.data !== undefined;
  return {
    transactions,
    connectionNames,
    byPayment,
    catalog,
    payments,
    connectionsReady,
    connectionsFailed: connections.data ? undefined : failedOf(connections),
    catalogReady,
    catalogFailed: failedOf(products, plans),
    actionsReady: catalogReady && brands.data !== undefined && warnings.data !== undefined,
    actionsFailed: failedOf(products, plans, brands, warnings),
  };
}

type Loading = { data: unknown; error: Error | null; refetch: () => unknown };

export function failedOf(...queries: Loading[]) {
  return queries.find(({ data, error }) => !data && error);
}
