export const maxProducts = 50;

export function toggleValue(values: readonly string[], value: string) {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

export function parseList<V extends string>(
  value: unknown,
  parse: (item: string) => V | undefined,
): V[] {
  if (typeof value !== "string") return [];
  const values: V[] = [];
  for (const item of value.split(",")) {
    const parsed = parse(item.trim());
    if (parsed !== undefined && !values.includes(parsed)) values.push(parsed);
  }
  return values;
}

export function joinList(values: readonly string[]) {
  return values.length ? values.join(",") : undefined;
}

export function selectionText(
  options: readonly { value: string; label: string }[],
  selected: readonly string[],
) {
  if (selected.length === 0) return "All";
  if (selected.length > 1) return `· ${selected.length}`;
  return options.find((option) => option.value === selected[0])?.label ?? "Unknown";
}
