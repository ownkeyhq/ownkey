import { opQuery, prefetchList, prefetchOp, queryClient } from "./query.ts";
import { eventList, matchQueueInput } from "./screens/activity/list-query.ts";
import { customerList } from "./screens/customers/list-query.ts";
import { licenseFilters, licenseHistoryInput, licenseList } from "./screens/licenses/list-query.ts";
import { loadedLicense } from "./screens/licenses/loaded.ts";
import { notificationList } from "./screens/notifications/list-query.ts";
import { chartInput, historyInput, reportInput } from "./screens/overview/reports.ts";
import type { overviewSearch } from "./screens/overview/search.ts";
import { paymentList } from "./screens/payments/list-query.ts";
import { loadedPayment } from "./screens/payments/loaded.ts";
import { productStatsInput } from "./screens/products/search.ts";
import { parseBrand } from "./shell/brand.ts";

/** What the details of any record name: small lists that most screens share. */
export function preloadCatalog() {
  void prefetchOp("connections.list", {});
  void prefetchOp("imports.edd.listSources", {});
  void prefetchOp("products.list", {});
  void prefetchOp("plans.list", {});
  void prefetchOp("brands.list", {});
  void prefetchOp("connections.listPriceWarnings", {});
}

export function preloadCustomer(customer: string, brand: string | undefined) {
  preloadCatalog();
  void prefetchOp("customers.get", { customer });
  void prefetchOp("customers.listSummaries", customerSummaryInput(customer, brand));
  void prefetchOp("licenses.listByCustomer", { customer });
  void prefetchOp("payments.listByCustomerWithMoney", { customer });
  void prefetchOp("emails.list", { customer });
}

export function customerSummaryInput(customer: string, brand: string | undefined) {
  return { customer, basis: "revenue" as const, ...(brand && { brand }), limit: 1 };
}

export function preloadLicense(license: string) {
  preloadCatalog();
  void prefetchOp("licenses.get", { license });
  const customer = loadedLicense(license)?.customer_id;
  if (customer) void prefetchOp("payments.listByCustomerWithMoney", { customer });
}

export function preloadPayment(payment: string) {
  preloadCatalog();
  void prefetchOp("payments.get", { payment });
  const license = loadedPayment(payment)?.license_id;
  if (license) void prefetchOp("licenses.get", { license });
}

export function preloadProduct(product: string) {
  preloadCatalog();
  void prefetchOp("products.get", { product });
  void prefetchOp("releases.list", { product });
}

/** The brand filter a screen will use, once the brand in the address is known to exist. */
async function brandFilter(value: unknown) {
  const brand = parseBrand(value);
  if (brand === undefined) return undefined;
  const { brands } = await queryClient.ensureQueryData(opQuery("brands.list", {}));
  return brands.find(({ id, slug }) => id === brand || slug === brand)?.id;
}

function forBrand<S extends object>(load: (brand: string | undefined, search: S) => void) {
  return (search: S & { brand?: unknown }) => {
    brandFilter(search.brand).then(
      (brand) => load(brand, search),
      () => undefined,
    );
  };
}

const inBrand = (brand: string | undefined) => (brand ? { brand } : {});

/** What each screen asks for first, started before the screen itself renders. */
export const preloadScreen = {
  overview: forBrand<ReturnType<typeof overviewSearch>>((brand, search) => {
    const report = reportInput(brand, search);
    preloadCatalog();
    void prefetchOp("overview.summaryForDashboard", report);
    void prefetchOp("overview.chart", chartInput(report, search.points));
    void prefetchOp("overview.attention", inBrand(brand));
    void prefetchOp("overview.validLicenseHistory", historyInput(brand, report));
    void prefetchOp("overview.productionSiteHistory", historyInput(brand, report));
  }),
  customers: forBrand<Parameters<typeof customerList>[1]>((brand, search) => {
    void prefetchList(customerList(brand, search));
    void prefetchOp("products.list", inBrand(brand));
  }),
  customer: (id: string, search: { brand?: unknown }) =>
    forBrand((brand) => preloadCustomer(id, brand))(search),
  licenses: forBrand<Parameters<typeof licenseList>[1]>((brand, search) => {
    void prefetchList(licenseList(brand, search));
    void prefetchOp(
      "licenses.statusHistory",
      licenseHistoryInput(brand, licenseFilters(search).products),
    );
    void prefetchOp("products.list", inBrand(brand));
  }),
  payments: forBrand<Parameters<typeof paymentList>[1]>((brand, search) => {
    void prefetchList(paymentList(brand, search));
    void prefetchOp("products.list", inBrand(brand));
    void prefetchOp("connections.list", {});
    void prefetchOp("imports.edd.listSources", {});
  }),
  products: forBrand<Parameters<typeof productStatsInput>[1]>((brand, search) => {
    preloadCatalog();
    void prefetchOp("products.list", inBrand(brand));
    void prefetchOp("products.statsForDashboard", productStatsInput(brand, search));
  }),
  events: forBrand<Parameters<typeof eventList>[1]>((brand, search) => {
    preloadCatalog();
    void prefetchList(eventList(brand, search));
  }),
  matchQueue: forBrand<Parameters<typeof matchQueueInput>[1]>((brand, search) => {
    preloadCatalog();
    void prefetchOp("matchQueue.listForDashboard", matchQueueInput(brand, search));
  }),
  notifications: () => void prefetchList(notificationList),
};
