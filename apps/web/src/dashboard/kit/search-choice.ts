import { type RegisteredRouter, useRouter } from "@tanstack/react-router";

type Search = RegisteredRouter["state"]["location"]["search"];

/** Handlers for a filter that lives in the address: a choice applies it, resting on one loads it. */
export function useSearchChoice() {
  const router = useRouter();
  return <V>(change: (value: V) => Search) => {
    const target = (value: V) => ({
      to: "." as const,
      search: (previous: Search) => ({ ...previous, ...change(value) }),
    });
    return {
      onChange: (value: V) => void router.navigate(target(value)),
      onIntent: (value: V) => void router.preloadRoute(target(value)),
    };
  };
}
