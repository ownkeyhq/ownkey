import { fromBase64Url, toBase64Url } from "../encoding";

export const downloadLinkSeconds = 60 * 60;

interface DownloadClaim {
  assetId: string;
  licenseId: string | null;
  expiresAt: number;
}

const idShape = /^[a-z]{3}_[0-9a-z]{1,40}$/;

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

export async function signDownload(secret: string, claim: DownloadClaim): Promise<string> {
  const payload = toBase64Url(
    new TextEncoder().encode(JSON.stringify([claim.assetId, claim.licenseId, claim.expiresAt])),
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret, "sign"),
    new TextEncoder().encode(payload),
  );
  return `${payload}.${toBase64Url(mac)}`;
}

type DownloadVerdict =
  | { ok: true; claim: DownloadClaim }
  | { ok: false; reason: "malformed" | "signature" }
  | { ok: false; reason: "expired"; claim: DownloadClaim };

export async function verifyDownload(
  secret: string,
  token: string,
  nowSeconds: number,
): Promise<DownloadVerdict> {
  if (token.length > 400) return { ok: false, reason: "malformed" };
  const [payload, macText, extra] = token.split(".");
  if (!payload || !macText || extra !== undefined) return { ok: false, reason: "malformed" };
  const mac = fromBase64Url(macText);
  if (mac === null || mac.length !== 32) return { ok: false, reason: "malformed" };
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret, "verify"),
    mac,
    new TextEncoder().encode(payload),
  );
  if (!valid) return { ok: false, reason: "signature" };
  const bytes = fromBase64Url(payload);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array()));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return { ok: false, reason: "malformed" };
  const [assetId, licenseId, expiresAt] = parsed as unknown[];
  if (typeof assetId !== "string" || !idShape.test(assetId))
    return { ok: false, reason: "malformed" };
  if (licenseId !== null && (typeof licenseId !== "string" || !idShape.test(licenseId))) {
    return { ok: false, reason: "malformed" };
  }
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    return { ok: false, reason: "malformed" };
  }
  const claim = { assetId, licenseId, expiresAt };
  if (expiresAt <= nowSeconds || expiresAt > nowSeconds + downloadLinkSeconds) {
    return { ok: false, reason: "expired", claim };
  }
  return { ok: true, claim };
}
