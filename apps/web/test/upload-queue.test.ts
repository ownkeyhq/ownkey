import { afterEach, expect, test, vi } from "vitest";
import type { Output } from "../src/dashboard/api.ts";
import { sendFile } from "../src/dashboard/screens/products/release-form.tsx";
import {
  keepUploadedSettings,
  nextUploadStep,
  type QueuedFile,
  replacedName,
  replacementTargets,
  validateUploadFiles,
} from "../src/dashboard/screens/products/upload-queue.ts";

const timestamp = "2026-01-01T00:00:00Z";
const product = "product-test";
const release = { id: "release-test", version: "1.2.3", channel: "beta" } as const;
const file = new File(["abc"], "plugin.zip");
const queued: QueuedFile = {
  id: "queue-test",
  file,
  name: file.name,
  planIds: ["plan-team", "plan-pro"],
  replacement: "shared-asset",
  status: { state: "failed", server: "unknown", error: "Connection lost" },
};
type Asset = Output<"releases.list">["releases"][number]["assets"][number];
const stored: Asset = {
  id: "asset-test",
  release_id: release.id,
  filename: file.name,
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  size: file.size,
  plan_ids: ["plan-pro", "plan-team"],
  replaces: "shared.zip",
  platform: null,
  arch: null,
  created_at: timestamp,
  updated_at: timestamp,
};
const conflict = { code: "conflict", message: "This release already has plugin.zip" };

function stubConflict(asset: Asset) {
  const uploads = vi.fn<(method: string, path: string, body: Blob) => void>();
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      status = 409;
      responseText = JSON.stringify({ error: conflict });
      upload = {};
      onload?: () => void;
      method = "";
      path = "";

      open(method: string, path: string) {
        this.method = method;
        this.path = path;
      }

      setRequestHeader() {}

      send(body: Blob) {
        uploads(this.method, this.path, body);
        this.onload?.();
      }
    },
  );
  const response = {
    releases: [
      {
        ...release,
        product_id: product,
        notes: null,
        released_at: timestamp,
        yanked_at: null,
        assets: [asset],
        created_at: timestamp,
        updated_at: timestamp,
      },
    ],
  } satisfies Output<"releases.list">;
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(response));
  vi.stubGlobal("fetch", fetch);
  return { uploads, fetch };
}

afterEach(() => vi.unstubAllGlobals());

function attempt(pending: QueuedFile) {
  const step = nextUploadStep({ phase: "idle", release, files: [pending] });
  if (step.step !== "upload") throw new Error(`Expected an upload, got ${step.step}`);
  return sendFile(
    product,
    step.release,
    step.file,
    "shared.zip",
    new AbortController().signal,
    () => {},
  );
}

test("reconciles a retried HTTP 409 when the stored file and settings match", async () => {
  const { uploads, fetch } = stubConflict(stored);

  await expect(attempt(queued)).resolves.toBeUndefined();

  expect(uploads).toHaveBeenCalledExactlyOnceWith(
    "POST",
    expect.stringMatching(/^\/app\/uploads\/releases\.addAsset\?/),
    file,
  );
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "/app/ops/releases.list",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ product }) }),
  );
});

test.each([
  { difference: "plans", plan_ids: ["plan-basic"], replaces: "shared.zip" },
  { difference: "replacement", plan_ids: stored.plan_ids, replaces: "previous.zip" },
])("keeps the stored settings available when a retry changes $difference", async (example) => {
  const { plan_ids, replaces } = example;
  stubConflict({ ...stored, plan_ids, replaces });

  await expect(attempt(queued)).resolves.toMatchObject({
    state: "failed",
    server: "stored",
    stored: { plan_ids, replaces },
  });
});

test("rejects a retry when the name matches but the stored bytes differ", async () => {
  stubConflict(stored);

  await expect(attempt({ ...queued, file: new File(["xyz"], file.name) })).rejects.toMatchObject({
    status: 409,
    code: "conflict",
    message: "This release already has a different file with this name.",
  });
});

test("preserves the server conflict for a file that has never been attempted", async () => {
  const { fetch } = stubConflict(stored);

  await expect(attempt({ ...queued, status: { state: "waiting" } })).rejects.toMatchObject({
    status: 409,
    ...conflict,
  });
  expect(fetch).not.toHaveBeenCalled();
});

test("sends a plan-only file that picks itself as its plans' own update", () => {
  const own = { ...queued, replacement: queued.id, status: { state: "waiting" } as const };
  const targets = replacementTargets([own], []);

  expect(replacedName({ ...own, name: "renamed.zip" }, targets)).toBe("renamed.zip");
  expect(validateUploadFiles([own], [], new Set(own.planIds), false)).toEqual(new Map());
  expect(keepUploadedSettings(own, { ...stored, replaces: own.name }, targets)).toMatchObject({
    planIds: stored.plan_ids,
    replacement: own.id,
  });
});
