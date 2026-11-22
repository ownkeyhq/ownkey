import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { api, seedSeller } from "./helpers";

async function stylesheets(pageUrl: string) {
  const page = await SELF.fetch(pageUrl);
  expect(page.status).toBe(200);

  const sheets = new Set<string>();
  const scripts = new Set<string>();
  await new HTMLRewriter()
    .on('link[rel="stylesheet"]', {
      element(element) {
        const href = element.getAttribute("href");
        if (href) sheets.add(new URL(href, pageUrl).href);
      },
    })
    .on('link[rel="modulepreload"]', {
      element(element) {
        const href = element.getAttribute("href");
        if (href) scripts.add(new URL(href, pageUrl).href);
      },
    })
    .on("script[src]", {
      element(element) {
        const src = element.getAttribute("src");
        if (src) scripts.add(new URL(src, pageUrl).href);
      },
    })
    .transform(page)
    .text();

  for (const url of scripts) {
    const script = await SELF.fetch(url);
    expect(script.status, url).toBe(200);
    const source = await script.text();
    for (const [quotedPath] of source.matchAll(
      /["'](?:\.{1,2}\/|\/?assets\/)[^"']+\.(?:css|m?js)(?:\?[^"']*)?["']/g,
    )) {
      const path = quotedPath.slice(1, -1);
      const dependency = new URL(path.startsWith("assets/") ? `/${path}` : path, url);
      if (dependency.pathname.endsWith(".css")) sheets.add(dependency.href);
      else scripts.add(dependency.href);
    }
  }

  expect(sheets.size).toBeGreaterThan(0);
  return Promise.all(
    Array.from(sheets, async (url) => {
      const sheet = await SELF.fetch(url);
      expect(sheet.status, url).toBe(200);
      return { url, css: await sheet.text() };
    }),
  );
}

it("loads both Geist faces from the account origin without dashboard Tailwind", async () => {
  const { admin } = await seedSeller("Asset test seller");
  const brand = await api(admin, "POST", "/v1/brands", {
    name: "Asset Test",
    slug: "asset-test",
  });
  expect(brand.status).toBe(200);

  const account = await stylesheets(`${env.API_ORIGIN}/account/asset-test`);
  const fonts = new Set<string>();
  for (const { url, css } of account) {
    expect(css, url).not.toContain("--tw-");
    for (const [, path] of css.matchAll(/url\(["']?([^"')]+\.woff2)["']?\)/g)) {
      if (path) fonts.add(new URL(path, url).href);
    }
  }
  for (const family of ["geist-latin-", "geist-mono-latin-"]) {
    const font = [...fonts].find((url) => new URL(url).pathname.includes(family));
    expect(font, family).toBeDefined();
    expect(new URL(font!).origin).toBe(env.API_ORIGIN);
    const asset = await SELF.fetch(font!);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("font/woff2");
  }

  const dashboard = await stylesheets(`${env.APP_ORIGIN}/`);
  expect(dashboard.some(({ css }) => css.includes("Geist"))).toBe(true);
});
