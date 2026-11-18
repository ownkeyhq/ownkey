import { describe, expect, it } from "vitest";
import {
  localHostSuffixes,
  localTlds,
  normalizeSiteUrl,
  type SiteKind,
  siteKind,
  stagingHostPrefixes,
  stagingHostSuffixes,
  stagingHosts,
} from "../src/sites/patterns";

describe("rule-04: site URL normalization", () => {
  it.each([
    ["https://www.Example.com/", "example.com"],
    ["http://example.com", "example.com"],
    ["example.com", "example.com"],
    ["https://Shop.Example.com/Blog/", "shop.example.com/Blog"],
    ["https://example.com/site1///", "example.com/site1"],
    ["https://example.com:8443/", "example.com:8443"],
    ["https://example.com/path?x=1#y", "example.com/path"],
    ["https://WWW.example.com./", "example.com"],
    ["https://bücher.example/", "xn--bcher-kva.example"],
    ["  https://example.com  ", "example.com"],
    ["https://wwwexample.com", "wwwexample.com"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeSiteUrl(input)).toBe(expected);
  });

  it("keeps a multisite subdirectory apart from the main site", () => {
    expect(normalizeSiteUrl("https://example.com/en/")).not.toBe(
      normalizeSiteUrl("https://example.com/"),
    );
  });

  it("lower-cases a name that is not a URL instead of dropping it", () => {
    expect(normalizeSiteUrl("My Site/")).toBe("my site");
  });
});

const cases: [string, SiteKind][] = [
  ["http://localhost", "local"],
  ["http://localhost:8080/wp", "local"],
  ["https://shop.localhost", "local"],
  ["http://intranet", "local"],
  ["http://127.0.0.1", "local"],
  ["http://127.255.0.9:8000", "local"],
  ["http://10.1.2.3", "local"],
  ["http://172.16.0.1", "local"],
  ["http://172.31.255.255", "local"],
  ["http://192.168.1.10", "local"],
  ["http://169.254.1.1", "local"],
  ["http://100.64.0.1", "local"],
  ["http://100.127.255.255", "local"],
  ["http://[::1]", "local"],
  ["http://[fd12:3456::1]", "local"],
  ["http://[fe80::1]", "local"],
  ["https://site.ddev.site", "local"],
  ["https://site.lndo.site", "local"],
  ["https://staging.example.com", "staging"],
  ["https://dev.example.co.uk", "staging"],
  ["https://test.example.com", "staging"],
  ["https://testing.example.com", "staging"],
  ["https://stage.example.com", "staging"],
  ["https://staging2.example.com", "staging"],
  ["https://stg.example.com", "staging"],
  ["https://sandbox.example.com", "staging"],
  ["https://local.example.com", "staging"],
  ["https://www.staging.example.com", "staging"],
  ["https://staging.shop.example.com", "staging"],
  ["https://mysite.wpengine.com", "staging"],
  ["https://dev-mysite.pantheonsite.io", "staging"],
  ["https://test-mysite.pantheonsite.io", "staging"],
  ["https://staging-mysite.kinsta.cloud", "staging"],
  ["https://env-mysite-abc.kinsta.com", "staging"],
  ["https://stg-mysite.kinsta.cloud", "staging"],
  ["https://playground.wordpress.net", "staging"],
  ["https://abc123.ngrok-free.app", "staging"],
  // False positives the rules exclude.
  ["https://example.com", "production"],
  ["https://example.com/staging", "production"],
  ["https://shop.developer.com", "production"],
  ["https://example.dev", "production"],
  ["https://shop.example.dev", "production"],
  ["https://stagingsite.com", "production"],
  ["https://mysite-staging.com", "production"],
  ["https://test.com", "production"],
  ["https://dev.com", "production"],
  ["https://latest.example.com", "production"],
  ["https://172.32.0.1", "production"],
  ["https://100.128.0.1", "production"],
  ["https://8.8.8.8", "production"],
  ["https://[2001:db8::1]", "production"],
  ["https://mysite.pantheonsite.io", "production"],
  ["https://live-mysite.pantheonsite.io", "production"],
  ["https://mysite.kinsta.cloud", "production"],
  ["https://wordpress.net", "production"],
  ["https://ddev.site.example.com", "production"],
  ["My Site", "production"],
];

describe("rule-03: site kinds by host (SPEC 6.1)", () => {
  it.each(cases)("%s is %s", (url, kind) => {
    expect(siteKind(url)).toBe(kind);
  });
});

describe("site pattern lists", () => {
  it.each(localTlds.map((tld) => [tld]))("TLD .%s is local", (tld) => {
    expect(siteKind(`https://mysite.${tld}`)).toBe("local");
    expect(siteKind(`https://mysite.${tld}.example.com`)).toBe(
      ["test", "local"].includes(tld) ? "staging" : "production",
    );
  });

  it.each(localHostSuffixes.map((suffix) => [suffix]))("*.%s is local", (suffix) => {
    expect(siteKind(`https://mysite.${suffix}`)).toBe("local");
  });

  it.each(stagingHostSuffixes.map((suffix) => [suffix]))("*.%s is staging", (suffix) => {
    expect(siteKind(`https://mysite.${suffix}`)).toBe("staging");
    expect(siteKind(`https://${suffix}.example.com`)).toBe("production");
  });

  it.each(
    Object.entries(stagingHostPrefixes).flatMap(([domain, prefixes]) =>
      prefixes.map((prefix) => [`${prefix}mysite.${domain}`, `mysite-${prefix}x.${domain}`]),
    ),
  )("%s is staging, %s is not", (hit, miss) => {
    expect(siteKind(`https://${hit}`)).toBe("staging");
    expect(siteKind(`https://${miss}`)).toBe("production");
  });

  it.each(stagingHosts.map((host) => [host]))("%s is staging", (host) => {
    expect(siteKind(`https://${host}`)).toBe("staging");
    expect(siteKind(`https://other.${host.split(".").slice(1).join(".")}`)).toBe("production");
  });
});
