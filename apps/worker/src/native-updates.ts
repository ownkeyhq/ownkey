import { bearerKey, nativeUpdate, Refusal } from "@ownkey/core";
import type { Context } from "hono";
import { html } from "hono/html";
import { type AppEnv, publicOpContext, refusal } from "./context";
import { deliver } from "./download";

type Feed = Extract<Awaited<ReturnType<typeof nativeUpdate>>, { kind: "feed" }>;

function appcast(c: Context<AppEnv>, update: Feed | null) {
  const item =
    update &&
    html`<item>
    <title>Version ${update.file.version}</title>
    <sparkle:version>${update.file.sparkleVersion}</sparkle:version>
    <sparkle:shortVersionString>${update.file.version}</sparkle:shortVersionString>
    <pubDate>${new Date(update.file.releasedAt).toUTCString()}</pubDate>
    <description sparkle:format="plain-text">${update.notes.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")}</description>
    <enclosure url="${update.url}" sparkle:edSignature="${update.file.sparkleSignature}" length="${update.file.size}" type="application/octet-stream" />
  </item>`;
  const xml = html`<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel><title>Updates</title>${item}</channel>
</rss>`;
  return c.body(String(xml), 200, { "Content-Type": "application/rss+xml; charset=utf-8" });
}

function electronChannel({ file, url, notes }: Feed) {
  const quote = JSON.stringify;
  return `version: ${quote(file.version)}
files:
  - url: ${quote(url)}
    sha512: ${quote(file.electronSha512)}
    size: ${file.size}
path: ${quote(url)}
sha512: ${quote(file.electronSha512)}
releaseDate: ${quote(file.releasedAt)}
releaseNotes: ${quote(notes)}
`;
}

export async function nativeUpdates(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  try {
    // Native clients send the same headers for both requests. Do not hand them another origin.
    if (new URL(c.req.url).origin !== c.env.API_ORIGIN) return c.notFound();
    const feed = c.req.param("feed") ?? "";
    const proof = c.req.param("proof");
    const update = await nativeUpdate(publicOpContext(c), {
      productId: c.req.param("product_id") ?? "",
      platform: c.req.param("platform") ?? "",
      arch: c.req.param("arch") ?? "",
      feed,
      currentVersion: c.req.query("current_version"),
      token: bearerKey(c.req.header("Authorization")) ?? "",
      fingerprint: c.req.header("X-Ownkey-Fingerprint") ?? "",
      ...(proof === undefined
        ? {}
        : {
            download: {
              proof,
              expires: c.req.param("expires") ?? "",
              filename: c.req.param("filename") ?? "",
            },
          }),
    });
    if (!update) {
      if (feed === "tauri.json") return c.body(null, 204);
      if (feed === "appcast.xml") return appcast(c, null);
      return c.notFound();
    }

    if (update.kind === "download") {
      return deliver(c, "native", async () => update);
    }
    const { file } = update;
    switch (update.format) {
      case "sparkle":
        return appcast(c, update);
      case "tauri":
        return c.json({
          version: file.version,
          notes: update.notes,
          pub_date: file.releasedAt,
          url: update.url,
          signature: file.tauriSignature,
        });
      case "electron":
        return c.body(electronChannel(update), 200, {
          "Content-Type": "application/yaml; charset=utf-8",
        });
    }
  } catch (error) {
    if (error instanceof Refusal) return refusal(c, error);
    throw error;
  }
}
