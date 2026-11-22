import { useRouterState, useSearch } from "@tanstack/react-router";
import { useOp } from "../query.ts";

export function useBrandSelection() {
  const requested = useRouterState({ select: (state) => state.location.search.brand });
  const brand = useSearch({ from: "__root__", select: (search) => search.brand });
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
