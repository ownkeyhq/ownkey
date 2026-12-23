import {
  hashKey,
  infiniteQueryOptions,
  MutationCache,
  QueryCache,
  QueryClient,
  type UseQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
} from "@tanstack/react-query";
import { ApiError } from "../shared/errors.ts";
import {
  type DashboardInput,
  type DashboardOpName,
  type DashboardOutput,
  onWrite,
  op,
  read,
} from "./api.ts";
import { endExpiredSession } from "./auth/session-state.ts";

export function handleError(error: unknown) {
  if (error instanceof ApiError && error.status === 401 && endExpiredSession()) {
    queryClient.clear();
  }
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handleError }),
  mutationCache: new MutationCache({ onError: handleError }),
  defaultOptions: {
    queries: {
      // Long enough that a screen does not ask again for what its link just prefetched.
      staleTime: 10_000,
      retry: (failureCount, error) =>
        !(error instanceof ApiError && error.status >= 400 && error.status < 500) &&
        failureCount < 3,
    },
    mutations: { retry: false },
  },
});

// A write can change what any other screen shows, so nothing read before it ends counts as fresh.
let writes = 0;
onWrite(() => {
  writes++;
  void queryClient.invalidateQueries({ refetchType: "none" });
});

async function readFresh<N extends DashboardOpName>(name: N, input: DashboardInput<N>) {
  for (let attempt = 1; ; attempt++) {
    const before = writes;
    const data = await read(name, input);
    // An import writes for minutes, so a read cannot wait for a quiet moment.
    if (before === writes || attempt === 3) return data;
  }
}

type OpKey<N extends DashboardOpName> = readonly [N, DashboardInput<N>];

export function opQuery<N extends DashboardOpName>(name: N, input: DashboardInput<N>) {
  const queryKey: OpKey<N> = [name, input];
  return { queryKey, queryFn: () => readFresh(name, input) };
}

export function prefetchOp<N extends DashboardOpName>(name: N, input: DashboardInput<N>) {
  return queryClient.prefetchQuery(opQuery(name, input));
}

/**
 * A list read page by page. Every page is an ordinary op query, so the next one can load ahead.
 * Rows stay on screen while other filters load, but never under another `brand`.
 */
export function listQuery<N extends DashboardOpName, P>({
  name,
  key,
  brand,
  filters,
  input,
  next,
}: {
  name: N;
  key: readonly string[];
  brand?: string | undefined;
  filters: object;
  input: (param: P | undefined) => DashboardInput<N>;
  next: (page: DashboardOutput<N>) => P | undefined;
}) {
  const page = (param: P | undefined) => opQuery(name, input(param));
  return {
    page,
    next,
    options: infiniteQueryOptions({
      queryKey: [...key, { brand }, filters] as const,
      initialPageParam: undefined as P | undefined,
      queryFn: ({ pageParam }): Promise<DashboardOutput<N>> =>
        queryClient.fetchQuery(page(pageParam as P | undefined)),
      retry: false,
      getNextPageParam: (last: DashboardOutput<N>) => next(last),
      placeholderData: (previous, previousQuery) =>
        hashKey([previousQuery?.queryKey.at(-2)]) === hashKey([{ brand }]) ? previous : undefined,
    }),
  };
}

type ListQuery<N extends DashboardOpName, P> = ReturnType<typeof listQuery<N, P>>;

export function prefetchList<N extends DashboardOpName, P>({ options }: ListQuery<N, P>) {
  return queryClient.prefetchInfiniteQuery(options);
}

export function useList<N extends DashboardOpName, P>(
  { options, page, next }: ListQuery<N, P>,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const list = useInfiniteQuery({ ...options, enabled });
  const last = list.isPlaceholderData ? undefined : list.data?.pages.at(-1);
  return {
    ...list,
    prefetchNextPage() {
      const param = last && next(last);
      if (param !== undefined) void queryClient.prefetchQuery(page(param));
    },
  };
}

/** Data of the queries whose key starts with `key`, the most recently loaded first. */
export function loaded<T>(...key: string[]): { filters: unknown; data: T }[] {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: key })
    .filter(({ state }) => state.data !== undefined)
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
    .map(({ queryKey, state }) => ({ filters: queryKey.at(-1), data: state.data as T }));
}

type OpOptions<N extends DashboardOpName, T> = Omit<
  UseQueryOptions<DashboardOutput<N>, Error, T, OpKey<N>>,
  "queryKey" | "queryFn"
>;

export function useOp<N extends DashboardOpName, T = DashboardOutput<N>>(
  name: N,
  input: DashboardInput<N>,
  options?: OpOptions<N, T>,
) {
  return useQuery({ ...options, ...opQuery(name, input) });
}

type OpGroup<N = DashboardOpName> = N extends `${infer Group}.${string}` ? Group : never;

export function useOpMutation<N extends DashboardOpName>(
  name: N,
  { invalidates }: { invalidates: readonly OpGroup[] },
) {
  return useMutation({
    mutationFn: (input: DashboardInput<N>) => op(name, input),
    onSuccess: () =>
      queryClient.invalidateQueries({
        predicate: ({ queryKey: [key] }) =>
          typeof key === "string" && invalidates.some((group) => key.startsWith(`${group}.`)),
      }),
  });
}
