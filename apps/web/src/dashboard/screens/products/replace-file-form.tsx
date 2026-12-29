import { releaseUploadRequestId } from "@ownkeyhq/sdk";
import { type FormEvent, useContext, useEffect, useRef, useState } from "react";
import { ApiError, errorText } from "../../../shared/errors.ts";
import { type Output, op } from "../../api.ts";
import {
  Button,
  DrawerForm,
  Field,
  Mono,
  RoleContext,
  Truncate,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { handleError } from "../../query.ts";
import { fileSha256 } from "./file-sha256.ts";
import { formatBytes } from "./format-bytes.ts";
import { refreshReleases, transferFile, UploadProgress, useUploadGuard } from "./release-form.tsx";
import { uploadSizeError } from "./upload-queue.ts";

type Release = Output<"releases.list">["releases"][number];
type Asset = Release["assets"][number];

const oldFileServed = "Buyers still get the current file.";

export function ReplaceFileForm({
  release,
  asset,
  onReplaced,
}: {
  release: Release;
  asset: Asset;
  onReplaced: () => void;
}) {
  const { back } = useDrawerView();
  const { canWrite } = useContext(RoleContext);
  const [file, setFile] = useState<File>();
  const [phase, setPhase] = useState<"idle" | "uploading" | "replacing">("idle");
  const [loaded, setLoaded] = useState(0);
  const [canceled, setCanceled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);
  useUploadGuard(active, phase === "uploading");

  const busy = phase !== "idle";
  const sizeError = file && uploadSizeError(file.size, true);
  const planBuilds = release.assets.filter(
    ({ id, replaces }) => replaces === asset.filename && id !== asset.id,
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current || !canWrite || !file || sizeError) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let requestId: string | undefined;
    let replacing = false;
    setError(null);
    setCanceled(false);
    setLoaded(0);
    setPhase("uploading");
    try {
      const sha256 = await fileSha256(file, signal);
      if (sha256 === asset.sha256) {
        setError("Buyers already get this exact file. Choose another one.");
        return;
      }
      const upload = {
        release: release.id,
        replace_asset: asset.id,
        filename: asset.filename,
        size: file.size,
        sha256,
      };
      requestId = await releaseUploadRequestId(upload);
      signal.throwIfAborted();
      const { asset_id, transfer } = await op("releases.prepareUpload", {
        ...upload,
        request_id: requestId,
      });
      if (transfer) await transferFile(transfer, file, signal, setLoaded);
      signal.throwIfAborted();
      replacing = true;
      setPhase("replacing");
      await op("releases.replaceAsset", {
        release: release.id,
        asset: asset.id,
        upload: asset_id,
        confirm: true,
      });
      await refreshReleases();
      if (signal.aborted) return;
      onReplaced();
      back();
    } catch (failure) {
      if (replacing) void refreshReleases();
      const answered = failure instanceof ApiError && failure.status >= 400 && failure.status < 500;
      if (!replacing && signal.aborted) setCanceled(true);
      else {
        handleError(failure);
        if (replacing && !answered) {
          setError("The file may already be replaced. Try again to make sure.");
          return;
        }
        if (failure instanceof ApiError && failure.code === "network")
          setError(`The upload stopped. ${oldFileServed} Check your connection and try again.`);
        else if (failure instanceof ApiError && failure.status === 404)
          setError(errorText(failure));
        else setError(`${oldFileServed} ${errorText(failure)}`);
      }
      // An abandoned upload would hold storage and keep a beta release from moving to stable.
      if (requestId)
        await op("releases.cancelUpload", { release: release.id, request_id: requestId }).catch(
          handleError,
        );
    } finally {
      active.current = null;
      setPhase("idle");
    }
  }

  return (
    <DrawerForm
      title={`Replace ${asset.filename}`}
      lead={<span className="wrap-anywhere">The version stays {release.version}.</span>}
      busy={busy}
      onSubmit={(event) => void submit(event)}
      footer={
        <>
          {error ? (
            <p className="ok-error basis-full wrap-anywhere" role="alert">
              {error}
            </p>
          ) : null}
          <div className="ml-auto flex flex-wrap gap-2">
            {phase === "uploading" ? (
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
              busyLabel={phase === "replacing" ? "Replacing…" : "Uploading…"}
              disabled={!file || Boolean(sizeError)}
            >
              Replace file
            </WriteButton>
          </div>
        </>
      }
    >
      <div className="grid min-w-0 gap-3">
        <div className="flex items-start justify-between gap-3">
          <Field label="New file" help={`Buyers get it as ${asset.filename}.`}>
            {(attrs) => (
              <input
                {...attrs}
                ref={picker}
                type="file"
                hidden
                disabled={busy}
                onChange={(event) => {
                  const picked = event.target.files?.[0];
                  event.target.value = "";
                  if (!picked) return;
                  setFile(picked);
                  setError(null);
                  setCanceled(false);
                }}
              />
            )}
          </Field>
          <WriteButton
            size="sm"
            disabled={busy}
            data-autofocus=""
            onClick={() => picker.current?.click()}
          >
            {file ? "Choose another" : "Choose file"}
          </WriteButton>
        </div>
        {file ? (
          <div className="grid min-w-0 gap-3 rounded-[12px] border border-border p-3">
            <div className="flex min-w-0 items-start gap-2">
              <div className="min-w-0">
                <Mono>
                  <Truncate>{file.name}</Truncate>
                </Mono>
              </div>
              <span className="shrink-0 text-[13px] text-muted tabular-nums">
                {formatBytes(file.size)}
              </span>
            </div>
            {sizeError ? (
              <p className="ok-error" role="alert">
                {sizeError}
              </p>
            ) : phase === "uploading" ? (
              <UploadProgress name={file.name} loaded={loaded} total={file.size} />
            ) : canceled ? (
              <p className="text-[13px] text-muted" role="status">
                Canceled. {oldFileServed}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      <ul className="grid list-disc gap-2 pl-4 text-muted wrap-anywhere">
        <li>
          New downloads and links you already shared serve the new file as soon as it is uploaded.
        </li>
        <li>
          Sites that already installed {release.version} aren't offered an update. To reach them,
          publish a new version instead.
        </li>
        <li>The current file can't be restored.</li>
        {planBuilds.map(({ id, filename }) => (
          <li key={id}>{filename} is a separate file for some plans and stays as it is.</li>
        ))}
      </ul>
    </DrawerForm>
  );
}
