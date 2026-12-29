import { useContext, useId, useRef, useState } from "react";
import { readConfig } from "../../../shared/config.ts";
import { formatDate } from "../../../shared/format.ts";
import { HoldButton } from "../../../shared/HoldButton.tsx";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { DrawerSection } from "../../kit/drawer.tsx";
import {
  Confirm,
  CopyButton,
  Facts,
  Mono,
  RoleContext,
  ShowMore,
  Status,
  Table,
  Truncate,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { formatReleaseSize } from "./format-bytes.ts";
import { ReleaseForm } from "./release-form.tsx";
import { ReplaceFileForm } from "./replace-file-form.tsx";
import "./release-files.css";

type Release = Output<"releases.list">["releases"][number];
type Asset = Release["assets"][number];
const removeLabels = { idle: "Hold to remove", pending: "Removing…", confirmed: "Removed" };

export function ProductReleases({
  product,
  releases,
}: {
  product: string;
  releases: ReturnType<typeof useOp<"releases.list">>;
}) {
  const { replace } = useDrawerView();
  const [open, setOpen] = useState<string>();
  const [created, setCreated] = useState<string>();
  const [replaced, setReplaced] = useState<string>();
  const entries = releases.data?.releases;
  function publish(existing?: Release) {
    const stable = entries?.find(({ channel, yanked_at }) => channel === "stable" && !yanked_at);
    replace(
      <ReleaseForm
        product={product}
        stableVersion={stable?.version}
        {...(existing ? { existing } : {})}
        onSaved={(id) => {
          setCreated(id);
          setOpen(id);
        }}
      />,
    );
  }

  function replaceFile(release: Release, asset: Asset) {
    setReplaced(undefined);
    replace(
      <ReplaceFileForm release={release} asset={asset} onReplaced={() => setReplaced(asset.id)} />,
    );
  }

  return (
    <DrawerSection id="product-releases">
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h2 className="text-[15px] font-medium">Releases</h2>
        {entries ? (
          <WriteButton size="sm" onClick={() => publish()}>
            Publish release
          </WriteButton>
        ) : null}
      </div>
      {!entries ? (
        releases.error ? (
          <LoadFailure error={releases.error} retry={() => void releases.refetch()} />
        ) : (
          <Skeleton label="Loading releases…" />
        )
      ) : entries.length === 0 ? (
        <p className="text-muted">No releases yet</p>
      ) : (
        <ShowMore
          items={entries}
          limit={Math.max(50, entries.findIndex(({ id }) => id === created) + 1)}
        >
          {(visible) => (
            <Table
              chevron
              hideHead
              head={[
                { key: "version", label: "Version", wide: true },
                {
                  key: "published",
                  label: "Channel and publication date",
                  className: "w-[1%] text-right tabular-nums",
                },
              ]}
              rows={visible.map((release) => ({
                key: release.id,
                onOpen: () => setOpen(open === release.id ? undefined : release.id),
                disclosure: {
                  expanded: open === release.id,
                  content: (
                    <ReleaseFiles
                      release={release}
                      replaced={replaced}
                      onAddFiles={() => publish(release)}
                      onReplace={(asset) => replaceFile(release, asset)}
                    />
                  ),
                },
                cells: [
                  <Mono key="version">
                    {open === release.id ? (
                      <span className="wrap-anywhere">{release.version}</span>
                    ) : (
                      <Truncate>{release.version}</Truncate>
                    )}
                  </Mono>,
                  <>
                    {release.channel === "beta" ? "Beta" : "Stable"}
                    <span className="block text-[13px] text-muted">
                      {formatDate(release.released_at)}
                    </span>
                    {release.yanked_at ? (
                      <span className="block">
                        <Status tone="danger">Yanked</Status>
                      </span>
                    ) : null}
                  </>,
                ],
              }))}
            />
          )}
        </ShowMore>
      )}
    </DrawerSection>
  );
}

function ReleaseFiles({
  release,
  replaced,
  onAddFiles,
  onReplace,
}: {
  release: Release;
  replaced: string | undefined;
  onAddFiles: () => void;
  onReplace: (asset: Asset) => void;
}) {
  const { canWrite } = useContext(RoleContext);
  const files = useRef<HTMLDivElement>(null);
  const plans = useOp(
    "plans.list",
    {},
    {
      enabled: release.assets.some(({ plan_ids }) => plan_ids !== null),
    },
  );
  const names = new Map(plans.data?.plans.map((plan) => [plan.id, plan.name]));
  return (
    <div ref={files} tabIndex={-1} className="grid gap-3 wrap-anywhere">
      {plans.error && !plans.data ? (
        <LoadFailure error={plans.error} retry={() => void plans.refetch()} />
      ) : null}
      {release.assets.length === 0 ? (
        <p className="text-muted">No files yet.</p>
      ) : (
        <>
          <ul className="ok-action-list">
            {release.assets.map((asset) => (
              <ReleaseFile
                key={asset.id}
                asset={asset}
                release={release}
                restriction={
                  asset.plan_ids &&
                  (plans.data
                    ? `Only ${asset.plan_ids.map((id) => names.get(id) ?? "Unknown plan").join(", ")}`
                    : "Plan restricted")
                }
                replaced={asset.id === replaced}
                onReplace={() => onReplace(asset)}
                fallbackFocus={() => files.current}
              />
            ))}
          </ul>
          {canWrite ? (
            <p className="release-file-hold text-[13px] text-muted">
              {release.yanked_at
                ? "Removing a file permanently deletes it from storage."
                : "Removing a file permanently ends downloads for that file and version."}
            </p>
          ) : null}
        </>
      )}
      {release.yanked_at ? (
        <p className="text-muted">
          Yanked on {formatDate(release.yanked_at)}. Sites are no longer offered it.
        </p>
      ) : (
        <ReleaseActions release={release} onAddFiles={onAddFiles} />
      )}
      {release.notes ? (
        <DetailSection title="Release notes" collapsible>
          <p className="whitespace-pre-wrap">{release.notes}</p>
        </DetailSection>
      ) : null}
      <DetailSection title="Release details" collapsible>
        <Facts items={[["Release ID", <Mono key="release-id">{release.id}</Mono>]]} />
        <ul className="mt-4 grid gap-4">
          {release.assets.map((asset) => (
            <li key={asset.id}>
              <div className="mb-1 text-muted">
                <Mono>{asset.filename}</Mono>
              </div>
              <Facts
                items={[
                  ["Asset ID", <Mono key="asset-id">{asset.id}</Mono>],
                  ["SHA-256", <Mono key="sha256">{asset.sha256}</Mono>],
                  ...(asset.plan_ids
                    ? [
                        [
                          "Plan IDs",
                          <Mono key="plan-ids">{asset.plan_ids.join(", ")}</Mono>,
                        ] as const,
                      ]
                    : []),
                ]}
              />
            </li>
          ))}
        </ul>
      </DetailSection>
    </div>
  );
}

function ReleaseFile({
  asset,
  release,
  restriction,
  replaced,
  onReplace,
  fallbackFocus,
}: {
  asset: Asset;
  release: Release;
  restriction: string | null;
  replaced: boolean;
  onReplace: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const { canWrite, confirmed } = useContext(RoleContext);
  const description = useId();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const { error, run, setError } = useBusyAction();
  const remove = useOpMutation("releases.removeAsset", { invalidates: ["releases"] });
  const downloadLink = useOpMutation("releases.downloadLink", { invalidates: [] });
  const removeFile = () =>
    remove.mutateAsync({ release: release.id, asset: asset.id, confirm: true });
  const consequence = release.yanked_at
    ? `This will permanently delete ${asset.filename} in version ${release.version} from storage.`
    : `Downloads for ${asset.filename} in version ${release.version} will stop. This can't be undone.`;

  return (
    <li className="ok-action-row py-2.5 min-[641px]:grid min-[641px]:grid-cols-[minmax(0,1fr)_auto] min-[641px]:gap-x-3">
      <Mono>{asset.filename}</Mono>
      <div className="text-[13px] text-muted">
        {formatReleaseSize(asset.size)}
        {restriction ? ` · ${restriction}` : null}
        {asset.replaces === asset.filename ? (
          <div>The update for these plans</div>
        ) : asset.replaces ? (
          <div>
            Replaces <Mono>{asset.replaces}</Mono>
          </div>
        ) : null}
        {replaced && !release.yanked_at ? (
          <p role="status">Replaced. Downloads now serve the new file.</p>
        ) : null}
      </div>
      {canWrite || !release.yanked_at ? (
        <div className="mt-2 flex flex-wrap items-center gap-2 min-[641px]:col-start-2 min-[641px]:row-span-2 min-[641px]:row-start-1 min-[641px]:mt-0 min-[641px]:self-center">
          {release.yanked_at ? null : canWrite && confirmed ? (
            <CopyButton
              label="Copy 1-hour link"
              value={async () => (await downloadLink.mutateAsync({ asset: asset.id })).url}
            />
          ) : (
            <WriteButton size="sm">Copy 1-hour link</WriteButton>
          )}
          {canWrite && !release.yanked_at && readConfig().direct_upload_enabled ? (
            <WriteButton size="sm" disabled={remove.isPending} onClick={onReplace}>
              Replace
            </WriteButton>
          ) : null}
          {canWrite ? (
            <div className="ml-auto">
              <div className="release-file-hold">
                <span id={description} className="sr-only">
                  {consequence}
                </span>
                <HoldButton
                  labels={removeLabels}
                  disabled={!confirmed || remove.isPending || confirmOpen}
                  description={description}
                  onAssistiveConfirm={() => {
                    setError(null);
                    setConfirmOpen(true);
                  }}
                  onConfirm={async () => (await run(removeFile)).ok}
                  onDone={() => {
                    if (document.activeElement === document.body)
                      fallbackFocus()?.focus({ preventScroll: true });
                  }}
                />
              </div>
              <Confirm
                open={confirmOpen}
                onOpenChange={(open) => {
                  if (open) setError(null);
                  setConfirmOpen(open);
                }}
                title="Remove release file?"
                text={<span className="wrap-anywhere">{consequence}</span>}
                confirm="Remove file"
                busyLabel="Removing…"
                variant="danger"
                trigger={
                  <WriteButton
                    size="sm"
                    variant="ghost"
                    disabled={remove.isPending}
                    className="release-file-confirm min-h-11 text-danger"
                  >
                    Remove file…
                  </WriteButton>
                }
                fallbackFocus={fallbackFocus}
                onConfirm={removeFile}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="ok-error col-span-full mt-2 wrap-anywhere" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}

function ReleaseActions({ release, onAddFiles }: { release: Release; onAddFiles: () => void }) {
  const setChannel = useOpMutation("releases.setChannel", { invalidates: ["releases"] });
  const yank = useOpMutation("releases.yank", { invalidates: ["releases"] });
  const { busy, error, run } = useBusyAction();
  const channel = release.channel === "stable" ? "beta" : "stable";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <WriteButton size="sm" disabled={busy} onClick={onAddFiles}>
        Add files
      </WriteButton>
      <WriteButton
        size="sm"
        busy={busy}
        busyLabel="Moving…"
        onClick={() => void run(() => setChannel.mutateAsync({ release: release.id, channel }))}
      >
        {channel === "beta" ? "Move to beta" : "Move to stable"}
      </WriteButton>
      {error ? (
        <p className="ok-error" role="alert">
          {error}
        </p>
      ) : null}
      <Confirm
        title={`Yank ${release.version}?`}
        text={`Installed sites stop getting ${release.version} as an update, and its files can no longer be downloaded. This can't be undone.`}
        confirm="Yank release"
        busyLabel="Yanking…"
        trigger={
          <WriteButton size="sm" variant="ghost" className="text-danger" disabled={busy}>
            Yank…
          </WriteButton>
        }
        onConfirm={() => yank.mutateAsync({ release: release.id })}
      />
    </div>
  );
}
