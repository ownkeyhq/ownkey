import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../../packages/core/src/encoding";
import {
  type EddSnapshotRef,
  readEddSnapshot,
  storeEddSnapshot,
} from "../../../packages/core/src/providers/edd/snapshot";

const ref: EddSnapshotRef = {
  id: "imp_snapshot",
  sellerId: "sel_source",
  connectionId: "con_edd",
  expiresAt: "2026-12-01T00:00:00.000Z",
};
const context = {
  auth: { sellerId: ref.sellerId, apiKeyId: "fixture", scope: "admin" as const },
  files: env.FILES,
  now: () => new Date("2026-11-30T01:00:00.000Z"),
};
const snapshot = JSON.stringify({ snapshot: "žluťoučký", products: [], customers: [] });

function file(text: string | Uint8Array<ArrayBuffer>) {
  const body = new Blob([text]);
  return { stream: body.stream(), length: body.size };
}

describe("Private EDD snapshot storage", () => {
  it("accepts exact replays and keeps the original bytes when the same job gets different data", async () => {
    const [first, replay] = await Promise.all([
      storeEddSnapshot(context, ref, file(snapshot)),
      storeEddSnapshot(context, ref, file(snapshot)),
    ]);
    expect(first).toEqual({ sha256: await sha256Hex(snapshot), size: file(snapshot).length });
    expect(replay).toEqual(first);
    await expect(storeEddSnapshot(context, ref, file("changed"))).rejects.toMatchObject({
      code: "snapshot_changed",
      status: 409,
    });
    expect(await readEddSnapshot(context, ref, first)).toBe(snapshot);
  });

  it("rejects reads across tenants, expired jobs and read-only keys", async () => {
    const owned = { ...ref, id: "imp_access" };
    const content = await storeEddSnapshot(context, owned, file(snapshot));
    await expect(
      readEddSnapshot(
        { ...context, auth: { ...context.auth, sellerId: "sel_other" } },
        owned,
        content,
      ),
    ).rejects.toMatchObject({ status: 404 });
    const expired = { ...context, now: () => new Date(owned.expiresAt) };
    await expect(readEddSnapshot(expired, owned, content)).rejects.toMatchObject({ status: 404 });
    await expect(storeEddSnapshot(expired, owned, file(snapshot))).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      readEddSnapshot({ ...context, auth: { ...context.auth, scope: "read" } }, owned, content),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      readEddSnapshot(context, { ...owned, connectionId: "con_other" }, content),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      readEddSnapshot(context, { ...owned, expiresAt: "invalid" }, content),
    ).rejects.toMatchObject({ status: 404 });
    expect(await readEddSnapshot(context, owned, content)).toBe(snapshot);
  });

  it("rejects a read started before expiry whose R2 request sees a late PUT", async () => {
    const owned = { ...ref, id: "imp_late_read" };
    const key = `edd-snapshots/${owned.sellerId}/${owned.connectionId}/${owned.id}`;
    let signal = () => {};
    const entered = new Promise<void>((resolve) => {
      signal = resolve;
    });
    let proceed = () => {};
    const resume = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const files = new Proxy(env.FILES, {
      get(target, property) {
        if (property === "get") {
          return async (key: string) => {
            signal();
            await resume;
            return target.get(key);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const deadline = Date.parse(owned.expiresAt);
    let time = deadline - 1;
    const pending = readEddSnapshot({ ...context, files, now: () => new Date(time) }, owned, {
      size: file(snapshot).length,
      sha256: await sha256Hex(snapshot),
    });
    const denied = expect(pending).rejects.toMatchObject({ status: 404 });
    await entered;
    time = deadline;
    await env.FILES.put(key, snapshot);
    proceed();
    await denied;
  });

  it("does not send a PUT when the upload body finishes at the deadline", async () => {
    const owned = { ...ref, id: "imp_late_body" };
    const deadline = Date.parse(owned.expiresAt);
    let time = deadline - 1;
    const bytes = new TextEncoder().encode(snapshot);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        time = deadline;
        controller.enqueue(bytes);
        controller.close();
      },
    });
    await expect(
      storeEddSnapshot({ ...context, now: () => new Date(time) }, owned, {
        length: bytes.length,
        stream,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      await env.FILES.head(`edd-snapshots/${owned.sellerId}/${owned.connectionId}/${owned.id}`),
    ).toBeNull();
  });

  it("refuses over-limit and mismatched lengths without making the snapshot readable", async () => {
    const body = file(snapshot);
    const missing = { ...ref, id: "imp_missing" };
    await expect(
      storeEddSnapshot(context, missing, { ...body, length: 10 * 1024 * 1024 + 1 }),
    ).rejects.toMatchObject({ status: 413 });
    await expect(
      storeEddSnapshot(context, missing, { ...body, length: body.length + 1 }),
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      readEddSnapshot(context, missing, { size: body.length, sha256: await sha256Hex(snapshot) }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("detects an unexpected digest and rejects invalid UTF-8 without exposing the bytes", async () => {
    const owned = { ...ref, id: "imp_digest" };
    const content = await storeEddSnapshot(context, owned, file(snapshot));
    await expect(
      readEddSnapshot(context, owned, { ...content, sha256: await sha256Hex("other") }),
    ).rejects.toMatchObject({ code: "snapshot_changed", status: 409 });
    const invalid = { ...ref, id: "imp_invalid" };
    const bytes = Uint8Array.of(0xc3);
    await expect(storeEddSnapshot(context, invalid, file(bytes))).rejects.toMatchObject({
      code: "invalid_input",
      status: 400,
    });
    await expect(
      readEddSnapshot(context, invalid, { size: 1, sha256: await sha256Hex(bytes) }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
