import { toHex } from "../encoding";

export interface DirectUploadSigner {
  account: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function uploadOrigin(account: string) {
  return `https://${account}.r2.cloudflarestorage.com`;
}

const utf8 = new TextEncoder();

async function hmac(key: BufferSource, value: string) {
  const secret = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", secret, utf8.encode(value));
}

export async function signR2Request(
  signer: DirectUploadSigner,
  key: string,
  method: "PUT" | "GET" | "DELETE",
  at: Date,
  expires: number,
  requestHeaders: Record<string, string> = {},
) {
  const url = new URL(
    `/${signer.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`,
    uploadOrigin(signer.account),
  );
  const date = at.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const scope = `${day}/auto/s3/aws4_request`;
  const headers = Object.entries({ ...requestHeaders, host: url.host }).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const signed = headers.map(([name]) => name).join(";");
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Content-Sha256", "UNSIGNED-PAYLOAD"],
    ["X-Amz-Credential", `${signer.accessKeyId}/${scope}`],
    ["X-Amz-Date", date],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", signed],
  ]
    .map(([name, value]) => `${name}=${encodeURIComponent(value ?? "")}`)
    .join("&");
  const request = [
    method,
    url.pathname,
    query,
    ...headers.map(([name, value]) => `${name}:${value}`),
    "",
    signed,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const digest = toHex(await crypto.subtle.digest("SHA-256", utf8.encode(request)));
  const signingKey = await hmac(
    await hmac(
      await hmac(await hmac(utf8.encode(`AWS4${signer.secretAccessKey}`), day), "auto"),
      "s3",
    ),
    "aws4_request",
  );
  const signature = toHex(await hmac(signingKey, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${digest}`));
  url.search = `${query}&X-Amz-Signature=${signature}`;
  return url.href;
}

export async function signUpload(
  signer: DirectUploadSigner,
  key: string,
  at: Date,
  expires: number,
  size: number,
  contentType: string,
) {
  const headers = { "content-type": contentType, "if-none-match": "*" as const };
  return {
    url: await signR2Request(signer, key, "PUT", at, expires, {
      ...headers,
      "content-length": String(size),
    }),
    headers,
  };
}
