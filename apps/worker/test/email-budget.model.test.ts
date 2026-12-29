import { createExecutionContext, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { log } from "@ownkey/core";
import { afterEach, expect, it, vi } from "vitest";
import { EmailBudget, emailQuota } from "../src/email-budget";
import { explore } from "./explore";

const start = Date.UTC(2030, 4, 1, 23, 59);
const day = 86_400_000;

afterEach(() => vi.useRealTimers());

it("serializes the last slot across the service binding and Ownkey, including after eviction", async () => {
  const quota = emailQuota(env);
  await runInDurableObject(quota, (counter) => {
    for (let i = 0; i < 1899; i++) expect(counter.reserve("critical")).toBe(true);
  });
  await evictDurableObject(quota);
  const attempts = await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      i % 3 === 0
        ? emailQuota(env).reserve("critical")
        : exports.EmailBudget.reserve(i % 2 ? "fantasma" : "oner"),
    ),
  );
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(await env.EMAIL_QUOTA.getByName("operators").reserveAlert()).toBe(true);
  const client = new EmailBudget(createExecutionContext(), env);
  await expect(Reflect.apply(client.reserve, client, ["alert"])).rejects.toThrow(
    "Unknown mail source",
  );
});

it("keeps the client limits across midnight and releases only the slots that aged out", async () => {
  vi.setSystemTime(start);
  const quota = env.EMAIL_QUOTA.getByName("expiry");
  await runInDurableObject(quota, (counter) => {
    for (let i = 0; i < 400; i++) expect(counter.reserve("fantasma")).toBe(true);
  });
  vi.setSystemTime(start + 120_000);
  expect(await quota.reserve("fantasma")).toBe(false);
  expect(await quota.reserve("oner")).toBe(true);
  vi.setSystemTime(start + day - 1);
  expect(await quota.reserve("fantasma")).toBe(false);
  vi.setSystemTime(start + day);
  expect(await quota.reserve("fantasma")).toBe(true);
});

it("protects 1,050 urgent sends with both clients at capacity and 300 reminders", async () => {
  const quota = env.EMAIL_QUOTA.getByName("busy-day");
  vi.setSystemTime(start);
  await runInDurableObject(quota, (counter) => {
    for (let i = 0; i < 400; i++) expect(counter.reserve("fantasma")).toBe(true);
    for (let i = 0; i < 100; i++) expect(counter.reserve("oner")).toBe(true);
    expect(counter.reserve("oner")).toBe(false);
    expect(counter.reserve("notice")).toBe(false);
    for (let batch = 1; batch <= 6; batch++) {
      vi.setSystemTime(start + batch * 600_000);
      for (let i = 0; i < 50; i++) expect(counter.reserve("notice")).toBe(true);
    }
    vi.setSystemTime(start + 7 * 600_000);
    expect(counter.reserve("notice")).toBe(false);
    for (let batch = 7; batch <= 8; batch++) {
      vi.setSystemTime(start + batch * 600_000);
      for (let i = 0; i < 25; i++) expect(counter.reserve("signup")).toBe(true);
    }
    expect(counter.reserve("signup")).toBe(false);
    expect(counter.reserve("notice")).toBe(false);
    for (let i = 0; i < 1050; i++) expect(counter.reserve("critical")).toBe(true);
    expect(counter.reserve("critical")).toBe(false);
  });
  await runInDurableObject(env.EMAIL_QUOTA.getByName("busy-operators"), (counter) => {
    for (let i = 0; i < 50; i++) expect(counter.reserveAlert()).toBe(true);
    expect(counter.reserveAlert()).toBe(false);
    expect(counter.crossings()).toEqual({});
  });
});

it("paces notices through every short sequence of sends, retries and timer advances", async () => {
  const quota = env.EMAIL_QUOTA.getByName("pace");
  const result = await explore(async () => {
    vi.setSystemTime(start);
    await runInDurableObject(quota, (counter, state) => {
      state.storage.kv.delete("slots");
      for (let i = 0; i < 49; i++) counter.reserve("critical");
    });
    let now = start;
    const sent = Array<number>(49).fill(now);
    let allowed = true;
    async function request(source: "notice" | "critical") {
      const due = source === "critical" || sent.filter((time) => now - time < 600_000).length < 50;
      const granted = await quota.reserve(source);
      allowed &&= granted === due;
      if (granted) sent.push(now);
    }
    return {
      steps: {
        reminder: () => request("notice"),
        purchase: () => request("critical"),
        "advance five minutes": () => {
          now += 300_000;
          vi.setSystemTime(now);
        },
      },
      checks: { "only notices wait for capacity, and resume when the surge passes": () => allowed },
      fingerprint: () => JSON.stringify([now, sent]),
    };
  }, 4);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  log("info", "email_budget_model_checked", result);
});
