import { describe, expect, it } from "vitest";
import {
  allowedParent,
  frameSrc,
  readFrameMessage,
  readParentMessage,
  takeCode,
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
    expect(takeCode(`${site}/account?x=1#ownkey_code=abc123`)).toEqual({
      code: "abc123",
      href: `${site}/account?x=1`,
    });
  });

  it("keeps the rest of the hash", () => {
    expect(takeCode(`${site}/account#ownkey_code=abc123&tab=sites`)).toEqual({
      code: "abc123",
      href: `${site}/account#tab=sites`,
    });
  });

  it("leaves a URL without a code alone", () => {
    expect(takeCode(`${site}/account#pricing`)).toBeNull();
    expect(takeCode(`${site}/account`)).toBeNull();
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
