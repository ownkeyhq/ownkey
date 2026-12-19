import { describe, expect, it } from "vitest";
import {
  accountTarget,
  allowedParent,
  arrivedWithLink,
  frameMinHeight,
  frameSrc,
  prepareCheckoutReturn,
  readFrameMessage,
  readParentMessage,
  savedPurchase,
  takeAccountFragment,
  withLicense,
} from "../src/messages.ts";

const ownkey = "https://api.ownkey.dev";
const site = "https://lazyblocks.com";
const frameWindow = { name: "frame" };
const otherWindow = { name: "other" };

describe("rule-15: embed.js accepts messages only from its own iframe", () => {
  it("applies a resize from the Ownkey origin and the iframe window, clamped", () => {
    const resize = (height: number) =>
      readFrameMessage(
        { origin: ownkey, source: frameWindow, data: { type: "ownkey:resize", height } },
        ownkey,
        frameWindow,
      );
    expect(resize(612.2)).toEqual({ type: "resize", height: 613 });
    expect(resize(-5)).toEqual({ type: "resize", height: 0 });
    expect(resize(1e9)).toEqual({ type: "resize", height: 20000 });
    expect(
      readFrameMessage(
        { origin: ownkey, source: frameWindow, data: { type: "ownkey:close" } },
        ownkey,
        frameWindow,
      ),
    ).toEqual({ type: "close" });
  });

  it("ignores a message from another origin", () => {
    const data = { type: "ownkey:resize", height: 300 };
    expect(
      readFrameMessage(
        { origin: "https://evil.example", source: frameWindow, data },
        ownkey,
        frameWindow,
      ),
    ).toBeNull();
    expect(
      readFrameMessage({ origin: site, source: frameWindow, data }, ownkey, frameWindow),
    ).toBeNull();
  });

  it("ignores a message from another window on the Ownkey origin", () => {
    const data = { type: "ownkey:close" };
    expect(
      readFrameMessage({ origin: ownkey, source: otherWindow, data }, ownkey, frameWindow),
    ).toBeNull();
    expect(readFrameMessage({ origin: ownkey, source: null, data }, ownkey, null)).toBeNull();
  });

  it("accepts the ready signal only from the account frame on the Ownkey origin", () => {
    const data = { type: "ownkey:ready", handoffs: 2 };
    expect(
      readFrameMessage({ origin: ownkey, source: frameWindow, data }, ownkey, frameWindow),
    ).toEqual({ type: "ready", handoffs: 2 });
    expect(
      readFrameMessage(
        { origin: ownkey, source: frameWindow, data: { type: "ownkey:ready", handoffs: "2" } },
        ownkey,
        frameWindow,
      ),
    ).toEqual({ type: "ready", handoffs: 0 });
    expect(
      readFrameMessage({ origin: site, source: frameWindow, data }, ownkey, frameWindow),
    ).toBeNull();
  });

  it("fills the frame to the bottom of the viewport and keeps the 480px baseline", () => {
    expect(frameMinHeight(160.4)).toBe("max(480px, calc(100svh - 160px))");
    expect(frameMinHeight(-20)).toBe("max(480px, calc(100svh - 0px))");
  });

  it("accepts a celebration only from the account frame on the Ownkey origin", () => {
    const data = { type: "ownkey:celebrate" };
    expect(
      readFrameMessage({ origin: ownkey, source: frameWindow, data }, ownkey, frameWindow),
    ).toEqual({ type: "celebrate" });
    expect(
      readFrameMessage({ origin: site, source: frameWindow, data }, ownkey, frameWindow),
    ).toBeNull();
    expect(
      readFrameMessage({ origin: ownkey, source: otherWindow, data }, ownkey, frameWindow),
    ).toBeNull();
  });

  it("allows buyer session calls only from the account frame and only for named operations", () => {
    const send = (data: object, origin = ownkey, source = frameWindow) =>
      readFrameMessage({ origin, source, data }, ownkey, frameWindow);
    const request = {
      type: "ownkey:browser-request",
      operation: "browserSession.logout",
      input: {},
    };
    expect(send(request)).toEqual({
      type: "browser-request",
      request: { operation: "browserSession.logout", input: {} },
    });
    expect(send(request, site)).toBeNull();
    expect(send(request, ownkey, otherWindow)).toBeNull();
    expect(send({ ...request, operation: "licenses.disable" })).toBeNull();
    expect(send({ ...request, path: "/v1/brands" })).toBeNull();
    expect(send({ ...request, input: null })).toBeNull();
  });
});

describe("rule-15: the account iframe accepts messages only from its allowed parent", () => {
  const origins = [site, "https://staging.lazyblocks.com"];

  it("takes the parent from the query only when it is one of the brand's embed origins", () => {
    expect(allowedParent(`?embed=1&parent=${encodeURIComponent(site)}`, origins)).toBe(site);
    expect(allowedParent("?embed=1&parent=https%3A%2F%2Fevil.example", origins)).toBeNull();
    expect(allowedParent("", origins)).toBeNull();
  });

  it("accepts a code and a session token from the parent window", () => {
    expect(
      readParentMessage(
        { origin: site, source: otherWindow, data: { type: "ownkey:code", code: "c0de" } },
        site,
        otherWindow,
      ),
    ).toEqual({ type: "code", code: "c0de" });
    expect(
      readParentMessage(
        { origin: site, source: otherWindow, data: { type: "ownkey:session", token: "t0k" } },
        site,
        otherWindow,
      ),
    ).toEqual({ type: "session", token: "t0k" });
  });

  it("ignores a message from another origin or another window", () => {
    const data = { type: "ownkey:session", token: "stolen" };
    expect(
      readParentMessage(
        { origin: "https://evil.example", source: otherWindow, data },
        site,
        otherWindow,
      ),
    ).toBeNull();
    expect(
      readParentMessage({ origin: site, source: frameWindow, data }, site, otherWindow),
    ).toBeNull();
    expect(
      readParentMessage({ origin: site, source: otherWindow, data }, null, otherWindow),
    ).toBeNull();
  });
});

describe("rule-15: the sign-in code is taken from the hash and removed", () => {
  it("returns the code and the URL without it", () => {
    expect(takeAccountFragment(`${site}/account?x=1#ownkey_code=abc123`)).toEqual({
      code: "abc123",
      purchase: null,
      href: `${site}/account?x=1`,
    });
  });

  it("keeps the rest of the hash", () => {
    expect(takeAccountFragment(`${site}/account#ownkey_code=abc123&tab=sites`)).toEqual({
      code: "abc123",
      purchase: null,
      href: `${site}/account#tab=sites`,
    });
  });

  it("leaves a URL without a code alone", () => {
    expect(takeAccountFragment(`${site}/account#pricing`)).toBeNull();
    expect(takeAccountFragment(`${site}/account`)).toBeNull();
  });

  it("builds the iframe URL with the parent origin and the page without its hash", () => {
    const src = new URL(frameSrc(ownkey, "lazy-blocks", site, `${site}/account?x=1`));
    expect(src.origin + src.pathname).toBe(`${ownkey}/account/lazy-blocks`);
    expect(Object.fromEntries(src.searchParams)).toEqual({
      embed: "1",
      parent: site,
      return: `${site}/account?x=1`,
    });
  });
});

describe("rule-15: purchase delivery uses the same exact frame and parent boundaries", () => {
  it("removes the purchase scope and recovery code without losing the rest of the fragment", () => {
    const href = `${site}/purchase/?from=email#ownkey_purchase=scope%7Ezip&ownkey_code=abc&tab=help`;
    const taken = takeAccountFragment(href);
    expect(taken).toEqual({
      code: "abc",
      purchase: "scope~zip",
      href: `${site}/purchase/?from=email#tab=help`,
    });
    const src = new URL(frameSrc(ownkey, "lazy-blocks", site, taken!.href.split("#")[0]!, true));
    expect(src.searchParams.get("purchase")).toBe("1");
    expect(src.searchParams.get("return")).toBe(`${site}/purchase/?from=email`);
    expect(src.href).not.toMatch(/scope|abc/);
    expect(takeAccountFragment(`${site}/purchase/#ownkey_purchase=${"a".repeat(601)}`)).toEqual({
      code: null,
      purchase: "",
      href: `${site}/purchase/`,
    });
  });

  it("restores only a well-formed purchase scope saved in history", () => {
    expect(savedPurchase("scope~zip")).toBe("scope~zip");
    expect(savedPurchase("a".repeat(600))).toBe("a".repeat(600));
    expect(savedPurchase("a".repeat(601))).toBeNull();
    expect(savedPurchase("")).toBeNull();
    expect(savedPurchase(undefined)).toBeNull();
    expect(savedPurchase({ scope: "scope" })).toBeNull();
  });

  it("accepts readiness and scope only from their exact trusted source", () => {
    const ready = { type: "ownkey:purchase-ready" };
    const delivery = { type: "ownkey:purchase", scope: "reference~token" };
    const cases = [
      { origin: ownkey, source: frameWindow, data: ready },
      { origin: ownkey, source: otherWindow, data: ready },
      { origin: site, source: frameWindow, data: ready },
    ];
    expect(cases.map((message) => readFrameMessage(message, ownkey, frameWindow))).toEqual([
      { type: "purchase-ready" },
      null,
      null,
    ]);
    const parentCases = [
      { origin: site, source: otherWindow, data: delivery },
      { origin: site, source: frameWindow, data: delivery },
      { origin: `${site}:404`, source: otherWindow, data: delivery },
    ];
    expect(parentCases.map((message) => readParentMessage(message, site, otherWindow))).toEqual([
      { type: "purchase", scope: "reference~token" },
      null,
      null,
    ]);
  });
});

describe("verified purchase conversion messages", () => {
  const reference = "chk_0123456789abcdefghjk";

  it("removes checkout context from the storefront and keeps it in the registered frame on reload", () => {
    const current = `${site}/purchase/?checkout=${reference}&tab=downloads#help`;
    const prepared = prepareCheckoutReturn(current, null);
    expect(prepared).toEqual({
      reference,
      publicUrl: `${site}/purchase/?tab=downloads#help`,
      frameReturn: `${site}/purchase/?tab=downloads&checkout=${reference}`,
    });
    expect(prepareCheckoutReturn(prepared.publicUrl, reference)).toEqual(prepared);
    const frame = new URL(
      frameSrc(ownkey, "lazy-blocks", site, prepared.frameReturn, false, true, true),
    );
    expect(frame.searchParams.get("purchase_events")).toBe("1");
    expect(frame.searchParams.get("return")).toBe(prepared.frameReturn);
  });

  it("preserves the exact query encoding of an existing email return URL", () => {
    const back = `${site}/purchase/?return=a%20b`;
    expect(prepareCheckoutReturn(back, null)).toEqual({
      reference: null,
      publicUrl: back,
      frameReturn: back,
    });
  });

  it("preserves other query fields when removing an encoded checkout key", () => {
    const back = `${site}/purchase/?return=a%20b&path=/downloads`;
    const expected = { reference, publicUrl: back, frameReturn: `${back}&checkout=${reference}` };
    expect(prepareCheckoutReturn(`${back}&check%6fut=${reference}`, null)).toEqual(expected);
    expect(prepareCheckoutReturn(back, reference)).toEqual(expected);
  });

  it("drops ambiguous and invalid input without reviving an old history reference", () => {
    for (const invalid of ["other", `${reference}&checkout=${reference}`]) {
      expect(prepareCheckoutReturn(`${site}/purchase/?checkout=${invalid}`, reference)).toEqual({
        reference: null,
        publicUrl: `${site}/purchase/`,
        frameReturn: `${site}/purchase/`,
      });
    }
  });

  it("only parses a valid checkout signal from the expected frame and origin", () => {
    const signal = { type: "ownkey:purchase-completed", reference };
    expect(
      readFrameMessage({ origin: ownkey, source: frameWindow, data: signal }, ownkey, frameWindow),
    ).toEqual({
      type: "purchase-completed",
      reference,
    });
    for (const message of [
      { origin: site, source: frameWindow, data: signal },
      { origin: ownkey, source: otherWindow, data: signal },
      { origin: ownkey, source: frameWindow, data: { ...signal, reference: "unrelated" } },
    ]) {
      expect(readFrameMessage(message, ownkey, frameWindow)).toBeNull();
    }
  });
});

describe("checkout return without a reference", () => {
  const purchasePage = `${site}/purchase/`;

  it("accepts an account redirect only from the account frame", () => {
    const data = { type: "ownkey:open-account", url: `${site}/account/` };
    expect(
      readFrameMessage({ origin: ownkey, source: frameWindow, data }, ownkey, frameWindow),
    ).toEqual({ type: "open-account", url: `${site}/account/` });
    expect(
      readFrameMessage({ origin: site, source: frameWindow, data }, ownkey, frameWindow),
    ).toBeNull();
    expect(
      readFrameMessage({ origin: ownkey, source: otherWindow, data }, ownkey, frameWindow),
    ).toBeNull();
    expect(
      readFrameMessage(
        { origin: ownkey, source: frameWindow, data: { type: "ownkey:open-account", url: 1 } },
        ownkey,
        frameWindow,
      ),
    ).toBeNull();
  });

  it("treats only a visit with no link or checkout parameter as bare", () => {
    const reference = "chk_0123456789abcdefghjk";
    expect(arrivedWithLink(purchasePage, undefined)).toBe(false);
    expect(arrivedWithLink(`${purchasePage}?utm_source=mail`, null)).toBe(false);
    expect(arrivedWithLink(`${purchasePage}#ownkey_purchase=scope`, undefined)).toBe(true);
    expect(arrivedWithLink(`${purchasePage}?utm_source=mail#ownkey_purchase=scope`, null)).toBe(
      true,
    );
    expect(arrivedWithLink(`${purchasePage}#ownkey_code=code`, undefined)).toBe(true);
    expect(arrivedWithLink(`${purchasePage}?checkout=${reference}`, undefined)).toBe(true);
    expect(arrivedWithLink(`${purchasePage}?checkout=broken`, undefined)).toBe(true);
    expect(arrivedWithLink(`${purchasePage}?checkout=a&checkout=b`, undefined)).toBe(true);
    expect(arrivedWithLink(purchasePage, reference)).toBe(true);
    expect(arrivedWithLink(purchasePage, "broken")).toBe(false);
  });

  it("navigates only to another page on the storefront's own HTTPS origin", () => {
    expect(accountTarget(`${site}/account/`, purchasePage)).toBe(`${site}/account/`);
    expect(accountTarget("https://evil.example/account/", purchasePage)).toBeNull();
    expect(
      accountTarget("http://lazyblocks.com/account/", "http://lazyblocks.com/purchase/"),
    ).toBeNull();
    expect(accountTarget("javascript:alert(1)", purchasePage)).toBeNull();
    expect(accountTarget(`${site}/purchase/?from=frame`, purchasePage)).toBeNull();
    expect(accountTarget("not a url", purchasePage)).toBeNull();
  });
});

describe("rule-15: the open license travels between the frame and the page address", () => {
  const fromFrame = (data: unknown, source: unknown = frameWindow, origin = ownkey) =>
    readFrameMessage({ origin, source, data }, ownkey, frameWindow);
  const fromParent = (data: unknown, source: unknown = otherWindow, origin = site) =>
    readParentMessage({ origin, source, data }, site, otherWindow);

  it("accepts a navigation only from the frame, with a license id or null", () => {
    expect(fromFrame({ type: "ownkey:navigate", license: "lic_abc123" })).toEqual({
      type: "navigate",
      license: "lic_abc123",
    });
    expect(fromFrame({ type: "ownkey:navigate", license: null })).toEqual({
      type: "navigate",
      license: null,
    });
    for (const license of ["pay_abc", "lic_ABC", "lic_../x", "", 7, undefined]) {
      expect(fromFrame({ type: "ownkey:navigate", license })).toBeNull();
    }
    expect(fromFrame({ type: "ownkey:navigate", license: "lic_abc" }, otherWindow)).toBeNull();
    expect(
      fromFrame({ type: "ownkey:navigate", license: "lic_abc" }, frameWindow, site),
    ).toBeNull();
  });

  it("accepts the page's license only from the registered parent", () => {
    expect(fromParent({ type: "ownkey:license", license: "lic_abc123" })).toEqual({
      type: "license",
      license: "lic_abc123",
    });
    expect(fromParent({ type: "ownkey:license", license: "lic_x?y" })).toBeNull();
    expect(fromParent({ type: "ownkey:license", license: "lic_abc" }, frameWindow)).toBeNull();
    expect(
      fromParent({ type: "ownkey:license", license: "lic_abc" }, otherWindow, ownkey),
    ).toBeNull();
  });

  it("changes only the license parameter of the page address and drops a renewal checkout", () => {
    const page = `${site}/account/?ref=a%20b+c&checkout=chk_0123456789abcdefghjk#faq`;
    expect(withLicense(page, "lic_abc")).toBe(`${site}/account/?ref=a%20b+c&license=lic_abc#faq`);
    expect(withLicense(`${site}/account/?license=lic_old&ref=1`, "lic_new")).toBe(
      `${site}/account/?ref=1&license=lic_new`,
    );
    expect(withLicense(`${site}/account/?license=lic_old`, null)).toBe(`${site}/account/`);
  });

  it("asks the frame to follow the page only when embed.js says it does", () => {
    const src = (navigation: boolean) =>
      new URL(
        frameSrc(ownkey, "lazy-blocks", site, `${site}/account`, false, false, false, navigation),
      );
    expect(src(true).searchParams.get("nav")).toBe("1");
    expect(src(false).searchParams.has("nav")).toBe(false);
  });
});
