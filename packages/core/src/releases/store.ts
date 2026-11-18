import { toHex } from "../encoding";
import { Refusal, type Upload } from "../ops/registry";

interface Stored {
  sha256: string;
  size: number;
  written: boolean;
}

async function digestOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const digest = new crypto.DigestStream("SHA-256");
  await stream.pipeTo(digest);
  return toHex(await digest.digest);
}

// R2 answers null when If-None-Match: * finds an object and may leave the body unread.
export async function putOnce(
  files: R2Bucket,
  key: string,
  upload: Upload,
  contentType: string,
): Promise<Stored> {
  const digest = new crypto.DigestStream("SHA-256");
  const writer = digest.getWriter();
  let size = 0;
  const body = upload.stream
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          size += chunk.byteLength;
          await writer.write(chunk);
          controller.enqueue(chunk);
        },
        async flush() {
          await writer.close();
        },
      }),
    )
    .pipeThrough(new FixedLengthStream(upload.length));
  let put: R2Object | null;
  try {
    put = await files.put(key, body, {
      onlyIf: new Headers({ "If-None-Match": "*" }),
      httpMetadata: { contentType },
    });
  } catch (error) {
    await writer.abort(error).catch(() => {});
    if (size !== upload.length) {
      throw new Refusal("invalid_input", "The body does not match its Content-Length", 400);
    }
    throw error;
  }
  if (put === null) await body.pipeTo(new WritableStream()).catch(() => {});
  if (size !== upload.length) {
    throw new Refusal("invalid_input", "The body does not match its Content-Length", 400);
  }
  return { sha256: toHex(await digest.digest), size, written: put !== null };
}

export async function storedSha256(files: R2Bucket, key: string): Promise<string | null> {
  const existing = await files.get(key);
  return existing === null ? null : digestOf(existing.body);
}
