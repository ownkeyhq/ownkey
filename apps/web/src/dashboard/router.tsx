import {
  type AnyRoute,
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  defaultParseSearch,
  defaultStringifySearch,
  Link,
  Navigate,
  notFound,
  Outlet,
  retainSearchParams,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect } from "react";
import {
  isSignupPath,
  mayRead,
  signupEnabled,
  startSession,
  useSession,
} from "./auth/session-state.ts";
import { SessionError, SignIn } from "./auth/sign-in.tsx";
import { identifier, legacyDetailHref, withDetailPath } from "./detail-url.ts";
import { joinList, maxProducts, parseList } from "./kit/filter-values.ts";
import { Page } from "./kit/index.ts";
import { dateSortOptions } from "./kit/list-filters.tsx";
import {
  preloadCatalog,
  preloadLicense,
  preloadPayment,
  preloadProduct,
  preloadScreen,
} from "./preload.ts";
import { prefetchOp } from "./query.ts";
import { Events } from "./screens/activity/events.tsx";
import { MatchQueue } from "./screens/activity/match-queue.tsx";
import { Customers } from "./screens/customers/index.tsx";
import { parseSubscriptionStatus } from "./screens/customers/summary.tsx";
import { Licenses } from "./screens/licenses/index.tsx";
import { type LicenseState, parseLicenseState } from "./screens/licenses/status.tsx";
import { Notifications } from "./screens/notifications/index.tsx";
import { Overview } from "./screens/overview/index.tsx";
import { currencySearch, overviewSearch } from "./screens/overview/search.ts";
import { paymentPeriods, paymentProviders, paymentTypes } from "./screens/payments/filters.ts";
import { Payments } from "./screens/payments/index.tsx";
import type { PaymentSearch } from "./screens/payments/list-query.ts";
import { Products } from "./screens/products/index.tsx";
import { productSearch } from "./screens/products/search.ts";
import { ApiKeys } from "./screens/settings/api-keys.tsx";
import { Brands } from "./screens/settings/brands.tsx";
import { Connections } from "./screens/settings/connections.tsx";
import { DataExport } from "./screens/settings/data-export.tsx";
import { Imports } from "./screens/settings/imports/index.tsx";
import { NotificationSettings } from "./screens/settings/notifications.tsx";
import { Usage } from "./screens/settings/usage.tsx";
import { parseBrand } from "./shell/brand.ts";
import { Shell } from "./shell/index.tsx";

type Search = Record<string, unknown>;

function oneOf<const V extends string>(value: unknown, values: readonly V[]): V | undefined {
  return values.find((option) => option === value);
}

function brandSearch(search: Search): { brand?: string | undefined } {
  const brand = parseBrand(search.brand);
  return brand === undefined ? {} : { brand };
}

type CustomerSearch = {
  q?: string | undefined;
  license?: string | undefined;
  payment?: string | undefined;
  product?: string | undefined;
  status?: ReturnType<typeof parseSubscriptionStatus>;
  sort?: "payments" | "licenses" | "revenue" | undefined;
  currency?: string | undefined;
  tab?: "licenses" | "payments" | "emails" | "profile" | undefined;
};

function customerSearch(search: Search): CustomerSearch {
  const q = querySearch(search.q);
  const tab = oneOf(search.tab, ["licenses", "payments", "emails", "profile"]);
  const license = identifier(search.license);
  const payment = license === undefined ? identifier(search.payment) : undefined;
  const product = identifier(search.product);
  const status = parseSubscriptionStatus(search.status);
  const currency = currencySearch(search.currency);
  const sort = oneOf(
    search.sort,
    currency ? ["payments", "licenses", "revenue"] : ["payments", "licenses"],
  );
  return {
    q,
    tab,
    license,
    payment,
    product,
    status,
    sort,
    currency: sort === "revenue" ? currency : undefined,
  } satisfies Required<CustomerSearch>;
}

type LicenseSearch = {
  q?: string | undefined;
  product?: string | undefined;
  status?: string | undefined;
  sort?: "oldest" | "expires" | "sites" | undefined;
};

function querySearch(value: unknown) {
  return ["string", "number", "boolean"].includes(typeof value)
    ? String(value).trim() || undefined
    : undefined;
}

function licenseSearch(search: Search): LicenseSearch {
  const q = querySearch(search.q);
  const product = joinList(parseList(search.product, identifier).slice(0, maxProducts));
  const status = joinList(parseList<LicenseState>(search.status, parseLicenseState));
  const sort = oneOf(search.sort, ["oldest", "expires", "sites"]);
  return { q, product, status, sort };
}

function dateSearch(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time) && new Date(time).toISOString().startsWith(`${value}T`)) return value;
}

function paymentSearch(search: Search): PaymentSearch {
  const q = querySearch(search.q);
  const provider = joinList(parseList(search.provider, (item) => oneOf(item, paymentProviders)));
  const from = dateSearch(search.from);
  const to = dateSearch(search.to);
  const period =
    from || to ? undefined : paymentPeriods.find(({ value }) => value === search.period);
  const product = joinList(parseList(search.product, identifier).slice(0, maxProducts));
  const type = joinList(parseList(search.type, (item) => oneOf(item, paymentTypes)));
  const currency = currencySearch(search.currency);
  const sort =
    currency && search.sort === "amount"
      ? "amount"
      : dateSortOptions.find(({ value }) => value === search.sort)?.value;
  return {
    q,
    provider,
    period: period?.value,
    from,
    to,
    product,
    type,
    sort,
    currency: sort === "amount" ? currency : undefined,
  };
}

type EventSearch = {
  connection?: string | undefined;
  status?: "pending" | "processed" | "failed" | undefined;
  sort?: "oldest" | undefined;
};

function eventSearch(search: Search): EventSearch {
  const connection = identifier(search.connection);
  const status = oneOf(search.status, ["pending", "processed", "failed"]);
  const sort = oneOf(search.sort, ["oldest"]);
  return {
    ...(connection && { connection }),
    ...(status && { status }),
    sort,
  };
}

function matchSearch(search: Search): {
  resolved?: boolean | undefined;
  connection?: string | undefined;
  sort?: "oldest" | undefined;
} {
  return {
    ...(typeof search.resolved === "boolean" && { resolved: search.resolved }),
    connection: identifier(search.connection),
    sort: oneOf(search.sort, ["oldest"]),
  };
}

/**
 * Starts a screen's reads when a link to it gets the pointer or the address opens, beside the code
 * and the session check. Once the screen is up it asks for its own changes.
 */
function preload<S>(validate: (search: Search) => S, load: (search: S & Search) => void) {
  return ({ cause, location }: { cause: string; location: { search: object } }) => {
    if (cause === "stay" || !mayRead()) return;
    const search: Search = { ...location.search };
    load({ ...search, ...validate(search) });
  };
}

const unnamedUser = { email: "\u00a0", seller_id: "", seller_name: "\u00a0" };

function Root() {
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const current = useSession();
  const signingUp = isSignupPath(pathname);

  useEffect(() => {
    if (signupEnabled || !signingUp) {
      startSession((path) => router.history.replace(withDetailPath(path)));
    }
  }, [router, signingUp]);

  if (signingUp && !signupEnabled) return <NotFound />;
  if (current.kind === "error") return <SessionError message={current.message} />;
  if (current.kind === "signedOut") {
    const [, params, route] = router.getMatchedRoutes(pathname);
    const known =
      route && params["**"] === undefined && (!("id" in params) || identifier(params.id));
    if (current.notice === null && !known) return <NotFound />;
    return <SignIn key={String(signingUp)} notice={current.notice} signingUp={signingUp} />;
  }
  if (current.kind === "checking" && (signingUp || !current.role)) return null;
  if (signingUp) return <Navigate to="/" replace />;
  const user =
    current.kind === "checking"
      ? { ...unnamedUser, role: current.role ?? "support" }
      : current.user;
  return (
    <Shell user={user}>
      <Outlet />
    </Shell>
  );
}

function NotFound() {
  return (
    <Page title="Page not found">
      <p className="text-muted">Check the address, or go back to the overview.</p>
      <Link className="mt-4 inline-block underline underline-offset-4" to="/overview">
        Overview
      </Link>
    </Page>
  );
}

const rootRoute = createRootRoute({
  component: Root,
  notFoundComponent: NotFound,
  validateSearch: brandSearch,
  search: { middlewares: [retainSearchParams(["brand"])] },
});
function detailRoute<TParent extends AnyRoute>(
  parent: TParent,
  load?: (id: string, search: object) => void,
) {
  return createRoute({
    getParentRoute: () => parent,
    path: "$id",
    loader: ({ params, location }: { params: { id: string }; location: { search: object } }) => {
      if (load && mayRead()) load(params.id, location.search);
    },
    params: {
      parse: ({ id }) => {
        if (!identifier(id)) throw notFound();
        return { id };
      },
    },
  });
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => <Navigate to="/overview" replace />,
});
const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/overview",
  validateSearch: overviewSearch,
  loaderDeps: ({ search }) => search,
  loader: preload(overviewSearch, preloadScreen.overview),
  component: Overview,
});
const customersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/customers",
  validateSearch: customerSearch,
  loaderDeps: ({ search }) => search,
  loader: preload(customerSearch, preloadScreen.customers),
  component: Customers,
});
const licensesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/licenses",
  validateSearch: licenseSearch,
  loaderDeps: ({ search }) => search,
  loader: preload(licenseSearch, preloadScreen.licenses),
  component: Licenses,
});
const paymentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/payments",
  validateSearch: paymentSearch,
  loaderDeps: ({ search }) => search,
  loader: preload(paymentSearch, preloadScreen.payments),
  component: Payments,
});
const productsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/products",
  validateSearch: productSearch,
  loaderDeps: ({ search }) => search,
  loader: preload(productSearch, preloadScreen.products),
  component: Products,
});
const eventsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/events",
  validateSearch: eventSearch,
  loaderDeps: ({ search }) => search,
  loader: preload(eventSearch, preloadScreen.events),
  component: Events,
});
const matchQueueRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/match-queue",
  validateSearch: matchSearch,
  loaderDeps: ({ search }) => search,
  loader: preload(matchSearch, preloadScreen.matchQueue),
  component: MatchQueue,
});
const notificationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/notifications",
  loader: preload(brandSearch, preloadScreen.notifications),
  component: Notifications,
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: () => <Navigate to="/settings/brands" replace />,
});
const brandsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/brands",
  loader: preload(brandSearch, preloadCatalog),
  component: Brands,
});
const connectionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/connections",
  loader: preload(brandSearch, preloadCatalog),
  component: Connections,
});
const importsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/imports",
  loader: preload(brandSearch, () => {
    preloadCatalog();
    void prefetchOp("imports.edd.listSources", {});
  }),
  validateSearch: (search: Search) => ({
    source: identifier(search.source),
    job: identifier(search.job),
  }),
  component: Imports,
});
const apiKeysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/api-keys",
  loader: preload(brandSearch, () => void prefetchOp("apiKeys.list", {})),
  component: ApiKeys,
});
const dataExportRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/data-export",
  component: DataExport,
});
const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/usage",
  loader: preload(brandSearch, () => {
    void prefetchOp("releases.storageUsage", {});
    void prefetchOp("hostedBilling.get", {});
  }),
  component: Usage,
});
const notificationSettingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/notifications",
  loader: preload(brandSearch, () => void prefetchOp("notifications.getSettings", {})),
  component: NotificationSettings,
});
const signupRoute = createRoute({ getParentRoute: () => rootRoute, path: "/signup" });
const signupConfirmRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/signup/confirm",
});

const dashboardHistory = createBrowserHistory();

function replaceLegacyHash() {
  const { pathname, hash, search } = location;
  if (pathname !== "/" || !hash.startsWith("#/")) return;
  const [path, query] = hash.slice(1).split("?", 2);
  const match = /^\/(customers|products)(?:\/([^/]+))?$/.exec(path ?? "");
  const oldRoutes: Record<string, string> = {
    "/events": "/events",
    "/match-queue": "/match-queue",
    "/connections": "/settings/connections",
    "/api-keys": "/settings/api-keys",
  };
  const target = match ? `/${match[1]}` : oldRoutes[path ?? ""];
  if (!target) return;
  const params: Search = { ...defaultParseSearch(search) };
  if (match?.[2]) {
    try {
      const id = identifier(decodeURIComponent(match[2]));
      if (id) params.id = id;
    } catch {}
  }
  const q = new URLSearchParams(query).get("q");
  const state = { ...dashboardHistory.location.state };
  if (target === "/customers") {
    if (q !== null && params.id === undefined) params.q = q;
    if (typeof params.q !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(params.q.trim())) {
      if (typeof params.q === "string" && params.q.trim())
        state.legacyCustomerKey = params.q.trim();
      delete params.q;
    }
  }
  dashboardHistory.replace(
    legacyDetailHref(target, params) ?? target + defaultStringifySearch(params),
    state,
  );
}

function replaceLegacyId() {
  const href = withDetailPath(location.href);
  if (href !== location.pathname + location.search + location.hash)
    dashboardHistory.replace(href, dashboardHistory.location.state);
}

replaceLegacyHash();
replaceLegacyId();

export const router = createRouter({
  history: dashboardHistory,
  defaultPreload: "intent",
  // The query cache decides what is fresh.
  defaultPreloadStaleTime: 0,
  routeTree: rootRoute.addChildren([
    indexRoute,
    overviewRoute,
    customersRoute.addChildren([detailRoute(customersRoute, preloadScreen.customer)]),
    licensesRoute.addChildren([detailRoute(licensesRoute, preloadLicense)]),
    paymentsRoute.addChildren([detailRoute(paymentsRoute, preloadPayment)]),
    productsRoute.addChildren([detailRoute(productsRoute, preloadProduct)]),
    eventsRoute.addChildren([detailRoute(eventsRoute)]),
    matchQueueRoute.addChildren([detailRoute(matchQueueRoute)]),
    notificationsRoute,
    settingsRoute,
    brandsRoute.addChildren([detailRoute(brandsRoute)]),
    connectionsRoute.addChildren([detailRoute(connectionsRoute)]),
    importsRoute.addChildren([detailRoute(importsRoute)]),
    apiKeysRoute.addChildren([detailRoute(apiKeysRoute)]),
    usageRoute,
    dataExportRoute,
    notificationSettingsRoute,
    signupRoute,
    signupConfirmRoute,
  ]),
});

declare module "@tanstack/react-router" {
  interface HistoryState {
    legacyCustomerKey?: string;
    customerDetailFrom?: string | undefined;
  }

  interface Register {
    router: typeof router;
  }
}
