import { env, runInDurableObject } from "cloudflare:test";
import { log } from "@ownkey/core";
import { expect, it, vi } from "vitest";
import { checkOperationalAlerts } from "../src/alerts";
import { explore } from "./explore";

const tenMinutes = 600_000;
const hour = 6 * tenMinutes;
const start = Date.UTC(2026, 0, 1);
const key = "ops/alerts/checkpoint/email_dlq";

it("groups concurrent and repeated alert jobs and permits retries after a failed send", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        Response.json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [] }] } } }),
      ),
  );
  try {
    const verdict = await explore(async () => {
      await env.FILES.delete(key);
      await runInDurableObject(env.EMAIL_QUOTA.getByName("operators"), (_, state) =>
        state.storage.deleteAll(),
      );
      let tick = start;
      let fail = false;
      let failures = 0;
      let retryAfter = 0;
      let deliveredWhenDue = true;
      let snapshot: unknown = null;
      const sent: number[] = [];
      const testEnv = {
        ...env,
        ALERTS_EMAIL_TO: "operations@example.test",
        ALERTS_CF_ACCOUNT_ID: "a".repeat(32),
        ALERTS_CF_ANALYTICS_TOKEN: "synthetic-test-token",
        ALERTS_EMAIL_DLQ: { metrics: async () => ({ backlogCount: 1, backlogBytes: 1 }) },
        EMAIL: {
          async send() {
            if (fail) throw new Error("Synthetic mail refusal");
            sent.push(tick);
            return { messageId: "synthetic-message" };
          },
        },
      };
      async function check(concurrency: number, reject: boolean) {
        const due = tick >= retryAfter && tick - (sent.at(-1) ?? 0) >= hour;
        const before = sent.length;
        fail = reject;
        await Promise.all(
          Array.from({ length: concurrency }, () => checkOperationalAlerts(testEnv, tick, tick)),
        );
        deliveredWhenDue &&= sent.length - before === (due && !reject ? 1 : 0);
        if (due) {
          failures = reject ? failures + 1 : 0;
          if (failures >= 3)
            retryAfter = tick + (failures === 3 ? 1 : failures === 4 ? 2 : 4) * hour;
        }
        const stored = await env.FILES.get(key);
        const state = await stored?.json<{ sentThrough: number; leaseUntil: number }>();
        snapshot = state ? [state.sentThrough, state.leaseUntil] : null;
      }

      return {
        steps: {
          "check alerts": () => check(1, false),
          "run two overlapping checks": () => check(2, false),
          "email service rejects the send": () => check(1, true),
          "advance ten minutes": () => {
            tick += tenMinutes;
          },
          "advance one hour": () => {
            tick += hour;
          },
        },
        checks: {
          "one delivered email per incident per hour": () =>
            sent.every((at, i) => i === 0 || at - sent[i - 1]! >= hour),
          "the first eligible check delivers once when mail is available": () => deliveredWhenDue,
        },
        fingerprint: () => JSON.stringify([tick, sent, snapshot, failures, retryAfter]),
      };
    }, 4);
    expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
    log("info", "operational_alert_model_checked", verdict);
  } finally {
    vi.unstubAllGlobals();
    warn.mockRestore();
    error.mockRestore();
  }
});
