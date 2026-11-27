import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url } from "../src/encoding";
import {
  encryptPush,
  pushResultOf,
  vapidAuthorization,
  vapidKeys,
} from "../src/notifications/web-push";

const joined = (value: string) => value.replace(/\s+/g, "");

describe("web push", () => {
  it("encrypts the RFC 8291 section 5 example byte for byte", async () => {
    const asPublic = fromBase64Url(
      joined(`BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg
        Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8`),
    );
    if (!asPublic) throw new Error("bad fixture");
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: toBase64Url(asPublic.slice(1, 33)),
      y: toBase64Url(asPublic.slice(33)),
      d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
    };
    const algorithm = { name: "ECDH", namedCurve: "P-256" };
    const serverKeys = {
      privateKey: await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["deriveBits"]),
      publicKey: await crypto.subtle.importKey("raw", asPublic, algorithm, true, []),
    };
    const body = await encryptPush(
      {
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      new TextEncoder().encode("When I grow up, I want to be a watermelon"),
      { serverKeys, salt: fromBase64Url("DGv6ra1nlYgDCS1FRnbzlw") ?? new Uint8Array() },
    );
    expect(toBase64Url(body)).toBe(
      joined(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
        mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`),
    );
  });

  it("signs a VAPID JWT for the endpoint's origin that the public key verifies", async () => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    );
    const keys = await vapidKeys(btoa(String.fromCharCode(...pkcs8)));
    if (!keys) throw new Error("the key did not load");
    const raw = new Uint8Array(
      (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
    );
    expect(keys.publicKey).toBe(toBase64Url(raw));

    const header = await vapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/abc",
      keys,
      "https://app.ownkey.dev",
      new Date("2026-11-27T10:00:00Z"),
    );
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    if (!match) throw new Error(header);
    const [, head = "", claims = "", signature = "", k] = match;
    expect(k).toBe(keys.publicKey);
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(claims) ?? undefined))).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: Date.parse("2026-11-27T22:00:00Z") / 1000,
      sub: "https://app.ownkey.dev",
    });
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pair.publicKey,
      fromBase64Url(signature) ?? new Uint8Array(),
      new TextEncoder().encode(`${head}.${claims}`),
    );
    expect(valid).toBe(true);
  });

  it("refuses a secret that is not a P-256 PKCS#8 key", async () => {
    expect(await vapidKeys("not a key")).toBeNull();
    expect(await vapidKeys("")).toBeNull();
  });

  it("treats 404 and 410 as a gone device and 429 or 5xx as worth a retry", () => {
    expect([201, 404, 410, 429, 503, 400, 413].map(pushResultOf)).toEqual([
      "delivered",
      "gone",
      "gone",
      "retry",
      "retry",
      "rejected",
      "rejected",
    ]);
  });
});
