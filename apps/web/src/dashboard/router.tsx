import {
  createRootRoute,
  createRoute,
  createRouter,
  defaultParseSearch,
  defaultStringifySearch,
  Link,
  Navigate,
  Outlet,
  retainSearchParams,
  useNavigate,
  useRouter,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { isSignupPath, signupEnabled, startSession, useSession } from "./auth/session-state.ts";
import { SessionError, SignIn } from "./auth/sign-in.tsx";
import { Drawer, Mono, Page } from "./kit/index.ts";
import { Events } from "./screens/activity/events.tsx";
import { MatchQueue } from "./screens/activity/match-queue.tsx";
import { Customers } from "./screens/customers/index.tsx";
import { Products } from "./screens/products/index.tsx";
import { ApiKeys } from "./screens/settings/api-keys.tsx";
import { Brands } from "./screens/settings/brands.tsx";
import { Connections } from "./screens/settings/connections.tsx";
import { Shell } from "./shell/index.tsx";

type Search = Record<string, unknown>;

function identifier(value: unknown) {
  return typeof value === "string" && /^[\w-]+$/.test(value) ? value : undefined;
}

function oneOf<const V extends string>(value: unknown, values: readonly V[]): V | undefined {
  return values.find((option) => option === value);
}

function drawerSearch(search: Search): { id?: string | undefined } {
  const id = identifier(search.id);
  return id === undefined ? {} : { id };
}

function brandSearch(search: Search): { brand?: string | undefined } {
  const brand = identifier(search.brand);
  return brand === undefined ? {} : { brand };
}

type CustomerSearch = {
  id?: string | undefined;
  q?: string | undefined;
  tab?: "licenses" | "payments" | "emails" | "profile" | undefined;
};

function customerSearch(search: Search): CustomerSearch {
  const drawer = drawerSearch(search);
  const q = typeof search.q === "string" ? search.q.trim() : "";
  const tab = drawer.id && oneOf(search.tab, ["licenses", "payments", "emails", "profile"]);
  return { ...drawer, ...(q && { q }), ...(tab && { tab }) };
}

type ProductSearch = {
  id?: string | undefined;
  tab?: "plans" | "releases" | "settings" | undefined;
};

function productSearch(search: Search): ProductSearch {
  const drawer = drawerSearch(search);
  const tab = drawer.id && oneOf(search.tab, ["plans", "releases", "settings"]);
  return { ...drawer, ...(tab && { tab }) };
}

type EventSearch = {
  id?: string | undefined;
  connection?: string | undefined;
  status?: "pending" | "processed" | "failed" | undefined;
};

function eventSearch(search: Search): EventSearch {
  const connection = identifier(search.connection);
  const status = oneOf(search.status, ["pending", "processed", "failed"]);
  return { ...drawerSearch(search), ...(connection && { connection }), ...(status && { status }) };
}

function matchSearch(search: Search): { id?: string | undefined; resolved?: boolean | undefined } {
  return {
    ...drawerSearch(search),
    ...(typeof search.resolved === "boolean" && { resolved: search.resolved }),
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
      <p className="text-muted">Check the address, or go back to Customers.</p>
      <Link className="mt-4 inline-block underline underline-offset-4" to="/customers">
        Customers
      </Link>
    </Page>
  );
}

function RouteDrawer({ title }: { title: string }) {
  const id = useSearch({ strict: false, select: (search) => search.id });
  const navigate = useNavigate();
  if (id === undefined) return null;
  return (
    <Drawer
      key={id}
      title={title}
      onClose={() => {
        void navigate({
          to: ".",
          search: (previous) => ({ ...previous, id: undefined, tab: undefined }),
        });
      }}
    >
      <p className="wrap-anywhere">
        <Mono>{id}</Mono>
      </p>
    </Drawer>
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
  component: () => <Navigate to="/customers" replace />,
});
const customersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/customers",
  validateSearch: customerSearch,
  component: () => (
    <>
      <Customers />
      <RouteDrawer title="Customer" />
    </>
  ),
});
const productsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/products",
  validateSearch: productSearch,
  component: () => (
    <>
      <Products />
      <RouteDrawer title="Product" />
    </>
  ),
});
const eventsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/events",
  validateSearch: eventSearch,
  component: () => (
    <>
      <Events />
      <RouteDrawer title="Event" />
    </>
  ),
});
const matchQueueRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/match-queue",
  validateSearch: matchSearch,
  component: () => (
    <>
      <MatchQueue />
      <RouteDrawer title="Match" />
    </>
  ),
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
  component: () => (
    <>
      <Brands />
      <RouteDrawer title="Brand" />
    </>
  ),
});
const connectionsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/connections",
  validateSearch: drawerSearch,
  component: () => (
    <>
      <Connections />
      <RouteDrawer title="Connection" />
    </>
  ),
});
const apiKeysRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings/api-keys",
  validateSearch: drawerSearch,
  component: () => (
    <>
      <ApiKeys />
      <RouteDrawer title="API key" />
    </>
  ),
});
const signupRoute = createRoute({ getParentRoute: () => rootRoute, path: "/signup" });
const signupConfirmRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/signup/confirm",
});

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
  if (q && target === "/customers") params.q = q;
  history.replaceState(history.state, "", target + defaultStringifySearch(params));
}

replaceLegacyHash();

export const router = createRouter({
  routeTree: rootRoute.addChildren([
    indexRoute,
    customersRoute,
    productsRoute,
    eventsRoute,
    matchQueueRoute,
    settingsRoute,
    brandsRoute,
    connectionsRoute,
    apiKeysRoute,
    signupRoute,
    signupConfirmRoute,
  ]),
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
