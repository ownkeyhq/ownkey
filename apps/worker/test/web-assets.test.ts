import { env, SELF } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { siteIcon } from "../src/site-icon";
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

it("applies the stored dashboard theme from a same-origin script before any style or module", async () => {
  const page = await SELF.fetch(`${env.APP_ORIGIN}/`);
  const head = /<head>([\s\S]*)<\/head>/.exec(await page.text())?.[1] ?? "";
  const boot = head.indexOf('<script src="/theme.js"></script>');
  expect(boot).toBeGreaterThan(-1);
  for (const later of ['rel="stylesheet"', 'type="module"', 'rel="modulepreload"']) {
    expect(head.indexOf(later), later).toBeGreaterThan(boot);
  }

  const script = await SELF.fetch(`${env.APP_ORIGIN}/theme.js`);
  expect(script.status).toBe(200);
  expect(script.headers.get("content-type")).toContain("text/javascript");
  expect(await script.text()).toContain('localStorage.getItem("ownkey-theme")');
});

it("gives the dashboard's chosen dark theme every token of the system dark theme", async () => {
  const css = (await stylesheets(`${env.APP_ORIGIN}/`)).map(({ css }) => css).join("\n");
  const rules = (block: string) =>
    Array.from(block.matchAll(/([^{}]+)\{([^{}]*)\}/g), ([, selector = "", body = ""]) => ({
      selector: selector.trim(),
      declarations: body
        .split(";")
        .map((declaration) => declaration.trim())
        .filter(Boolean),
    }));
  const systemDark: string[] = [];
  for (const media of css.matchAll(/@media \(prefers-color-scheme: ?dark\) ?\{/g)) {
    const from = media.index + media[0].length;
    let depth = 1;
    let to = from;
    while (depth > 0) {
      const char = css[to++];
      if (char === "{") depth++;
      if (char === "}") depth--;
    }
    for (const { selector, declarations } of rules(css.slice(from, to - 1))) {
      const tokens = declarations.filter(
        (declaration) => !declaration.startsWith("--lightningcss-"),
      );
      if (tokens.length === 0) continue;
      expect(selector).toBe(":root:not([data-theme=light])");
      systemDark.push(...tokens);
    }
  }
  const chosen = (theme: string) =>
    rules(css)
      .filter(({ selector }) => selector.endsWith(`:root[data-theme=${theme}]`))
      .flatMap(({ declarations }) => declarations);

  expect(systemDark).toContain("--bg:#0a0a0b");
  expect(systemDark).toContain("--chart:#6b9bff");
  for (const token of systemDark) expect(chosen("dark")).toContain(token);
  expect(chosen("dark")).toContain("color-scheme:dark");
  expect(chosen("light")).toContain("color-scheme:light");
});

it("never requests an icon for an internal site, staging site, IP, or URL path", async () => {
  for (const origin of [env.APP_ORIGIN, env.API_ORIGIN]) {
    for (const value of ["site.local", "staging.example.com", "127.0.0.1", "example.com/secret"]) {
      const response = await SELF.fetch(`${origin}/app/site-icon/${encodeURIComponent(value)}`);
      expect(response.status, value).toBe(404);
    }
  }
});

it("serves round country flags with the dashboard assets", async () => {
  const flag = await SELF.fetch(`${env.APP_ORIGIN}/assets/flags/us.svg`);
  expect(flag.status).toBe(200);
  expect(flag.headers.get("content-type")).toContain("image/svg+xml");
  expect(new TextDecoder().decode(await flag.arrayBuffer())).toContain(
    '<circle cx="256" cy="256" r="256"',
  );
});

it("lets browsers keep only the files whose names change with their content", async () => {
  const html = await (await SELF.fetch(`${env.APP_ORIGIN}/`)).text();
  const paths = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g), ([, path]) => path!);
  expect(paths.some((path) => path.endsWith(".js"))).toBe(true);
  expect(paths.some((path) => path.endsWith(".css"))).toBe(true);
  for (const path of paths) {
    const asset = await SELF.fetch(`${env.APP_ORIGIN}${path}`);
    await asset.arrayBuffer();
    expect(asset.headers.get("cache-control"), path).toBe("public, max-age=31536000, immutable");
  }
  for (const path of ["/", "/assets/flags/us.svg", "/assets/missing-abcd1234.js"]) {
    const response = await SELF.fetch(`${env.APP_ORIGIN}${path}`);
    await response.arrayBuffer();
    expect(response.headers.get("cache-control") ?? "", path).not.toContain("immutable");
  }
});

it("serves the Ownkey favicon on the dashboard and none on the account", async () => {
  const page = await SELF.fetch(`${env.APP_ORIGIN}/`);
  const html = await page.text();
  const icon = /<link rel="icon" href="([^"]+)" type="image\/svg\+xml"/.exec(html)?.[1];
  const touch = /<link rel="apple-touch-icon" href="([^"]+)"/.exec(html)?.[1];

  const svg = await SELF.fetch(new URL(icon ?? "/missing.svg", env.APP_ORIGIN));
  expect(svg.status).toBe(200);
  expect(svg.headers.get("content-type")).toContain("image/svg+xml");
  expect(await svg.text()).toContain("@media (prefers-color-scheme:dark)");

  const png = await SELF.fetch(new URL(touch ?? "/missing.png", env.APP_ORIGIN));
  expect(png.status).toBe(200);
  expect(png.headers.get("content-type")).toContain("image/png");
  const header = new DataView(await png.arrayBuffer());
  expect([header.getUint32(16), header.getUint32(20)]).toEqual([180, 180]);

  const { admin } = await seedSeller("Favicon test seller");
  const brand = await api(admin, "POST", "/v1/brands", {
    name: "Favicon Test",
    slug: "favicon-test",
  });
  expect(brand.status).toBe(200);
  const account = await SELF.fetch(`${env.API_ORIGIN}/account/favicon-test`);
  expect(account.status).toBe(200);
  const accountHtml = await account.text();
  expect(accountHtml).toContain("<!doctype html>");
  expect(accountHtml).not.toContain('rel="icon"');
  expect(accountHtml).not.toContain('rel="apple-touch-icon"');
});

it("serves a public site's icon from the fixed image source and rejects other content", async () => {
  const signature = new Uint8Array([137, 80, 78, 71]);
  const fetchIcon = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(signature, { headers: { "Content-Type": "image/png" } }))
    .mockResolvedValueOnce(
      new Response("<h1>Demo</h1>", { headers: { "Content-Type": "text/html" } }),
    );
  try {
    const icon = await siteIcon("shop.example.com");
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await icon.arrayBuffer())).toEqual(signature);
    const upstream = new URL(String(fetchIcon.mock.calls[0]?.[0]));
    expect(upstream.origin).toBe("https://t3.gstatic.com");
    expect(upstream.searchParams.get("url")).toBe("https://shop.example.com");
    expect(fetchIcon.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect((await siteIcon("shop.example.com")).status).toBe(404);
  } finally {
    fetchIcon.mockRestore();
  }
});

it("gives every chart series token a light value and a dark value for both dark selectors", async () => {
  const css = (await stylesheets(`${env.APP_ORIGIN}/`)).map(({ css }) => css).join("\n");
  const tokens = {
    new: ["#269364", "#0e9a3f"],
    renewal: ["#1b97e2", "#1180b5"],
    upgrade: ["#6a4ce2", "#9887ef"],
    refund: ["#ec4647", "#eb6263"],
    "1": ["#2f6fed", "#6496fd"],
    "2": ["#f47230", "#e76624"],
    "3": ["#00b894", "#00a888"],
    "4": ["#f2a600", "#d28e05"],
    "5": ["#ee7fac", "#e24d8b"],
    other: ["#a1a1aa", "#6b6b73"],
  };
  const block = (selector: RegExp) => {
    const start = css.search(selector);
    expect(start, String(selector)).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf("}", start));
  };
  const light = block(/:root\{[^}]*--series-new/);
  const systemDark = block(/:root:not\(\[data-theme=["']?light["']?\]\)\{[^}]*--series-new/);
  const chosenDark = block(/:root\[data-theme=["']?dark["']?\]\{[^}]*--series-new/);
  for (const [name, [lightValue, darkValue]] of Object.entries(tokens)) {
    expect(light).toContain(`--series-${name}:${lightValue}`);
    expect(systemDark).toContain(`--series-${name}:${darkValue}`);
    expect(chosenDark).toContain(`--series-${name}:${darkValue}`);
  }
});
