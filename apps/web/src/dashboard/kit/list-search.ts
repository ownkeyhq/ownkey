import { useCallback, useEffect, useState } from "react";

export const minQuery = 3;
export const maxQuery = 320;

export function useSettledSearch(query: string) {
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(query), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  return settled;
}

function searchable(q: string) {
  return q.length >= minQuery && q.length <= maxQuery ? q : undefined;
}

export function useListSearch(q: string | undefined) {
  const source = q ?? "";
  const [input, setInput] = useState<{ source: string; value: string; next?: string }>({
    source,
    value: source,
  });
  if (input.source !== source) {
    setInput(input.next === source ? { source, value: input.value } : { source, value: source });
  }
  const query = input.value.trim();
  const settle = useCallback(
    (next: string | undefined) => setInput((previous) => ({ ...previous, next: next ?? "" })),
    [],
  );

  return {
    active: searchable(useSettledSearch(query)),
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
