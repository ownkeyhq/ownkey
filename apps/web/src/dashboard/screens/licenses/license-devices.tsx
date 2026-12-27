import type { UseQueryResult } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { Confirm, Mono, ShowMore, WriteButton } from "../../kit/index.ts";
import { RelativeDate } from "../../kit/relative-date.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";

type Device = Output<"devices.list">["devices"][number];

export function LicenseDevices({
  license,
  devices,
}: {
  license: Output<"licenses.get">;
  devices: UseQueryResult<Output<"devices.list">>;
}) {
  const products = useOp("products.list", {});
  const release = useOpMutation("devices.release", { invalidates: ["devices"] });
  const [selected, setSelected] = useState<Device>();
  const heading = useRef<HTMLSpanElement>(null);
  const rowId = useId();
  const active = devices.error ? undefined : devices.data?.devices;

  return (
    <DetailSection
      title={
        <span ref={heading} tabIndex={-1}>
          Devices
        </span>
      }
      aside={active?.length.toLocaleString("en")}
    >
      {devices.error ? (
        <LoadFailure error={devices.error} retry={() => void devices.refetch()} />
      ) : !active ? (
        <Skeleton label="Loading devices…" />
      ) : active.length === 0 ? (
        <p className="text-[13px] text-muted">
          No active devices. They appear here after activation.
        </p>
      ) : (
        <>
          {license.activation_limit !== null && (
            <p className="text-[13px] text-muted">
              Sites and devices share the limit for each product.
            </p>
          )}
          <ShowMore items={active} limit={5}>
            {(visible) => (
              <ul className="ok-action-list" data-no-last-divider>
                {visible.map((device) => (
                  <li
                    key={device.id}
                    className="ok-action-row flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="min-w-0 wrap-anywhere">
                      <div id={`${rowId}-${device.id}`}>
                        {device.product_id !== license.product_id && (
                          <p>
                            {products.data?.products.find(({ id }) => id === device.product_id)
                              ?.name ?? device.product_id}
                          </p>
                        )}
                        <Mono>{device.label}</Mono>
                      </div>
                      <p className="text-[13px] text-muted">
                        <RelativeDate value={device.first_seen_at} prefix="Activated" /> ·{" "}
                        <RelativeDate value={device.last_seen_at} prefix="Last seen" />
                      </p>
                    </div>
                    <WriteButton
                      name="release-device"
                      size="sm"
                      aria-describedby={`${rowId}-${device.id}`}
                      disabled={release.isPending}
                      onClick={() => setSelected(device)}
                    >
                      Release
                    </WriteButton>
                  </li>
                ))}
              </ul>
            )}
          </ShowMore>
        </>
      )}
      {selected && (
        <Confirm
          title="Release this device?"
          text={
            <p className="wrap-anywhere">
              <Mono>{selected.label}</Mono> loses access at its next check or when its offline
              license expires.
            </p>
          }
          confirm="Release device"
          busyLabel="Releasing…"
          open
          fallbackFocus={() => heading.current}
          onOpenChange={(open) => {
            if (open) return;
            setSelected(undefined);
            if (release.isError) {
              release.reset();
              void devices.refetch();
            }
          }}
          onConfirm={() => release.mutateAsync({ activation: selected.id })}
        />
      )}
    </DetailSection>
  );
}
