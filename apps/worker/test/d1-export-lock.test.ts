import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { clientIp, origin, seedSeller } from "./helpers";

const locks = [
  "D1_ERROR: Currently processing a long-running export.",
  "D1_ERROR: internal error; reference = e_synthetic",
];

/** A database that refuses matching statements the way D1 does during an export. */
function lockedDb(message: string, refuses: (query: string) => boolean) {
  const refused: string[] = [];
  const guard = (query: string, statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, name) {
        const value = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        if (name === "bind") {
          return (...values: unknown[]) => guard(query, target.bind(...values));
        }
        return (...args: unknown[]) => {
          if (refuses(query)) {
            refused.push(query);
            return Promise.reject(new Error(message));
          }
          return Reflect.apply(value, target, args);
        };
      },
    });
  const DB = new Proxy(env.DB, {
    get(db, name) {
      if (name === "prepare") return (query: string) => guard(query, db.prepare(query));
      if (name === "batch") {
        return (statements: D1PreparedStatement[]) => {
          if (!refuses("batch")) return db.batch(statements);
          refused.push("batch");
          return Promise.reject(new Error(message));
        };
      }
      const value = Reflect.get(db, name);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
  return { DB, refused };
}

async function call(DB: D1Database, key: string, method: string, path: string, body?: unknown) {
  const context = createExecutionContext();
  const response = await worker.fetch(
    new Request(new URL(path, origin), {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "CF-Connecting-IP": clientIp(),
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { ...env, DB },
    context,
  );
  await response.text();
  await waitOnExecutionContext(context);
  return response.status;
}

describe("requests while the daily D1 export locks the database", () => {
  it.each(locks)("answers a read once the lock ends: %s", async (message) => {
    const { admin } = await seedSeller();
    const unlocksAt = Date.now() + 700;
    const { DB, refused } = lockedDb(message, () => Date.now() < unlocksAt);
    expect(await call(DB, admin, "GET", "/v1/brands")).toBe(200);
    expect(refused.length).toBeGreaterThan(0);
  });

  it("answers a batch of reads once the lock ends", async () => {
    const { admin } = await seedSeller();
    const unlocksAt = Date.now() + 700;
    const { DB, refused } = lockedDb(
      "D1_ERROR: internal error; reference = e_synthetic",
      (query) => query === "batch" && Date.now() < unlocksAt,
    );
    expect(await call(DB, admin, "GET", "/v1/overview/attention")).toBe(200);
    expect(refused.length).toBeGreaterThan(0);
  });

  it.each(locks)("never repeats a write that may have run: %s", async (message) => {
    const { admin } = await seedSeller();
    const { DB, refused } = lockedDb(message, (query) => /^insert into "?brands/i.test(query));
    expect(
      await call(DB, admin, "POST", "/v1/brands", { name: "Synthetic", slug: "synthetic-lock" }),
    ).toBe(500);
    expect(refused).toHaveLength(1);
  });
});
