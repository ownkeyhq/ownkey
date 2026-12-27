import { env } from "cloudflare:test";
import { deliverAutomation, log, newId } from "@ownkey/core";
import { expect, it } from "vitest";
import { backgroundContext } from "../src/background";
import { explore, type World } from "./explore";
import { api, seedSeller } from "./helpers";

it("rule-18 model: a queue message sends only when due and never after acceptance, removal or revocation", async () => {
  const start = Date.now();
  const depth = 4;
  const verdict = await explore(async (): Promise<World> => {
    const { sellerId, admin } = await seedSeller();
    const { body: connection } = await api(admin, "POST", "/v1/api-keys", {
      name: "Synthetic connection",
      scope: "automation_read",
    });
    const path = "/v1/automation/hooks/";
    const { body: endpoint } = await api(connection.key, "POST", `${path}subscribe`, {
      event: "customer.created",
      target_url: "https://hooks.zapier.com/model/fake",
    });
    await env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES (?, ?, 'buyer@example.test')",
    )
      .bind(newId("cus"), sellerId)
      .run();
    const delivery = await env.DB.prepare("SELECT id FROM webhook_deliveries WHERE endpoint_id = ?")
      .bind(endpoint.id)
      .first<string>("id");
    if (!delivery) throw new Error("Missing notification");

    let state = {
      now: start,
      due: start,
      revoked: false,
      stopped: false,
      accepted: false,
      attempts: 0,
      wrongSend: false,
      delivery: "pending",
    };
    const ctx = backgroundContext(env, "", () => {});
    ctx.now = () => new Date(state.now);
    const respond = (status: number) => async () => {
      let sent = 0;
      ctx.fetch = async () => {
        sent++;
        return new Response(null, { status });
      };
      await deliverAutomation(ctx, delivery);
      const expected =
        !state.revoked && !state.stopped && !state.accepted && state.now >= state.due;
      state.wrongSend ||= sent !== Number(expected);
      if (expected) {
        state.attempts++;
        state.accepted = status === 200;
        state.stopped = status === 410;
        if (status === 503) state.due = state.now + (state.attempts === 1 ? 60_000 : 300_000);
      }
      state.delivery = JSON.stringify(
        await env.DB.prepare(
          "SELECT attempts, status, next_attempt_at FROM webhook_deliveries WHERE id = ?",
        )
          .bind(delivery)
          .first(),
      );
    };

    return {
      steps: {
        "Zapier accepts": respond(200),
        "Zapier is unavailable": respond(503),
        "Zapier returns 410": respond(410),
        "one minute passes": () => {
          state.now += 60_000;
        },
        "turn the Zap off": async () => {
          if (state.revoked) return;
          await api(connection.key, "POST", `${path}unsubscribe`, { id: endpoint.id });
          state.stopped = true;
        },
        "revoke the connection": async () => {
          await api(admin, "POST", `/v1/api-keys/${connection.id}/revoke`);
          state.revoked = true;
        },
      },
      checks: {
        "exactly one request for a due, active and unacknowledged delivery; otherwise none": () =>
          !state.wrongSend,
      },
      fingerprint: () => JSON.stringify(state),
      // Restore only the mutable rows: reinserting the customer would fire the outbox again.
      save: async () => {
        const saved = { ...state };
        const row =
          await env.DB.prepare(`SELECT d.attempts,d.status,d.next_attempt_at,h.disabled_at,h.url,h.secret,k.revoked_at
          FROM webhook_deliveries d JOIN webhook_endpoints h ON h.id=d.endpoint_id
          JOIN api_keys k ON k.id=h.api_key_id WHERE d.id=?`)
            .bind(delivery)
            .first();
        if (!row) throw new Error("Missing delivery snapshot");
        const restore = [
          env.DB.prepare("UPDATE api_keys SET revoked_at=? WHERE id=?").bind(
            row.revoked_at,
            connection.id,
          ),
          env.DB.prepare(
            "UPDATE webhook_endpoints SET disabled_at=?, url=?, secret=? WHERE id=?",
          ).bind(row.disabled_at, row.url, row.secret, endpoint.id),
          env.DB.prepare(
            "UPDATE webhook_deliveries SET attempts=?, status=?, next_attempt_at=? WHERE id=?",
          ).bind(row.attempts, row.status, row.next_attempt_at, delivery),
        ];
        return async () => {
          state = { ...saved };
          await env.DB.batch(restore);
        };
      },
    };
  }, depth);
  expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
  if (verdict.ok) log("info", "Automation delivery model completed", { depth, ...verdict });
});
