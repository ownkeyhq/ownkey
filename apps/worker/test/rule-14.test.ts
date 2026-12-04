import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  env,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { hashApiKey, log } from "@ownkey/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";
import { api, clientIp, origin, seedSeller, upload } from "./helpers";
import {
  order,
  post,
  seedLicense,
  seedWorld,
  sign,
  webhookBody,
  webhookSecret,
} from "./lemonsqueezy";

const token = "eyJhc3NldCI6ImFzdF8xIn0.c2lnbmF0dXJlLXNlY3JldA";
const licenseKey = "LZB-7K2M-9XQ4-T8VN-3HRA";
const apiKey = "ok_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

async function captureLogs(request: Request): Promise<string> {
  return (await captureExchange(request)).logs;
}

async function captureExchange(
  request: Request,
  workerEnv = env,
): Promise<{ logs: string; body: string }> {
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, workerEnv, ctx);
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { logs: lines.join("\n"), body };
}

describe("rule-14: keys, tokens and secrets never reach logs, including request URLs", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["", "https://public@ingest.example.test/42"])(
    "keeps D1 usable through fetch, queue and scheduled with DSN %j",
    async (SENTRY_DSN) => {
      const world = await seedWorld();
      const workerEnv = { ...env, SENTRY_DSN };
      const context = createExecutionContext();
      const response = await worker.fetch(
        new Request(`${origin}/v1/brands`, {
          headers: {
            Authorization: `Bearer ${world.seller.admin}`,
            "CF-Connecting-IP": clientIp(),
          },
        }),
        workerEnv,
        context,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ brands: [{ slug: "lazy-blocks" }] });

      const raw = webhookBody("order_created", "orders", "100", order("100"));
      expect((await post(world.connection, raw)).status).toBe(200);
      const stored = await env.DB.prepare(
        "SELECT id FROM provider_events WHERE connection_id = ? AND status = 'pending'",
      )
        .bind(world.connection)
        .first<{ id: string }>();
      if (!stored) throw new Error("Missing pending webhook fixture");
      const batch = createMessageBatch(`ownkey-events-dlq-${env.ENVIRONMENT}`, [
        {
          id: "synthetic-event",
          timestamp: new Date(0),
          attempts: 1,
          body: { eventId: stored.id },
        },
      ]);
      const queueContext = createExecutionContext();
      await worker.queue(batch, workerEnv, queueContext);
      expect((await getQueueResult(batch, queueContext)).retryMessages).toEqual([]);
      expect(
        await env.DB.prepare("SELECT status FROM provider_events WHERE id = ?")
          .bind(stored.id)
          .first("status"),
      ).toBe("failed");

      await env.DB.prepare("UPDATE connections SET state = 'closed' WHERE id = ?")
        .bind(world.connection)
        .run();
      const outbound = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected fetch"));
      const scheduledTime = Date.parse("2026-12-01T03:00:00Z");
      const scheduledContext = SENTRY_DSN ? createExecutionContext() : undefined;
      await worker.scheduled(
        createScheduledController({ cron: "0 3 * * *", scheduledTime }),
        workerEnv,
        scheduledContext,
      );
      if (scheduledContext) await waitOnExecutionContext(scheduledContext);
      expect(
        await env.DB.prepare("SELECT date FROM usage_daily WHERE seller_id = ? AND date = ?")
          .bind(world.seller.sellerId, "2026-12-01")
          .first("date"),
      ).toBe("2026-12-01");
      expect(outbound.mock.calls.length).toBe(0);
      await waitOnExecutionContext(context);
    },
  );

  it("sends no telemetry for an expected download refusal with a sampled parent", async () => {
    const request = new Request(`https://api.ownkey.dev/download/${token}`, {
      headers: { "sentry-trace": `${"1".repeat(32)}-${"2".repeat(16)}-1` },
    });
    const outbound = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    const context = createExecutionContext();

    const response = await worker.fetch(
      request,
      { ...env, SENTRY_DSN: "https://public@ingest.example.test/42" },
      context,
    );
    await waitOnExecutionContext(context);

    expect(response.status).toBe(403);
    expect(outbound).not.toHaveBeenCalled();
  });

  it("reports a queue exception without sending the queue name or message body", async () => {
    const envelopes: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).hostname).toBe("ingest.example.test");
      envelopes.push(await request.text());
      return new Response(null, { status: 200 });
    });
    const context = createExecutionContext();
    const queueName = "synthetic-private-queue";
    const batch = createMessageBatch(queueName, [
      { id: "synthetic-id", timestamp: new Date(0), attempts: 1, body: { key: apiKey } },
    ]);

    await expect(
      worker.queue(batch, { ...env, SENTRY_DSN: "https://public@ingest.example.test/42" }, context),
    ).rejects.toThrow(queueName);
    await waitOnExecutionContext(context);

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toContain("Unexpected application error");
    expect(envelopes[0]).not.toContain(queueName);
    expect(envelopes[0]).not.toContain(apiKey);
  });

  it("redacts a download token in the request path", async () => {
    const logs = await captureLogs(new Request(`https://api.ownkey.dev/download/${token}`));
    expect(logs).toContain("/download/[redacted]");
    expect(logs).not.toContain(token);
  });

  it("redacts a download token behind a percent-encoded route that the router still matches", async () => {
    const logs = await captureLogs(new Request(`https://api.ownkey.dev/%64ownload/${token}`));
    expect(logs).toContain("/%64ownload/[redacted]");
    expect(logs).not.toContain(token);
  });

  it("redacts every query value, a license key and a secret key", async () => {
    const logs = await captureLogs(
      new Request(`https://api.ownkey.dev/health?license=${licenseKey}&key=${apiKey}&x=plain`),
    );
    expect(logs).toContain("/health?license=[redacted]&key=[redacted]&x=[redacted]");
    expect(logs).not.toContain(licenseKey);
    expect(logs).not.toContain(apiKey);
    expect(logs).not.toContain("plain");
  });

  it("keeps the dashboard upload's release id and filename out of logs", async () => {
    const cookie = await signIn(await seedDashboardUser());
    async function create(name: string, body: object) {
      const response = await dashboard(`/app/ops/${name}.create`, { cookie, body });
      expect(response.status).toBe(200);
      return ((await response.json()) as { id: string }).id;
    }
    const brand = await create("brands", { slug: "log-fixture", name: "Log fixture" });
    const product = await create("products", {
      brand,
      slug: "log-product",
      name: "Log product",
      key_prefix: "LOG",
    });
    const release = await create("releases", { product, version: "1.0.0" });
    const filename = "synthetic-sensitive-upload.zip";
    const query = new URLSearchParams({ release, filename });
    const { logs, body } = await captureExchange(
      new Request(`${env.APP_ORIGIN}/app/uploads/releases.addAsset?${query}`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: env.APP_ORIGIN,
          "Content-Type": "application/octet-stream",
          "Content-Length": "1",
        },
        body: new Uint8Array([1]),
      }),
    );
    expect(JSON.parse(body)).toMatchObject({ release_id: release, filename });
    expect(logs).toContain("/app/uploads/releases.addAsset?release=[redacted]&filename=[redacted]");
    expect(logs).not.toContain(release);
    expect(logs).not.toContain(filename);
  });

  it("redacts a secret key that sits in a path segment", async () => {
    const logs = await captureLogs(new Request(`https://api.ownkey.dev/v1/${apiKey}/x`));
    expect(logs).toContain("/v1/[redacted]/x");
    expect(logs).not.toContain(apiKey);
  });

  it("redacts a buyer browser credential even in an unexpected path", async () => {
    const credential = `okb_${"0".repeat(32)}`;
    const logs = await captureLogs(new Request(`https://api.ownkey.dev/health/${credential}`));
    expect(logs).toContain("/health/[redacted]");
    expect(logs.includes(credential)).toBe(false);
  });

  it.each([
    ["an unknown key", `Bearer ${apiKey.toLowerCase().replace("live", "test")}`],
    ["a production key on staging", `Bearer ${apiKey.toLowerCase()}`],
    ["a malformed key", `Bearer ${apiKey}x`],
  ])("keeps %s out of the log line and the error", async (_case, header) => {
    const key = header.slice("Bearer ".length);
    for (const path of ["/v1/brands", "/mcp"]) {
      const { logs, body } = await captureExchange(
        new Request(`https://api.ownkey.dev${path}`, {
          method: path === "/mcp" ? "POST" : "GET",
          headers: { Authorization: header },
        }),
      );
      expect(body).toContain("error");
      expect(body).not.toContain(key);
      expect(logs).not.toContain(key);
    }
  });

  it("keeps a key sent in a JSON body out of the validation error", async () => {
    const seller = await seedSeller();
    const { logs, body } = await captureExchange(
      new Request("https://api.ownkey.dev/v1/brands", {
        method: "POST",
        headers: { Authorization: `Bearer ${seller.admin}`, "Content-Type": "application/json" },
        body: JSON.stringify({ slug: apiKey, name: 5 }),
      }),
    );
    expect(body).toContain("invalid_input");
    expect(body).not.toContain(apiKey);
    expect(body).not.toContain(seller.admin);
    expect(logs).not.toContain(apiKey);
    expect(logs).not.toContain(seller.admin);
  });

  it("keeps license keys and download tokens of /wp/v1 and the public license API out of logs", async () => {
    const world = await seedWorld();
    const license = await seedLicense(world);
    const release = await api(world.seller.admin, "POST", "/v1/releases", {
      product: world.product.id,
      version: "1.0.0",
    });
    expect(
      (await upload(world.seller.admin, release.body.id, "p.zip", new Uint8Array([1]))).status,
    ).toBe(200);
    for (const [path, body] of [
      [
        `/wp/v1/${world.product.id}/activate`,
        { license: license.key, url: "https://a.example.com" },
      ],
      [`/wp/v1/${world.product.id}/update`, { license: license.key, url: "https://a.example.com" }],
      [
        `/wp/v1/${world.product.id}/activate?license=${license.key}`,
        { license: "LZB-NOPE", url: "x" },
      ],
      [`/v1/products/${world.product.id}/licenses/validate`, { key: license.key }],
      [`/v1/products/${world.product.id}/licenses/activate`, { key: license.key, site_url: 5 }],
      [`/v1/products/${world.product.id}/update`, { key: license.key }],
    ] as const) {
      const exchange = await captureExchange(
        new Request(`https://api.ownkey.dev${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(exchange.logs, path).not.toContain(license.key);
      const link = /"download_link":"[^"]*\/download\/([^"]+)"/.exec(exchange.body)?.[1];
      if (link) expect(exchange.logs).not.toContain(link);
      if (path.endsWith("/update")) expect(link).toBeTruthy();
    }
  });

  it("keeps proxy credentials and both IP headers out of logs", async () => {
    const seller = await seedSeller();
    const proxy = await api(seller.admin, "POST", "/v1/api-keys", {
      name: "Proxy",
      scope: "proxy",
    });
    expect(proxy.status).toBe(200);
    const forwarded = "2001:db8::cafe";
    const connection = "198.51.100.42";
    const proxyEnv = { ...env, TRUSTED_PROXY_KEY_SHA256: await hashApiKey(proxy.body.key) };
    const { logs, body } = await captureExchange(
      new Request("https://api.ownkey.dev/v1/products/prd_unknown/update", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.body.key}`,
          "X-Ownkey-Client-IP": forwarded,
          "CF-Connecting-IP": connection,
        },
        body: "{}",
      }),
      proxyEnv,
    );
    expect(JSON.parse(body)).toEqual({ version: null, notes: null, download_link: null });
    expect(logs).toContain("/v1/products/prd_unknown/update");
    for (const secret of [proxy.body.key, forwarded, connection])
      expect(logs).not.toContain(secret);
  });

  it("keeps an imported key out of the logs when a public update license lookup fails", async () => {
    const world = await seedWorld();
    const key = "SYNTHETIC-IMPORTED-LICENSE";
    await seedLicense(world, { key });
    await env.DB.prepare("ALTER TABLE licenses RENAME TO licenses_unavailable").run();
    try {
      const { logs, body } = await captureExchange(
        new Request(`https://api.ownkey.dev/v1/products/${world.product.id}/update`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key }),
        }),
      );
      expect(JSON.parse(body)).toEqual({ error: { code: "internal", message: "Internal error" } });
      expect(logs).toContain("License lookup failed");
      expect(logs).not.toContain(key);
    } finally {
      await env.DB.prepare("ALTER TABLE licenses_unavailable RENAME TO licenses").run();
    }
  });

  it("scrubs nested fingerprint fields and keeps machine fingerprints and hashes out of HTTP exchanges", async () => {
    const world = await seedWorld();
    const license = await seedLicense(world);
    const fingerprint = "Synthetic Device Fingerprint • 123";
    const path = `https://api.ownkey.dev/v1/products/${world.product.id}/licenses/machines`;
    const activate = await captureExchange(
      new Request(`${path}/activate?fingerprint=${encodeURIComponent(fingerprint)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: license.key, fingerprint }),
      }),
    );
    expect(JSON.parse(activate.body)).toEqual({
      instance_id: expect.any(String),
      kind: "machine",
      created: true,
    });
    const hash = await env.DB.prepare(
      "SELECT fingerprint_hash FROM activations WHERE license_id = ?",
    )
      .bind(license.id)
      .first<string>("fingerprint_hash");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(activate.logs).toContain("fingerprint=[redacted]");
    const validate = await captureExchange(
      new Request(`${path}/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: license.key, fingerprint }),
      }),
    );
    for (const { body, logs } of [activate, validate]) {
      expect(body + logs).not.toContain(fingerprint);
      expect(body + logs).not.toContain(hash);
      expect(body).not.toContain("fingerprint");
    }

    const sink = vi.spyOn(console, "log");
    log("info", "synthetic machine diagnostic", {
      device: { fingerprint, fingerprintHash: hash, fingerprint_hash: hash },
    });
    expect(JSON.parse(String(sink.mock.lastCall?.[0])).device).toEqual({
      fingerprint: "[redacted]",
      fingerprintHash: "[redacted]",
      fingerprint_hash: "[redacted]",
    });
  });

  it("keeps a webhook's signature and secret out of logs", async () => {
    const world = await seedWorld();
    const raw = webhookBody("order_created", "orders", "100", order("100"));
    const signature = await sign(webhookSecret, raw);
    for (const sig of [signature, "f".repeat(64)]) {
      const { logs } = await captureExchange(
        new Request(`https://api.ownkey.dev/webhooks/lemonsqueezy/${world.connection}`, {
          method: "POST",
          headers: { "X-Signature": sig, "Content-Type": "application/json" },
          body: raw,
        }),
      );
      expect(logs).not.toContain(sig);
      expect(logs).not.toContain(webhookSecret);
    }
  });
});
