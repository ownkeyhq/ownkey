import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import { ApiError } from "../../../shared/errors.ts";
import { DrawerPanel } from "../../kit/drawer.tsx";
import { Drawer } from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { LicenseActions } from "./license-actions.tsx";
import { activeSiteCount, LicenseBlock, LicenseSections } from "./license-block.tsx";
import { failedOf, useLicenseRecords } from "./license-records.ts";
import { loadedCustomerLicense, loadedLicense } from "./loaded.ts";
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
  const [row] = useState(() => loadedLicense(id, customerId));
  const [owned] = useState(() =>
    customerId === undefined ? undefined : loadedCustomerLicense(id, customerId),
  );
  const shown = license ?? (missing || record.error ? undefined : (row ?? owned));
  const state = shown && (license ?? row)?.state;
  const ownerId = customerId ?? shown?.customer_id;
  const customer = useOp(
    "customers.get",
    { customer: ownerId ?? "" },
    { enabled: !!ownerId && !!onClose && !row },
  );
  const owner = customer.data ?? (row && { name: row.customer_name, email: row.customer_email });
  const records = useLicenseRecords(ownerId);
  const details = shown && records.catalog(shown);
  const planName = details?.plan?.name ?? row?.plan_name;
  const activeSites = license
    ? activeSiteCount(license)
    : row
      ? row.sites.production + (row.site_exemption ? 0 : row.sites.staging + row.sites.local)
      : undefined;
  const failure = failedOf(
    record,
    customer,
    records.payments,
    ...[records.connectionsFailed, records.actionsFailed].filter((query) => query !== undefined),
  );
  const retry = failure?.error ? (
    <LoadFailure error={failure.error} retry={() => void failure.refetch()} />
  ) : null;

  const content = {
    title: missing
      ? "License not found"
      : (details?.product?.name ?? row?.product_name ?? "License"),
    badge: state ? <LicenseStatus state={state} showValid /> : null,
    rest:
      onClose && owner && ownerId ? (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
          {planName ? (
            <span>
              {planName} <span aria-hidden="true">·</span>
            </span>
          ) : null}
          <Link
            to="/customers/$id"
            params={{ id: ownerId }}
            search={{ tab: "licenses" }}
            className="inline-flex max-w-full min-w-0 items-center gap-1.5"
          >
            <Avatar name={owner.name} email={owner.email} size={18} />
            <span className="min-w-0 wrap-anywhere">{owner.name || owner.email}</span>
          </Link>
        </span>
      ) : (
        planName
      ),
    actions:
      license && details && records.actionsReady ? (
        <LicenseActions
          license={license}
          activeSites={activeSiteCount(license)}
          plan={details.plan}
          priceWarning={details.priceWarning}
          showRenewal={!!onClose}
        />
      ) : shown ? (
        <span className="w-9" />
      ) : null,
    children: missing ? (
      <div className="ok-text-links grid gap-4 justify-items-start text-muted">
        <p>It may have been removed, or the link is from another account.</p>
        {onClose ? (
          <Link from="/licenses" to="/licenses" search={true} replace>
            Licenses
          </Link>
        ) : null}
      </div>
    ) : shown ? (
      <>
        {retry ? <div className="mb-4">{retry}</div> : null}
        <LicenseBlock license={shown} activeSites={activeSites}>
          {license ? (
            <LicenseSections
              license={license}
              connections={records.connectionsReady ? records.connectionNames : undefined}
              payments={records.transactions && records.byPayment}
            />
          ) : (
            <Skeleton label="Loading license…" />
          )}
        </LicenseBlock>
      </>
    ) : (
      (retry ?? <Skeleton label="Loading license…" />)
    ),
  };
  return onClose ? <Drawer {...content} onClose={onClose} /> : <DrawerPanel {...content} nested />;
}
