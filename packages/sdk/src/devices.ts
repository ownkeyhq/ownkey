import type { Fetch, Output } from "./client.ts";

export type DeviceClient = ReturnType<typeof createDeviceClient>;
export type DeviceChallenge = Output<"devices.start">;
export type DeviceSession = Output<"devices.poll">;
export type DeviceAccess = Output<"devices.check">;
type Entitlement = Omit<DeviceAccess, "offline_license">;

export interface OfflineLicense extends Entitlement {
  v: 1;
  fingerprint_hash: string;
  iat: number;
  exp: number;
}

export class DeviceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DeviceError";
    this.status = status;
    this.code = code;
  }

  get pending(): boolean {
    return this.status === 409 && this.code === "authorization_pending";
  }
}

export interface DeviceClientOptions {
  baseUrl: string;
  productId: string;
  fingerprint: string;
  fetch?: Fetch;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function validEntitlement(value: JsonObject, productId: string): boolean {
  return (
    value.product_id === productId &&
    nonempty(value.plan_id) &&
    nonempty(value.instance_id) &&
    Array.isArray(value.features) &&
    value.features.every(nonempty) &&
    typeof value.trial === "boolean" &&
    (value.paid_until === null
      ? !value.trial
      : nonempty(value.paid_until) && Number.isFinite(Date.parse(value.paid_until)))
  );
}

/** One request per call. The app controls polling, storage and any offline policy. */
export function createDeviceClient({
  baseUrl,
  productId,
  fingerprint,
  fetch: send = fetch,
}: DeviceClientOptions) {
  if (!nonempty(productId) || productId === "." || productId === ".." || !nonempty(fingerprint)) {
    throw new TypeError("A product ID and installation fingerprint are required");
  }
  const base = new URL(
    `${baseUrl.replace(/\/+$/, "")}/v1/products/${encodeURIComponent(productId)}/devices`,
  );

  async function post<T extends JsonObject>(
    action: string,
    fields: Record<string, string>,
    valid: (body: JsonObject) => body is T,
  ): Promise<T> {
    const init: RequestInit & { credentials: "omit"; referrerPolicy: "no-referrer" } = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fingerprint, ...fields }),
      credentials: "omit",
      redirect: "manual",
      referrerPolicy: "no-referrer",
    };
    let response: Response;
    try {
      response = await send(`${base}/${action}`, init);
    } catch {
      throw new DeviceError(0, "network", "Could not reach Ownkey");
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const error = isObject(body) && isObject(body.error) ? body.error : undefined;
      throw new DeviceError(
        response.status,
        nonempty(error?.code) ? error.code : `http_${response.status}`,
        nonempty(error?.message) ? error.message : "Ownkey refused the request",
      );
    }
    if (!isObject(body) || !valid(body)) {
      throw new DeviceError(response.status, "invalid_response", "Invalid device response");
    }
    return body;
  }

  function session(body: JsonObject): body is DeviceSession {
    return nonempty(body.device_token) && nonempty(body.instance_id);
  }

  return {
    start: () =>
      post(
        "start",
        {},
        (body): body is DeviceChallenge =>
          nonempty(body.user_code) &&
          nonempty(body.device_code) &&
          nonempty(body.verification_uri) &&
          nonempty(body.expires_at) &&
          Number.isFinite(Date.parse(body.expires_at)) &&
          integer(body.interval) &&
          body.interval > 0,
      ),
    poll: (deviceCode: string) => post("poll", { device_code: deviceCode }, session),
    activate: (key: string) => post("activate", { key }, session),
    check: (deviceToken: string) =>
      post(
        "check",
        { device_token: deviceToken },
        (body): body is DeviceAccess =>
          validEntitlement(body, productId) &&
          (body.offline_license === null || nonempty(body.offline_license)),
      ),
    deactivate: (deviceToken: string) =>
      post(
        "deactivate",
        { device_token: deviceToken },
        (body): body is { deactivated: true } => body.deactivated === true,
      ),
  };
}

export interface OfflineContext {
  /** Raw 32-byte Ed25519 public key pinned by the app, encoded as unpadded base64url. */
  publicKey: string;
  productId: string;
  instanceId: string;
  fingerprint: string;
  /** Unix seconds; defaults to the current time. */
  now?: number;
}

function decode(value: string) {
  const encoded = value.replaceAll("-", "+").replaceAll("_", "/");
  const bytes = atob(encoded);
  if (/[+/=]/.test(value) || btoa(bytes).replace(/=+$/, "") !== encoded) {
    throw new TypeError("Expected unpadded base64url");
  }
  return Uint8Array.from(bytes, (byte) => byte.charCodeAt(0));
}

function validClaims(value: unknown, productId: string): value is OfflineLicense {
  return (
    isObject(value) &&
    value.v === 1 &&
    validEntitlement(value, productId) &&
    integer(value.iat) &&
    integer(value.exp) &&
    nonempty(value.fingerprint_hash)
  );
}

/** Verify the original signed bytes without contacting Ownkey or consulting a key from the response. */
export async function verifyOfflineLicense(
  license: string,
  {
    publicKey,
    productId,
    instanceId,
    fingerprint,
    now = Math.floor(Date.now() / 1000),
  }: OfflineContext,
): Promise<OfflineLicense> {
  const invalid = new DeviceError(
    0,
    "invalid_offline_license",
    "Offline license is invalid or expired",
  );
  const parts = license.split(".");
  const [payload, signature] = parts;
  if (
    parts.length !== 2 ||
    !payload ||
    signature?.length !== 86 ||
    publicKey?.length !== 43 ||
    !nonempty(productId) ||
    !nonempty(fingerprint)
  ) {
    throw invalid;
  }
  const utf8 = new TextEncoder();
  let claims: unknown;
  try {
    const key = await crypto.subtle.importKey("raw", decode(publicKey), "Ed25519", false, [
      "verify",
    ]);
    if (!(await crypto.subtle.verify("Ed25519", key, decode(signature), utf8.encode(payload)))) {
      throw invalid;
    }
    claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(payload)));
  } catch {
    throw invalid;
  }
  if (
    !validClaims(claims, productId) ||
    claims.instance_id !== instanceId ||
    !integer(now) ||
    now < claims.iat ||
    now >= claims.exp ||
    claims.exp - claims.iat > 30 * 86400 ||
    (claims.paid_until !== null && claims.exp * 1000 > Date.parse(claims.paid_until))
  ) {
    throw invalid;
  }
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode(`${instanceId}:${fingerprint}`));
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (claims.fingerprint_hash !== hash) throw invalid;
  return claims;
}
