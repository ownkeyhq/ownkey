import { env } from "cloudflare:test";
import { log } from "@ownkey/core";
import { expect, it, vi } from "vitest";
import { issueSession, userSessionMs } from "../../../packages/core/src/auth/sessions";
import { dashboard, keyInput, keyPath, keyRows, seedDashboardUser, signIn } from "./dashboard-keys";
import { explore, type World } from "./explore";
import type { Json } from "./helpers";

const start = Date.parse("2026-11-19T12:00:00.000Z");
const windowMs = 15 * 60 * 1000;
const depth = 4;

it("model: issuing and revoking keys uses only the current seller session and role", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const verdict = await explore(async (): Promise<World> => {
      vi.setSystemTime(start);
      const user = await seedDashboardUser();
      const { token } = await issueSession(
        env.DB,
        "user",
        user.sellerId,
        user.userId,
        userSessionMs,
        new Date(),
      );
      let cookie = `ownkey_session=${token}`;
      let signedIn = true;
      let fresh = true;
      let admin = true;
      let count = 0;
      let latestId = "";
      let revokedAt: number | null = null;
      let issuedOutsideWindow = false;
      let unexpectedWrite = false;
      let exposedOutsideCreation = false;

      return {
        steps: {
          "create a key": async () => {
            const expected = !signedIn ? 401 : !admin || !fresh ? 403 : 200;
            const before = await keyRows(user.sellerId);
            const response = await dashboard(`${keyPath}create`, { cookie, body: keyInput });
            const payload = (await response.json()) as Json;
            const after = await keyRows(user.sellerId);
            issuedOutsideWindow ||= response.status !== expected;
            if (expected === 200) {
              count++;
              latestId = payload.id;
              revokedAt = null;
              unexpectedWrite ||=
                after.length !== count || !after.some((row) => row.id === latestId);
              exposedOutsideCreation ||= !/^ok_test_[0-9a-z]{32}$/.test(payload.key);
            } else {
              unexpectedWrite ||= JSON.stringify(after) !== JSON.stringify(before);
              exposedOutsideCreation ||= Object.hasOwn(payload, "key");
            }
          },
          "reach the 15-minute cutoff": () => {
            vi.setSystemTime(Date.now() + windowMs);
            fresh = false;
          },
          "sign out": async () => {
            const response = await dashboard("/app/session", { method: "DELETE", cookie });
            if (response.status !== 200) throw new Error("Synthetic sign-out failed");
            signedIn = false;
          },
          "sign in again": async () => {
            cookie = await signIn(user);
            signedIn = true;
            fresh = true;
          },
          "change to support role": async () => {
            await env.DB.prepare("UPDATE seller_users SET role = 'support' WHERE id = ?")
              .bind(user.membershipId)
              .run();
            admin = false;
          },
          "revoke the latest key": async () => {
            if (latestId === "") return;
            const before = await keyRows(user.sellerId);
            const response = await dashboard(`${keyPath}revoke`, {
              cookie,
              body: { api_key: latestId },
            });
            const payload = (await response.json()) as Json;
            const after = await keyRows(user.sellerId);
            const expected = !signedIn ? 401 : !admin ? 403 : 200;
            unexpectedWrite ||= response.status !== expected || after.length !== count;
            if (expected !== 200 || revokedAt !== null) {
              unexpectedWrite ||= JSON.stringify(after) !== JSON.stringify(before);
            } else {
              revokedAt = Date.now();
              unexpectedWrite ||= !after.find((row) => row.id === latestId)?.revoked_at;
            }
            exposedOutsideCreation ||= Object.hasOwn(payload, "key");
          },
        },
        checks: {
          "only a signed-in owner or admin can issue within the exact window": () =>
            !issuedOutsideWindow,
          "refused operations and repeated revocation leave key rows unchanged": () =>
            !unexpectedWrite,
          "only a successful creation response contains a key": () => !exposedOutsideCreation,
        },
        fingerprint: () => JSON.stringify([Date.now(), signedIn, fresh, admin, count, revokedAt]),
      };
    }, depth);
    expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
    if (verdict.ok) log("info", "dashboard API key model completed", { depth, ...verdict });
  } finally {
    vi.useRealTimers();
  }
});
