import { describe, expect, it } from "vitest";
import raw from "../wrangler.jsonc?raw";

type Block = Record<string, unknown> & { d1_databases?: Array<Record<string, unknown>> };
const config = JSON.parse(raw) as Block & { env: Record<string, Block> };

function withoutDatabaseIds(block: Block): Record<string, unknown> {
  return {
    ...block,
    d1_databases: block.d1_databases?.map(({ database_id: _, ...rest }) => rest),
  };
}

describe("wrangler config", () => {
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
});
