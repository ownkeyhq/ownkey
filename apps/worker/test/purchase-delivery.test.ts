import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { addInterval, type MailMessage, signDownload, verifyDownload } from "@ownkey/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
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
const instructions = "- Unpack the **ZIP**.\n- Restart the plugin.";
const activation = "Paste the *key*.";
const instructionOutput = {
  install_instructions: instructions,
  activate_instructions: activation,
  install_html: "<ul><li>Unpack the <strong>ZIP</strong>.</li><li>Restart the plugin.</li></ul>",
  activate_html: "<p>Paste the <em>key</em>.</p>",
};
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
        from_name: null,
        colors: { primary: "#2e1645" },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api(world.seller.admin, "PATCH", `/v1/products/${world.product.id}`, {
        name: "Ghost Kit Pro",
        key_prefix: "GK",
        install_instructions: instructions,
        activate_instructions: activation,
      })
    ).status,
  ).toBe(200);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function publishZip(
  product = world.product.id,
  name = filename,
  version = "1.2.3",
  body = zip,
) {
  const release = await api(world.seller.admin, "POST", "/v1/releases", {
    product,
    version,
  });
  expect(release.status).toBe(200);
  const asset = await upload(world.seller.admin, release.body.id, name, body);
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
  const before = send.mock.calls.length;
  expect(
    await api(null, "POST", "/v1/account/sign-in-links", {
      brand: world.brand.id,
      email,
      return_url: returnUrl,
    }),
  ).toMatchObject({ status: 200, body: { sent: true } });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(before + 1));
  return mailLink();
}

const exchange = (code: string | null) => api(null, "POST", "/v1/account/sessions", { code });

async function theme(slug: string, name: string) {
  const created = await api(world.seller.admin, "POST", "/v1/products", {
    brand: world.brand.id,
    slug,
    name,
  });
  expect(created.status).toBe(200);
  return created.body.id as string;
}

function setGrants(products: string[]) {
  return api(world.seller.admin, "PUT", `/v1/plans/${world.plan.id}/grants`, { products });
}

function accountDownload(token: string, license: string, product: string) {
  return api(token, "POST", `/v1/account/licenses/${license}/download-link`, { product });
}

async function storedFile(assetId: string) {
  const key = await env.DB.prepare("SELECT r2_key FROM release_assets WHERE id = ?")
    .bind(assetId)
    .first<string>("r2_key");
  if (key === null) throw new Error("ZIP was not stored");
  return key;
}

it("returns from Polar to the registered purchase page and reports only applied payment state", async () => {
  const storefront = "https://www.ghostkit.io";
  const purchase = `${storefront}/purchase/`;
  expect(
    (
      await api(world.seller.admin, "PATCH", `/v1/brands/${world.brand.id}`, {
        domain: "ghostkit.io",
        account_url: purchase,
        embed_origins: [storefront],
      })
    ).status,
  ).toBe(200);
  await publishZip();
  const back = `${storefront}/pricing/?plan=personal`;
  const result = await api(world.seller.admin, "POST", `/v1/plans/${world.plan.id}/checkouts`, {
    return_url: back,
  });
  expect(result.status).toBe(200);
  const checkout = result.body.id as string;
  const request = checkoutCalls.findLast((call) => call.path.endsWith("/v1/checkouts/"))?.body;
  expect(request).toMatchObject({
    success_url: `${purchase}?checkout=${checkout}`,
    return_url: back,
    metadata: { ownkey_checkout_id: checkout },
  });
  const status = (ref?: string, brand = world.brand.id, signal = false) =>
    api(
      null,
      "GET",
      `/app/account/${brand}/checkout/status${ref === undefined ? "" : `?checkout=${encodeURIComponent(ref)}${signal ? "&signal=purchase-completed" : ""}`}`,
    );
  const pending = await status(checkout);
  expect(pending.status).toBe(200);
  expect(pending.body).toEqual({ state: "processing" });
  expect((await status(checkout, world.brand.id, true)).body).toEqual({ state: "processing" });
  expect(pending.headers.get("Cache-Control")).toBe("no-store");
  expect(pending.headers.get("Referrer-Policy")).toBe("no-referrer");

  const other = await seedPolarWorld();
  expect(
    (
      await api(other.seller.admin, "PATCH", `/v1/brands/${other.brand.id}`, {
        domain: "lazyblocks.com",
        account_url: "https://www.lazyblocks.com/purchase/",
        embed_origins: ["https://www.lazyblocks.com"],
      })
    ).status,
  ).toBe(200);
  for (const response of [
    await status(),
    await status("pchk_1"),
    await status("chk_00000000000000000000"),
    await status("x".repeat(1024)),
    await status(checkout, other.brand.id),
    await status(checkout, other.brand.id, true),
  ]) {
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ state: "unavailable" });
  }

  const paid = event(
    "order.paid",
    order("ord_checkout_return", {
      email: buyer,
      product: request.products[0],
      metadata: { ownkey_checkout_id: checkout },
    }),
  );
  const received = await postPolar(world.connection, paid);
  expect(received.status).toBe(200);
  expect((await status(checkout)).body).toEqual({ state: "processing" });
  await env.DB.prepare("UPDATE checkouts SET expires_at = ? WHERE id = ?")
    .bind("2020-01-01T00:00:00.000Z", checkout)
    .run();
  expect((await status(checkout)).body).toEqual({ state: "unavailable" });
  await deliverPolar(world.connection, paid);
  const license = await licenseOfOrder(world.seller.sellerId, "ord_checkout_return");
  const applied = await status(checkout);
  expect(applied.status).toBe(200);
  expect(applied.body).toEqual({ state: "paid", license_id: license.id });
  expect((await status(checkout, world.brand.id, true)).body).toEqual({
    state: "paid",
    purchase_completed: true,
    license_id: license.id,
  });
  expect(queued).toHaveLength(1);
  await consumeEmails(queued);
  const { link, scope } = mailLink();
  expect(link.href).toBe(`${purchase}#${new URLSearchParams({ ownkey_purchase: scope })}`);
  expect((await inspect(scope)).body.purchase).toMatchObject({
    state: "ready",
    download_url: expect.stringContaining(`${origin}/download/`),
  });
  expect((await inspect(checkout)).body).toEqual({ purchase: null });

  const renewal = await api(
    world.seller.admin,
    "POST",
    `/v1/licenses/${license.id}/renewal-checkout`,
  );
  expect(renewal.status).toBe(200);
  expect(
    checkoutCalls.findLast((call) => call.path.endsWith("/v1/checkouts/"))?.body,
  ).toMatchObject({
    success_url: `${storefront}/account/?license=${license.id}&checkout=${renewal.body.id}`,
    metadata: { ownkey_checkout_id: renewal.body.id },
  });
  expect((await status(renewal.body.id)).body).toEqual({ state: "processing" });
  const renewalOrder = event(
    "order.paid",
    order("ord_checkout_return_renewal", {
      email: buyer,
      product: request.products[0],
      metadata: { ownkey_checkout_id: renewal.body.id },
    }),
  );
  await deliverPolar(world.connection, renewalOrder);
  expect((await status(renewal.body.id, world.brand.id, true)).body).toEqual({
    state: "paid",
    license_id: license.id,
  });
});

it("delivers the scoped email once from a signed Polar purchase and serves the exact ZIP on demand", async () => {
  const asset = await publishZip();
  const { license, mail, paid } = await buy();
  expect(
    checkoutCalls.findLast((call) => call.path.endsWith("/v1/checkouts/"))?.body.success_url,
  ).toBe(destination);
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
  const account = `${origin}/account/${world.brand.slug}`;
  expect(message).toMatchObject({
    from: { email: brandSender, name: "Ghost Kit" },
    replyTo: "support@ghostkit.example",
    to: buyer,
    subject: "Ghost Kit Pro is ready",
    text: [
      "Ghost Kit",
      "",
      "Ghost Kit Pro is ready.",
      "",
      "Download Ghost Kit Pro",
      link.href,
      "",
      "License key",
      license.key,
      "",
      `Install\n${instructions}`,
      "",
      `Activate\n${activation}`,
      "",
      "The download link works for one hour. After that, sign in to your account with this email to download your files.",
      "",
      "Questions? Reply to this email or write to support@ghostkit.example.",
      `Sent by Ghost Kit to ${buyer} because you bought Ghost Kit Pro.`,
      account,
    ].join("\n"),
  });
  expect(message.html?.match(/href="([^"]+)"/g)).toEqual([
    `href="${link.href}"`,
    `href="${account}"`,
    'href="mailto:support@ghostkit.example"',
    `href="${account}"`,
  ]);
  expect(message.html).toContain('bgcolor="#2e1645"');
  expect(message.html?.replaceAll("<wbr>", "")).toContain(license.key);
  expect(message.html).toContain(">Download Ghost Kit Pro</a>");
  expect(message.html).toContain("<li>Unpack the <strong>ZIP</strong>.</li>");
  expect(message.html).toContain("Paste the <em>key</em>.</p>");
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
        product: { name: "Ghost Kit Pro", ...instructionOutput },
        reference,
        state: "ready",
        download_url: downloadUrl,
        version: "1.2.3",
      },
    },
  });
  expect(lookup.body.purchase.product).not.toHaveProperty("kind");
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
  expect(ordinary.body.licenses).toContainEqual(
    expect.objectContaining({
      id: purchase.license.id,
      product: expect.objectContaining(instructionOutput),
    }),
  );
  expect(ordinary.body.licenses.map((row: { id: string }) => row.id)).toEqual(
    expect.arrayContaining([purchase.license.id, otherLicense.license.id]),
  );
  for (const proof of [scope, reference]) {
    const recovered = await recover(token, proof);
    expect(recovered).toMatchObject({
      status: 200,
      body: {
        purchase: {
          id: purchase.license.id,
          key: purchase.license.key,
          downloadable: true,
          product: { name: "Ghost Kit Pro", ...instructionOutput },
        },
      },
    });
    expect(recovered.body.purchase.product).not.toHaveProperty("kind");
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

it.each([
  ["branded download", true],
  ["hosted account", false],
] as const)("uses current key visibility when resending the %s email", async (_kind, branded) => {
  if (branded) {
    await publishZip();
  } else {
    expect(
      (
        await api(world.seller.admin, "PATCH", `/v1/brands/${world.brand.id}`, {
          account_url: null,
        })
      ).status,
    ).toBe(200);
  }
  const { license, mail } = await buy();
  await consumeEmails([mail]);
  expect(mailLink().message.text).toContain(license.key);

  const queueResend = async () => {
    const resend = await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/resend-email`);
    expect(resend.status).toBe(200);
    return resend.body.id;
  };
  const setKeyVisibility = (key_visible: boolean) =>
    api(world.seller.admin, "PATCH", `/v1/products/${world.product.id}`, { key_visible });

  const hidden = await queueResend();
  expect((await setKeyVisibility(false)).status).toBe(200);
  await consumeEmails([hidden]);
  const { message, link, scope } = mailLink();
  const account = `${origin}/account/${world.brand.slug}`;
  const action = branded ? "Download Ghost Kit Pro" : "Open your account";
  expect(message.subject).toBe(branded ? "Ghost Kit Pro is ready" : "Your Ghost Kit Pro purchase");
  expect(message.replyTo).toBe("support@ghostkit.example");
  expect(message.text).toContain(`${action}\n${link.href}`);
  expect(message.text).toContain(`Install\n${instructions}`);
  expect(message.text).toContain(
    "Questions? Reply to this email or write to support@ghostkit.example.",
  );
  expect(message.html).toContain(`href="${link.href}"`);
  expect(message.html).toContain(`>${action}</a>`);
  expect(message.html).toContain("<li>Unpack the <strong>ZIP</strong>.</li>");
  expect(message.html).toContain('href="mailto:support@ghostkit.example"');
  expect(message.html).toContain(`href="${account}"`);
  for (const body of [message.text, message.html?.replaceAll("<wbr>", "")]) {
    expect(body).not.toContain(license.key);
    expect(body).not.toContain("License key");
    expect(body).not.toContain("Activate");
    expect(body).not.toContain("Paste the");
  }
  if (branded) {
    expect(link.origin + link.pathname + link.search).toBe(destination);
    const inspected = (await inspect(scope)).body.purchase;
    expect(inspected).toMatchObject({
      key_visible: false,
      product: { activate_instructions: null, activate_html: null },
    });
    expect((await SELF.fetch(inspected.download_url, { method: "HEAD" })).status).toBe(200);
    const signedIn = await signInRequest(buyer, link.href);
    const { body: session } = await exchange(signedIn.params.get("ownkey_code"));
    expect((await recover(session.token, scope)).body.purchase.key).toBe(license.key);
    const current = await api(
      session.token,
      "POST",
      `/app/account/${world.brand.slug}/purchase/view`,
      { scope },
    );
    expect(current.status).toBe(200);
    expect(current.body.purchase).toMatchObject({
      id: license.id,
      key_visible: false,
      downloadable: true,
    });
    expect(current.body.purchase).not.toHaveProperty("key");
  } else {
    expect(link.href).toBe(account);
  }

  const visible = await queueResend();
  expect((await setKeyVisibility(true)).status).toBe(200);
  await consumeEmails([visible]);
  const restored = mailLink().message;
  expect(restored.subject).toBe(
    branded ? "Ghost Kit Pro is ready" : "Your Ghost Kit Pro license key",
  );
  expect(restored.text).toContain(`License key\n${license.key}`);
  expect(restored.text).toContain(`Activate\n${activation}`);
  expect(restored.html?.replaceAll("<wbr>", "")).toContain(license.key);
  expect(restored.html).toContain("Paste the <em>key</em>.");
});

it("retries a purchase promptly after a brief quota outage without sending twice", async () => {
  const { mail } = await buy();
  vi.spyOn(env.EMAIL_QUOTA, "getByName").mockImplementationOnce(() => {
    throw new Error("synthetic outage");
  });
  expect((await consumeEmails([mail])).explicitAcks).toHaveLength(1);
  expect(send).not.toHaveBeenCalled();
  expect(env.EMAIL_QUEUE.send).toHaveBeenCalledWith(mail, { delaySeconds: 60 });
  await consumeEmails([mail, mail]);
  expect(send).toHaveBeenCalledTimes(1);
});

it("retries delivery with a fresh hour, reports missing ZIPs, and honors revocation and resend", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const { license, mail } = await buy();
  send.mockRejectedValueOnce(new Error("synthetic send failure"));
  expect((await consumeEmails([mail])).retryMessages).toHaveLength(1);
  const unavailable = mailLink(0);
  expect(unavailable.scope).not.toContain("~");
  expect(unavailable.message.text).toContain(
    "Sign in to your account with this email to view your purchase.",
  );
  expect(unavailable.message.text).not.toContain("The download link works for one hour.");
  expect(unavailable.message.html).not.toContain("The download link works for one hour.");
  expect((await inspect(unavailable.scope)).body.purchase).toMatchObject({
    state: "unavailable",
    download_url: null,
  });

  vi.setSystemTime(start + 3601_000);
  const asset = await publishZip();
  await consumeEmails([mail, mail]);
  expect(send).toHaveBeenCalledTimes(2);
  const ready = mailLink();
  expect(ready.message.text).toContain("The download link works for one hour.");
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
  const object = await storedFile(asset.id);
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

it("delivers each granted theme ZIP from one email and enforces the original bundle expiry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  expect(
    (
      await api(world.seller.admin, "PATCH", `/v1/plans/${world.plan.id}`, {
        kind: "bundle",
        downloads: "lifetime",
      })
    ).status,
  ).toBe(200);
  const aggregate = await publishZip();
  const pdf = Uint8Array.from(new TextEncoder().encode("%PDF-1.4 bundle guide"));
  const guide = await publishZip(world.product.id, "bundle-guide.pdf", "1.3.0", pdf);
  const markImported = async (assetId: string) => {
    const connection = await env.DB.prepare("SELECT id FROM connections WHERE seller_id = ?")
      .bind(world.seller.sellerId)
      .first<{ id: string }>();
    await env.DB.prepare(
      "INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id, created_at, updated_at) VALUES (?, ?, ?, 'lemonsqueezy.file', ?, ?, ?, ?)",
    )
      .bind(
        `xrf_${assetId}`,
        world.seller.sellerId,
        connection?.id,
        `file-${assetId}`,
        assetId,
        new Date().toISOString(),
        new Date().toISOString(),
      )
      .run();
  };
  const included = [];
  for (let index = 1; index <= 9; index += 1) {
    const name = `Fixture Theme ${index}`;
    const product_id = await theme(`fixture-theme-${index}`, name);
    const sharedName = `fixture-theme-${index}.zip`;
    const body = new Uint8Array([...zip, index]);
    const shared = await publishZip(product_id, sharedName, "2.0.0", body);
    let asset = shared;
    if (index === 1) {
      expect((await setGrants([product_id])).status).toBe(200);
      const restricted = await upload(
        world.seller.admin,
        shared.release_id,
        "bundle-theme-1.zip",
        body,
        [world.plan.id],
        sharedName,
      );
      expect(restricted.status).toBe(200);
      asset = restricted.body;
    }
    const filename = asset.filename;
    included.push({
      file: { product_id, name, version: "2.0.0", filename, source: "included" },
      asset,
      body,
    });
  }
  const unavailable = await theme("missing-file", "Missing file");
  const missing = await publishZip(unavailable, "missing-file.zip");
  await env.FILES.delete(await storedFile(missing.id));
  const yanked = await theme("yanked-release", "Yanked release");
  const yankedAsset = await publishZip(yanked, "yanked-release.zip");
  expect(
    (await api(world.seller.admin, "POST", `/v1/releases/${yankedAsset.release_id}/yank`)).status,
  ).toBe(200);
  const ungranted = await theme("another-theme", "Another theme");
  await publishZip(ungranted, "another-theme.zip");
  const products = included.map(({ file }) => file.product_id);
  expect((await setGrants([...products, unavailable, yanked])).status).toBe(200);

  const { license } = await buy();
  const otherPurchase = await buy();
  await buy("other@example.test");
  await consumeEmails(queued);
  const { message, link, scope } = mailLink(0);
  expect(link.origin + link.pathname).toBe(destination);
  const accountUrl = `${origin}/account/${world.brand.slug}`;
  expect(message.html?.match(/href="[^"]+"/g)).toEqual([
    `href="${link.href}"`,
    `href="${accountUrl}"`,
    'href="mailto:support@ghostkit.example"',
    `href="${accountUrl}"`,
  ]);
  expect(message.html).toContain(">View downloads</a>");
  expect(message.text).toContain(`\nView downloads\n${link.href}\n`);
  expect(message.text?.match(/^https:\/\/\S+$/gm)).toEqual([link.href, accountUrl]);
  expect(message.text).not.toContain(".zip");
  const [reference, grant] = scope.split("~") as [string, string];
  const next = mailLink(1).scope.split("~")[1];
  expect((await inspect(`${reference}~${next}`)).body).toEqual({ purchase: null });
  expect((await inspect(`${reference}~${grant}.`)).body).toEqual({ purchase: null });
  expect((await inspect(reference)).body).toMatchObject({
    purchase: { state: "unavailable", download_url: null, bundle_downloads: null },
  });
  const otherSeller = await seedSeller();
  const tenant = await seedCatalog(otherSeller, "-bundle");
  expect(
    (
      await api(otherSeller.admin, "PATCH", `/v1/brands/${tenant.brand.id}`, {
        domain: "ghostkit.example",
        account_url: destination,
        embed_origins: [site],
      })
    ).status,
  ).toBe(200);
  expect((await inspect(scope, tenant.brand.id)).body).toEqual({ purchase: null });

  vi.setSystemTime(start + 1800_000);
  const lookup = await inspect(scope);
  const files = lookup.body.purchase.bundle_downloads;
  expect(lookup).toMatchObject({
    status: 200,
    body: { purchase: { state: "ready", download_url: null, bundle_downloads: expect.any(Array) } },
  });
  expect(lookup.headers.get("cache-control")).toBe("no-store");
  expect(lookup.text).not.toContain(license.key);
  expect(lookup.text).not.toContain(otherPurchase.license.id);
  expect(files).toHaveLength(10);
  const own = {
    product_id: world.product.id,
    name: "Ghost Kit Pro",
    version: "1.3.0",
    filename: "bundle-guide.pdf",
    source: "bundle",
  };
  expect(files[9]).toMatchObject(own);
  expect(new Uint8Array(await (await SELF.fetch(files[9].url)).arrayBuffer())).toEqual(pdf);
  for (const [index, { file, asset, body }] of included.entries()) {
    const item = files[index];
    expect(item).toMatchObject(file);
    const part = new URL(item.url).pathname.split("/").at(-1) as string;
    expect(
      await verifyDownload(env.DOWNLOAD_HMAC_KEY, part, Math.floor(Date.now() / 1000)),
    ).toEqual({
      ok: true,
      claim: {
        assetId: asset.id,
        licenseId: license.id,
        expiresAt: Math.floor(start / 1000) + 3600,
      },
    });
    const downloaded = await SELF.fetch(item.url);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("content-disposition")).toContain(file.filename);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(body);
  }

  expect((await setGrants([])).status).toBe(200);
  expect((await inspect(scope)).body.purchase).toMatchObject({
    state: "ready",
    bundle_downloads: [{ ...own, url: files[9].url }],
  });
  await markImported(guide.id);
  expect((await inspect(scope)).body.purchase.bundle_downloads).toMatchObject([
    { ...own, version: "1.2.3", filename: aggregate.filename },
  ]);
  await markImported(aggregate.id);
  expect((await inspect(scope)).body.purchase).toMatchObject({
    state: "unavailable",
    bundle_downloads: [],
  });
  expect((await SELF.fetch(files[0].url)).status).toBe(403);
  expect((await setGrants(products)).status).toBe(200);

  const oldToken = await signDownload(env.DOWNLOAD_HMAC_KEY, {
    assetId: aggregate.id,
    licenseId: license.id,
    expiresAt: Math.floor(start / 1000) + 3600,
  });
  const oldScope = `${reference}~${oldToken}`;
  const oldUrl = `${origin}/download/${oldToken}`;
  expect((await inspect(oldScope)).body.purchase).toMatchObject({
    state: "ready",
    download_url: oldUrl,
    bundle_downloads: null,
  });
  expect((await SELF.fetch(oldUrl, { method: "HEAD" })).status).toBe(200);
  expect((await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/disable`)).status).toBe(
    200,
  );
  expect((await inspect(scope)).body.purchase.bundle_downloads).toEqual([]);
  expect((await inspect(oldScope)).body.purchase.state).toBe("unavailable");
  expect((await SELF.fetch(oldUrl, { method: "HEAD" })).status).toBe(403);
  expect((await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/enable`)).status).toBe(
    200,
  );
  await env.FILES.delete(await storedFile(aggregate.id));
  expect((await inspect(oldScope)).body.purchase).toMatchObject({
    state: "unavailable",
    download_url: null,
  });

  vi.setSystemTime(start + 3600_000);
  expect((await inspect(scope)).body.purchase).toMatchObject({
    state: "expired",
    download_url: null,
    bundle_downloads: [],
  });
  expect((await SELF.fetch(files[0].url)).status).toBe(403);
  expect((await inspect(oldScope)).body.purchase.state).toBe("expired");
  const owner = await signInRequest(buyer, `${destination}#ownkey_purchase=${reference}`);
  expect(owner.params.get("ownkey_purchase")).toBe(reference);
  const { token } = (await exchange(owner.params.get("ownkey_code"))).body;
  expect((await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/disable`)).status).toBe(
    200,
  );
  expect((await recover(token, oldScope)).body.purchase.bundle_downloads).toEqual([]);
  expect((await accountDownload(token, license.id, products[0]!)).status).toBe(403);
  expect((await api(world.seller.admin, "POST", `/v1/licenses/${license.id}/enable`)).status).toBe(
    200,
  );
  await env.DB.prepare("UPDATE licenses SET paid_until = ? WHERE id = ?")
    .bind(new Date(start - 15 * 86_400_000).toISOString(), license.id)
    .run();

  for (const proof of [reference, scope, oldScope]) {
    const recovered = await recover(token, proof);
    expect(recovered.body.purchase).toMatchObject({
      id: license.id,
      key: license.key,
      downloadable: true,
      bundle_downloads: included.map(({ file }) => file),
    });
    expect(recovered.text).not.toContain(otherPurchase.license.key);
  }
  const wrong = await signInRequest(
    "other@example.test",
    `${destination}#ownkey_purchase=${reference}`,
  );
  const wrongToken = (await exchange(wrong.params.get("ownkey_code"))).body.token;
  expect((await recover(wrongToken, scope)).body).toEqual({ purchase: null });
  expect((await accountDownload(wrongToken, license.id, products[0]!)).status).toBe(404);
  const account = await api(token, "GET", `/v1/account?brand=${world.brand.id}`);
  expect(
    account.body.licenses.find((card: { id: string }) => card.id === license.id),
  ).toMatchObject({
    latest_version: null,
    status: "expired",
    bundle_downloads: included.map(({ file }) => file),
  });
  for (const product of [world.product.id, ungranted, unavailable, yanked, tenant.product.id]) {
    expect((await accountDownload(token, license.id, product)).status).toBe(404);
  }
  await env.DB.prepare("DELETE FROM external_refs WHERE target_id = ?").bind(guide.id).run();
  const bundleFile = await accountDownload(token, license.id, world.product.id);
  expect(bundleFile).toMatchObject({
    status: 200,
    body: { filename: "bundle-guide.pdf", version: "1.3.0" },
  });
  expect(new Uint8Array(await (await SELF.fetch(bundleFile.body.url)).arrayBuffer())).toEqual(pdf);
  const issued = await accountDownload(token, license.id, products[8]!);
  expect(issued).toMatchObject({
    status: 200,
    body: { filename: included[8]!.file.filename, version: "2.0.0" },
  });
  expect(new Uint8Array(await (await SELF.fetch(issued.body.url)).arrayBuffer())).toEqual(
    included[8]!.body,
  );
});

it("lists two full bundles within a fixed D1 budget and bounds R2 requests in flight", async () => {
  const admin = world.seller.admin;
  expect((await api(admin, "PATCH", `/v1/plans/${world.plan.id}`, { kind: "bundle" })).status).toBe(
    200,
  );
  const imported = await publishZip(world.product.id, "pro.zip", "3.0.0");
  const second = await api(admin, "POST", "/v1/plans", {
    product: await theme("second-bundle", "Second bundle"),
    name: "Second bundle",
    kind: "bundle",
    interval: null,
    activation_limit: null,
  });
  expect(second.status).toBe(200);
  expect(
    (
      await api(admin, "PUT", `/v1/plans/${second.body.id}/grants`, {
        products: [world.product.id],
      })
    ).status,
  ).toBe(200);
  const firstLicense = (await buy()).license;
  const secondLicense = (await buy()).license;
  const seller = world.seller.sellerId;
  const plans = [world.plan.id, second.body.id];
  const entries = plans.flatMap((plan, bundle) =>
    Array.from({ length: 200 }, (_, index) => ({
      plan,
      suffix: `budget${bundle}${String(index).padStart(3, "0")}`,
    })),
  );
  const seed = JSON.stringify(entries);
  const at = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE licenses SET plan_id = ? WHERE id = ?").bind(plans[1], secondLicense.id),
    env.DB.prepare(
      `INSERT INTO external_refs (id, seller_id, connection_id, kind, external_id, target_id)
       SELECT 'xrf_imported', ?, id, 'lemonsqueezy.file', 'file-imported', ? FROM connections
       WHERE seller_id = ? LIMIT 1`,
    ).bind(seller, imported.id, seller),
    env.DB.prepare(
      `INSERT INTO products (id, seller_id, brand_id, slug, name)
       SELECT 'prd_' || (value ->> '$.suffix'), ?, ?, value ->> '$.suffix', value ->> '$.suffix'
       FROM json_each(?)`,
    ).bind(seller, world.brand.id, seed),
    env.DB.prepare(
      `INSERT INTO plan_grants (id, seller_id, plan_id, product_id)
       SELECT 'pgr_' || (value ->> '$.suffix'), ?, value ->> '$.plan', 'prd_' || (value ->> '$.suffix')
       FROM json_each(?)`,
    ).bind(seller, seed),
    env.DB.prepare(
      `INSERT INTO releases (id, seller_id, product_id, version, released_at)
       SELECT 'rel_' || (value ->> '$.suffix'), ?, 'prd_' || (value ->> '$.suffix'), '2.0.0', ?
       FROM json_each(?)`,
    ).bind(seller, at, seed),
    env.DB.prepare(
      `INSERT INTO release_assets (id, seller_id, release_id, filename, r2_key, sha256, size)
       SELECT 'ast_' || (value ->> '$.suffix'), ?, 'rel_' || (value ->> '$.suffix'),
              (value ->> '$.suffix') || '.zip', value ->> '$.suffix', ?, ?
       FROM json_each(?)`,
    ).bind(seller, "0".repeat(64), zip.length, seed),
    env.DB.prepare(
      `WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < 128)
       INSERT INTO releases (id, seller_id, product_id, version, released_at)
       SELECT 'rel_history' || n, ?, 'prd_budget0000', '1.' || n || '.0', ? FROM history`,
    ).bind(seller, at),
    env.DB.prepare(
      `INSERT INTO release_assets (id, seller_id, release_id, filename, r2_key, sha256, size)
       SELECT replace(id, 'rel_', 'ast_'), ?, id, 'history.zip', id, ?, ?
       FROM releases WHERE seller_id = ? AND product_id = 'prd_budget0000' AND version <> '2.0.0'`,
    ).bind(seller, "0".repeat(64), zip.length, seller),
  ]);
  for (const { suffix } of entries) await env.FILES.put(suffix, zip);
  const session = await api(admin, "POST", `/v1/customers/${firstLicense.customer_id}/sessions`);
  expect(session.status).toBe(200);

  let d1Calls = 0;
  // D1 charges one invocation query per batch, regardless of the prepared statement count.
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function countStatement(statement: D1PreparedStatement): D1PreparedStatement {
    const wrapped = new Proxy(statement, {
      get(target, property) {
        if (property === "bind")
          return (...values: unknown[]) => countStatement(target.bind(...values));
        if (
          property === "first" ||
          property === "all" ||
          property === "raw" ||
          property === "run"
        ) {
          return (...args: unknown[]) => {
            d1Calls += 1;
            return Reflect.apply(target[property], target, args);
          };
        }
        return Reflect.get(target, property);
      },
    });
    statements.set(wrapped, statement);
    return wrapped;
  }
  const database = new Proxy(env.DB, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => countStatement(target.prepare(sql));
      if (property === "batch") {
        return (batch: D1PreparedStatement[]) => {
          d1Calls += 1;
          return target.batch(batch.map((statement) => statements.get(statement) ?? statement));
        };
      }
      return Reflect.get(target, property);
    },
  });
  let pendingHeads = 0;
  let peakHeads = 0;
  const files = new Proxy(env.FILES, {
    get(target, property) {
      if (property !== "head") return Reflect.get(target, property);
      return async (key: string) => {
        pendingHeads += 1;
        peakHeads = Math.max(peakHeads, pendingHeads);
        try {
          return await target.head(key);
        } finally {
          pendingHeads -= 1;
        }
      };
    },
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${origin}/v1/account?brand=${world.brand.id}`, {
      headers: { Authorization: `Bearer ${session.body.token}`, "CF-Connecting-IP": clientIp() },
    }),
    { ...env, DB: database, FILES: files },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);
  const data = (await response.json()) as {
    licenses: { id: string; bundle_downloads: { filename: string }[] }[];
  };
  const filenames = (id: string) =>
    data.licenses.find((entry) => entry.id === id)?.bundle_downloads.map((file) => file.filename);
  const budget = entries.map(({ suffix }) => `${suffix}.zip`);
  expect(filenames(firstLicense.id)).toEqual(budget.slice(0, 200));
  expect(filenames(secondLicense.id)).toEqual(["pro.zip", ...budget.slice(200)]);
  expect(d1Calls, `D1 calls: ${d1Calls}, peak R2 HEADs: ${peakHeads}`).toBe(14);
  expect(peakHeads).toBeLessThanOrEqual(6);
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
