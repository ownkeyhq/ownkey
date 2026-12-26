import { useRouter, useRouterState } from "@tanstack/react-router";
import { useRef } from "react";
import type { DashboardInput, DashboardOpName } from "../api.ts";
import { joinList } from "../kit/filter-values.ts";
import { opQuery, queryClient, useOp } from "../query.ts";

export function parseBrand(value: unknown) {
  return typeof value === "string" && /^[\w-]{1,80}$/.test(value) ? value : undefined;
}

export function useBrandSelection() {
  const requested = useRouterState({ select: (state) => state.location.search.brand });
  const brand = parseBrand(requested);
  const brands = useOp("brands.list", {});
  const selected = brands.data?.brands.find(({ id, slug }) => id === brand || slug === brand);
  return {
    requested,
    brands: brands.data?.brands,
    selected,
    filter: brands.data ? selected?.id : brand,
    filterReady: brand === undefined || !brands.isPending,
  };
}

export function useChangeBrand(selected: string | undefined) {
  const router = useRouter();
  const latest = useRef(0);

  return async (brand: string | undefined) => {
    const request = ++latest.current;
    if (brand === selected) return false;
    const location = router.state.location;
    const { search } = location;
    const { connection, product } = search;
    const open = router.state.matches.find((match) => match.routeId.endsWith("/$id"));
    const id = open && "id" in open.params ? open.params.id : undefined;
    const pathname = open ? open.routeId.slice(0, -"/$id".length) : location.pathname;
    const [connections, products, detail, sources] = brand
      ? await Promise.all([
          typeof connection === "string" || (id && connectionRoutes.has(pathname))
            ? read("connections.list", {})
            : undefined,
          typeof product === "string" || (id && productRoutes.has(pathname))
            ? read("products.list", { brand })
            : undefined,
          typeof id === "string" ? detailScope(pathname, id, search.resolved === true) : undefined,
          pathname === "/settings/imports" && typeof search.source === "string"
            ? read("imports.edd.listSources", { brand })
            : undefined,
        ])
      : [];

    if (request !== latest.current || router.state.location !== location) return false;
    const matchingConnection = (id: string) =>
      connections?.connections.some(
        (connection) => connection.id === id && connection.brand_id === brand,
      );
    const matchingProduct = (id: string) => products?.products.some((product) => product.id === id);
    const foreignDetail =
      detail?.kind === "brand"
        ? detail.id !== brand
        : detail?.kind === "connection"
          ? matchingConnection(detail.id) === false
          : detail?.kind === "product" && matchingProduct(detail.id) === false;
    const foreignSource = sources?.sources.every((source) => source.id !== search.source);

    await router.navigate({
      to: foreignDetail ? ".." : ".",
      unsafeRelative: "path",
      search: {
        ...search,
        brand,
        ...(typeof connection === "string" && matchingConnection(connection) === false
          ? { connection: undefined }
          : {}),
        ...(typeof product === "string" && products
          ? { product: joinList(product.split(",").filter(matchingProduct)) }
          : {}),
        ...(foreignDetail ? { tab: undefined } : {}),
        ...(foreignSource ? { source: undefined, job: undefined } : {}),
      },
      hash: true,
      state: true,
      resetScroll: false,
    });
    return true;
  };
}

const connectionRoutes = new Set([
  "/events",
  "/match-queue",
  "/payments",
  "/settings/connections",
  "/settings/imports",
]);
const productRoutes = new Set(["/products", "/licenses", "/payments"]);

async function detailScope(pathname: string, id: string, resolved: boolean) {
  switch (pathname) {
    case "/settings/brands":
      return { kind: "brand", id } as const;
    case "/settings/connections":
    case "/settings/imports":
      return { kind: "connection", id } as const;
    case "/products":
      return { kind: "product", id } as const;
    case "/licenses": {
      const license = await read("licenses.get", { license: id });
      return license && ({ kind: "product", id: license.product_id } as const);
    }
    case "/payments": {
      const payment = await read("payments.get", { payment: id });
      if (!payment) return;
      if (payment.license_id) return detailScope("/licenses", payment.license_id, resolved);
      if (payment.plan_id) {
        const list = await read("plans.list", {});
        const plan = list?.plans.find(({ id }) => id === payment.plan_id);
        return plan && ({ kind: "product", id: plan.product_id } as const);
      }
      // The connection list leaves out EDD sources.
      const edd = await read("imports.edd.listSources", {});
      const source = edd?.sources.find(({ id }) => id === payment.connection_id);
      return source
        ? ({ kind: "brand", id: source.brand_id } as const)
        : ({ kind: "connection", id: payment.connection_id } as const);
    }
    case "/events": {
      const event = await read("providerEvents.get", { event: id });
      return event && ({ kind: "connection", id: event.connection_id } as const);
    }
    case "/match-queue": {
      const list = await read("matchQueue.list", { resolved });
      const item = list?.items.find((item) => item.id === id);
      return item && ({ kind: "connection", id: item.connection_id } as const);
    }
  }
}

function read<N extends DashboardOpName>(name: N, input: DashboardInput<N>) {
  return queryClient.ensureQueryData(opQuery(name, input)).catch(() => undefined);
}
