import { fromBase64, fromBase64Url, toBase64Url } from "../encoding";

export function isCredentialsKey(secret: string): boolean {
  return fromBase64(secret)?.length === 32;
}

async function importKey(secret: string): Promise<CryptoKey> {
  const raw = fromBase64(secret);
  if (raw === null || raw.length !== 32)
    throw new Error("CREDENTIALS_KEY must be 32 bytes in base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(secret: string, plaintext: string, context: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) },
    await importKey(secret),
    new TextEncoder().encode(plaintext),
  );
  return `v1.${toBase64Url(iv)}.${toBase64Url(sealed)}`;
}

export async function open(secret: string, box: string, context: string): Promise<string> {
  const [version, ivText, sealedText] = box.split(".");
  const iv = fromBase64Url(ivText ?? "");
  const sealed = fromBase64Url(sealedText ?? "");
  if (version !== "v1" || iv === null || sealed === null) throw new Error("malformed sealed value");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) },
    await importKey(secret),
    sealed,
  );
  return new TextDecoder().decode(plain);
}
