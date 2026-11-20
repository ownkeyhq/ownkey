import { describe, expect, it } from "vitest";
import raw from "../wrangler.jsonc?raw";

type Block = Record<string, unknown> & {
  d1_databases?: Array<Record<string, unknown>>;
  ratelimits?: Array<Record<string, unknown>>;
};
const config = JSON.parse(raw) as Block & { env: Record<string, Block> };

function withoutDatabaseIds(block: Block): Record<string, unknown> {
  return {
    ...block,
    d1_databases: block.d1_databases?.map(({ database_id: _, ...rest }) => rest),
    ratelimits: block.ratelimits?.map(({ namespace_id: _, ...rest }) => rest),
  };
}

describe("wrangler config", () => {
  it("ships with seller signup disabled in both named environments", () => {
    for (const name of ["staging", "production"]) {
      expect(config.env[name]?.vars).toMatchObject({ SELLER_SIGNUP_ENABLED: "false" });
    }
  });

  it.each([
    ["top level", config],
    ["staging", config.env.staging],
    ["production", config.env.production],
  ])("keeps every log sink that records request URLs off in %s", (_name, block) => {
    expect(block?.observability).toEqual({ enabled: false });
    expect(block?.logpush).toBe(false);
    expect(block?.tail_consumers).toBeUndefined();
    expect(block?.streaming_tail_consumers).toBeUndefined();
  });

  it("gives production the same bindings and settings as staging, under its own names", () => {
    const staging = JSON.stringify(withoutDatabaseIds(config.env.staging as Block))
      .replaceAll("api-staging.", "api.")
      .replaceAll("app-staging.", "app.")
      .replaceAll("staging", "production");
    expect(withoutDatabaseIds(config.env.production as Block)).toEqual(JSON.parse(staging));
  });

  it("gives every rate limiter its own namespace, so staging traffic never counts in production", () => {
    const ids = ["staging", "production"].flatMap((env) => {
      const bindings = config.env[env]?.ratelimits ?? [];
      expect(bindings.map(({ namespace_id: _, ...binding }) => binding)).toEqual([
        { name: "PUBLIC_IP_LIMIT", simple: { limit: 120, period: 60 } },
        { name: "PUBLIC_KEY_LIMIT", simple: { limit: 60, period: 60 } },
        { name: "SIGNUP_IP_LIMIT", simple: { limit: 10, period: 60 } },
        { name: "SIGNUP_EMAIL_LIMIT", simple: { limit: 3, period: 60 } },
        { name: "PUBLIC_PROXY_LIMIT", simple: { limit: 1200, period: 60 } },
      ]);
      return bindings.map((binding) => binding.namespace_id);
    });
    for (const id of ids) expect(id).toMatch(/^[1-9]\d*$/);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
