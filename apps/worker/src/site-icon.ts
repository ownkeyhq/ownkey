import { faviconDomain } from "@ownkey/core";

const types = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/x-icon"]);

export async function siteIcon(value: string): Promise<Response> {
  const host = faviconDomain(value);
  const unavailable = () =>
    new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=300" } });
  if (!host) return unavailable();

  const upstream = new URL("https://t3.gstatic.com/faviconV2");
  upstream.search = new URLSearchParams({
    client: "SOCIAL",
    type: "FAVICON",
    url: `https://${host}`,
    size: "32",
  }).toString();

  try {
    const response = await fetch(upstream, {
      redirect: "manual",
      signal: AbortSignal.timeout(2500),
    });
    const type = response.headers.get("content-type")?.split(";")[0];
    if (response.ok && type && types.has(type)) {
      return new Response(response.body, {
        headers: {
          "Cache-Control": "public, max-age=86400",
          "Content-Type": type,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    await response.body?.cancel();
  } catch {
    return unavailable();
  }
  return unavailable();
}
