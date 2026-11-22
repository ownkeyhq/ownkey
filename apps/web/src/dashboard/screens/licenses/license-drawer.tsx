import { Link } from "@tanstack/react-router";
import { ApiError } from "../../../shared/errors.ts";
import { Drawer } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { LicenseActions } from "./license-actions.tsx";
import { activeSiteCount, LicenseBlock } from "./license-block.tsx";
import { useLicenseRecords } from "./license-records.ts";
import { licenseState } from "./status.tsx";

export function LicenseDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const record = useOp("licenses.get", { license: id }, { retry: false });
  const missing = record.error instanceof ApiError && record.error.status === 404;
  const license = missing ? undefined : record.data;
  const customerId = license?.customer_id ?? "";
  const customer = useOp("customers.get", { customer: customerId }, { enabled: !!license });
  const { catalog, failed, pending, connectionNames, byPayment } = useLicenseRecords(customerId, {
    enabled: !!license,
  });
  const details = license && catalog(license);
  const activeSites = license ? activeSiteCount(license) : 0;
  const failure = [record, customer, failed].find((query) => query?.error && !query.data);

  return (
    <Drawer
      title={missing ? "License not found" : (details?.product?.name ?? "License")}
      rest={
        customer.data && details ? (
          <>
            {details.plan?.name ? `${details.plan.name} · ` : null}
            for{" "}
            <Link to="/customers" search={{ id: customer.data.id, tab: "licenses" }}>
              {customer.data.name || customer.data.email}
            </Link>
          </>
        ) : null
      }
      actions={
        license && details && !pending && !failure ? (
          <LicenseActions
            license={license}
            activeSites={activeSites}
            plan={details.plan}
            priceWarning={details.priceWarning}
            showRenewal
          />
        ) : null
      }
      onClose={onClose}
    >
      {missing ? (
        <div className="ok-text-links grid gap-4 justify-items-start text-muted">
          <p>It may have been removed, or the link is from another account.</p>
          <Link
            from="/licenses"
            to="/licenses"
            search={(previous) => ({ ...previous, id: undefined })}
            replace
          >
            Licenses
          </Link>
        </div>
      ) : failure?.error ? (
        <LoadFailure error={failure.error} retry={() => void failure.refetch()} />
      ) : license && customer.data && !pending ? (
        <LicenseBlock
          license={license}
          activeSites={activeSites}
          state={licenseState(license)}
          connections={connectionNames}
          payments={byPayment}
        />
      ) : (
        <p className="text-muted" role="status">
          Loading license…
        </p>
      )}
    </Drawer>
  );
}
