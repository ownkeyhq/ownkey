import { sha256Hex } from "../../encoding";
import type { OpContext } from "../../ops/context";
import { Refusal, type Upload } from "../../ops/registry";
import { storedSha256 } from "../../releases/store";

const snapshotBytes = 10 * 1024 * 1024;

type SnapshotContext = Pick<OpContext, "auth" | "files" | "now">;

export interface EddSnapshotRef {
  id: string;
  sellerId: string;
  connectionId: string;
  expiresAt: string;
}

export interface EddSnapshotContent {
  size: number;
  sha256: string;
}

type SnapshotIdentity = Omit<EddSnapshotRef, "expiresAt">;

function assertSnapshotAccess(ctx: SnapshotContext, ref: EddSnapshotRef): void {
  if (ctx.auth.scope !== "admin") {
    throw new Refusal("forbidden", "An admin key is required for EDD imports", 403);
  }
  if (ctx.auth.sellerId !== ref.sellerId || !(Date.parse(ref.expiresAt) > ctx.now().getTime())) {
    throw new Refusal("not_found", "No available EDD snapshot", 404);
  }
}

function snapshotStorageKey(ref: SnapshotIdentity): string {
  return ["edd-snapshots", ref.sellerId, ref.connectionId, ref.id]
    .map(encodeURIComponent)
    .join("/");
}

export async function removeEddSnapshot(files: R2Bucket, ref: SnapshotIdentity): Promise<void> {
  await files.delete(snapshotStorageKey(ref));
}

function invalidSnapshot() {
  return new Refusal("invalid_input", "The EDD snapshot is not valid UTF-8", 400);
}

function changedSnapshot() {
  return new Refusal("snapshot_changed", "The stored EDD snapshot does not match the import", 409);
}

async function readBytes(upload: Upload): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(upload.length) || upload.length < 1) {
    throw new Refusal("invalid_input", "Send a nonempty EDD snapshot", 400);
  }
  if (upload.length > snapshotBytes) {
    throw new Refusal("too_large", "The EDD snapshot exceeds the upload limit", 413);
  }

  const bytes = new Uint8Array(upload.length);
  const reader = upload.stream.getReader();
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if (size + next.value.byteLength > bytes.length) throw invalidLength();
      bytes.set(next.value, size);
      size += next.value.byteLength;
    }
    if (size !== bytes.length) throw invalidLength();
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function invalidLength() {
  return new Refusal("invalid_input", "The body does not match its Content-Length", 400);
}

function decode(bytes: Uint8Array<ArrayBuffer>): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw invalidSnapshot();
  }
}

export async function storeEddSnapshot(
  ctx: SnapshotContext,
  ref: EddSnapshotRef,
  upload: Upload,
): Promise<EddSnapshotContent> {
  assertSnapshotAccess(ctx, ref);
  if (upload.contentEncoding !== undefined && upload.contentEncoding.toLowerCase() !== "identity") {
    throw new Refusal("invalid_input", "Send the EDD snapshot without content encoding", 400);
  }
  const key = snapshotStorageKey(ref);
  const bytes = await readBytes(upload);
  decode(bytes);
  const sha256 = await sha256Hex(bytes);
  assertSnapshotAccess(ctx, ref);
  const stored = await ctx.files.put(key, bytes, {
    onlyIf: new Headers({ "If-None-Match": "*" }),
    httpMetadata: { contentType: "application/json" },
    sha256,
  });
  if (stored === null && (await storedSha256(ctx.files, key)) !== sha256) {
    throw changedSnapshot();
  }
  return { size: bytes.length, sha256 };
}

export async function readEddSnapshot(
  ctx: SnapshotContext,
  ref: EddSnapshotRef,
  content: EddSnapshotContent,
): Promise<string> {
  assertSnapshotAccess(ctx, ref);
  const object = await ctx.files.get(snapshotStorageKey(ref));
  if (!object) throw new Refusal("not_found", "No available EDD snapshot", 404);
  if (object.size !== content.size || object.size < 1 || object.size > snapshotBytes) {
    await object.body.cancel().catch(() => {});
    throw changedSnapshot();
  }

  const bytes = await readBytes({ length: object.size, stream: object.body });
  if ((await sha256Hex(bytes)) !== content.sha256) throw changedSnapshot();
  const text = decode(bytes);
  assertSnapshotAccess(ctx, ref);
  return text;
}
