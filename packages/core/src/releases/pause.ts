import { log } from "../log";
import { Refusal } from "../ops/registry";

const pauseKey = "_ops/release-file-writes/paused";
const legacyBlockKey = "_ops/release-file-writes/quota-required";
const writerPrefix = "_ops/release-file-writes/active/";

export function directWriterKey(key: string): string | null {
  return key.split("/")[1] === "direct-assets" ? `${writerPrefix}${key}` : null;
}

function paused(options?: ErrorOptions): Refusal {
  return new Refusal(
    "release_uploads_paused",
    "Release file writes are paused. Retry later.",
    503,
    options,
  );
}

async function checkAdmission(files: R2Bucket, enforcement: "legacy" | "quota"): Promise<void> {
  try {
    // Resume installs quota-required before deleting paused. Read in the opposite order.
    if (await files.head(pauseKey)) throw paused();
    if (enforcement === "legacy" && (await files.head(legacyBlockKey))) throw paused();
  } catch (cause) {
    throw cause instanceof Refusal ? cause : paused({ cause });
  }
}

export async function withReleaseFileWrite<T>(
  files: R2Bucket,
  write: () => Promise<T>,
  enforcement: "legacy" | "quota" = "legacy",
): Promise<T> {
  await checkAdmission(files, enforcement);
  const writerKey = `${writerPrefix}${crypto.randomUUID()}`;
  try {
    await files.put(writerKey, "");
  } catch (cause) {
    throw paused({ cause });
  }

  try {
    // Register before the final check so an operator who pauses first can see every admitted writer.
    await checkAdmission(files, enforcement);
    return await write();
  } finally {
    await files.delete(writerKey).catch(() => log("warn", "release_file_writer_cleanup_failed"));
  }
}
