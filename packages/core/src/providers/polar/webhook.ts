import { fromBase64 } from "../../encoding";

// Standard Webhooks: HMAC-SHA256 over "<webhook-id>.<webhook-timestamp>.<body>", sent as
// "v1,<base64>" entries separated by spaces. A "whsec_" secret is the base64 of the key (what
// Polar's endpoints return, uses_standard_webhook_signature true); any other secret string is
// the key's bytes, as Polar's SDK signs with its older secrets.
export const toleranceSeconds = 300;

function keyBytes(secret: string): Uint8Array {
  if (secret.startsWith("whsec_")) {
    const key = fromBase64(secret.slice(6));
    if (key !== null && key.length > 0) return key;
  }
  return new TextEncoder().encode(secret);
}

export interface WebhookHeaders {
  id: string;
  timestamp: string;
  signature: string;
}

export async function verifyStandardWebhook(
  secret: string,
  headers: WebhookHeaders,
  raw: string,
  now: Date,
): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(headers.id)) return false;
  if (!/^\d{1,12}$/.test(headers.timestamp)) return false;
  const sent = Number(headers.timestamp);
  if (Math.abs(now.getTime() / 1000 - sent) > toleranceSeconds) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const content = new TextEncoder().encode(`${headers.id}.${headers.timestamp}.${raw}`);
  for (const entry of headers.signature.split(" ").slice(0, 10)) {
    const [version, value] = entry.split(",", 2);
    if (version !== "v1" || value === undefined) continue;
    const mac = fromBase64(value);
    if (mac === null || mac.length !== 32) continue;
    if (await crypto.subtle.verify("HMAC", key, mac, content)) return true;
  }
  return false;
}

export async function signStandardWebhook(
  secret: string,
  id: string,
  timestamp: number,
  raw: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${raw}`),
  );
  let binary = "";
  for (const byte of new Uint8Array(mac)) binary += String.fromCharCode(byte);
  return `v1,${btoa(binary)}`;
}
