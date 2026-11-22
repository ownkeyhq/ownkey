import { createScheduledController, env } from "cloudflare:test";
import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backupCron, runD1Backup } from "../src/backup";
import worker from "../src/index";
import { explore } from "./explore";

const bookmark = "synthetic-bookmark";
const signedUrl = "https://dump.example.test/export.sql?signature=synthetic";
const sql = "CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('süt');";
const enabled = {
  ...env,
  D1_BACKUP_MODE: "synthetic",
  D1_BACKUP_ACCOUNT_ID: "a".repeat(32),
  D1_BACKUP_DATABASE_ID: "10000000-0000-4000-8000-000000000001",
  D1_BACKUP_API_TOKEN: "synthetic",
};

let nextDay = 1;
let day: string;
let key: string;

beforeEach(() => {
  day = new Date(Date.UTC(2026, 0, nextDay++, 3)).toISOString().slice(0, 10);
  key = `d1/${day}.sql`;
});

function platformSteps(): WorkflowStep {
  return {
    async do<T>(_name: string, config: WorkflowStepConfig, callback: () => Promise<T>) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await callback();
        } catch (error) {
          if (error instanceof NonRetryableError || attempt >= (config.retries?.limit ?? 0)) {
            throw error;
          }
        }
      }
    },
  } as WorkflowStep;
}

function run(overrides: Partial<typeof enabled> = {}) {
  const event = {
    payload: { day },
    instanceId: `d1-backup-${day}`,
    timestamp: new Date(day),
    workflowName: "test",
  };
  return runD1Backup(event, platformSteps(), { ...enabled, ...overrides });
}

function exportReply(status: "active" | "complete", url = signedUrl): Response {
  return Response.json({
    success: true,
    result: {
      success: true,
      status,
      at_bookmark: bookmark,
      ...(status === "complete" && { result: { signed_url: url } }),
    },
  });
}

function dump(): Response {
  return new Response(sql, {
    headers: { "content-length": String(new TextEncoder().encode(sql).length) },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("daily D1 backup", () => {
  it("leaves the daily trigger inert with checked-in settings and deduplicates an enabled trigger", async () => {
    const cron = createScheduledController({
      cron: backupCron,
      scheduledTime: new Date(`${day}T03:05:00Z`),
    });
    const createBatch = vi.fn(async () => {
      throw new Error(signedUrl);
    });
    const binding = { createBatch } as unknown as Env["D1_BACKUP_WORKFLOW"];
    await worker.scheduled(cron, { ...env, D1_BACKUP_WORKFLOW: binding });
    expect(createBatch).not.toHaveBeenCalled();
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      worker.scheduled(cron, { ...enabled, D1_BACKUP_WORKFLOW: binding }),
    ).rejects.toThrow("D1 backup scheduling failed");
    expect(logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      expect.objectContaining({ msg: "d1_backup_failed", level: "error", stage: "schedule" }),
    ]);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(signedUrl);

    await Promise.all([worker.scheduled(cron, enabled), worker.scheduled(cron, enabled)]);
    const instance = await env.D1_BACKUP_WORKFLOW.get(`d1-backup-${day}`);
    await expect.poll(() => instance.status()).toMatchObject({ status: "complete" });
  });

  it("does not start an export in production with the synthetic switch or missing credentials", async () => {
    const network = vi.fn(() => {
      throw new Error("Unexpected network request");
    });
    vi.stubGlobal("fetch", network);
    await expect(run({ ENVIRONMENT: "production" })).resolves.toBeUndefined();
    await expect(run({ D1_BACKUP_API_TOKEN: "" })).rejects.toThrow("failed during configure");
    expect(network).not.toHaveBeenCalled();
  });

  it("streams a completed first response into R2 and leaves existing bytes on replay", async () => {
    const network = vi.fn(async (url: string) =>
      url === signedUrl ? dump() : exportReply("complete"),
    );
    vi.stubGlobal("fetch", network);

    await run();
    expect(await (await env.D1_BACKUPS.get(key))?.text()).toBe(sql);
    expect(await env.FILES.get(key)).toBeNull();
    await run();
    expect(network).toHaveBeenCalledTimes(2);
  });

  it("polls with the same bookmark through a timeout and transfer failure", async () => {
    const bodies: unknown[] = [];
    let downloads = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url === signedUrl) {
        expect(init.headers).toBeUndefined();
        if (downloads++ === 0) return new Response(null, { status: 503 });
        return dump();
      }
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1 || bodies.length === 3) return exportReply("active");
      if (bodies.length === 2) throw new Error("Synthetic timeout");
      return exportReply("complete");
    });

    await run();
    expect(await (await env.D1_BACKUPS.get(key))?.text()).toBe(sql);
    expect(bodies).toEqual([
      { output_format: "polling" },
      ...Array.from({ length: 3 }, () => ({
        output_format: "polling",
        current_bookmark: bookmark,
      })),
    ]);
  });

  it.each([
    ["HTTP 401", () => new Response("synthetic", { status: 401 })],
    ["HTTP redirect", () => Response.redirect(signedUrl)],
    ["malformed JSON", () => new Response("synthetic")],
    ["insecure download URL", () => exportReply("complete", "http://dump.example.test/export.sql")],
    [
      "ambiguous start",
      () => {
        throw new Error(signedUrl);
      },
    ],
  ])("fails safely for %s during startup", async (_case, reply) => {
    const network = vi.fn(reply);
    vi.stubGlobal("fetch", network);
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(run()).rejects.toThrow("D1 backup failed during start");
    expect(network).toHaveBeenCalledTimes(1);
    expect(await env.D1_BACKUPS.get(key)).toBeNull();
    expect(logs.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      expect.objectContaining({ msg: "d1_backup_failed", level: "error", stage: "start" }),
    ]);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(signedUrl);
  });

  it("fails after exhausting poll retries without persisting a backup", async () => {
    let starts = 0;
    let polls = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url === signedUrl) throw new Error("Unexpected download");
      const body = JSON.parse(String(init.body));
      if (body.current_bookmark === undefined) {
        starts++;
        return exportReply("active");
      }
      polls++;
      return exportReply("active");
    });

    await expect(run()).rejects.toThrow("D1 backup failed during poll");
    expect({ starts, polls }).toEqual({ starts: 1, polls: 15 });
    expect(await env.D1_BACKUPS.get(key)).toBeNull();
  });

  it("rejects an empty dump without writing a backup or requesting a new export", async () => {
    const network = vi.fn(async (url: string) =>
      url === signedUrl
        ? new Response("", { headers: { "content-length": "0" } })
        : exportReply("complete"),
    );
    vi.stubGlobal("fetch", network);

    await expect(run()).rejects.toThrow("D1 backup failed during store");
    expect(network.mock.calls.filter(([url]) => url !== signedUrl)).toHaveLength(1);
    expect(await env.D1_BACKUPS.get(key)).toBeNull();
  });

  it("cuts off a resumed poll at the original export deadline", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const requests = vi.fn(async () => {
      clock.mockReturnValue(start + 30_000);
      return exportReply("active");
    });
    vi.stubGlobal("fetch", requests);
    await expect(run()).rejects.toThrow("D1 backup failed during poll");
    expect(requests).toHaveBeenCalledTimes(1);
    expect(await env.D1_BACKUPS.get(key)).toBeNull();
  });

  it("retries a failed transfer after the export deadline without polling D1 again", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    let downloads = 0;
    const network = vi.fn(async (url: string) => {
      if (url !== signedUrl) return exportReply("complete");
      if (downloads++ === 0) {
        clock.mockReturnValue(start + 31_000);
        return new Response(null, { status: 503 });
      }
      return dump();
    });
    vi.stubGlobal("fetch", network);

    await run();
    expect(network.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining("/export"),
      signedUrl,
      signedUrl,
    ]);
    expect(await (await env.D1_BACKUPS.get(key))?.text()).toBe(sql);
  });

  it("preserves an object committed by another writer between the lookup and upload", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url !== signedUrl) return exportReply("complete");
      await env.D1_BACKUPS.put(key, "already committed");
      return dump();
    });

    await run();
    expect(await (await env.D1_BACKUPS.get(key))?.text()).toBe("already committed");
  });
});

it("keeps a single export and converges after every bounded sequence of retryable failures", async () => {
  const faults = ["active", "poll fails", "download fails", "R2 commit response lost"] as const;
  type Fault = (typeof faults)[number];

  const verdict = await explore(() => {
    const sequence: Fault[] = [];
    let requests: Array<string | undefined> = [];
    let stored: string | null = null;
    let writes = 0;

    const steps = Object.fromEntries(
      faults.map((fault) => [
        fault,
        async () => {
          sequence.push(fault);
          requests = [];
          stored = null;
          writes = 0;
          const polling = sequence.filter((fault) => fault === "active" || fault === "poll fails");
          const transfers = sequence.filter(
            (fault) => fault === "download fails" || fault === "R2 commit response lost",
          );
          let transfer: Fault | undefined;
          const bucket = {
            async head() {
              return stored === null ? null : { key };
            },
            async put(_key: string, body: ReadableStream) {
              writes++;
              stored = await new Response(body).text();
              if (transfer === "R2 commit response lost")
                throw new Error("Synthetic lost response");
            },
          } as unknown as R2Bucket;
          vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            if (url === signedUrl) {
              transfer = transfers.shift();
              return transfer === "download fails" ? new Response(null, { status: 502 }) : dump();
            }
            const currentBookmark = JSON.parse(String(init.body)).current_bookmark;
            requests.push(currentBookmark);
            if (requests.length === 1) return exportReply("active");
            const poll = polling.shift();
            if (poll === "poll fails") throw new Error("Synthetic timeout");
            return exportReply(poll === "active" ? "active" : "complete");
          });

          await run({ D1_BACKUPS: bucket });
          await run({ D1_BACKUPS: bucket });
        },
      ]),
    );

    return {
      steps,
      checks: {
        "only one start request and the same bookmark on all polls": () =>
          sequence.length === 0 ||
          (requests.length >= 2 &&
            requests[0] === undefined &&
            requests.slice(1).every((value) => value === bookmark)),
        "a committed SQL object survives a lost response and a rerun": () =>
          sequence.length === 0 || (writes === 1 && stored === sql),
      },
      fingerprint: () => JSON.stringify(sequence),
    };
  }, 4);

  expect(verdict).toEqual({ ok: true, states: 341, paths: 341 });
});
