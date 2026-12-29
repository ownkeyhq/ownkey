import { releaseTransferUrl, releaseUploadRequestId } from "@ownkeyhq/sdk";
import { useBlocker } from "@tanstack/react-router";
import {
  type FormEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { isVersion } from "../../../../../../packages/core/src/releases/semver.ts";
import { readConfig } from "../../../shared/config.ts";
import { ApiError, errorText } from "../../../shared/errors.ts";
import { type Output, op, read, upload } from "../../api.ts";
import {
  Button,
  Choice,
  DrawerForm,
  Field,
  Input,
  Mono,
  RoleContext,
  Truncate,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { handleError, queryClient, useOp, useOpMutation } from "../../query.ts";
import { nativeSelectClass } from "../customers/action-form.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { fileSha256 } from "./file-sha256.ts";
import { formatBytes } from "./format-bytes.ts";
import {
  canRecoverRelease,
  type FileErrors,
  failedUpload,
  keepUploadedSettings,
  matchesUploadSettings,
  nextUploadStep,
  type QueuedFile,
  replacedName,
  replacementTargets,
  setUploadStatus,
  type UploadQueue,
  type UploadRelease,
  uploadSizeLimit,
  validAssetName,
  validateUploadFiles,
} from "./upload-queue.ts";

type Release = Output<"releases.list">["releases"][number];
type Plan = Pick<Output<"plans.list">["plans"][number], "id" | "name">;

const maxVersionLength = 64;
const invalidVersion = "Enter a version such as 2.1.0.";
const unconfirmedRelease = "The release may not be saved. Check your connection and try again.";

function nextPatch(version: string | undefined) {
  if (!version) return "1.0.0";
  const [core = ""] = version.split("-", 1);
  const [major, minor = "0", patch = "0"] = core.split(".");
  return `${major}.${minor}.${Number(patch) + 1}`;
}

export function refreshReleases() {
  return queryClient.invalidateQueries({
    predicate: ({ queryKey: [key] }) => typeof key === "string" && key.startsWith("releases."),
  });
}

export async function transferFile(
  transfer: NonNullable<Output<"releases.prepareUpload">["transfer"]>,
  file: File,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
) {
  signal.throwIfAborted();
  const xhr = new XMLHttpRequest();
  const abort = () => xhr.abort();
  try {
    await new Promise<void>((resolve, reject) => {
      xhr.open("PUT", releaseTransferUrl(transfer.url));
      for (const [name, value] of Object.entries(transfer.headers))
        xhr.setRequestHeader(name, value);
      xhr.upload.onprogress = ({ loaded }) => onProgress(loaded);
      xhr.onload = () => {
        if ((xhr.status >= 200 && xhr.status < 300) || xhr.status === 412) resolve();
        else reject(new ApiError(xhr.status, "transfer_failed", "R2 refused the file transfer."));
      };
      xhr.onerror = () => reject(new ApiError(0, "network", ""));
      xhr.onabort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      xhr.send(file);
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function useUploadGuard(active: RefObject<AbortController | null>, uploading: boolean) {
  useBlocker({
    shouldBlockFn: useCallback(
      ({ current, next }) => {
        if (next.pathname === current.pathname) return false;
        if (!window.confirm("Files are still uploading. Leave and stop the upload?")) return true;
        active.current?.abort();
        return false;
      },
      [active],
    ),
    enableBeforeUnload: uploading,
    disabled: !uploading,
  });
}

export async function sendFile(
  product: string,
  release: UploadRelease,
  file: QueuedFile,
  replaces: string | undefined,
  signal: AbortSignal,
  onProgress: (loaded: number) => void,
) {
  const input = {
    release: release.id,
    filename: file.name,
    ...(file.planIds ? { plan_ids: [...file.planIds].sort() } : {}),
    ...(replaces ? { replaces } : {}),
  };
  const direct = file.file.size > 100_000_000;
  let requestId: string | undefined;
  try {
    if (direct) {
      const intent = {
        ...input,
        size: file.file.size,
        sha256: await fileSha256(file.file, signal),
      };
      requestId = await releaseUploadRequestId(intent);
      signal.throwIfAborted();
      const { asset_id, transfer } = await op("releases.prepareUpload", {
        ...intent,
        request_id: requestId,
      });
      if (transfer) await transferFile(transfer, file.file, signal, onProgress);
      signal.throwIfAborted();
      await op("releases.confirmUpload", { release: release.id, asset: asset_id });
    } else {
      await upload("releases.addAsset", input, file.file, { signal, onProgress });
    }
  } catch (error) {
    if (requestId && signal.aborted) {
      await op("releases.cancelUpload", { release: release.id, request_id: requestId }).catch(
        handleError,
      );
    }
    if (
      !signal.aborted &&
      error instanceof ApiError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 409
    ) {
      handleError(error);
      return failedUpload(file.status, errorText(error), "not_stored");
    }
    const retried = file.status.state === "failed" || file.status.state === "canceled";
    if (direct || !retried || !(error instanceof ApiError) || error.status !== 409) throw error;
    signal.throwIfAborted();
    const { releases } = await read("releases.list", { product });
    signal.throwIfAborted();
    const asset = releases
      .find(({ id }) => id === release.id)
      ?.assets.find(({ filename }) => filename === file.name);
    if (asset) {
      const sha256 = await fileSha256(file.file, signal);
      if (sha256 === asset.sha256) {
        if (matchesUploadSettings(asset, file.planIds, replaces ?? null)) return;
        return {
          state: "failed",
          server: "stored",
          stored: { plan_ids: asset.plan_ids, replaces: asset.replaces },
          error:
            "This file is already uploaded with other download settings. Change them back, or keep it as uploaded.",
        } as const;
      }
    }
    throw new ApiError(
      409,
      error.code,
      "This release already has a different file with this name.",
    );
  }
}

export function ReleaseForm({
  product,
  stableVersion,
  existing,
  onSaved,
}: {
  product: string;
  stableVersion?: string | undefined;
  existing?: Release;
  onSaved: (id: string) => void;
}) {
  const { back } = useDrawerView();
  const { canWrite } = useContext(RoleContext);
  const create = useOpMutation("releases.create", { invalidates: [] });
  const move = useOpMutation("releases.setChannel", { invalidates: [] });
  const plansQuery = useOp("plans.list", {});
  const plans = plansQuery.data?.plans.filter(({ grants }) => grants.includes(product)) ?? [];
  const assets = existing?.assets ?? [];

  const [version, setVersion] = useState("");
  const [channel, setChannel] = useState<UploadRelease["channel"]>("stable");
  const [notes, setNotes] = useState("");
  const [versionError, setVersionError] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<Release>();
  const [queue, setQueue] = useState<UploadQueue>(
    existing ? { phase: "idle", files: [], release: existing } : { phase: "idle", files: [] },
  );
  const [loaded, setLoaded] = useState(0);
  const picker = useRef<HTMLInputElement>(null);
  const fileId = useRef(0);
  const active = useRef<AbortController | null>(null);
  const unconfirmedVersions = useRef(new Set<string>());
  const needsRefresh = useRef(false);

  useEffect(
    () => () => {
      active.current?.abort();
      if (needsRefresh.current) void refreshReleases();
    },
    [],
  );

  const { files, release, phase } = queue;
  const isUploading = phase === "uploading";
  const busy = phase === "creating" || isUploading || phase === "moving";
  const canCancelUpload = isUploading && files.some(({ status }) => status.state === "uploading");
  useUploadGuard(active, canCancelUpload);
  const targets = replacementTargets(files, assets);
  const directUploadEnabled = readConfig().direct_upload_enabled === true;
  // Saving waits for every enabled releases query to reload, and this one only feeds a hint.
  const usage = useOp("releases.storageUsage", {}, { enabled: directUploadEnabled && !busy });
  const sizeLimit =
    directUploadEnabled && !usage.data
      ? undefined
      : uploadSizeLimit(directUploadEnabled, usage.data?.file_limit_bytes);
  const fileErrors = validateUploadFiles(
    files,
    assets,
    new Set(plans.map(({ id }) => id)),
    directUploadEnabled,
  );
  const needsPlans = files.some(({ status }) => status.state !== "uploaded") && !plansQuery.data;
  const desiredChannel = existing ? undefined : channel;
  const next = nextUploadStep(queue, desiredChannel);
  const offeredRelease =
    next.step === "create" &&
    recovery?.version === version.trim() &&
    recovery.channel === next.channel
      ? recovery
      : undefined;
  const footerError =
    error ??
    (offeredRelease
      ? `${offeredRelease.version} already exists with no files, maybe from your last try. It keeps its saved notes.`
      : null);
  const cannotSubmit = needsPlans || Boolean(existing && files.length === 0);

  function editFiles(edit: (files: QueuedFile[]) => QueuedFile[]) {
    setQueue((current) => ({
      ...current,
      files: edit(current.files),
    }));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run();
  }

  async function run(saved?: Release) {
    if (active.current || busy || !canWrite || cannotSubmit) return;

    const submittedVersion = version.trim();
    setError(null);
    if (!release && (submittedVersion.length > maxVersionLength || !isVersion(submittedVersion))) {
      setVersionError(invalidVersion);
      return;
    }
    if (fileErrors.size > 0) return;
    setVersionError(undefined);

    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let current = queue;
    function update(next: UploadQueue) {
      current = next;
      setQueue(next);
    }
    function markReleaseChanged() {
      needsRefresh.current = true;
      if (signal.aborted) void refreshReleases();
    }

    try {
      if (saved) {
        update({ ...current, phase: "creating" });
        let confirmed: Release | undefined;
        try {
          const { releases } = await read("releases.list", { product });
          confirmed = releases.find(({ id }) => id === saved.id);
        } catch (failure) {
          handleError(failure);
          if (signal.aborted) return;
          setError(unconfirmedRelease);
          update({ ...current, phase: "stopped" });
          return;
        }
        signal.throwIfAborted();
        setRecovery(undefined);
        if (!confirmed || !canRecoverRelease(confirmed, saved.channel)) {
          setVersionError(`This product already has version ${submittedVersion}.`);
          update({ ...current, phase: "stopped" });
          return;
        }
        setNotes(confirmed.notes ?? "");
        update({ ...current, release: confirmed });
      } else {
        setRecovery(undefined);
      }
      while (!signal.aborted) {
        const step = nextUploadStep(current, desiredChannel);
        switch (step.step) {
          case "create": {
            update({ ...current, phase: "creating" });
            let created: Release;
            try {
              created = await create.mutateAsync({
                product,
                version: submittedVersion,
                channel: step.channel,
                notes: notes.trim() || null,
              });
            } catch (failure) {
              if (
                !(failure instanceof ApiError) ||
                failure.status !== 409 ||
                !unconfirmedVersions.current.has(submittedVersion)
              ) {
                throw failure;
              }
              signal.throwIfAborted();
              const { releases } = await read("releases.list", { product }).catch(
                (error: unknown) => {
                  handleError(error);
                  throw error;
                },
              );
              signal.throwIfAborted();
              const recovery = releases.find(({ version }) => version === submittedVersion);
              if (!recovery || !canRecoverRelease(recovery, step.channel)) {
                throw failure;
              }
              setRecovery(recovery);
              update({ ...current, phase: "stopped" });
              return;
            }
            markReleaseChanged();
            if (signal.aborted) return;
            update({ ...current, release: created });
            break;
          }
          case "upload": {
            const { file } = step;
            setLoaded(0);
            update(setUploadStatus(current, file.id, { state: "uploading" }));
            needsRefresh.current = true;
            try {
              const failure = await sendFile(
                product,
                step.release,
                file,
                replacedName(file, targets),
                signal,
                setLoaded,
              );
              update(setUploadStatus(current, file.id, failure ?? { state: "uploaded" }));
              if (failure) return;
            } catch (failure) {
              handleError(failure);
              const canceled =
                signal.aborted ||
                (failure instanceof DOMException && failure.name === "AbortError");
              const { status } = file;
              if (
                canceled &&
                (status.state === "waiting" ||
                  (status.state === "failed" && status.server === "not_stored"))
              ) {
                update(setUploadStatus(current, file.id, { state: "canceled" }));
                return;
              }
              const message = canceled
                ? "The upload was canceled."
                : failure instanceof ApiError && failure.code === "network"
                  ? "The upload stopped. Check your connection and try again."
                  : errorText(failure);
              update(setUploadStatus(current, file.id, failedUpload(status, message, "unknown")));
              return;
            }
            break;
          }
          case "move": {
            update({ ...current, phase: "moving" });
            let moved: Release;
            if (directUploadEnabled && current.files.length > 0) {
              const { releases } = await read("releases.list", { product });
              signal.throwIfAborted();
              const stored = releases.find(({ id }) => id === step.release.id)?.assets ?? [];
              const expected = current.files.map(
                ({ name }) => stored.find(({ filename }) => filename === name)?.id,
              );
              const ids = expected.filter((id) => id !== undefined);
              if (ids.length !== expected.length) {
                throw new Error("Every expected file must be confirmed before publishing.");
              }
              moved = await op("releases.publish", { release: step.release.id, assets: ids });
            } else {
              moved = await move.mutateAsync({ release: step.release.id, channel: "stable" });
            }
            markReleaseChanged();
            if (signal.aborted) return;
            update({ ...current, release: moved });
            break;
          }
          case "done":
            await refreshReleases();
            needsRefresh.current = false;
            if (signal.aborted) return;
            update({ ...current, phase: "done" });
            onSaved(step.release.id);
            back();
            return;
        }
      }
    } catch (failure) {
      if (
        current.phase === "creating" &&
        (failure instanceof TypeError || (failure instanceof ApiError && failure.status >= 500))
      ) {
        unconfirmedVersions.current.add(submittedVersion);
        markReleaseChanged();
        if (signal.aborted) return;
        setError(unconfirmedRelease);
        update({ ...current, phase: "stopped" });
        return;
      }
      if (signal.aborted) return;
      if (current.phase === "moving") {
        setError("The files are uploaded, but the release is still on beta. Try again.");
      } else if (failure instanceof ApiError && failure.status === 409) {
        setVersionError(`This product already has version ${submittedVersion}.`);
      } else if (
        failure instanceof ApiError &&
        failure.status === 400 &&
        failure.code === "invalid_input" &&
        failure.message.startsWith("version")
      ) {
        setVersionError(invalidVersion);
      } else {
        setError(errorText(failure));
      }
      update({ ...current, phase: "stopped" });
    } finally {
      if (signal.aborted && current.phase !== "stopped") update({ ...current, phase: "stopped" });
      active.current = null;
    }
  }

  const stopped = phase === "stopped" && release !== undefined;
  const uploadedCount = files.filter(({ status }) => status.state === "uploaded").length;
  const action = stopped
    ? next.step === "move"
      ? "Move to stable"
      : "Retry upload"
    : existing
      ? "Upload files"
      : "Publish release";
  const busyLabel = isUploading
    ? `Uploading ${Math.min(uploadedCount + 1, files.length)} of ${files.length}…`
    : phase === "moving"
      ? "Moving…"
      : "Publishing…";

  return (
    <DrawerForm
      title={existing ? `Add files to ${existing.version}` : "Publish release"}
      lead={
        <span className="wrap-anywhere">
          {existing
            ? existing.channel === "stable"
              ? "Sites are offered each file as soon as it is uploaded."
              : "The release stays on beta until you move it to stable."
            : stableVersion
              ? `Stable is on ${stableVersion}.`
              : "No stable release yet."}
        </span>
      }
      busy={busy}
      onSubmit={submit}
      footer={
        <>
          {footerError ? (
            <p className="ok-error basis-full wrap-anywhere" role="alert">
              {footerError}
            </p>
          ) : null}
          {stopped && desiredChannel === "stable" && next.step === "upload" ? (
            <p className="basis-full text-[13px] text-muted wrap-anywhere">
              {release.version} is saved on beta until every file is uploaded.
            </p>
          ) : null}
          <div className="ml-auto flex flex-wrap gap-2">
            {offeredRelease ? (
              <WriteButton
                variant="secondary"
                disabled={busy || cannotSubmit}
                onClick={() => void run(offeredRelease)}
              >
                Upload to {offeredRelease.version}
              </WriteButton>
            ) : null}
            {canCancelUpload ? (
              <Button onClick={() => active.current?.abort()}>Cancel upload</Button>
            ) : (
              <Button onClick={back} disabled={busy}>
                Cancel
              </Button>
            )}
            <WriteButton
              type="submit"
              variant="primary"
              busy={busy}
              busyLabel={busyLabel}
              disabled={cannotSubmit}
            >
              {action}
            </WriteButton>
          </div>
        </>
      }
    >
      {existing ? null : (
        <>
          <Field label="Version" help="Such as 2.1.0 or 2.1.0-beta.1." error={versionError}>
            {(attrs) => (
              <Input
                {...attrs}
                name="version"
                className="font-mono"
                value={release?.version ?? version}
                placeholder={nextPatch(stableVersion)}
                maxLength={maxVersionLength}
                required
                readOnly={busy || release !== undefined}
                onChange={(event) => {
                  setVersion(event.target.value);
                  setVersionError(undefined);
                  setError(null);
                  setRecovery(undefined);
                }}
              />
            )}
          </Field>
          <Choice
            legend="Channel"
            value={channel}
            onChange={(value) => {
              setChannel(value);
              setError(null);
            }}
            options={[
              { value: "stable", label: "Stable", hint: "Offered as an update", disabled: busy },
              { value: "beta", label: "Beta", hint: "Not offered as an update", disabled: busy },
            ]}
          />
          <Field label="Notes">
            {(attrs) => (
              <textarea
                {...attrs}
                name="notes"
                rows={4}
                maxLength={20_000}
                className={nativeSelectClass}
                value={notes}
                readOnly={busy || release !== undefined}
                onChange={(event) => setNotes(event.target.value)}
              />
            )}
          </Field>
        </>
      )}
      <div className="grid min-w-0 gap-3">
        <div className="flex items-start justify-between gap-3">
          <Field
            label="Files"
            help={sizeLimit ? `Optional. Up to ${formatBytes(sizeLimit, 1000)} each.` : "Optional."}
          >
            {(attrs) => (
              <input
                {...attrs}
                ref={picker}
                type="file"
                multiple
                hidden
                disabled={busy}
                onChange={(event) => {
                  const picked: QueuedFile[] = Array.from(event.target.files ?? [], (file) => ({
                    id: String(++fileId.current),
                    file,
                    name: file.name,
                    planIds: null,
                    replacement: "",
                    status: { state: "waiting" },
                  }));
                  event.target.value = "";
                  editFiles((current) => [...current, ...picked]);
                }}
              />
            )}
          </Field>
          <WriteButton
            size="sm"
            disabled={busy}
            data-autofocus={existing ? "" : undefined}
            onClick={() => picker.current?.click()}
          >
            Add files
          </WriteButton>
        </div>
        {needsPlans ? (
          plansQuery.error ? (
            <LoadFailure error={plansQuery.error} retry={() => void plansQuery.refetch()} />
          ) : (
            <Skeleton label="Loading plans…" />
          )
        ) : null}
        {files.length > 0 ? (
          <ul className="grid min-w-0 divide-y divide-border rounded-[12px] border border-border">
            {files.map((file) => (
              <FileRow
                key={file.id}
                file={file}
                plans={plans}
                targets={targets}
                errors={fileErrors.get(file.id)}
                busy={busy}
                showStatus={phase !== "idle"}
                loaded={loaded}
                change={(patch) =>
                  editFiles((current) =>
                    current.map((entry) => (entry.id === file.id ? { ...entry, ...patch } : entry)),
                  )
                }
                remove={() => editFiles((current) => current.filter(({ id }) => id !== file.id))}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </DrawerForm>
  );
}

function FileRow({
  file,
  plans,
  targets,
  errors,
  busy,
  showStatus,
  loaded,
  change,
  remove,
}: {
  file: QueuedFile;
  plans: Plan[];
  targets: Map<string, string>;
  errors?: FileErrors | undefined;
  busy: boolean;
  showStatus: boolean;
  loaded: number;
  change: (patch: Partial<Pick<QueuedFile, "name" | "planIds" | "replacement" | "status">>) => void;
  remove: () => void;
}) {
  const { name, planIds, status } = file;
  const editable = !busy && status.state !== "uploaded";
  const removable =
    status.state === "waiting" || (status.state === "failed" && status.server === "not_stored");
  const stored =
    status.state === "failed" && status.server === "stored" ? status.stored : undefined;

  return (
    <li className="grid min-w-0 gap-3 p-3">
      <div className="flex items-start gap-2">
        <div className={validAssetName(file.file.name) ? "min-w-0" : "min-w-0 flex-1"}>
          {validAssetName(file.file.name) ? (
            <Mono>
              <Truncate>{name}</Truncate>
            </Mono>
          ) : (
            <Field label="File name" error={errors?.name}>
              {(attrs) => (
                <Input
                  {...attrs}
                  className="font-mono"
                  value={name}
                  readOnly={busy || !removable}
                  onChange={(event) => change({ name: event.target.value })}
                />
              )}
            </Field>
          )}
        </div>
        <span className="shrink-0 text-[13px] text-muted tabular-nums">
          {formatBytes(file.file.size)}
        </span>
        {stored || removable ? (
          <Button
            className="ml-auto shrink-0"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={stored ? () => change(keepUploadedSettings(file, stored, targets)) : remove}
          >
            {stored ? "Keep as uploaded" : "Remove"}
          </Button>
        ) : null}
      </div>
      {errors?.name && validAssetName(file.file.name) ? (
        <p className="ok-error" role="alert">
          {errors.name}
        </p>
      ) : null}
      {errors?.size ? (
        <p className="ok-error" role="alert">
          {errors.size}
        </p>
      ) : null}
      {showStatus ? <FileStatus file={file} loaded={loaded} /> : null}
      {plans.length > 0 || planIds ? (
        <Field label="Who can download" error={errors?.plans}>
          {(attrs) => (
            <select
              {...attrs}
              className={nativeSelectClass}
              disabled={!editable}
              value={planIds ? "some" : "every"}
              onChange={(event) =>
                change({
                  planIds: event.target.value === "some" ? [] : null,
                  replacement: "",
                })
              }
            >
              <option value="every">Every plan</option>
              <option value="some">Some plans</option>
            </select>
          )}
        </Field>
      ) : null}
      {planIds ? (
        <>
          <fieldset aria-label="Some plans" className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
            {plans.map(({ id, name }) => (
              <label className="flex min-w-0 max-w-full items-center gap-2 font-normal" key={id}>
                <input
                  type="checkbox"
                  className="shrink-0"
                  disabled={!editable}
                  checked={planIds.includes(id)}
                  onChange={(event) =>
                    change({
                      planIds: event.target.checked
                        ? [...planIds, id]
                        : planIds.filter((pick) => pick !== id),
                    })
                  }
                />
                <Truncate>{name}</Truncate>
              </label>
            ))}
          </fieldset>
          <Field
            label="Replaces"
            help="An extra file is only a download. With the other choices, these plans get this file as their update."
            error={errors?.replacement}
          >
            {(attrs) => (
              <select
                {...attrs}
                className={`${nativeSelectClass} min-w-0`}
                disabled={!editable}
                value={file.replacement}
                onChange={(event) => change({ replacement: event.target.value })}
              >
                <option value="">Nothing, an extra file</option>
                <option value={file.id}>Nothing, the update for these plans</option>
                {file.replacement && replacedName(file, targets) === undefined ? (
                  <option value={file.replacement} disabled>
                    Choose a file
                  </option>
                ) : null}
                {Array.from(targets, ([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </>
      ) : null}
    </li>
  );
}

function FileStatus({ file, loaded }: { file: QueuedFile; loaded: number }) {
  const { status } = file;
  switch (status.state) {
    case "uploading":
      return <UploadProgress name={file.name} loaded={loaded} total={file.file.size} />;
    case "failed":
      return (
        <p className="ok-error wrap-anywhere" role="alert">
          {status.error}
        </p>
      );
    default: {
      const labels = { waiting: "Waiting", uploaded: "Uploaded", canceled: "Canceled" };
      return <p className="text-[13px] text-muted">{labels[status.state]}</p>;
    }
  }
}

export function UploadProgress({
  name,
  loaded,
  total,
}: {
  name: string;
  loaded: number;
  total: number;
}) {
  const percent = Math.min(100, Math.round((loaded / total) * 100));
  return (
    <div className="grid gap-1.5">
      <div
        role="progressbar"
        aria-label={`Upload progress of ${name}`}
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1 rounded-full bg-border"
      >
        <div className="h-1 rounded-full bg-fg" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-[13px] text-muted tabular-nums">
        {formatBytes(loaded)} of {formatBytes(total)}
      </p>
    </div>
  );
}
