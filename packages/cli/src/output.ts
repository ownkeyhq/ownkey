type Row = Record<string, unknown>;

function isScalar(value: unknown): boolean {
  return value === null || typeof value !== "object";
}

export function compact(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (Array.isArray(value)) {
    if (value.length === 0) return "-";
    return value.every(isScalar) ? value.map(compact).join(",") : `${value.length} items`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "-";
    return entries.every(([, v]) => isScalar(v))
      ? entries.map(([k, v]) => `${k}=${compact(v)}`).join(" ")
      : `${entries.length} fields`;
  }
  return String(value).replace(/\s*\n\s*/g, " ");
}

function lines(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  return rows
    .map((r) =>
      r
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    )
    .map((line) => `${line}\n`)
    .join("");
}

function table(items: unknown[]): string {
  if (!items.every((item) => typeof item === "object" && item !== null && !Array.isArray(item))) {
    return items.map((item) => `${compact(item)}\n`).join("");
  }
  const columns: string[] = [];
  for (const item of items as Row[]) {
    for (const key of Object.keys(item)) if (!columns.includes(key)) columns.push(key);
  }
  return lines([columns, ...(items as Row[]).map((item) => columns.map((c) => compact(item[c])))]);
}

export function render(value: unknown): string {
  if (Array.isArray(value)) return table(value);
  if (typeof value !== "object" || value === null) return `${compact(value)}\n`;
  const entries = Object.entries(value);
  const [only] = entries;
  if (entries.length === 1 && only && Array.isArray(only[1])) {
    return only[1].length === 0 ? `no ${only[0]}\n` : table(only[1]);
  }
  return lines(entries.map(([key, v]) => [key, compact(v)]));
}
