import { fromBase64 } from "../../encoding";

const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" };
const utf8 = new TextEncoder();

export async function importPaddleClassicPublicKey(pem: string) {
  const match = /^-----BEGIN PUBLIC KEY-----([\s\S]+)-----END PUBLIC KEY-----$/.exec(pem.trim());
  const der = fromBase64(match?.[1]?.replace(/\s/g, "") ?? "");
  if (!der?.length) throw new Error("Invalid Paddle Classic public key");
  return crypto.subtle.importKey("spki", der, rsa, false, ["verify"]);
}

function phpString(value: string) {
  return `s:${utf8.encode(value).length}:"${value}";`;
}

export async function authenticatePaddleClassic(raw: string, publicKey: string) {
  const form = new URLSearchParams(raw);
  const fields = new Map<string, string>();
  for (const [key, value] of form) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || fields.has(key)) return null;
    fields.set(key, value);
  }
  const signature = fromBase64(fields.get("p_signature") ?? "");
  if (!signature?.length) return null;
  fields.delete("p_signature");

  const entries = [...fields.keys()]
    .sort()
    .map((key) => phpString(key) + phpString(fields.get(key) ?? ""));
  const data = utf8.encode(`a:${entries.length}:{${entries.join("")}}`);
  try {
    const key = await importPaddleClassicPublicKey(publicKey);
    if (await crypto.subtle.verify(rsa, key, signature, data)) return Object.fromEntries(fields);
  } catch {
    return null;
  }
  return null;
}
