import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { newId } from "@ownkey/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { clientIp, type Json, origin, seedCatalog, seedSeller } from "./helpers";
import { order, seedWorld, sign, webhookBody, webhookSecret } from "./lemonsqueezy";

const privateText = "customer@example.test private-token";
const failure = () => new Error(privateText, { cause: new SyntaxError(privateText) });

async function capture<T>(
  overrides: object,
  run: (workerEnv: typeof env, context: ExecutionContext) => Promise<T>,
) {
  const reports: Json[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    const request = new Request(input, options);
    expect(new URL(request.url).hostname).toBe("ingest.example.test");
    const envelope = await request.text();
    expect(envelope).not.toMatch(/customer@example|private-token/);
    reports.push(JSON.parse(envelope.split("\n")[2] ?? ""));
    return new Response(null, { status: 200 });
  });
  const context = createExecutionContext();
  const result = await run(
    { ...env, SENTRY_DSN: "https://public@ingest.example.test/42", ...overrides },
    context,
  );
  await waitOnExecutionContext(context);
  return { result, reports };
}

async function exchange(path: string, init: RequestInit, overrides: object) {
  const { result, reports } = await capture(overrides, async (workerEnv, context) => {
    const response = await worker.fetch(
      new Request(new URL(path, origin), {
        ...init,
        headers: { "CF-Connecting-IP": clientIp(), ...init.headers },
      }),
      workerEnv,
      context,
    );
    return { status: response.status, body: await response.text() };
  });
  return { ...result, reports };
}

function post(key: string, body: unknown): RequestInit {
  return {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  };
}

const tool = (name: string, args: object = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});

const brokenStorage = {
  FILES: new Proxy(env.FILES, { get: () => () => Promise.reject(failure()) }),
};

const brokenQuery = (broken: Pick<RegExp, "test">) => ({
  DB: new Proxy(env.DB, {
    get(db, name) {
      if (name === "prepare") {
        return (query: string) => {
          if (broken.test(query)) throw failure();
          return db.prepare(query);
        };
      }
      const value = Reflect.get(db, name);
      return typeof value === "function" ? value.bind(db) : value;
    },
  }),
});
const brokenBrands = brokenQuery(/from "brands"/);

const types = (report: Json) => report.exception.values.map(({ type }: Json) => type);

describe("Worker error reports", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the cause of an unexpected error", async () => {
    const { admin } = await seedSeller();
    const result = await exchange(
      "/v1/brands",
      { headers: { Authorization: `Bearer ${admin}` } },
      brokenBrands,
    );
    expect(result.status).toBe(500);
    expect(result.reports).toHaveLength(1);
    expect(types(result.reports[0]).slice(-2)).toEqual(["SyntaxError", "Error"]);
    expect(result.reports[0].tags).toMatchObject({ handler: "api" });
  });

  it("names the trigger of each report when one isolate serves several", async () => {
    const { admin } = await seedSeller();
    const brokenDb = {
      DB: {
        prepare: () => {
          throw failure();
        },
      },
    };
    const request = () =>
      exchange("/v1/brands", { headers: { Authorization: `Bearer ${admin}` } }, brokenDb);
    const invocations = [
      request,
      () =>
        capture(brokenDb, (workerEnv, context) =>
          expect(
            worker.queue(createMessageBatch("synthetic-queue", []), workerEnv, context),
          ).rejects.toThrow(),
        ),
      () =>
        capture(brokenDb, (workerEnv, context) =>
          expect(
            worker.scheduled(createScheduledController({ cron: "0 3 * * *" }), workerEnv, context),
          ).rejects.toThrow(),
        ),
      request,
    ];
    const surfaces: string[][] = [];
    for (const invoke of invocations) {
      surfaces.push((await invoke()).reports.map(({ tags }) => tags.surface));
    }
    expect(surfaces).toEqual([
      ["worker_http"],
      ["worker_queue"],
      ["worker_scheduled"],
      ["worker_http"],
    ]);
  });

  it("keeps which errors belong to a combined failure", async () => {
    const { admin } = await seedSeller();
    const combined = new AggregateError([new RangeError(privateText), failure()], privateText);
    const result = await exchange(
      "/v1/brands",
      { headers: { Authorization: `Bearer ${admin}` } },
      {
        DB: {
          prepare: () => {
            throw combined;
          },
        },
      },
    );
    const links = result.reports[0].exception.values.map(({ type, mechanism }: Json) => {
      const { exception_id, parent_id, is_exception_group } = mechanism;
      return [type, exception_id, parent_id, is_exception_group];
    });
    expect(links).toEqual([
      ["SyntaxError", 3, 2, undefined],
      ["Error", 2, 0, undefined],
      ["RangeError", 1, 0, undefined],
      ["AggregateError", 0, undefined, true],
    ]);
  });

  it("reports a provider event that could not be queued", async () => {
    const world = await seedWorld();
    const raw = webhookBody("order_created", "orders", "100", order("100"));
    const result = await exchange(
      `/webhooks/lemonsqueezy/${world.connection}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Signature": await sign(webhookSecret, raw),
        },
        body: raw,
      },
      { EVENTS: { send: () => Promise.reject(failure()) } },
    );
    expect(result.status).toBe(500);
    expect(result.reports).toHaveLength(1);
    expect(types(result.reports[0])).toEqual(["SyntaxError", "Error"]);
    expect(result.reports[0].tags).toMatchObject({
      handler: "webhook",
      operation: "webhook",
      stage: "enqueue",
    });
  });

  it.each([
    ["/v1/brands", "api"],
    ["/wp/v1/prd_missing/activate", "wordpress"],
  ])("reports a missing secret on %s as a refusal", async (path, handler) => {
    const { admin } = await seedSeller();
    const result = await exchange(path, post(admin, {}), { CREDENTIALS_KEY: "" });
    expect(result.status).toBe(500);
    expect(result.reports.map(({ tags }) => tags)).toMatchObject([
      { handler, refusal: "misconfigured" },
    ]);
  });

  it.each([
    ["REST", "/v1/exports", (run_id: string) => ({ run_id }), 500, "api"],
    ["MCP", "/mcp", (run_id: string) => tool("export_run", { run_id }), 200, "mcp"],
  ])(
    "reports an internal refusal and its cause over %s",
    async (_, path, body, status, handler) => {
      const { admin } = await seedSeller();
      const result = await exchange(
        path,
        post(admin, body("123e4567-e89b-42d3-a456-426614174000")),
        brokenStorage,
      );
      expect(result.status).toBe(status);
      expect(result.body).toContain("Internal error");
      expect(result.reports).toHaveLength(1);
      expect(types(result.reports[0])).toEqual(["SyntaxError", "Error", "Error"]);
      expect(result.reports[0].tags).toMatchObject({ handler, refusal: "internal" });
    },
  );

  it("reports an unexpected error inside an MCP tool", async () => {
    const { admin } = await seedSeller();
    const result = await exchange("/mcp", post(admin, tool("brands_list")), brokenBrands);
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0].tags).toMatchObject({ handler: "mcp" });
  });

  it("reports unavailable release storage but not a deliberate pause", async () => {
    const world = await seedWorld();
    const upload = async (version: string, overrides: object) => {
      const { admin } = world.seller;
      const release = await exchange(
        "/v1/releases",
        post(admin, {
          product: world.product.id,
          version,
        }),
        {},
      );
      expect(release.status).toBe(200);
      return exchange(
        `/v1/releases/${JSON.parse(release.body).id}/assets?filename=p.zip`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${admin}`,
            "Content-Type": "application/octet-stream",
            "Content-Length": "1",
          },
          body: new Uint8Array([1]),
        },
        overrides,
      );
    };
    const broken = await upload("1.0.0", brokenStorage);
    expect(broken.status).toBe(503);
    expect(broken.reports.map(({ tags }) => tags)).toMatchObject([
      { handler: "api", refusal: "release_uploads_paused" },
    ]);

    const pauseKey = "_ops/release-file-writes/paused";
    await env.FILES.put(pauseKey, "");
    try {
      const paused = await upload("1.0.1", {});
      expect(paused.status).toBe(503);
      expect(paused.reports).toEqual([]);
    } finally {
      await env.FILES.delete(pauseKey);
    }
  });

  it("does not report direct uploads that this server has not set up", async () => {
    const { seller, product } = await seedWorld();
    const release = await exchange(
      "/v1/releases",
      post(seller.admin, { product: product.id, version: "1.0.0" }),
      {},
    );
    const result = await exchange(
      "/mcp",
      post(
        seller.admin,
        tool("releases_prepareUpload", {
          release: JSON.parse(release.body).id,
          filename: "p.zip",
          size: 1,
          sha256: "a".repeat(64),
          request_id: "123e4567-e89b-42d3-a456-426614174000",
        }),
      ),
      { R2_DIRECT_UPLOAD_SIGNER: "" },
    );
    expect(result.body).toContain("direct_upload_unavailable");
    expect(result.reports).toEqual([]);
  });

  describe("emailed links", () => {
    const brokenQueue = { EMAIL_QUEUE: { send: () => Promise.reject(failure()) } };
    const brokenMailer = { EMAIL: { send: () => Promise.reject(failure()) } };
    const workingQueue = { EMAIL_QUEUE: { send: async () => undefined } };

    async function ask(door: string, overrides: object, memberships = 1) {
      const email = `${newId("eml")}.customer@example.test`;
      const seller = await seedSeller();
      const { brand } = await seedCatalog(seller, `-${seller.sellerId.slice(4)}`);
      await env.DB.prepare("INSERT INTO customers (id, seller_id, email) VALUES (?, ?, ?)")
        .bind(newId("cus"), seller.sellerId, email)
        .run();
      if (door === "/app/sign-in") {
        const user = newId("usr");
        await env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?)").bind(user, email).run();
        for (let i = 0; i < memberships; i++) {
          const { sellerId } = await seedSeller();
          await env.DB.prepare(
            "INSERT INTO seller_users (id, seller_id, user_id, role) VALUES (?, ?, ?, 'owner')",
          )
            .bind(newId("sus"), sellerId, user)
            .run();
        }
      }
      const result = await exchange(
        door.startsWith("/app/") ? `${env.APP_ORIGIN}${door}` : door,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(door.startsWith("/app/") ? { Origin: env.APP_ORIGIN } : {}),
          },
          body: JSON.stringify({ email, brand: brand.id, seller_name: "Synthetic" }),
        },
        { SELLER_SIGNUP_ENABLED: "true", EMAIL_FROM: "noreply@example.test", ...overrides },
      );
      expect(result).toMatchObject({ status: 200, body: JSON.stringify({ sent: true }) });
      return result.reports.map(({ tags: { handler, operation, stage } }) => [
        handler,
        operation,
        stage,
      ]);
    }

    it.each([
      ["/app/sign-in", "dashboard", "sign-in"],
      ["/v1/account/sign-in-links", "api", "sign-in"],
      ["/app/sign-up", "dashboard", "sign-up"],
    ])(
      "reports once when %s cannot prepare or queue its link",
      async (door, handler, operation) => {
        const unprepared = brokenQuery(/INSERT INTO (?:sessions|seller_signup_links)/);
        expect(await ask(door, { ...unprepared, ...workingQueue })).toEqual([
          [handler, operation, "prepare"],
        ]);
        const unqueued = [[handler, operation, "enqueue"]];
        expect(await ask(door, brokenQueue)).toEqual(unqueued);
        expect(await ask(door, { ...brokenQueue, EMAIL: undefined })).toEqual(unqueued);
      },
    );

    it("tells a lost link from one the direct send still delivered", async () => {
      expect(await ask("/app/sign-in", { ...brokenQueue, ...brokenMailer })).toEqual([
        ["dashboard", "sign-in", "enqueue"],
        ["dashboard", "sign-in", "send"],
      ]);
      let sessions = 0;
      const secondUnprepared = brokenQuery({
        test: (query) => /INSERT INTO sessions/.test(query) && ++sessions === 2,
      });
      const reports = await ask("/app/sign-in", { ...secondUnprepared, ...brokenQueue }, 2);
      expect(reports.map(([, , stage]) => stage).sort()).toEqual(["enqueue", "prepare"]);
    });

    it("leaves a failed direct send to the queued copy", async () => {
      expect(await ask("/app/sign-in", { ...workingQueue, ...brokenMailer })).toEqual([]);
    });
  });

  it("does not report refusals the caller or a limit caused", async () => {
    const { read } = await seedSeller();
    const requests: [string, RequestInit, object, number][] = [
      ["/v1/brands", { headers: { Authorization: "Bearer nonsense" } }, {}, 401],
      ["/v1/brands", post(read, { slug: "b", name: "B" }), {}, 403],
      ["/v1/products/prd_missing", { headers: { Authorization: `Bearer ${read}` } }, {}, 404],
      [
        "/v1/products/prd_missing/licenses/validate",
        post("", { key: "LZB-NOPE" }),
        { PUBLIC_IP_LIMIT: { limit: async () => ({ success: false }) } },
        429,
      ],
    ];
    for (const [path, init, overrides, status] of requests) {
      const result = await exchange(path, init, overrides);
      expect(result.status, path).toBe(status);
      expect(result.reports, path).toEqual([]);
    }
  });
});
