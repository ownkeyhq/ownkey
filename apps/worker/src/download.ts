import {
  checkDownload,
  checkEddDownload,
  contentTypeOf,
  type Downloadable,
  keyModeFor,
  log,
  openEddDownloadGrant,
  Refusal,
  readArchivedReceipt,
  testPurchaseRefusal,
  verifyDownload,
  wasReplaced,
} from "@ownkey/core";
import { captureException } from "@sentry/cloudflare";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { type AppEnv, connectionIp, rateLimit, refusal, secretsOf } from "./context";

const forbidden = () => new Refusal("forbidden", "This download link is not valid", 403);
type Access = Awaited<ReturnType<typeof checkDownload>>;

function disposition(filename: string): string {
  const ascii = filename.replace(/[^A-Za-z0-9._-]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function download(c: Context<AppEnv>) {
  return deliver(c, "signed", async (token, now) => {
    const verdict = await verifyDownload(
      secretsOf(c.env).downloadHmacKey,
      token,
      Math.floor(now.getTime() / 1000),
    );
    if (!verdict.ok) throw forbidden();
    const { assetId, licenseId } = verdict.claim;
    return {
      access: await checkDownload(drizzle(c.env.DB), assetId, licenseId, now, {
        keyMode: keyModeFor(c.env.ENVIRONMENT),
      }),
      buyer: licenseId,
    };
  });
}

export function eddDownload(c: Context<AppEnv>) {
  return deliver(c, "edd", async (token, now) => {
    const grant = await openEddDownloadGrant(secretsOf(c.env).credentialsKey, token);
    if (!grant) throw forbidden();
    return {
      access: await checkEddDownload(drizzle(c.env.DB), grant, now, {
        keyMode: keyModeFor(c.env.ENVIRONMENT),
      }),
      buyer: grant.activationId,
    };
  });
}

export async function receiptDownload(c: Context<AppEnv>) {
  c.header("Cache-Control", "private, no-store");
  try {
    const object = await readArchivedReceipt(
      c.env.FILES,
      secretsOf(c.env).downloadHmacKey,
      c.req.param("token") ?? "",
      new Date(),
    );
    return new Response(object.body, {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": "application/pdf",
        "Content-Disposition": 'inline; filename="receipt.pdf"',
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof Refusal) return refusal(c, error);
    throw error;
  }
}

export async function deliver(
  c: Context<AppEnv>,
  route: "signed" | "edd" | "native",
  authorize: (token: string, now: Date) => Promise<{ access: Access; buyer: string | null }>,
) {
  if (route === "edd") c.header("Cache-Control", "private, no-store");
  const head = c.req.raw.method === "HEAD";
  const requestedRange = c.req.header("range");
  let attribution: Access["attribution"];
  let status = 500;
  let phase = "authorization";

  try {
    const { access, buyer } = await authorize(c.req.param("token") ?? "", new Date());
    attribution = access.attribution;
    if (!access.ok) throw access.denial === "test_purchase" ? testPurchaseRefusal() : forbidden();

    phase = "rate-limit";
    const ip = connectionIp(c);
    if (
      !head &&
      ip &&
      !(await rateLimit(c.env, "download", `${route}/${ip}/${access.asset.assetId}/${buyer ?? ""}`))
    ) {
      c.header("Retry-After", "60");
      c.header("Cache-Control", "private, no-store");
      throw new Refusal("rate_limited", "Too many requests; try again in a minute", 429);
    }

    phase = "storage";
    const response = await serveDownload(c, access.asset, head, requestedRange);
    status = response.status;
    return response;
  } catch (error) {
    if (error instanceof Refusal) {
      status = error.status;
      return refusal(c, error);
    }
    captureException(error, { tags: { operation: "download", stage: phase } });
    log("error", "download delivery failed", { phase, route });
    return c.json({ error: { code: "internal", message: "Internal error" } }, 500);
  } finally {
    try {
      const index = attribution
        ? await sellerMetricIndex(c.env.DOWNLOAD_HMAC_KEY, attribution.sellerId)
        : "unattributed";
      c.env.DELIVERY_METRICS.writeDataPoint({
        indexes: [index],
        blobs: [route, head ? "HEAD" : "GET", requestedRange === undefined ? "plain" : "range"],
        doubles: [status, attribution?.monthlyThreshold ?? 0],
      });
    } catch {
      log("warn", "download metrics unavailable");
    }
  }
}

async function sellerMetricIndex(secret: string, sellerId: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    {
      name: "HMAC",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`ownkey:delivery:${sellerId}`),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

function missingFile() {
  log("error", "asset object missing from R2");
  return new Refusal("not_found", "The file is missing", 404);
}

async function serveDownload(
  c: Context<AppEnv>,
  asset: Downloadable,
  head: boolean,
  requestedRange: string | undefined,
) {
  const range = head ? null : /^bytes=(\d*)-(\d*)$/i.exec(requestedRange ?? "");
  const ifRange = c.req.header("if-range");
  // Without If-Range the client may hold part of the file this one replaced.
  const unsafe = ifRange === undefined && wasReplaced(asset);
  if (unsafe && !head && requestedRange && !/^bytes=0+-\d*$/i.test(requestedRange)) {
    // wget joins its part to a 200 as well, so only an error keeps the two files apart.
    const message = "This file was replaced. Download it from the start, or resume with If-Range";
    return c.json({ error: { code: "file_replaced", message } }, 428, {
      "Cache-Control": "private, no-store",
    });
  }
  if (range && (range[1] || range[2]) && !unsafe) {
    const metadata = await c.env.FILES.head(asset.r2Key);
    if (!metadata || metadata.customMetadata?.retired === "true") throw missingFile();
    if (ifRange === undefined || ifRange === metadata.httpEtag) {
      const size = metadata.size;
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (start > end) {
        return new Response(null, {
          status: 416,
          headers: {
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, no-store",
            "Content-Range": `bytes */${size}`,
          },
        });
      }
      const length = end - start + 1;
      const object = await c.env.FILES.get(asset.r2Key, {
        range: { offset: start, length },
        onlyIf: { etagMatches: metadata.etag },
      });
      if (!object || object.customMetadata?.retired === "true") throw missingFile();
      if ("body" in object) {
        const headers = downloadHeaders(asset, object, length);
        headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
        return new Response(object.body, { status: 206, headers });
      }
    }
  }

  if (head) {
    const metadata = await c.env.FILES.head(asset.r2Key);
    if (!metadata || metadata.customMetadata?.retired === "true") throw missingFile();
    return new Response(null, { headers: downloadHeaders(asset, metadata, metadata.size) });
  }
  const object = await c.env.FILES.get(asset.r2Key);
  if (!object || object.customMetadata?.retired === "true") throw missingFile();
  return new Response(object.body, {
    headers: downloadHeaders(asset, object, object.size),
  });
}

function downloadHeaders(asset: Downloadable, object: R2Object, length: number) {
  return new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": contentTypeOf(asset.filename),
    "Content-Length": String(length),
    "Content-Disposition": disposition(asset.filename),
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Checksum-Sha256": asset.sha256,
    ETag: object.httpEtag,
  });
}
