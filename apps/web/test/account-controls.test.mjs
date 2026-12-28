import assert from "node:assert/strict";
import { test } from "node:test";
import { api } from "../src/account/api.ts";
import { readPage, renewalReturn } from "../src/account/context.ts";
import {
  activationUsage,
  licenseState,
  renewalUnavailable,
  renewalUnavailableCodes,
  siteLabel,
  usageText,
} from "../src/account/license-state.ts";
import { formatMoney } from "../src/shared/format.ts";
import { gravatarUrl } from "../src/shared/gravatar.ts";
import { changeHold } from "../src/shared/hold.ts";
import { siteFaviconPath } from "../src/shared/site-favicon.ts";

test("the favicon request uses only the hostname for a multisite URL", () => {
  assert.equal(
    siteFaviconPath("https://user:pass@Shop.Example.COM:8443/blog?key=demo#section"),
    "/app/site-icon/shop.example.com",
  );
  assert.equal(siteFaviconPath("shop.example.com/blog"), "/app/site-icon/shop.example.com");
  assert.equal(siteFaviconPath("file:///example.com"), null);
  assert.equal(siteFaviconPath("localhost:8080/blog"), null);
});

const idle = { kind: "idle" };
const pending = { kind: "pending" };
const confirmed = { kind: "confirmed" };
const pointer = { type: "press", source: 1 };

function play(...events) {
  return events.reduce(changeHold, idle);
}

test("releasing early, leaving, blurring or pressing Escape cancels a hold", () => {
  for (const cancel of [{ type: "release", source: 1 }, { type: "cancel" }]) {
    assert.deepEqual(play(pointer, cancel, { type: "elapsed" }), idle);
  }
});

test("matching keyboard release cancels a hold and an auto-repeat cannot restart it", () => {
  for (const source of ["Enter", " "]) {
    assert.deepEqual(
      play(
        { type: "press", source },
        { type: "release", source },
        { type: "press", source, repeat: true },
        { type: "elapsed" },
      ),
      idle,
    );
  }
});

test("one confirmation survives subsequent presses, releases, timers and clicks", () => {
  const confirmedHold = play(pointer, { type: "elapsed" }, { type: "confirmed" });
  assert.deepEqual(confirmedHold, confirmed);
  const repeat = [
    pointer,
    { type: "press", source: " ", repeat: true },
    { type: "release", source: 1 },
    { type: "cancel" },
    { type: "elapsed" },
    { type: "assistive" },
    { type: "confirmed" },
  ];
  for (const first of repeat) {
    for (const second of repeat) {
      for (const third of repeat) {
        assert.deepEqual([first, second, third].reduce(changeHold, confirmedHold), confirmed);
      }
    }
  }
  assert.deepEqual(changeHold(confirmedHold, { type: "reset" }), idle);
  assert.deepEqual(play({ type: "assistive" }), pending);
});

test("the Gravatar URL hashes the trimmed lowercase address and asks for a 404 fallback", async () => {
  assert.equal(
    await gravatarUrl("  MyEmailAddress@example.com  "),
    "https://www.gravatar.com/avatar/84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee?s=72&d=404",
  );
});

test("activation usage counts local sites against paid slots when the exemption is off", () => {
  const sites = [{ kind: "local" }, { kind: "production" }];
  const devices = [{}];
  assert.deepEqual(activationUsage({ sites, devices, site_exemption: true }), {
    paidSites: 1,
    devices: 1,
    free: 1,
  });
  assert.deepEqual(activationUsage({ sites, devices, site_exemption: false }), {
    paidSites: 2,
    devices: 1,
    free: 0,
  });
  assert.equal(usageText(2, 1, "site", true), "2 sites · 1 per product");
});

test("site labels distinguish subdirectory activations on the same host", () => {
  assert.equal(siteLabel("https://example.test/blog"), "example.test/blog");
  assert.equal(siteLabel("https://example.test/shop"), "example.test/shop");
});

test("rule-24: a trial shows its deadline without implying payment or renewal", () => {
  const state = licenseState({
    trial: true,
    status: "valid",
    paid_until: "2099-12-31T00:00:00.000Z",
    renewable: false,
    renew_blocked_by: null,
    subscription: null,
    plan: { interval: "month", interval_count: 1 },
  });
  assert.equal(state.term, "Trial ends Dec 31, 2099");
  assert.match(state.billing, /no charge/i);
  assert.equal(state.renewalUnavailable, false);
});

test("manual renewal guidance appears in Billing while disabled guidance stays by the title", () => {
  const license = {
    status: "valid",
    paid_until: "2099-12-31T00:00:00.000Z",
    renewable: true,
    renewal_price: { amount: 9900, currency: "USD" },
    subscription: null,
    plan: { interval: "year", interval_count: 1 },
    key_visible: true,
  };
  const renewable = licenseState(license);
  assert.equal(renewable.notice, null);
  assert.equal(
    renewable.billingNotice,
    "This license does not renew by itself. Renew before Dec 31, 2099 to keep updates. You pay now, another year is added after Dec 31, 2099, and you keep the same key. Then it renews every year until you cancel.",
  );
  assert.equal(
    licenseState({
      ...license,
      plan: { interval: "month", interval_count: 3 },
      key_visible: false,
    }).billingNotice,
    "This license does not renew by itself. Renew before Dec 31, 2099 to keep updates. You pay now, another 3 months are added after Dec 31, 2099. Then it renews every 3 months until you cancel.",
  );

  const disabled = licenseState({ ...license, status: "disabled", renewable: false });
  assert.equal(disabled.billingNotice, null);
  assert.equal(disabled.notice, "This license was disabled. Contact support if this is a mistake.");
});

test("a test purchase promises no updates and says when a live payment starts", () => {
  const license = {
    status: "valid",
    test_purchase: true,
    paid_until: "2099-12-31T00:00:00.000Z",
    renewable: true,
    renewal_price: { amount: 9900, currency: "USD" },
    subscription: { status: "canceled", cancel_at_period_end: true },
    plan: { interval: "year", interval_count: 1 },
    key_visible: true,
  };
  const yearly = licenseState(license);
  assert.equal(yearly.status?.label, "Test purchase");
  assert.equal(yearly.billing, "Canceled. Paid until Dec 31, 2099.");
  assert.equal(
    yearly.billingNotice,
    "You pay now, a year of updates starts on the payment date, and you keep the same key. Then it renews every year until you cancel.",
  );
  assert.equal(
    licenseState({ ...license, plan: { interval: "month", interval_count: 3 } }).billingNotice,
    "You pay now, 3 months of updates start on the payment date, and you keep the same key. Then it renews every 3 months until you cancel.",
  );
  const lifetime = licenseState({ ...license, paid_until: null, subscription: null });
  assert.equal(lifetime.billing, "One-time purchase.");
  assert.equal(lifetime.term, "One-time purchase");
  assert.equal(renewalUnavailable(license), "Online renewal is not available for this license.");
});

test("a subscription its provider will not charge again explains renewal without its billing or manage actions", () => {
  const subscription = {
    status: "active",
    provider: "lemonsqueezy",
    cancel_at_period_end: false,
    current_period_end: "2099-12-31T00:00:00.000Z",
    manageable: true,
  };
  const license = {
    status: "valid",
    paid_until: "2099-12-31T00:00:00.000Z",
    renewable: true,
    renewal_price: { amount: 9900, currency: "USD" },
    renew_blocked_by: null,
    subscription,
    plan: { interval: "year", interval_count: 1 },
    key_visible: true,
  };
  const moved = licenseState(license, "Lemon Squeezy");
  assert.equal(moved.providerLeft, true);
  assert.equal(moved.billing, "Paid until Dec 31, 2099.");
  assert.equal(
    moved.billingNotice,
    "Your Lemon Squeezy subscription will not charge again. Renew before Dec 31, 2099 to keep updates. You pay now, another year is added after Dec 31, 2099, and you keep the same key. Then it renews every year until you cancel.",
  );

  const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
  const ending = licenseState(
    { ...license, paid_until: soon, subscription: { ...subscription, current_period_end: soon } },
    "Lemon Squeezy",
  );
  assert.equal(ending.status?.label, "Ends in 10 days");
  assert.match(
    ending.notice ?? "",
    /^Your Lemon Squeezy subscription will not charge again\. Renew before .+ to keep updates\. Renewing early loses nothing\.$/,
  );

  const pastDue = { ...subscription, status: "past_due" };
  assert.equal(
    licenseState({
      ...license,
      renewable: false,
      renew_blocked_by: "past_due",
      subscription: pastDue,
    }).providerLeft,
    false,
  );
  const charging = licenseState({
    ...license,
    renewable: false,
    renew_blocked_by: "subscription_active",
  });
  assert.equal(charging.providerLeft, false);
  assert.equal(charging.billing, "Renews on Dec 31, 2099.");
  const canceled = licenseState(
    { ...license, subscription: { ...subscription, cancel_at_period_end: true } },
    "Lemon Squeezy",
  );
  assert.equal(canceled.providerLeft, false);
  assert.equal(canceled.billing, "Canceled. Updates continue until Dec 31, 2099.");
  assert.match(canceled.billingNotice ?? "", /^This license does not renew by itself\./);
});

test("renewal terms stay in Billing beside the bar, and a renewal that cannot be paid online says so up front", () => {
  const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
  const subscription = {
    status: "past_due",
    provider: "lemonsqueezy",
    cancel_at_period_end: false,
    current_period_end: soon,
    manageable: true,
  };
  const license = {
    status: "valid",
    paid_until: soon,
    renewable: true,
    renewal_price: { amount: 9900, currency: "USD" },
    renew_blocked_by: null,
    subscription,
    plan: { interval: "year", interval_count: 1 },
    key_visible: false,
  };
  const ending = licenseState(license, "Lemon Squeezy");
  assert.equal(ending.providerLeft, true);
  assert.equal(ending.renewPrimary, true);
  assert.match(ending.notice ?? "", /^Your Lemon Squeezy subscription will not charge again\. /);
  assert.match(
    ending.billingNotice ?? "",
    /^You pay now, another year is added after .+\. Then it renews every year until you cancel\.$/,
  );
  assert.equal(ending.renewalUnavailable, false);

  const unpriced = licenseState({ ...license, renewal_price: null }, "Lemon Squeezy");
  assert.equal(unpriced.canRenew, false);
  assert.equal(unpriced.renewalUnavailable, true);
  assert.equal(unpriced.billingNotice, null);
  assert.match(unpriced.notice ?? "", /^Updates stop on /);

  const held = { ...license, renewable: false, renewal_price: null, subscription: null };
  assert.equal(licenseState(held).renewalUnavailable, true);
  for (const renew_blocked_by of ["subscription_active", "past_due", "lifetime"]) {
    assert.equal(licenseState({ ...held, renew_blocked_by }).renewalUnavailable, false);
  }
  assert.equal(licenseState({ ...held, status: "disabled" }).renewalUnavailable, false);
});

test("an unavailable renewal names the end of updates only while the license is valid", () => {
  assert.equal(
    renewalUnavailable({ status: "valid", paid_until: "2099-12-31T00:00:00.000Z" }),
    "Online renewal is not available for this license. Updates continue until Dec 31, 2099.",
  );
  assert.equal(
    renewalUnavailable({ status: "expired", paid_until: "2020-01-01T00:00:00.000Z" }),
    "Online renewal is not available for this license.",
  );
  for (const code of ["plan_not_mapped", "no_price", "no_checkout_connection"]) {
    assert.equal(renewalUnavailableCodes.has(code), true);
  }
  assert.equal(renewalUnavailableCodes.has("not_renewable"), false);
});

test("renewal guidance mentions key reuse only when the buyer can see the key", () => {
  const license = {
    status: "expired",
    paid_until: "2020-01-01T00:00:00.000Z",
    renewable: true,
    renewal_price: { amount: 9900, currency: "USD" },
    subscription: null,
    product: { name: "Synthetic Plugin" },
    latest_release: null,
    bundle_downloads: null,
  };
  const renewal =
    "Ended on Jan 1, 2020. Renew to keep using Synthetic Plugin with updates and support.";
  assert.equal(licenseState({ ...license, key_visible: false }).notice, renewal);
  assert.equal(
    licenseState({ ...license, key_visible: true }).notice,
    `${renewal} The key stays the same.`,
  );
});

test("compact prices distinguish dollars and retain fractional minor units", () => {
  assert.equal(formatMoney(4900, "USD"), "$49.00");
  assert.equal(formatMoney(4930, "USD"), "$49.30");
  assert.equal(formatMoney(4900, "CAD"), "CA$49.00");
  assert.equal(formatMoney(1005, "BHD"), "BHD\u00a01.005");
  assert.equal(formatMoney(9007199254740991, "USD"), "$90,071,992,547,409.91");
});

test("a paused subscription that resumes on payment offers Renew with the charge-now notice", () => {
  const license = {
    status: "expired",
    paid_until: "2020-01-01T00:00:00.000Z",
    renewable: false,
    renew_blocked_by: "subscription_paused",
    product: { name: "Synthetic Plugin" },
    latest_release: null,
    bundle_downloads: null,
    subscription: { status: "paused", renew_page: "update_payment", manageable: true },
  };
  const expired = licenseState(license);
  assert.equal(expired.resumePage, "update_payment");
  assert.equal(expired.renewPrimary, true);
  assert.equal(
    expired.notice,
    "Ended on Jan 1, 2020. Renewing charges the card on file at once and resumes the paused subscription.",
  );

  const valid = licenseState({
    ...license,
    status: "valid",
    paid_until: "2099-12-31T00:00:00.000Z",
  });
  assert.equal(valid.billing, "Paused.");
  assert.equal(
    valid.billingNotice,
    "Renewing charges the card on file at once and resumes the paused subscription.",
  );
  assert.equal(valid.renewPrimary, false);

  const plain = licenseState({
    ...license,
    subscription: { ...license.subscription, renew_page: null },
  });
  assert.equal(plain.resumePage, null);
  assert.equal(plain.renewPrimary, false);
});

function withoutUrlParse(t) {
  const parse = URL.parse;
  URL.parse = undefined;
  t.after(() => {
    URL.parse = parse;
  });
}

function readBuyerPage(t, href, parentOrigin) {
  const location = new URL(href);
  const window = parentOrigin ? { parent: {} } : {};
  if (!parentOrigin) window.parent = window;
  const globals = {
    location,
    window,
    history: {
      replaceState: (_state, _unused, href) => {
        location.href = href;
      },
    },
    document: {
      getElementById: () => ({ textContent: JSON.stringify({ embed_origins: [parentOrigin] }) }),
    },
  };
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const name of Object.keys(globals)) delete globalThis[name];
  });
  return { page: readPage(), location };
}

test("the standalone buyer account starts without URL.parse and consumes its sign-in fragment", (t) => {
  withoutUrlParse(t);
  const { page, location } = readBuyerPage(
    t,
    "https://account.example.test/account/demo#ownkey_code=demo&section=licenses",
  );
  assert.equal(page.initialCode, "demo");
  assert.equal(page.renewal, null);
  assert.equal(location.hash, "#section=licenses");
  assert.equal(page.deviceReturn, null);
});

test("device sign-in returns only to the hosted prompt, never with a code or license", (t) => {
  const hosted = "https://account.example.test/account/demo?device=1";
  const { page } = readBuyerPage(
    t,
    `${hosted}&user_code=ABCD-1234&license=lic_demo#ownkey_code=sign-in&code=EFGH-5678`,
  );
  assert.equal(page.initialCode, "sign-in");
  assert.equal(page.deviceReturn, hosted);
});

test("neither an iframe nor an embed URL can enter device approval", (t) => {
  const hosted = "https://account.example.test/account/demo?device=1";
  const parent = "https://shop.example.test";
  assert.equal(readBuyerPage(t, hosted, parent).page.deviceReturn, null);
  assert.equal(readBuyerPage(t, `${hosted}&embed=1`).page.deviceReturn, null);
  assert.equal(readBuyerPage(t, `${hosted}&embed=1`, parent).page.deviceReturn, null);
});

test("an embedded renewal restores the selected license without URL.parse", (t) => {
  withoutUrlParse(t);
  const parent = "https://shop.example.test";
  const reference = "chk_0123456789abcdefghjk";
  const href = new URL("https://account.example.test/account/demo");
  href.search = new URLSearchParams({
    embed: "1",
    parent,
    return: `${parent}/account?license=lic_abc123&checkout=${reference}`,
    nav: "1",
    browser_session: "1",
  });
  const { page, location } = readBuyerPage(t, href, parent);
  assert.deepEqual(page.renewal, { license: "lic_abc123", reference });
  assert.equal(page.browserSession, true);
  assert.equal(location.searchParams.get("license"), "lic_abc123");
});

test("embedded browser sessions reject malformed and foreign return URLs", async (t) => {
  const parent = "https://shop.example.test";
  for (const back of ["/account?license=lic_abc123", "https://other.example.test/account"]) {
    await t.test(back, (t) => {
      const href = new URL("https://account.example.test/account/demo");
      href.search = new URLSearchParams({
        embed: "1",
        parent,
        return: back,
        nav: "1",
        browser_session: "1",
      });
      const { page, location } = readBuyerPage(t, href, parent);
      assert.equal(page.browserSession, false);
      assert.equal(page.renewal, null);
      assert.equal(location.searchParams.get("license"), null);
    });
  }
});

test("a renewal return names one license and one well-formed checkout reference", () => {
  const account = "https://www.ghostkit.io/account/";
  assert.deepEqual(
    renewalReturn(`${account}?license=lic_abc123&checkout=chk_0123456789abcdefghjk`),
    {
      license: "lic_abc123",
      reference: "chk_0123456789abcdefghjk",
    },
  );
  for (const href of [
    `${account}?license=lic_abc123`,
    `${account}?checkout=chk_0123456789abcdefghjk`,
    `${account}?license=lic_abc123&checkout=chk_0123456789abcdefghij`,
    `${account}?license=../x&checkout=chk_0123456789abcdefghjk`,
    "not a url",
    null,
  ]) {
    assert.equal(renewalReturn(href), null);
  }
});

test("a checkout status carries a well-formed license id only once paid", async (t) => {
  const reply = (body) => () => Promise.resolve(new Response(JSON.stringify(body)));
  const status = async (body) => {
    t.mock.method(globalThis, "fetch", reply(body));
    return (await api.checkoutStatus("ghostkit", "chk_0123456789abcdefghjk", false)).license;
  };
  assert.equal(await status({ state: "paid", license_id: "lic_abc123" }), "lic_abc123");
  assert.equal(await status({ state: "paid" }), null);
  assert.equal(await status({ state: "paid", license_id: "../x" }), null);
  assert.equal(await status({ state: "processing", license_id: "lic_abc123" }), null);
});

test("a hosted buyer loads the visibility-aware account and purchase routes", async (t) => {
  const access = { kind: "bearer", token: "synthetic-session" };
  const license = { id: "lic_synthetic", key_visible: false };
  const account = { customer: { email: "buyer@example.test", name: null }, licenses: [license] };
  t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(init.headers.Authorization, "Bearer synthetic-session");
    if (path === "/app/account/brd_synthetic/view" && init.method === "GET") {
      return Response.json(account);
    }
    if (path === "/app/account/brd_synthetic/purchase/view" && init.method === "POST") {
      assert.deepEqual(JSON.parse(init.body), { scope: "synthetic-scope" });
      return Response.json({ purchase: license });
    }
    throw new Error(`Unexpected buyer request: ${init.method} ${path}`);
  });
  assert.deepEqual(await api.get(access, "brd_synthetic"), account);
  assert.deepEqual(await api.purchaseLicense(access, "brd_synthetic", "synthetic-scope"), {
    purchase: license,
  });
});

test("inspection and approval send the account brand and manual code only in the body", async (t) => {
  const challenge = { brand: "brd_synthetic", user_code: "TEST-1234" };
  const license = { license_id: "lic_demo", plan_name: "Pro", paid_until: null };
  const preview = { product_name: "Example", licenses: [license] };
  const fetch = t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.headers.Authorization, "Bearer synthetic-session");
    if (path === "/v1/account/devices/inspect") {
      assert.deepEqual(JSON.parse(init.body), challenge);
      return Response.json(preview);
    }
    assert.equal(path, "/v1/account/devices/approve");
    assert.deepEqual(JSON.parse(init.body), { ...challenge, license_id: license.license_id });
    return Response.json({ approved: true });
  });
  assert.deepEqual(await api.inspectDevice("synthetic-session", challenge), preview);
  assert.equal(fetch.mock.callCount(), 1);
  await api.approveDevice("synthetic-session", { ...challenge, license_id: license.license_id });
  assert.equal(fetch.mock.callCount(), 2);
});

test("a missing buyer route cannot fall back to a legacy key response", async (t) => {
  const access = { kind: "bearer", token: "synthetic-session" };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { code: "not_found" } }, { status: 404 }),
  );
  await assert.rejects(api.get(access, "brd_synthetic"), { status: 404 });
  await assert.rejects(api.purchaseLicense(access, "brd_synthetic", "synthetic-scope"), {
    status: 404,
  });
  assert.equal(fetch.mock.callCount(), 2);
});
