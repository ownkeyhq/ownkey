import { useCallback, useEffect, useState } from "react";

export const minQuery = 3;
export const maxQuery = 320;

function searchable(q: string) {
  return q.length >= minQuery && q.length <= maxQuery ? q : undefined;
}

export function useListSearch(q: string | undefined) {
  const source = q ?? "";
  const [input, setInput] = useState<{
    source: string;
    value: string;
    settled: string;
    next?: string;
  }>({ source, value: source, settled: source.trim() });
  if (input.source !== source) {
    setInput(
      input.next === source
        ? { source, value: input.value, settled: input.settled }
        : { source, value: source, settled: source.trim() },
    );
  }
  const query = input.value.trim();
  const settle = useCallback(
    (next: string | undefined) => setInput((previous) => ({ ...previous, next: next ?? "" })),
    [],
  );

  useEffect(() => {
    if (query === input.settled) return;
    const timer = window.setTimeout(
      () => setInput((previous) => ({ ...previous, settled: previous.value.trim() })),
      250,
    );
    return () => window.clearTimeout(timer);
  }, [query, input.settled]);

  return {
    active: searchable(input.settled),
    value: input.value,
    change: (value: string) => setInput((previous) => ({ ...previous, value })),
    settle,
    hint:
      query.length > maxQuery
        ? "Use 320 characters or fewer."
        : query.length > 0 && query.length < minQuery
          ? "Type at least 3 characters."
          : undefined,
  };
}

export function usePublishedSearch(
  q: string | undefined,
  { active, settle }: { active: string | undefined; settle: (next: string | undefined) => void },
  shareable: boolean | undefined,
  write: (q: string | undefined) => void,
) {
  const next = active !== undefined && shareable ? active : undefined;
  const ready = active === undefined || shareable !== undefined;

  useEffect(() => {
    if (!ready || next === q) return;
    settle(next);
    write(next);
  }, [next, q, ready, settle, write]);
}
