import {
  MutationCache,
  QueryCache,
  QueryClient,
  type UseQueryOptions,
  useMutation,
  useQuery,
} from "@tanstack/react-query";
import { ApiError } from "../shared/errors.ts";
import { type DashboardInput, type DashboardOpName, type DashboardOutput, op } from "./api.ts";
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
      retry: (failureCount, error) =>
        !(error instanceof ApiError && error.status >= 400 && error.status < 500) &&
        failureCount < 3,
    },
    mutations: { retry: false },
  },
});

type OpKey<N extends DashboardOpName> = readonly [N, DashboardInput<N>];
type OpOptions<N extends DashboardOpName, T> = Omit<
  UseQueryOptions<DashboardOutput<N>, Error, T, OpKey<N>>,
  "queryKey" | "queryFn"
>;

export function useOp<N extends DashboardOpName, T = DashboardOutput<N>>(
  name: N,
  input: DashboardInput<N>,
  options?: OpOptions<N, T>,
) {
  return useQuery({ ...options, queryKey: [name, input], queryFn: () => op(name, input) });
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
