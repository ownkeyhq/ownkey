import { eddLegacyAction, eddLegacyCheck } from "@ownkey/core/edd/legacy-contract";
import { z } from "zod";

interface EdgeEnv {
  EDD_LEGACY_ENABLED?: string;
  EDD_LEGACY_ORIGIN?: string;
  EDD_LEGACY_API_ORIGIN?: string;
  EDD_LEGACY_PRODUCTS?: string;
  EDD_LEGACY_PROXY_KEY?: string;
}

const maxBodyBytes = 16_384;
const itemId = z.string().regex(/^[1-9][0-9]{0,15}$/);
const products = z.record(itemId, z.string().regex(/^prd_[0-9a-z]{1,40}$/));

function httpsOrigin(raw: string | undefined): string | null {
  const url = raw && URL.parse(raw);
  return url && url.protocol === "https:" && raw === url.origin ? url.origin : null;
}

function json(body: object, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
  });
}

function failure(status: number): Response {
  return json({ success: false, license: "failed" }, status);
}

async function readForm(request: Request): Promise<{
  bytes: Uint8Array<ArrayBuffer>;
  tooLarge: boolean;
}> {
  const reader = request.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(), tooLarge: false };
  const bytes = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return { bytes: bytes.subarray(0, length), tooLarge: false };
      if (length + value.length > bytes.length) {
        bytes.set(value.subarray(0, bytes.length - length), length);
        // A cloned body's cancellation waits for the original branch to close.
        void reader.cancel().catch(() => {});
        return { bytes, tooLarge: true };
      }
      bytes.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

function hasUpdaterAction(bytes: Uint8Array): boolean {
  const candidates = new URLSearchParams(new TextDecoder().decode(bytes));
  for (const [name, value] of candidates) {
    if (/^edd[_. ]action(?:$|\[)/.test(name) && eddLegacyAction.safeParse(value).success)
      return true;
  }
  return false;
}

function parseForm(bytes: Uint8Array): Map<string, string> {
  const fields = new Map<string, string>();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  for (const pair of text.split("&")) {
    if (!pair) continue;
    const delimiter = pair.indexOf("=");
    const decode = (value: string) => decodeURIComponent(value.replaceAll("+", " "));
    const name = decode(delimiter < 0 ? pair : pair.slice(0, delimiter));
    const value = decode(delimiter < 0 ? "" : pair.slice(delimiter + 1));
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || fields.has(name) || value.includes("\0")) {
      throw new Error("Invalid EDD form");
    }
    fields.set(name, value);
  }
  return fields;
}

const update = z.object({
  new_version: z.string(),
  package: z.string(),
  download_link: z.string(),
});

function updateResponse(data: unknown, apiOrigin: string): Response {
  const result = update.safeParse(data);
  if (!result.success) return failure(502);
  const { new_version, package: link, download_link } = result.data;
  const url = URL.parse(link);
  if (
    link !== download_link ||
    (link !== "" &&
      (!url ||
        link !== `${apiOrigin}${url.pathname}` ||
        !/^\/download\/edd\/v1\.[\w-]{16}\.[\w-]{23,235}$/.test(url.pathname)))
  ) {
    return failure(502);
  }
  return json({ new_version, sections: {}, package: link, download_link });
}

export default {
  async fetch(request: Request, env: EdgeEnv): Promise<Response> {
    const url = new URL(request.url);
    if (
      env.EDD_LEGACY_ENABLED !== "true" ||
      request.method !== "POST" ||
      url.pathname !== "/" ||
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "application/x-www-form-urlencoded"
    ) {
      return fetch(request, { redirect: "manual" });
    }
    const legacyOrigin = httpsOrigin(env.EDD_LEGACY_ORIGIN);
    if (legacyOrigin && url.hostname !== new URL(legacyOrigin).hostname) {
      return fetch(request, { redirect: "manual" });
    }

    let form: Awaited<ReturnType<typeof readForm>>;
    try {
      form = await readForm(request.clone());
    } catch {
      return failure(400);
    }

    if (form.tooLarge) {
      return hasUpdaterAction(form.bytes) ? failure(413) : fetch(request, { redirect: "manual" });
    }

    let fields: Map<string, string>;
    try {
      fields = parseForm(form.bytes);
    } catch {
      return hasUpdaterAction(form.bytes) ? failure(400) : fetch(request, { redirect: "manual" });
    }

    const action = eddLegacyAction.safeParse(fields.get("edd_action"));
    if (!action.success) return fetch(request, { redirect: "manual" });
    const item = fields.get("item_id");
    if (item === undefined || item === "" || item === "0") {
      return fetch(request, { redirect: "manual" });
    }
    if (!itemId.safeParse(item).success) return failure(400);

    try {
      const product = products.parse(JSON.parse(env.EDD_LEGACY_PRODUCTS ?? "{}"))[item];
      if (product === undefined) return fetch(request, { redirect: "manual" });
      if (!legacyOrigin) return failure(503);
      if (url.origin !== legacyOrigin || url.search !== "") return failure(400);
      const apiOrigin = httpsOrigin(env.EDD_LEGACY_API_ORIGIN);
      if (!apiOrigin || apiOrigin === legacyOrigin || !env.EDD_LEGACY_PROXY_KEY) {
        return failure(503);
      }
      const key = fields.get("license")?.trim() ?? "";
      const site_url = fields.get("url")?.trim() ?? "";
      const version = fields.get("version")?.trim();
      const environment = fields.get("environment")?.trim();
      if (
        key.length > 200 ||
        site_url.length > 500 ||
        (version?.length ?? 0) > 80 ||
        (environment?.length ?? 0) > 40
      ) {
        return failure(400);
      }
      const headers = new Headers({
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.EDD_LEGACY_PROXY_KEY}`,
      });
      const ip = request.headers.get("cf-connecting-ip");
      if (ip !== null) headers.set("x-ownkey-client-ip", ip);
      const response = await fetch(`${apiOrigin}/v1/products/${product}/edd-legacy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: action.data, key, site_url, version, environment }),
        redirect: "manual",
      });
      if (response.status !== 200) {
        return failure(response.status === 404 || response.status === 429 ? response.status : 502);
      }

      const data: unknown = await response.json();
      if (action.data === "get_version") return updateResponse(data, apiOrigin);
      if (action.data === "check_license") {
        const checked = eddLegacyCheck.safeParse(data);
        return checked.success ? json(checked.data) : failure(502);
      }
      const expected = action.data === "activate_license" ? "valid" : "deactivated";
      const success = z.object({ success: z.literal(true), license: z.literal(expected) });
      const accepted = success.safeParse(data);
      if (accepted.success) return json(accepted.data);
      if (action.data === "activate_license") {
        const refused = z
          .object({
            success: z.literal(false),
            license: z.literal("invalid"),
            error: z.enum(["missing", "missing_url", "disabled", "expired", "no_activations_left"]),
            expires: z.iso.datetime().optional(),
          })
          .safeParse(data);
        if (refused.success && (refused.data.error !== "expired" || refused.data.expires)) {
          return json(refused.data);
        }
      }
      return failure(502);
    } catch {
      return failure(502);
    }
  },
};
