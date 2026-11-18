import { env } from "cloudflare:test";
import { addInterval, addIntervalSql, type Interval, statement } from "@ownkey/core";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

function* inputs(count: number): Generator<[string, Interval, number]> {
  let seed = 20261118;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed;
  };
  for (let i = 0; i < count; i++) {
    const year = 2023 + (next() % 9);
    const month = next() % 12;
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const day = next() % 3 === 0 ? lastDay - (next() % 3) : 1 + (next() % lastDay);
    const ms = next() % 86_400_000;
    const base = new Date(Date.UTC(year, month, day) + ms).toISOString();
    yield [base, next() % 2 === 0 ? "month" : "year", 1 + (next() % 3)];
  }
}

describe("the date rule's SQL and its TypeScript twin", () => {
  it("clamp a calendar month to the month's end", () => {
    expect(addInterval("2024-01-31T10:00:00.000Z", "month", 1)).toBe("2024-02-29T10:00:00.000Z");
    expect(addInterval("2025-01-31T10:00:00.000Z", "month", 1)).toBe("2025-02-28T10:00:00.000Z");
    expect(addInterval("2024-02-29T23:59:59.999Z", "year", 1)).toBe("2025-02-28T23:59:59.999Z");
    expect(addInterval("2024-08-31T00:00:00.000Z", "month", 3)).toBe("2024-11-30T00:00:00.000Z");
    expect(addInterval("2024-12-15T08:00:00.000Z", "month", 1)).toBe("2025-01-15T08:00:00.000Z");
  });

  it("agree on 1,500 generated dates, month ends and leap days included", async () => {
    const cases = [...inputs(1500)];
    const results: (string | null)[] = [];
    for (let i = 0; i < cases.length; i += 100) {
      const part = cases.slice(i, i + 100);
      const rows = await env.DB.batch(
        part.map(([base, interval, count]) =>
          statement(
            env.DB,
            sql`SELECT ${addIntervalSql(sql`${base}`, sql`${interval}`, sql`${count}`)} AS ends`,
          ),
        ),
      );
      for (const row of rows) results.push((row.results[0] as { ends: string | null }).ends);
    }
    const differ = cases
      .map((c, i) => ({ input: c, sql: results[i], ts: addInterval(...c) }))
      .filter((r) => r.sql !== r.ts);
    expect(differ).toEqual([]);
  });

  it("give no end for a lifetime plan", async () => {
    const row = await statement(
      env.DB,
      sql`SELECT ${addIntervalSql(sql`${"2024-01-31T10:00:00.000Z"}`, sql`NULL`, sql`${1}`)} AS ends`,
    ).first<{ ends: string | null }>();
    expect(row?.ends).toBeNull();
  });
});
