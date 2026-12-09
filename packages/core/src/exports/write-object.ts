import { toHex } from "../encoding";

const partSize = 5 * 1024 * 1024;
const maxParts = 10_000;
const encoder = new TextEncoder();

export function exportObjectWriter(
  bucket: Pick<R2Bucket, "createMultipartUpload" | "put">,
  key: string,
  contentType: string,
) {
  const buffer = new Uint8Array(partSize);
  const digest = new crypto.DigestStream("SHA-256");
  const digestWriter = digest.getWriter();
  const checksum = digest.digest;
  // Workerd rejects the digest promise when the stream is aborted.
  void checksum.catch(() => {});
  const options = { httpMetadata: { contentType } };
  const parts: R2UploadedPart[] = [];
  let used = 0;
  let upload: R2MultipartUpload | undefined;
  let complete = false;

  async function uploadPart() {
    if (parts.length === maxParts) throw new RangeError("Export exceeds the R2 multipart limit");
    const bytes = buffer.subarray(0, used);
    await digestWriter.write(bytes);
    upload ??= await bucket.createMultipartUpload(key, options);
    const part = await upload.uploadPart(parts.length + 1, bytes);
    parts.push(part);
    used = 0;
  }

  return {
    async write(chunk: string | Uint8Array) {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      for (let offset = 0; offset < bytes.length; ) {
        if (used === partSize) await uploadPart();
        const size = Math.min(bytes.length - offset, partSize - used);
        buffer.set(bytes.subarray(offset, offset + size), used);
        used += size;
        offset += size;
      }
    },
    async finish() {
      if (upload) {
        if (used) await uploadPart();
      } else {
        await digestWriter.write(buffer.subarray(0, used));
      }
      await digestWriter.close();
      const sha256 = toHex(await checksum);
      const object = upload
        ? await upload.complete(parts)
        : await bucket.put(key, buffer.subarray(0, used), options);
      if (!object) throw new Error("Export object was not stored");
      complete = true;
      return { key, bytes: object.size, parts: parts.length || 1, sha256 };
    },
    async abort() {
      await digestWriter.abort().catch(() => {});
      if (upload && !complete) await upload.abort();
    },
  };
}
