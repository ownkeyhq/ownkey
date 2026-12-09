export function escapeSpreadsheetCsvCell(value: string): string {
  const prefix = /^[\t\r\n]/.test(value) || /^[=+\-@＝＋－＠]/u.test(value.trimStart()) ? "'" : "";
  return `"${prefix}${value.replaceAll('"', '""')}"`;
}

export function csvLine(cells: unknown[]) {
  return `${cells
    .map((cell) =>
      typeof cell === "number" || typeof cell === "boolean"
        ? String(cell)
        : escapeSpreadsheetCsvCell(
            cell == null ? "" : typeof cell === "string" ? cell : JSON.stringify(cell),
          ),
    )
    .join(",")}\r\n`;
}
