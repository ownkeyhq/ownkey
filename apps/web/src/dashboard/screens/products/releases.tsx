import { useState } from "react";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Empty, Facts, Mono, ShowMore, Status, Table, Truncate } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { Details } from "./details.tsx";

type Release = Output<"releases.list">["releases"][number];

function formatBytes(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  const index = bytes < 1024 ? 0 : Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1);
  return `${(bytes / 1024 ** index).toLocaleString("en", { maximumFractionDigits: 1 })} ${units[index]}`;
}

export function ProductReleases({ product }: { product: string }) {
  const releases = useOp("releases.list", { product });
  const [open, setOpen] = useState<string>();
  if (!releases.data) {
    return releases.error ? (
      <LoadFailure error={releases.error} retry={() => void releases.refetch()} />
    ) : (
      <p className="text-muted" role="status">
        Loading releases…
      </p>
    );
  }

  if (releases.data.releases.length === 0) {
    return <Empty title="No releases yet" text="Publish the first release with the CLI." />;
  }

  return (
    <ShowMore items={releases.data.releases} limit={50}>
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
              content: <ReleaseFiles release={release} />,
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
  );
}

function ReleaseFiles({ release }: { release: Release }) {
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
        <p className="text-muted">No assets</p>
      ) : (
        <ul className="grid divide-y divide-border">
          {release.assets.map((asset) => (
            <li key={asset.id} className="py-2">
              <Mono>{asset.filename}</Mono>
              <div className="text-[13px] text-muted">
                {formatBytes(asset.size)}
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
            </li>
          ))}
        </ul>
      )}
      <Details>
        <Facts
          items={[
            ["Release ID", <Mono key="release-id">{release.id}</Mono>],
            ...(release.yanked_at ? [["Yanked on", formatDate(release.yanked_at)] as const] : []),
          ]}
        />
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
      </Details>
    </div>
  );
}
