import { describe, expect, it } from "vitest";
import raw from "../wrangler.jsonc?raw";

type Block = Record<string, unknown> & {
  name?: string;
  d1_databases?: Array<Record<string, unknown>>;
  ratelimits?: Array<Record<string, unknown>>;
  vars?: Record<string, string>;
  secrets?: { required: string[] };
  send_email?: Array<{ name: string }>;
  queues?: {
    producers: Array<{ binding: string; queue: string }>;
    consumers: Array<{ queue: string; dead_letter_queue?: string }>;
  };
};
const config = JSON.parse(raw) as Block & { env: Record<string, Block> };

function withoutDatabaseIds(block: Block): Record<string, unknown> {
  const { send_email: _email, ...rest } = block;
  return {
    ...rest,
    secrets: { required: block.secrets?.required.filter((name) => name !== "TURNSTILE_SECRET") },
    vars: Object.fromEntries(
      Object.entries(block.vars ?? {}).filter(
        ([name]) =>
          name !== "D1_BACKUP_DATABASE_ID" &&
          name !== "PROVIDER_CONNECTION_MODE" &&
          name !== "TURNSTILE_SITE_KEY" &&
          name !== "SELLER_SIGNUP_ENABLED",
      ),
    ),
    d1_databases: block.d1_databases?.map(({ database_id: _, ...rest }) => rest),
    ratelimits: block.ratelimits?.map(({ namespace_id: _, ...rest }) => rest),
  };
}

describe("wrangler config", () => {
  it("enables seller signup only in production", () => {
    expect(config.vars?.SELLER_SIGNUP_ENABLED).toBeUndefined();
    expect(config.env.staging?.vars?.SELLER_SIGNUP_ENABLED).toBe("false");
    expect(config.env.production?.vars?.SELLER_SIGNUP_ENABLED).toBe("true");
  });

  it("requires the production widget secret and keeps its site key out of staging", () => {
    expect(config.env.production?.vars?.TURNSTILE_SITE_KEY).toMatch(/^0x[\w-]+$/);
    expect(config.env.production?.secrets?.required).toContain("TURNSTILE_SECRET");
    expect(config.env.staging?.vars?.TURNSTILE_SITE_KEY).toBe("");
    expect(config.env.staging?.secrets?.required).not.toContain("TURNSTILE_SECRET");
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

  it("only gives the production Worker a binding that can send external email", () => {
    expect(config.send_email ?? []).toEqual([]);
    expect(config.env.staging?.send_email ?? []).toEqual([]);
    expect(config.env.production?.send_email).toEqual([{ name: "EMAIL" }]);
  });

  it("only permits sandbox provider connections in staging dispatch", () => {
    expect(config.env.staging?.vars?.PROVIDER_CONNECTION_MODE).toBe("sandbox");
    expect(config.env.production?.vars?.PROVIDER_CONNECTION_MODE).toBeUndefined();
  });

  it.each(["staging", "production"])("ships dormant backup wiring for %s", (env) => {
    const block = config.env[env] as Block;
    expect(block.vars?.D1_BACKUP_MODE).toBe("off");
    expect(block.vars?.D1_BACKUP_DATABASE_ID).toBe(
      block.d1_databases?.find(({ binding }) => binding === "DB")?.database_id,
    );
    expect(block.triggers).toEqual({ crons: ["*/10 * * * *", "0 3 * * *"] });
    expect(block.version_metadata).toEqual({ binding: "D1_BACKUP_VERSION" });
    expect(block.r2_buckets).toContainEqual({
      binding: "D1_BACKUPS",
      bucket_name: `ownkey-backups-${env}`,
    });
    expect(block.workflows).toEqual([
      {
        binding: "D1_BACKUP_WORKFLOW",
        name: `ownkey-d1-backup-${env}`,
        class_name: "D1BackupWorkflow",
        concurrency: { limit: 1 },
      },
    ]);
  });

  it.each(["staging", "production"])(
    "wires alerts to the Worker and existing DLQs in %s",
    (env) => {
      const block = config.env[env];
      expect(block?.vars?.ALERTS_CF_WORKER_NAME).toBe(block?.name ?? `${config.name}-${env}`);
      const queues = block?.queues;
      for (const [binding, source] of [
        ["ALERTS_PROVIDER_DLQ", "events"],
        ["ALERTS_EMAIL_DLQ", "email"],
      ]) {
        const queue = `ownkey-${source}-dlq-${env}`;
        expect(queues?.producers.filter((producer) => producer.binding === binding)).toEqual([
          { binding, queue },
        ]);
        expect(
          queues?.consumers.find((consumer) => consumer.queue === `ownkey-${source}-${env}`),
        ).toMatchObject({ dead_letter_queue: queue });
        expect(queues?.consumers).toContainEqual({ queue });
      }
    },
  );

  it.each(["staging", "production"])("keeps delivery events on their own queue in %s", (env) => {
    expect(config.env[env]?.queues?.consumers).toContainEqual({
      queue: `ownkey-email-events-${env}`,
      max_retries: 10,
      retry_delay: 60,
    });
  });

  it.each(["staging", "production"])("allows dormant alert deployment in %s", (env) => {
    const { vars, secrets } = config.env[env] as Block;
    const deployConfig = [...Object.keys(vars ?? {}), ...(secrets?.required ?? [])];
    for (const name of ["ALERTS_EMAIL_TO", "ALERTS_CF_ACCOUNT_ID", "ALERTS_CF_ANALYTICS_TOKEN"]) {
      expect(deployConfig).not.toContain(name);
    }
  });

  it("gives every rate limiter its own namespace, so staging traffic never counts in production", () => {
    const ids = ["staging", "production"].flatMap((env) => {
      const bindings = config.env[env]?.ratelimits ?? [];
      expect(bindings.map(({ namespace_id: _, ...binding }) => binding)).toEqual([
        { name: "DOWNLOAD_LIMIT", simple: { limit: 120, period: 60 } },
        { name: "PUBLIC_IP_LIMIT", simple: { limit: 120, period: 60 } },
        { name: "PUBLIC_KEY_LIMIT", simple: { limit: 60, period: 60 } },
        { name: "SIGNUP_IP_LIMIT", simple: { limit: 10, period: 60 } },
        { name: "SIGNUP_EMAIL_LIMIT", simple: { limit: 3, period: 60 } },
        { name: "SIGN_IN_REPEAT_LIMIT", simple: { limit: 2, period: 60 } },
        { name: "TRIAL_SELLER_LIMIT", simple: { limit: 1200, period: 60 } },
        { name: "PUBLIC_PROXY_LIMIT", simple: { limit: 1200, period: 60 } },
      ]);
      return bindings.map((binding) => binding.namespace_id);
    });
    for (const id of ids) expect(id).toMatch(/^[1-9]\d*$/);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
