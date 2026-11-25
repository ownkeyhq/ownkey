import { useContext, useState } from "react";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import {
  Confirm,
  CopyButton,
  Empty,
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

type Release = Output<"releases.list">["releases"][number];

export function ProductReleases({ product }: { product: Pick<Output<"products.get">, "id"> }) {
  const { replace } = useDrawerView();
  const releases = useOp("releases.list", { product: product.id });
  const [open, setOpen] = useState<string>();
  const [created, setCreated] = useState<string>();
  if (!releases.data) {
    return releases.error ? (
      <LoadFailure error={releases.error} retry={() => void releases.refetch()} />
    ) : (
      <Skeleton label="Loading releases…" />
    );
  }

  const entries = releases.data.releases;
  function publish(existing?: Release) {
    const stable = entries.find(({ channel, yanked_at }) => channel === "stable" && !yanked_at);
    replace(
      <ReleaseForm
        product={product.id}
        stableVersion={stable?.version}
        {...(existing ? { existing } : {})}
        onSaved={(id) => {
          setCreated(id);
          setOpen(id);
        }}
      />,
    );
  }

  if (entries.length === 0) {
    return (
      <Empty
        title="No releases yet"
        text="Publish the first release so licensed sites can download and update."
        action={<WriteButton onClick={() => publish()}>Publish release</WriteButton>}
      />
    );
  }

  return (
    <>
      <div className="mb-4 flex justify-end">
        <WriteButton size="sm" onClick={() => publish()}>
          Publish release
        </WriteButton>
      </div>
      <ShowMore
        items={entries}
        limit={Math.max(50, entries.findIndex(({ id }) => id === created) + 1)}
      >
        {(visible) => (
          <Table
            chevron
            head={[
              { key: "version", label: "Version", wide: true },
              { key: "channel", label: "Channel" },
              { key: "published", label: "Published", className: "tabular-nums text-muted" },
            ]}
            rows={visible.map((release) => ({
              key: release.id,
              onOpen: () => setOpen(open === release.id ? undefined : release.id),
              disclosure: {
                expanded: open === release.id,
                content: <ReleaseFiles release={release} onAddFiles={() => publish(release)} />,
              },
              cells: [
                <Mono key="version">
                  <Truncate>{release.version}</Truncate>
                </Mono>,
                <>
                  {release.channel === "beta" ? "Beta" : "Stable"}
                  {release.yanked_at ? (
                    <span className="block">
                      <Status tone="danger">Yanked</Status>
                    </span>
                  ) : null}
                </>,
                formatDate(release.released_at),
              ],
            }))}
          />
        )}
      </ShowMore>
    </>
  );
}

function ReleaseFiles({ release, onAddFiles }: { release: Release; onAddFiles: () => void }) {
  const { canWrite } = useContext(RoleContext);
  const remove = useOpMutation("releases.removeAsset", {
    invalidates: ["releases"],
  });
  const downloadLink = useOpMutation("releases.downloadLink", { invalidates: [] });
  const plans = useOp(
    "plans.list",
    {},
    {
      enabled: release.assets.some(({ plan_ids }) => plan_ids !== null),
    },
  );
  const names = new Map(plans.data?.plans.map((plan) => [plan.id, plan.name]));
  return (
    <div className="grid gap-3 wrap-anywhere">
      {release.notes ? <p className="whitespace-pre-wrap">{release.notes}</p> : null}
      {plans.error && !plans.data ? (
        <LoadFailure error={plans.error} retry={() => void plans.refetch()} />
      ) : null}
      {release.assets.length === 0 ? (
        <p className="text-muted">No files yet.</p>
      ) : (
        <ul className="grid divide-y divide-border">
          {release.assets.map((asset) => (
            <li key={asset.id} className="py-2">
              <Mono>{asset.filename}</Mono>
              <div className="text-[13px] text-muted">
                {formatReleaseSize(asset.size)}
                {asset.plan_ids ? (
                  <>
                    {" "}
                    ·{" "}
                    {plans.data
                      ? `Only ${asset.plan_ids.map((id) => names.get(id) ?? "Unknown plan").join(", ")}`
                      : "Plan restricted"}
                  </>
                ) : null}
                {asset.replaces ? (
                  <div>
                    Replaces <Mono>{asset.replaces}</Mono>
                  </div>
                ) : null}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {release.yanked_at ? null : canWrite ? (
                  <CopyButton
                    label="Copy 1-hour link"
                    value={async () => (await downloadLink.mutateAsync({ asset: asset.id })).url}
                  />
                ) : (
                  <WriteButton size="sm">Copy 1-hour link</WriteButton>
                )}
                {canWrite && (
                  <Confirm
                    title="Remove release file?"
                    text={
                      <span className="wrap-anywhere">{`Downloads for ${asset.filename} in version ${release.version} will stop. This can't be undone.`}</span>
                    }
                    confirm="Remove file"
                    busyLabel="Removing…"
                    trigger={
                      <WriteButton size="sm" variant="ghost" className="text-danger">
                        Remove file…
                      </WriteButton>
                    }
                    onConfirm={() =>
                      remove.mutateAsync({ release: release.id, asset: asset.id, confirm: true })
                    }
                  />
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {release.yanked_at ? (
        <p className="text-muted">
          Yanked on {formatDate(release.yanked_at)}. Sites are no longer offered it.
        </p>
      ) : (
        <ReleaseActions release={release} onAddFiles={onAddFiles} />
      )}
      <DetailSection title="Details" collapsible>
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
