import type { Output } from "../../api.ts";
import { formatBytes } from "./format-bytes.ts";

type Release = Output<"releases.list">["releases"][number];
export type UploadRelease = Pick<Release, "id" | "version" | "channel">;
type Asset = Pick<Release["assets"][number], "id" | "filename" | "plan_ids">;
type DownloadSettings = Pick<Release["assets"][number], "plan_ids" | "replaces">;

type FileStatus = { state: "waiting" | "uploading" | "uploaded" | "canceled" } | FailedUpload;

type FailedUpload = { state: "failed"; error: string } & (
  | { server: "not_stored" | "unknown" }
  | { server: "stored"; stored: DownloadSettings }
);

export type QueuedFile = {
  id: string;
  file: File;
  name: string;
  planIds: string[] | null;
  replacement: string;
  status: FileStatus;
};

export type UploadQueue = {
  phase: "idle" | "creating" | "uploading" | "moving" | "done" | "stopped";
  release?: UploadRelease;
  files: QueuedFile[];
};

export type FileErrors = {
  name?: string | undefined;
  size?: string | undefined;
  plans?: string | undefined;
  replacement?: string | undefined;
};

export function validAssetName(name: string) {
  return name.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
}

export function replacementTargets(files: QueuedFile[], assets: Asset[]) {
  return new Map([
    ...assets
      .filter(({ plan_ids }) => plan_ids === null)
      .map(({ id, filename }) => [id, filename] as const),
    ...files.filter(({ planIds }) => planIds === null).map(({ id, name }) => [id, name] as const),
  ]);
}

/** The file name to send as `replaces`. A file that picks itself is its plans' update. */
export function replacedName(
  { id, name, replacement }: Pick<QueuedFile, "id" | "name" | "replacement">,
  targets: Map<string, string>,
) {
  return replacement === id ? name : targets.get(replacement);
}

export function canRecoverRelease(
  release: Pick<Release, "assets" | "yanked_at" | "channel">,
  channel: UploadRelease["channel"],
) {
  return release.assets.length === 0 && release.yanked_at === null && release.channel === channel;
}

export function matchesUploadSettings(
  asset: DownloadSettings,
  planIds: QueuedFile["planIds"],
  replaces: string | null,
) {
  if (asset.replaces !== replaces) return false;
  if (asset.plan_ids === null || planIds === null) return asset.plan_ids === planIds;
  const storedPlans = new Set(asset.plan_ids);
  const pickedPlans = new Set(planIds);
  return storedPlans.size === pickedPlans.size && planIds.every((id) => storedPlans.has(id));
}

export function failedUpload(
  previous: FileStatus,
  error: string,
  server: "not_stored" | "unknown",
): FailedUpload {
  if (previous.state === "failed" && previous.server !== "not_stored")
    return { ...previous, error };
  return { state: "failed", error, server: previous.state === "canceled" ? "unknown" : server };
}

export function keepUploadedSettings(
  { id, name }: Pick<QueuedFile, "id" | "name">,
  stored: DownloadSettings,
  targets: Map<string, string>,
) {
  return {
    planIds: stored.plan_ids,
    replacement:
      stored.replaces === name
        ? id
        : (Array.from(targets).find(([, target]) => target === stored.replaces)?.[0] ?? ""),
    status: { state: "uploaded" },
  } as const;
}

export function setUploadStatus(queue: UploadQueue, id: string, status: FileStatus): UploadQueue {
  return {
    ...queue,
    phase: status.state === "failed" || status.state === "canceled" ? "stopped" : "uploading",
    files: queue.files.map((file) => (file.id === id ? { ...file, status } : file)),
  };
}

export function uploadSizeLimit(directUploadEnabled: boolean, planLimit?: number | null) {
  const limit = directUploadEnabled ? 5_000_000_000 : 100_000_000;
  return Math.min(limit, planLimit ?? limit);
}

export function uploadSizeError(size: number, directUploadEnabled: boolean) {
  if (size === 0) return "This file is empty.";
  const limit = uploadSizeLimit(directUploadEnabled);
  if (size > limit) return `This file is over ${formatBytes(limit, 1000)}.`;
}

export function validateUploadFiles(
  files: QueuedFile[],
  assets: Asset[],
  planIds: Set<string>,
  directUploadEnabled: boolean,
) {
  const stored = new Set(assets.map(({ filename }) => filename));
  const names = new Set(stored);
  const duplicates = new Set<string>();
  for (const { name } of files) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const targets = replacementTargets(files, assets);
  return new Map<string, FileErrors>(
    files.flatMap(({ id, file, name, replacement, planIds: picked, status }) => {
      if (status.state === "uploaded") return [];
      const target = replacedName({ id, name, replacement }, targets);
      const errors = {
        name: !validAssetName(name)
          ? "Use letters, digits, dots, dashes and underscores."
          : directUploadEnabled && stored.has(name)
            ? "This release already has this file. Go back and use Replace on it."
            : duplicates.has(name)
              ? "Another file has this name."
              : undefined,
        size: uploadSizeError(file.size, directUploadEnabled),
        plans: picked ? planError(picked, planIds) : undefined,
        replacement:
          replacement && (picked === null || target === undefined)
            ? "Choose a file available to every plan."
            : undefined,
      };
      return Object.values(errors).some(Boolean) ? [[id, errors] as const] : [];
    }),
  );
}

function planError(picked: string[], planIds: Set<string>) {
  if (picked.length === 0) return "Pick at least one plan.";
  if (picked.length > 50) return "Pick up to 50 plans.";
  if (picked.some((id) => !planIds.has(id)))
    return "Some selected plans no longer grant this product.";
}

export function nextUploadStep(queue: UploadQueue, channel?: UploadRelease["channel"]) {
  if (!queue.release) {
    const initialChannel = queue.files.length > 0 ? "beta" : (channel ?? "stable");
    return { step: "create", channel: initialChannel } as const;
  }

  const pending = queue.files.filter(({ status }) => status.state !== "uploaded");
  const file = pending.find(({ planIds }) => planIds === null) ?? pending[0];
  if (file) return { step: "upload", file, release: queue.release } as const;

  if (channel === "stable" && queue.release.channel === "beta") {
    return { step: "move", release: queue.release } as const;
  }
  return { step: "done", release: queue.release } as const;
}
