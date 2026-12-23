const applied = new WeakMap<D1Database, Set<string>>();

/**
 * The Worker can run before a migration has reached its database. No migration removes what these
 * checks look for, so a positive answer holds for the isolate; a negative one is asked again.
 */
async function migrationApplied(
  d1: D1Database,
  name: string,
  check: () => Promise<boolean>,
): Promise<boolean> {
  const known = applied.get(d1) ?? new Set<string>();
  applied.set(d1, known);
  if (known.has(name)) return true;
  const found = await check();
  if (found) known.add(name);
  return found;
}

export function hasTable(d1: D1Database, table: string): Promise<boolean> {
  return migrationApplied(
    d1,
    table,
    async () =>
      (await d1
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .bind(table)
        .first()) !== null,
  );
}

export function hasColumn(d1: D1Database, table: string, column: string): Promise<boolean> {
  return migrationApplied(d1, `${table}.${column}`, async () => {
    const { results } = await d1.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    return results.some(({ name }) => name === column);
  });
}
