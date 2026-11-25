import { Link } from "@tanstack/react-router";
import { Avatar } from "../../../shared/Avatar.tsx";
import { ApiError } from "../../../shared/errors.ts";
import { DrawerPanel } from "../../kit/drawer.tsx";
import { Drawer } from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { LicenseActions } from "./license-actions.tsx";
import { activeSiteCount, LicenseBlock } from "./license-block.tsx";
import { useLicenseRecords } from "./license-records.ts";
import { LicenseStatus } from "./status.tsx";

export function LicenseDrawer({
  id,
  onClose,
  customerId,
}: { id: string } & (
  | { onClose: () => void; customerId?: never }
  | { onClose?: never; customerId: string }
)) {
  const record = useOp("licenses.get", { license: id }, { retry: false });
  const missing =
    (record.error instanceof ApiError && record.error.status === 404) ||
    (customerId !== undefined && record.data && record.data.customer_id !== customerId);
  const license = missing ? undefined : record.data;
  const ownerId = license?.customer_id ?? "";
  const customer = useOp(
    "customers.get",
    { customer: ownerId },
    { enabled: !!license && !!onClose },
  );
  const { catalog, failed, pending, connectionNames, byPayment } = useLicenseRecords(ownerId, {
    enabled: !!license,
  });
  const details = license && catalog(license);
  const activeSites = license ? activeSiteCount(license) : 0;
  const failure = [record, customer, failed].find((query) => query?.error && !query.data);

  const content = {
    title: missing ? "License not found" : (details?.product?.name ?? "License"),
    badge: license ? <LicenseStatus state={license.state} showValid /> : null,
    rest:
      customer.data && details ? (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          {details.plan?.name ? (
            <span>
              {details.plan.name} <span aria-hidden="true">·</span>
            </span>
          ) : null}
          <Link
            to="/customers"
            search={{ id: customer.data.id, tab: "licenses" }}
            className="inline-flex max-w-full min-w-0 items-center gap-1.5"
          >
            <Avatar name={customer.data.name} email={customer.data.email} size={18} />
            <span className="min-w-0 wrap-anywhere">
              {customer.data.name || customer.data.email}
            </span>
          </Link>
        </span>
      ) : (
        details?.plan?.name
      ),
    actions:
      license && details && !pending && !failure ? (
        <LicenseActions
          license={license}
          activeSites={activeSites}
          plan={details.plan}
          priceWarning={details.priceWarning}
          showRenewal={!!onClose}
        />
      ) : null,
    children: missing ? (
      <div className="ok-text-links grid gap-4 justify-items-start text-muted">
        <p>It may have been removed, or the link is from another account.</p>
        {onClose ? (
          <Link
            from="/licenses"
            to="/licenses"
            search={(previous) => ({ ...previous, id: undefined })}
            replace
          >
            Licenses
          </Link>
        ) : null}
      </div>
    ) : failure?.error ? (
      <LoadFailure error={failure.error} retry={() => void failure.refetch()} />
    ) : license && (!onClose || customer.data) && !pending ? (
      <LicenseBlock
        license={license}
        activeSites={activeSites}
        connections={connectionNames}
        payments={byPayment}
      />
    ) : (
      <Skeleton label="Loading license…" />
    ),
  };
  return onClose ? <Drawer {...content} onClose={onClose} /> : <DrawerPanel {...content} nested />;
}
