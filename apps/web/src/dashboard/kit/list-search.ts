import { useEffect, useState } from "react";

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

export function searchable(q: string | undefined) {
  return q !== undefined && q.length >= minQuery && q.length <= maxQuery ? q : undefined;
}

export function useListSearch(q: string | undefined, write: (q: string | undefined) => void) {
  const source = q ?? "";
  const [input, setInput] = useState({ source, value: source });
  if (input.source !== source) setInput({ source, value: source });
  const query = input.value.trim();
  const settled = useSettledSearch(query);
  const next = searchable(settled);

  useEffect(() => {
    if (settled !== query || next === q) return;
    setInput((previous) => ({ ...previous, source: next ?? "" }));
    write(next);
  }, [next, q, query, settled, write]);

  return {
    value: input.value,
    change: (value: string) => setInput((previous) => ({ ...previous, value })),
    hint:
      query.length > maxQuery
        ? "Use 320 characters or fewer."
        : query.length > 0 && query.length < minQuery
          ? "Type at least 3 characters."
          : undefined,
  };
}
