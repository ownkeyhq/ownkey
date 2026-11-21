import { env, SELF } from "cloudflare:test";
import { addInterval, type MailMessage, verifyDownload } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, clientIp, origin, seedCatalog, seedSeller, upload } from "./helpers";
import {
  consumeEmails,
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  type PolarWorld,
  postPolar,
  seedPolarWorld,
  subscription,
} from "./polar";

const site = "https://ghostkit.example";
const destination = `${site}/purchase/`;
const filename = "ghost-kit-pro.zip";
const zip = Uint8Array.from(
  atob(
    "UEsDBBQAAAAAAAAAIQC/Ko7sEwAAABMAAAAfAAAAZ2hvc3Qta2l0LXByby9naG9zdC1raXQtcHJvLnBocDw/cGhwIC8qIGZpeHR1cmUgKi9QSwECFAMUAAAAAAAAACEAvyqO7BMAAAATAAAAHwAAAAAAAAAAAAAAgAEAAAAAZ2hvc3Qta2l0LXByby9naG9zdC1raXQtcHJvLnBocFBLBQYAAAAAAQABAE0AAABQAAAAAAA=",
  ),
  (byte) => byte.charCodeAt(0),
);
const buyer = "buyer@example.test";
let world: PolarWorld;
let queued: MailMessage[];
let send: ReturnType<typeof captureMail>;
let checkoutCalls: ReturnType<typeof fakeProviders>["calls"];
let seq = 0;

function captureMail() {
  return vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "fixture" });
}

beforeEach(async () => {
  world = await seedPolarWorld();
  checkoutCalls = fakeProviders().calls;
  queued = [];
  seq = 0;
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "sendBatch").mockImplementation(async (batch) => {
    for (const message of batch) queued.push(message.body as MailMessage);
    return undefined as never;
  });
  vi.spyOn(env.EMAIL_QUEUE, "send").mockImplementation(async (mail) => {
    queued.push(mail as MailMessage);
    return undefined as never;
  });
  send = captureMail();
  expect(
    (
      await api(world.seller.admin, "PATCH", `/v1/brands/${world.brand.id}`, {
        name: "Ghost Kit",
        domain: "ghostkit.example",
        account_url: destination,
        embed_origins: [site],
        from_email: "support@ghostkit.example",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api(world.seller.admin, "PATCH", `/v1/products/${world.product.id}`, {
        name: "Ghost Kit Pro",
        key_prefix: "GK",
      })
    ).status,
  ).toBe(200);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function publishZip() {
  const release = await api(world.seller.admin, "POST", "/v1/releases", {
    product: world.product.id,
    version: "1.2.3",
  });
  expect(release.status).toBe(200);
  const asset = await upload(world.seller.admin, release.body.id, filename, zip);
  expect(asset.status).toBe(200);
  return asset.body;
}

async function buy(email = buyer) {
  seq += 1;
  const result = await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`);
  expect(result.status).toBe(200);
  const product = checkoutCalls.findLast((call) => call.path.endsWith("/v1/checkouts/"))?.body
    .products[0];
  if (typeof product !== "string") throw new Error("No product was offered by checkout");
  const at = new Date().toISOString();
  const orderId = `ord_purchase_${seq}`;
  const paid = event(
    "order.paid",
    order(orderId, {
      email,
      customerId: `pcus_${email}`,
      createdAt: at,
      product,
      subscription: subscription(`sub_purchase_${seq}`, {
        modifiedAt: at,
        periodEnd: addInterval(at, "year", 1),
      }),
      metadata: { ownkey_checkout_id: result.body.id },
    }),
  );
  const before = queued.length;
  await deliverPolar(world.connection, paid);
  const license = await licenseOfOrder(world.seller.sellerId, orderId);
  expect(license).toMatchObject({ plan_id: world.plan.id, key: expect.stringMatching(/^GK-/) });
  expect(queued).toHaveLength(before + 1);
  return { license, mail: queued[before]!, paid };
}

function mailLink(index = send.mock.calls.length - 1) {
  const message = send.mock.calls[index]?.[0];
  if (!message || !("text" in message)) throw new Error("No email was delivered");
  const link = new URL(message.text?.match(/^https:\/\/\S+$/m)?.[0] ?? "");
  const params = new URLSearchParams(link.hash.slice(1));
  return { message, link, params, scope: params.get("ownkey_purchase") ?? "" };
}

const inspect = (scope: string, brand = world.brand.id) =>
  api(null, "POST", `/app/account/${brand}/purchase/link`, { scope });
const recover = (token: string | null, scope: string, brand = world.brand.id) =>
  api(token, "POST", `/app/account/${brand}/purchase/license`, { scope });

async function signInRequest(email: string, returnUrl?: string) {
  const before = queued.length;
  expect(
    await api(null, "POST", "/v1/account/sign-in-links", {
      brand: world.brand.id,
      email,
      return_url: returnUrl,
    }),
  ).toMatchObject({ status: 200, body: { sent: true } });
  await vi.waitFor(() => expect(queued).toHaveLength(before + 1));
  await consumeEmails([queued[before]!]);
  return mailLink();
}

const exchange = (code: string | null) => api(null, "POST", "/v1/account/sessions", { code });

it("delivers the scoped email once from a signed Polar purchase and serves the exact ZIP on demand", async () => {
  const asset = await publishZip();
  const { license, mail, paid } = await buy();
  const sessions = () => env.DB.prepare("SELECT count(*) AS total FROM sessions").first("total");
  const before = await sessions();
  const brandSender = "downloads@ghostkit.example";
  const senders = JSON.stringify({ [`${world.seller.sellerId}/${world.brand.id}`]: brandSender });
  await consumeEmails([mail, mail], "", senders);
  expect(await postPolar(world.connection, paid)).toMatchObject({
    status: 200,
    body: { received: true, duplicate: true },
  });
  expect(queued).toEqual([mail]);
  expect(send).toHaveBeenCalledTimes(1);

  const { message, link, params, scope } = mailLink();
  expect(message).toMatchObject({
    from: { email: brandSender, name: "Ghost Kit" },
    replyTo: "support@ghostkit.example",
    to: buyer,
    subject: "Ghost Kit Pro is ready",
    text: [
      "Ghost Kit",
      "",
      "Ghost Kit Pro is ready",
      "",
      "Download Ghost Kit Pro",
      link.href,
      "",
      "License key",
      license.key,
      "",
      "Questions? Reply to this email.",
    ].join("\n"),
  });
  expect(message.html?.match(/href="([^"]+)"/g)).toEqual([`href="${link.href}"`]);
  expect(message.html?.replaceAll("<wbr>", "")).toContain(license.key);
  expect(message.html).toContain(">Download Ghost Kit Pro</a>");
  expect(message.html).not.toContain("Upload Plugin");
  expect(link.origin + link.pathname + link.search).toBe(destination);
  expect([...params.keys()]).toEqual(["ownkey_purchase"]);
  expect(link.href).not.toContain(license.key);

  const frame = await SELF.fetch(`${origin}/account/${world.brand.id}`);
  expect(frame.headers.get("content-security-policy")).toContain(`frame-ancestors ${site}`);
  expect(await frame.text()).toContain(`"purchase_account_url":"${destination}"`);
  const lookup = await inspect(scope);
  const [reference, token] = scope.split("~");
  const downloadUrl = `${origin}/download/${token}`;
  expect(lookup).toMatchObject({
    status: 200,
    body: {
      purchase: {
        product: { name: "Ghost Kit Pro", kind: "plugin" },
        reference,
        state: "ready",
        download_url: downloadUrl,
      },
    },
  });
  expect(lookup.headers.get("cache-control")).toBe("no-store");
  expect(lookup.text).not.toContain(license.key);
  expect(await sessions()).toBe(before);
  expect((await recover(null, scope)).status).toBe(401);
  expect((await api(scope, "GET", `/v1/account?brand=${world.brand.id}`)).status).toBe(401);
  const now = Math.floor(Date.now() / 1000);
  const claim = await verifyDownload(env.DOWNLOAD_HMAC_KEY, token!, now);
  expect(claim).toMatchObject({ ok: true, claim: { assetId: asset.id, licenseId: license.id } });
  if (claim.ok) expect(claim.claim.expiresAt - now).toBeGreaterThan(3590);

  const head = await SELF.fetch(downloadUrl, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(zip.length));
  expect(head.headers.get("content-disposition")).toContain(filename);
  expect(head.headers.get("content-type")).toBe("application/zip");
  expect(await head.text()).toBe("");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await SELF.fetch(downloadUrl);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(zip);
  }
  expect(await sessions()).toBe(before);
});

it("recovers the exact expired purchase through normal sign-in and excludes other customers, brands and licenses", async () => {
  await publishZip();
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const purchase = await buy();
  const otherLicense = await buy();
  await buy("other@example.test");
  await consumeEmails(queued);
  const { link, scope } = mailLink(0);
  const otherScope = mailLink(1).scope;
  const reference = scope.split("~")[0]!;
  const mixed = `${reference}~${otherScope.split("~")[1]}`;
  const download = (await inspect(scope)).body.purchase.download_url;
  vi.setSystemTime(start + 3600_000);

  expect(await inspect(scope)).toMatchObject({
    status: 200,
    body: { purchase: { reference, state: "expired", download_url: null } },
  });
  expect((await SELF.fetch(download, { method: "HEAD" })).status).toBe(403);
  expect((await inspect(mixed)).body).toEqual({ purchase: null });
  expect((await inspect("")).body).toEqual({ purchase: null });
  expect((await inspect("a".repeat(601))).status).toBe(400);

  const otherBrand = (
    await api(world.seller.admin, "POST", "/v1/brands", {
      slug: "other-purchase-brand",
      name: "Other Brand",
      domain: "ghostkit.example",
      account_url: destination,
      embed_origins: [site],
    })
  ).body.id;
  expect((await inspect(scope, otherBrand)).body).toEqual({ purchase: null });
  expect(
    (await inspect(scope, (await seedCatalog(await seedSeller(), "-purchase")).brand.id)).body,
  ).toEqual({ purchase: null });

  const { params, link: recoveryLink } = await signInRequest(
    buyer,
    `${destination}#ownkey_purchase=${reference}`,
  );
  expect(recoveryLink.origin + recoveryLink.pathname).toBe(link.origin + link.pathname);
  expect(params.get("ownkey_purchase")).toBe(reference);
  expect([...params.keys()]).toEqual(["ownkey_code", "ownkey_purchase"]);
  const code = params.get("ownkey_code");
  const signedIn = await exchange(code);
  expect(signedIn.status).toBe(200);
  expect((await exchange(code)).status).toBe(401);
  const token = signedIn.body.token;
  const ordinary = await api(token, "GET", `/v1/account?brand=${world.brand.id}`);
  expect(ordinary.body.licenses.map((row: { id: string }) => row.id)).toEqual(
    expect.arrayContaining([purchase.license.id, otherLicense.license.id]),
  );
  for (const proof of [scope, reference]) {
    const recovered = await recover(token, proof);
    expect(recovered).toMatchObject({
      status: 200,
      body: {
        purchase: { id: purchase.license.id, key: purchase.license.key, downloadable: true },
      },
    });
    expect(recovered.text).not.toContain(otherLicense.license.key);
  }
  expect((await recover(token, mixed)).body).toEqual({ purchase: null });
  expect((await recover(token, scope, otherBrand)).body).toEqual({ purchase: null });
  const issued = await api(
    token,
    "POST",
    `/v1/account/licenses/${purchase.license.id}/download-link`,
    {},
  );
  expect(issued.status).toBe(200);
  expect(new Uint8Array(await (await SELF.fetch(issued.body.url)).arrayBuffer())).toEqual(zip);
  const wrong = await signInRequest(
    "other@example.test",
    `${destination}#ownkey_purchase=${reference}`,
  );
  expect(
    (await recover((await exchange(wrong.params.get("ownkey_code"))).body.token, scope)).body,
  ).toEqual({ purchase: null });

  const plain = await signInRequest(buyer, `${site}/account/#ownkey_purchase=${reference}`);
  expect(plain.link.pathname).toBe("/account/");
  expect([...plain.params.keys()]).toEqual(["ownkey_code"]);
  expect((await exchange(plain.params.get("ownkey_code"))).status).toBe(200);
});

it("retries delivery with a fresh hour, reports missing ZIPs, and honors revocation and resend", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const { license, mail } = await buy();
  send.mockRejectedValueOnce(new Error("synthetic send failure"));
  expect((await consumeEmails([mail])).retryMessages).toHaveLength(1);
  const unavailable = mailLink(0);
  expect(unavailable.scope).not.toContain("~");
  expect((await inspect(unavailable.scope)).body.purchase).toMatchObject({
    state: "unavailable",
    download_url: null,
  });

  vi.setSystemTime(start + 3601_000);
  const asset = await publishZip();
  await consumeEmails([mail, mail]);
  expect(send).toHaveBeenCalledTimes(2);
  const ready = mailLink();
  const { download_url: downloadUrl } = (await inspect(ready.scope)).body.purchase;
  expect((await SELF.fetch(downloadUrl, { method: "HEAD" })).status).toBe(200);

  expect((await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/disable`)).status).toBe(
    200,
  );
  expect((await inspect(ready.scope)).body.purchase).toMatchObject({
    state: "unavailable",
    download_url: null,
  });
  expect((await SELF.fetch(downloadUrl)).status).toBe(403);
  expect((await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/enable`)).status).toBe(
    200,
  );
  const object = await env.DB.prepare("SELECT r2_key FROM release_assets WHERE id = ?")
    .bind(asset.id)
    .first<string>("r2_key");
  if (!object) throw new Error("ZIP was not stored");
  await env.FILES.delete(object);
  expect((await inspect(ready.scope)).body.purchase).toMatchObject({ state: "unavailable" });
  expect((await SELF.fetch(downloadUrl, { method: "HEAD" })).status).toBe(404);

  await env.FILES.put(object, zip);
  const resend = await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/resend-email`);
  expect(resend.status).toBe(200);
  vi.setSystemTime(start + 7202_000);
  await consumeEmails([resend.body.id, resend.body.id]);
  expect(send).toHaveBeenCalledTimes(3);
  expect((await inspect(ready.scope)).body.purchase.state).toBe("expired");
  expect((await inspect(mailLink().scope)).body.purchase.state).toBe("ready");
});

it.each([
  { account_url: destination, embed_origins: [`${site}:444`] },
  { account_url: "https://other.example/purchase/", embed_origins: ["https://other.example"] },
  { account_url: `${destination}#`, embed_origins: [site] },
])("keeps the account email unless both brand and exact origin opt in", async (patch) => {
  expect(
    (await api(world.seller.admin, "PATCH", `/v1/brands/${world.brand.id}`, patch)).status,
  ).toBe(200);
  const { mail } = await buy();
  await consumeEmails([mail]);
  const { message, link, scope } = mailLink();
  expect(message.subject).toBe("Your Ghost Kit Pro license key");
  expect(link.href).toBe(patch.account_url);
  expect(scope).toBe("");
  const hosted = await SELF.fetch(`${origin}/account/${world.brand.id}`, {
    headers: { "CF-Connecting-IP": clientIp() },
  });
  expect(await hosted.text()).not.toContain('"purchase_account_url"');
});

it("delivers a purchase email to the explicitly configured www domain", async () => {
  const www = "https://www.ghostkit.example";
  expect(
    (
      await api(world.seller.admin, "PATCH", `/v1/brands/${world.brand.id}`, {
        account_url: `${www}/purchase/`,
        embed_origins: [www],
      })
    ).status,
  ).toBe(200);
  const { mail } = await buy();
  await consumeEmails([mail]);
  const { link, scope } = mailLink();
  expect(link.origin + link.pathname).toBe(`${www}/purchase/`);
  expect(scope).not.toBe("");
});
