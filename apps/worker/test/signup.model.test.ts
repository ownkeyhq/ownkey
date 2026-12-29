import { env } from "cloudflare:test";
import { log, newId, runOp, type SignupContext, signupRegistry } from "@ownkey/core";
import { expect, it } from "vitest";
import { explore, type World } from "./explore";

const start = Date.parse("2026-11-19T12:00:00.000Z");
const expiry = start + 15 * 60 * 1000;
const depth = 4;

async function hash(code: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

it("model: signup creates exactly one usable owner session by a valid link before expiry", async () => {
  let worlds = 0;
  const verdict = await explore(async (): Promise<World> => {
    const world = ++worlds;
    const name = `Trial model ${world}`;
    const email = `trial-model-${world}@example.test`;
    const first = `okr_${(world * 2).toString(16).padStart(32, "0")}`;
    const second = `okr_${(world * 2 + 1).toString(16).padStart(32, "0")}`;
    const d1 = env.DB;
    await d1.batch(
      await Promise.all(
        (
          [
            [first, email],
            [second, `  ${email.toUpperCase()}  `],
          ] as const
        ).map(async ([code, storedEmail]) =>
          d1
            .prepare(
              "INSERT INTO seller_signup_links (id, email, seller_name, hash, expires_at) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(
              newId("sgn"),
              storedEmail,
              name,
              await hash(code),
              new Date(expiry).toISOString(),
            ),
        ),
      ),
    );

    let now = start;
    let existing = false;
    let accepted = 0;
    let wrongOutcome = false;
    let claims = 0;
    let users = 0;
    let sellers = 0;
    let owners = 0;
    let sessions = 0;
    const ctx: SignupContext = {
      auth: { sellerId: "", scope: "public", apiKeyId: "" },
      d1,
      now: () => new Date(now),
      waitUntil: () => undefined,
      clientIp: null,
      rateLimit: async () => true,
      verifySignup: async () => {
        throw new Error("Confirmation must not challenge");
      },
      appOrigin: "https://app.example.test",
      mailQueue: null,
      linkKey: "",
    };

    async function read() {
      const counts = await d1
        .prepare(
          `SELECT
          (SELECT count(*) FROM seller_signup_links WHERE lower(trim(email)) = ?1 AND used_at IS NOT NULL) AS claims,
          (SELECT count(*) FROM users WHERE lower(trim(email)) = ?1) AS users,
          (SELECT count(*) FROM sellers WHERE name = ?2) AS sellers,
          (SELECT count(*) FROM seller_users su JOIN users u ON u.id = su.user_id JOIN sellers s ON s.id = su.seller_id
            WHERE u.email = ?1 AND s.name = ?2 AND su.role = 'owner') AS owners,
          (SELECT count(*) FROM sessions x JOIN users u ON u.id = x.subject_id JOIN sellers s ON s.id = x.seller_id
            WHERE u.email = ?1 AND s.name = ?2 AND x.kind = 'user' AND x.used_at IS NULL) AS sessions`,
        )
        .bind(email, name)
        .first<{
          claims: number;
          users: number;
          sellers: number;
          owners: number;
          sessions: number;
        }>();
      if (counts === null) throw new Error("Expected model counts");
      ({ claims, users, sellers, owners, sessions } = counts);
    }

    async function exchange(...codes: string[]) {
      const before = accepted;
      const results = await Promise.all(
        codes.map((code) => runOp(signupRegistry, ctx, "signup.createSession", { code })),
      );
      const actual = results.filter((result) => result.ok).length;
      const expected = before === 0 && !existing && now < expiry ? 1 : 0;
      accepted += actual;
      wrongOutcome ||= actual !== expected;
      await read();
    }

    return {
      steps: {
        "exchange first link": () => exchange(first),
        "exchange second link": () => exchange(second),
        "exchange same link concurrently": () => exchange(first, first),
        "exchange both links concurrently": () => exchange(first, second),
        "trial link expires": () => {
          now = expiry;
        },
        "email becomes an existing user": async () => {
          const result = await d1
            .prepare("INSERT INTO users (id, email) VALUES (?, ?) ON CONFLICT (email) DO NOTHING")
            .bind(newId("usr"), email)
            .run();
          existing ||= result.meta.changes === 1;
          await read();
        },
      },
      checks: {
        "a usable link works once and only before expiry for a new email": () =>
          !wrongOutcome && accepted <= 1,
        "the claim, seller, owner and session commit together": () =>
          claims === accepted &&
          sellers === accepted &&
          owners === accepted &&
          sessions === accepted &&
          users === accepted + Number(existing),
      },
      fingerprint: () => JSON.stringify([now, existing, accepted]),
    };
  }, depth);
  expect(verdict.ok, JSON.stringify(verdict)).toBe(true);
  if (verdict.ok) log("info", "signup model completed", { depth, ...verdict });
});
