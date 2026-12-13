import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { clientIp } from "./helpers";

const prefix = "ops/legacy-wordpress/";
const minute = "2026-01-02T03:04";

async function request(
  host: string,
  path: string,
  environment: Env["ENVIRONMENT"] = "production",
  init?: RequestInit,
) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://${host}${path}`, init),
    { ...env, ENVIRONMENT: environment },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

it("records both production hosts before dispatch without request data", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${minute}:56.000Z`));
  try {
    const invalid = await request(
      "api.ownkey.dev",
      "/wp/v1/prd_unknown/activate?fixture=secret",
      undefined,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": clientIp() },
        body: JSON.stringify({ license: "ca74107e-552c-4aae-a8e3-ba32ded104e0" }),
      },
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ success: false, error: "license_key not found." });

    await Promise.all([
      request("api.ownkey.dev", "/wp/v1", undefined, { method: "DELETE" }),
      request("api.ownkey.dev", "/wp/v1/", undefined, { method: "OPTIONS" }),
      request("app.ownkey.dev", "/%77p/v1/unknown", undefined, { method: "PATCH" }),
      request("app.ownkey.dev", "/wp/v1", undefined, { method: "OPTIONS" }),
    ]);

    const markers = await env.FILES.list({ prefix });
    expect(markers.objects.map(({ key, size }) => [key, size])).toEqual([
      [`${prefix}api.ownkey.dev/${minute}`, 0],
      [`${prefix}app.ownkey.dev/${minute}`, 0],
    ]);

    vi.setSystemTime(new Date("2026-01-02T03:05:00Z"));
    await request("api.ownkey.dev", "/wp/v10/unknown");
    await request("api.ownkey.dev", "/health");
    await request("api.ownkey.dev", "/wp/v1/unknown", "staging");
    await request("api-staging.ownkey.dev", "/wp/v1/unknown");
    expect(await env.FILES.head(`${prefix}api.ownkey.dev/2026-01-02T03:05`)).toBeNull();
    expect((await env.FILES.list({ prefix })).objects).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("writes a marker after a transient R2 lookup failure", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T03:06:01Z"));
  const head = vi.spyOn(env.FILES, "head").mockRejectedValueOnce(new Error("lookup unavailable"));
  try {
    await request("api.ownkey.dev", "/wp/v1");
    expect(await env.FILES.head(`${prefix}api.ownkey.dev/2026-01-02T03:06`)).not.toBeNull();
  } finally {
    head.mockRestore();
    vi.useRealTimers();
  }
});

it("keeps a readable marker in the second bucket when the primary write fails", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T03:07:01Z"));
  const put = vi.spyOn(env.FILES, "put").mockRejectedValue(new Error("storage unavailable"));
  try {
    const response = await request("api.ownkey.dev", "/wp/v1");
    expect(response.status).toBe(404);
    const key = `${prefix}api.ownkey.dev/2026-01-02T03:07`;
    expect(await env.FILES.head(key)).toBeNull();
    expect((await env.D1_BACKUPS.head(key))?.size).toBe(0);
  } finally {
    put.mockRestore();
    vi.useRealTimers();
  }
});

it("leaves the legacy response available and reports an unconfirmed storage write", async () => {
  const ctx = createExecutionContext();
  const background = vi.spyOn(ctx, "waitUntil").mockImplementation((promise) => {
    void promise.catch(() => {});
  });
  const put = vi.spyOn(env.FILES, "put").mockRejectedValue(new Error("storage unavailable"));
  const backupPut = vi
    .spyOn(env.D1_BACKUPS, "put")
    .mockRejectedValue(new Error("storage unavailable"));
  try {
    const response = await worker.fetch(
      new Request("https://api.ownkey.dev/wp/v1/unknown/activate", {
        method: "POST",
        body: "invalid json",
      }),
      { ...env, ENVIRONMENT: "production" },
      ctx,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: "The body must be a JSON object",
    });
    const marker = background.mock.calls[0]?.[0];
    await expect(marker).rejects.toThrow("Legacy WordPress usage marker unavailable");
  } finally {
    put.mockRestore();
    backupPut.mockRestore();
    background.mockRestore();
  }
});
