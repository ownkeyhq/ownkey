import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import * as schema from "../src/db/schema";

const tables = Object.values(schema as Record<string, unknown>).filter(
  (value): value is SQLiteTable => is(value, SQLiteTable),
);

describe("schema (docs/architecture.md#data)", () => {
  it.each(tables.map((table) => [getTableConfig(table).name, table] as const))(
    "%s has id, created_at, updated_at, and seller_id unless it is a global table",
    (name, table) => {
      const columns = getTableConfig(table).columns.map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(["id", "created_at", "updated_at"]));
      if (["sellers", "users", "seller_signup_links", "email_deliveries"].includes(name))
        expect(columns).not.toContain("seller_id");
      else expect(columns).toContain("seller_id");
    },
  );
});
