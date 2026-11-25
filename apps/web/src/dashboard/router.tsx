import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  defaultParseSearch,
  defaultStringifySearch,
  Link,
  lazyRouteComponent,
  Navigate,
  Outlet,
  retainSearchParams,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { isSignupPath, signupEnabled, startSession, useSession } from "./auth/session-state.ts";
import { SessionError, SignIn } from "./auth/sign-in.tsx";
import { Page } from "./kit/index.ts";
import { dateSortOptions } from "./kit/list-filters.tsx";
import { Events } from "./screens/activity/events.tsx";
import { MatchQueue } from "./screens/activity/match-queue.tsx";
import { Customers } from "./screens/customers/index.tsx";
import { parseSubscriptionStatus } from "./screens/customers/summary.tsx";
import { Licenses } from "./screens/licenses/index.tsx";
import { type LicenseState, parseLicenseState } from "./screens/licenses/status.tsx";
import { paymentPeriods, paymentProviders } from "./screens/payments/filters.ts";
import { Payments } from "./screens/payments/index.tsx";
import { Products } from "./screens/products/index.tsx";
import { ApiKeys } from "./screens/settings/api-keys.tsx";
import { Brands } from "./screens/settings/brands.tsx";
import { Connections } from "./screens/settings/connections.tsx";
import { Imports } from "./screens/settings/imports/index.tsx";
import { Usage } from "./screens/settings/usage.tsx";
import { parseBrand } from "./shell/brand.ts";
import { Shell } from "./shell/index.tsx";

type Search = Record<string, unknown>;

function identifier(value: unknown) {
  return typeof value === "string" && /^[\w-]{1,80}$/.test(value) ? value : undefined;
}

function oneOf<const V extends string>(value: unknown, values: readonly V[]): V | undefined {
  return values.find((option) => option === value);
}

function drawerSearch(search: Search): { id?: string | undefined } {
  const id = identifier(search.id);
  return id === undefined ? {} : { id };
}

function brandSearch(search: Search): { brand?: string | undefined } {
  const brand = parseBrand(search.brand);
  return brand === undefined ? {} : { brand };
}

type CustomerSearch = {
  id?: string | undefined;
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
  const drawer = drawerSearch(search);
  const q = typeof search.q === "string" ? search.q.trim() : "";
  const tab = drawer.id && oneOf(search.tab, ["licenses", "payments", "emails", "profile"]);
  const license = drawer.id && identifier(search.license);
  const payment = !license && drawer.id && identifier(search.payment);
  const product = identifier(search.product);
  const status = parseSubscriptionStatus(search.status);
  const currency = currencySearch(search.currency);
  const sort = oneOf(
    search.sort,
    currency ? ["payments", "licenses", "revenue"] : ["payments", "licenses"],
  );
  return {
    ...drawer,
    ...(q && { q }),
    ...(tab && { tab }),
    ...(license && { license }),
    ...(payment && { payment }),
    ...(product && { product }),
    ...(status && { status }),
    ...(sort && { sort }),
    ...(sort === "revenue" && { currency }),
  };
}

type LicenseSearch = {
  id?: string | undefined;
  product?: string | undefined;
  status?: LicenseState | undefined;
  sort?: "oldest" | "expires" | undefined;
};

function licenseSearch(search: Search): LicenseSearch {
  const product = identifier(search.product);
  const status = parseLicenseState(search.status);
  const sort = oneOf(search.sort, ["oldest", "expires"]);
  return { ...drawerSearch(search), ...(product && { product }), ...(status && { status }), sort };
}

type PaymentSearch = {
  id?: string | undefined;
  provider?: (typeof paymentProviders)[number] | undefined;
  period?: (typeof paymentPeriods)[number]["value"] | undefined;
  from?: string | undefined;
  to?: string | undefined;
  product?: string | undefined;
  sort?: (typeof dateSortOptions)[number]["value"] | undefined;
};

type OverviewSearch = Pick<PaymentSearch, "provider"> & {
  period?: Exclude<PaymentSearch["period"], "30d">;
  chart?: "licenses" | undefined;
  currency?: string | undefined;
};

function overviewSearch(search: Search): OverviewSearch {
  const provider = oneOf(search.provider, paymentProviders);
  const period = oneOf(search.period, ["7d", "90d", "12m"]);
  const chart = oneOf(search.chart, ["licenses"]);
  const currency = currencySearch(search.currency);
  return { provider, period, chart, currency };
}

function currencySearch(value: unknown) {
  return typeof value === "string" && /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : undefined;
}

function dateSearch(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const time = Date.parse(value);
  if (Number.isFinite(time) && new Date(time).toISOString().startsWith(`${value}T`)) return value;
}

function paymentSearch(search: Search): PaymentSearch {
  const provider = oneOf(search.provider, paymentProviders);
  const from = dateSearch(search.from);
  const to = dateSearch(search.to);
  const period =
    from || to ? undefined : paymentPeriods.find(({ value }) => value === search.period);
  const product = identifier(search.product);
  const sort = dateSortOptions.find(({ value }) => value === search.sort)?.value;
  return {
    ...drawerSearch(search),
    ...(provider && { provider }),
    ...(period && { period: period.value }),
    ...(from && { from }),
    ...(to && { to }),
    ...(product && { product }),
    ...(sort && { sort }),
  };
}

type ProductSearch = {
  id?: string | undefined;
  tab?: "overview" | "plans" | "releases" | undefined;
  sort?: "newest" | "oldest" | undefined;
};

function productSearch(search: Search): ProductSearch {
  const drawer = drawerSearch(search);
  const tab = drawer.id && oneOf(search.tab, ["overview", "plans", "releases"]);
  const sort = oneOf(search.sort, ["newest", "oldest"]);
  return { ...drawer, ...(tab && { tab }), sort };
}

type EventSearch = {
  id?: string | undefined;
  connection?: string | undefined;
  status?: "pending" | "processed" | "failed" | undefined;
  sort?: "oldest" | undefined;
};

function eventSearch(search: Search): EventSearch {
  const connection = identifier(search.connection);
  const status = oneOf(search.status, ["pending", "processed", "failed"]);
  const sort = oneOf(search.sort, ["oldest"]);
  return {
    ...drawerSearch(search),
    ...(connection && { connection }),
    ...(status && { status }),
    sort,
  };
}

function matchSearch(search: Search): {
  id?: string | undefined;
  resolved?: boolean | undefined;
  connection?: string | undefined;
  sort?: "oldest" | undefined;
} {
  return {
    ...drawerSearch(search),
    ...(typeof search.resolved === "boolean" && { resolved: search.resolved }),
    connection: identifier(search.connection),
    sort: oneOf(search.sort, ["oldest"]),
  };
}

function Root() {
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const current = useSession();
  const signingUp = isSignupPath(pathname);

  useEffect(() => {
    if (signupEnabled || !signingUp) {
      startSession((path) => router.history.replace(path));
    }
  }, [router, signingUp]);

  if (signingUp && !signupEnabled) return <NotFound />;
  if (current.kind === "checking") return null;
  if (current.kind === "error") return <SessionError message={current.message} />;
  if (current.kind === "signedOut") {
    if (
      current.notice === null &&
      !Object.hasOwn(router.routesByPath, pathname.replace(/\/$/, "") || "/")
    )
      return <NotFound />;
    return <SignIn key={String(signingUp)} notice={current.notice} signingUp={signingUp} />;
  }
  if (signingUp) return <Navigate to="/" replace />;
  return (
    <Shell user={current.user}>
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
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => <Navigate to="/overview" replace />,
});
const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/overview",
  validateSearch: overviewSearch,
  component: lazyRouteComponent(() => import("./screens/overview/index.tsx"), "Overview"),
});
const customersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/customers",
  validateSearch: customerSearch,
  component: Customers,
});
const licensesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/licenses",
  validateSearch: licenseSearch,
  component: Licenses,
});
const paymentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/payments",
  validateSearch: paymentSearch,
  component: Payments,
});
const productsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/products",
  validateSearch: productSearch,
  component: Products,
});
const eventsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/events",
  validateSearch: eventSearch,
  component: Events,
});
const matchQueueRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/match-queue",
  validateSearch: matchSearch,
  component: MatchQueue,
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: () => <Navigate to="/settings/brands" replace />,
});
const brandsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/brands",
  validateSearch: drawerSearch,
  component: Brands,
});
const connectionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/connections",
  validateSearch: drawerSearch,
  component: Connections,
});
const importsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/imports",
  validateSearch: (search: Search) => ({
    ...drawerSearch(search),
    source: identifier(search.source),
    job: identifier(search.job),
  }),
  component: Imports,
});
const apiKeysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/api-keys",
  validateSearch: drawerSearch,
  component: ApiKeys,
});
const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/usage",
  component: Usage,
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
  dashboardHistory.replace(target + defaultStringifySearch(params), state);
}

replaceLegacyHash();

export const router = createRouter({
  history: dashboardHistory,
  routeTree: rootRoute.addChildren([
    indexRoute,
    overviewRoute,
    customersRoute,
    licensesRoute,
    paymentsRoute,
    productsRoute,
    eventsRoute,
    matchQueueRoute,
    settingsRoute,
    brandsRoute,
    connectionsRoute,
    importsRoute,
    apiKeysRoute,
    usageRoute,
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
