import type { Output } from "../../api.ts";
import { count, ShowMore } from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";

type License = Output<"licenses.get">;

export function activationUsage(
  grants: readonly string[],
  sites: readonly Pick<License["activations"][number], "product_id" | "kind" | "deactivated_at">[],
  exempt: boolean,
  devices: readonly Pick<Output<"devices.list">["devices"][number], "product_id">[],
) {
  const products = new Map(grants.map((id) => [id, { id, sites: 0, devices: 0, free: 0 }]));
  for (const site of sites) {
    const product = products.get(site.product_id);
    if (!product || site.deactivated_at !== null) continue;
    if (exempt && site.kind !== "production") product.free++;
    else product.sites++;
  }
  for (const device of devices) {
    const product = products.get(device.product_id);
    if (product) product.devices++;
  }
  return Array.from(products.values(), (product) => ({
    ...product,
    used: product.sites + product.devices,
  })).sort((a, b) => b.used - a.used);
}

export function useActivationUsage(license: License) {
  const devices = useOp("devices.list", { license_id: license.id }, { retry: false, staleTime: 0 });
  const plans = useOp("plans.list", {});
  const plan = plans.data?.plans.find(({ id }) => id === license.plan_id);
  const rows =
    plan && !devices.error && devices.data
      ? activationUsage(
          plan.grants,
          license.activations,
          license.site_exemption,
          devices.data.devices,
        )
      : undefined;
  return { devices, rows, pending: devices.isPending || plans.isPending };
}

export function ActivationUsage({
  usage,
  limit,
}: {
  usage: ReturnType<typeof useActivationUsage>;
  limit: number | null;
}) {
  const products = useOp("products.list", {});
  const { rows } = usage;
  if (usage.pending || (rows && rows.length > 1 && products.isPending)) {
    return <Skeleton label="Loading activations…" />;
  }
  if (!rows) return <p className="text-muted">Usage unavailable.</p>;
  const names = new Map(products.data?.products.map(({ id, name }) => [id, name]));

  return (
    <ShowMore items={rows} limit={5}>
      {(visible) => (
        <ul className="grid gap-4 tabular-nums">
          {visible.map(({ id, used, sites, devices, free }) => {
            const left = limit === null ? null : limit - used;
            const over = left !== null && left < 0;
            return (
              <li key={id} className="min-w-0">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  {rows.length > 1 && <span className="wrap-anywhere">{names.get(id) ?? id}</span>}
                  <span>
                    {limit === null
                      ? `${used.toLocaleString("en")} used, no limit`
                      : `${used.toLocaleString("en")} of ${limit.toLocaleString("en")}`}
                  </span>
                  {left !== null && (
                    <span className={`ml-auto text-[13px] ${over ? "text-warn" : "text-muted"}`}>
                      {Math.abs(left).toLocaleString("en")} {over ? "over" : "left"}
                    </span>
                  )}
                </div>
                {limit !== null && (
                  <div
                    aria-hidden="true"
                    className="my-1.5 h-1.5 overflow-hidden rounded-full bg-well"
                  >
                    <div
                      className={`h-full rounded-full ${over ? "bg-warn" : "bg-primary"}`}
                      style={{ width: `${over ? 100 : limit ? (used / limit) * 100 : 0}%` }}
                    />
                  </div>
                )}
                <p className="text-[13px] text-muted">
                  {count(sites, "site")} · {count(devices, "device")}
                  {free > 0 && ` · ${count(free, "free site")} excluded`}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </ShowMore>
  );
}
