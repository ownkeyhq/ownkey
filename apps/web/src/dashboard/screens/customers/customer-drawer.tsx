import { useNavigate } from "@tanstack/react-router";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import type { Output } from "../../api.ts";
import { Country } from "../../kit/country.tsx";
import { DrawerSection, scrollDrawerSection } from "../../kit/drawer.tsx";
import {
  Drawer,
  DrawerForm,
  Field,
  Menu,
  RoleContext,
  useBusyAction,
  useDrawerView,
  writeItem,
} from "../../kit/index.ts";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LicenseDrawer } from "../licenses/license-drawer.tsx";
import { useLicenseRecords } from "../licenses/license-records.ts";
import { PaymentDrawer } from "../payments/payment-drawer.tsx";
import { ActionForm, nativeSelectClass } from "./action-form.tsx";
import {
  type Connections,
  CustomerDetails,
  CustomerLicenses,
  Emails,
  Payments,
} from "./customer-tabs.tsx";
import { LoadFailure } from "./load-failure.tsx";
import { CustomerCounts, CustomerRevenue, CustomerStatus } from "./summary.tsx";

type Customer = Output<"customers.get">;
type Tab = "profile" | "licenses" | "payments" | "emails";

export function CustomerDrawer({
  id,
  tab,
  licenseId,
  paymentId,
  onPickLicense,
  onPickPayment,
  onClose,
  onBack = onClose,
}: {
  id: string;
  tab?: Tab | undefined;
  onTab?: (tab: Tab) => void;
  licenseId?: string | undefined;
  paymentId?: string | undefined;
  onPickLicense?: (id: string) => void;
  onPickPayment?: (id: string) => void;
  onBack?: () => void;
  onClose: () => void;
}) {
  const navigate = useNavigate({ from: "/customers" });
  const { filter: brand, filterReady } = useBrandSelection();
  const customer = useOp("customers.get", { customer: id });
  const summary = useOp(
    "customers.listSummaries",
    { customer: id, ...(brand && { brand }), limit: 1 },
    { enabled: filterReady },
  );
  const licenses = useOp("licenses.listByCustomer", { customer: id });
  const data = customer.data;
  const totals = summary.data?.customers[0];
  const records = useLicenseRecords(id, {
    enabled: !!data,
    showLicenses: Boolean(licenses.data?.licenses.length),
  });
  const detail = licenseId
    ? {
        id: licenseId,
        content: <LicenseDrawer key={licenseId} id={licenseId} customerId={id} />,
        onBack,
      }
    : paymentId
      ? {
          id: paymentId,
          content: <PaymentDrawer key={paymentId} id={paymentId} customerId={id} />,
          onBack,
        }
      : undefined;
  const detailOpen = detail !== undefined;
  const section = useRef<HTMLDivElement>(null);
  const positioned = useRef<Tab | undefined>(undefined);
  const ready = Boolean(
    licenses.data && !summary.isPending && (!records.pending || records.failed),
  );

  useLayoutEffect(() => {
    if (positioned.current === tab || detailOpen || !ready) return;
    positioned.current = tab;
    scrollDrawerSection(section.current, !tab || tab === "profile" ? undefined : `customer-${tab}`);
  }, [tab, detailOpen, ready]);

  return (
    <Drawer
      title={data?.name || data?.email || "Customer"}
      identity={
        data ? (
          <span className="shrink-0">
            <Avatar name={data.name} email={data.email} size={28} />
          </span>
        ) : null
      }
      metadata={
        data ? (
          <>
            <CustomerMetadata customer={data} connections={records.connectionNames} />
            {totals ? (
              <div className="mt-3 grid gap-1.5">
                <div>
                  <CustomerStatus status={totals.status} />
                </div>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2">
                  <dt className="text-muted">Lifetime revenue</dt>
                  <dd className="font-medium text-fg">
                    <CustomerRevenue revenue={totals.revenue} />
                  </dd>
                </dl>
                <CustomerCounts payments={totals.payment_count} licenses={totals.license_count} />
              </div>
            ) : summary.error ? (
              <LoadFailure error={summary.error} retry={() => void summary.refetch()} />
            ) : summary.isPending ? (
              <Skeleton label="Loading customer summary…" />
            ) : null}
          </>
        ) : null
      }
      actions={data ? <CustomerActions customer={data} /> : null}
      detail={detail}
      onClose={onClose}
    >
      {!data ? (
        customer.error ? (
          <LoadFailure error={customer.error} retry={() => void customer.refetch()} />
        ) : (
          <Skeleton label="Loading customer…" />
        )
      ) : (
        <div ref={section}>
          <DrawerSection id="customer-licenses" title="Licenses">
            {licenses.error && !licenses.data ? (
              <LoadFailure error={licenses.error} retry={() => void licenses.refetch()} />
            ) : licenses.data?.licenses.length === 0 ? (
              <p className="text-muted">No licenses</p>
            ) : records.failed?.error ? (
              <LoadFailure
                error={records.failed.error}
                retry={() => void records.failed?.refetch()}
              />
            ) : licenses.data && !records.pending ? (
              <CustomerLicenses
                licenses={licenses.data.licenses}
                catalog={records.catalog}
                onPick={
                  onPickLicense ?? ((id) => void navigate({ to: "/licenses", search: { id } }))
                }
              />
            ) : (
              <Skeleton label="Loading licenses…" />
            )}
          </DrawerSection>
          <DrawerSection id="customer-payments" title="Payments">
            {records.failed?.error ? (
              <LoadFailure
                error={records.failed.error}
                retry={() => void records.failed?.refetch()}
              />
            ) : !records.pending ? (
              <Payments
                payments={records.transactions}
                connections={records.connectionNames}
                onPick={
                  onPickPayment ?? ((id) => void navigate({ to: "/payments", search: { id } }))
                }
              />
            ) : (
              <Skeleton label="Loading payments…" />
            )}
          </DrawerSection>
          <DrawerSection id="customer-emails" title="Emails">
            <Emails customer={id} />
          </DrawerSection>
          <DrawerSection>
            <CustomerDetails
              customer={data}
              payments={records.transactions}
              connections={records.connectionNames}
            />
          </DrawerSection>
        </div>
      )}
    </Drawer>
  );
}

function CustomerMetadata({
  customer,
  connections,
}: {
  customer: Customer;
  connections: Connections;
}) {
  const providers = new Set(
    customer.accounts
      .map(({ connection_id }) => connections.get(connection_id)?.provider)
      .filter((provider) => provider !== undefined),
  );
  return (
    <>
      {customer.name ? <p className="wrap-anywhere">{customer.email}</p> : null}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Country code={customer.country} />
        {Array.from(providers, (provider) => (
          <ProviderIcon key={provider} provider={provider} />
        ))}
      </div>
    </>
  );
}

function CustomerActions({ customer }: { customer: Customer }) {
  const { canWrite } = useContext(RoleContext);
  const { replace } = useDrawerView();
  const [notice, setNotice] = useState<string>();
  const copy = useBusyAction();
  const brands = useOp("brands.list", {});
  const missingBrand = brands.data?.brands.length === 0;

  async function copyValue(value: string, label: string) {
    setNotice(undefined);
    const result = await copy.run(() => navigator.clipboard.writeText(value));
    if (result.ok) setNotice(label);
  }

  return (
    <>
      <Menu
        label="Customer actions"
        items={[
          {
            label: "Copy email",
            disabled: copy.busy,
            onSelect: () => void copyValue(customer.email, "Email copied."),
          },
          {
            label: "Copy customer ID",
            disabled: copy.busy,
            onSelect: () => void copyValue(customer.id, "Customer ID copied."),
          },
          writeItem(canWrite, {
            label: "Send sign-in link",
            disabled: brands.isPending || missingBrand,
            ...(brands.isPending && { reason: "Loading brands…" }),
            ...(missingBrand && { reason: "A sign-in link needs a brand." }),
            onSelect: () => {
              setNotice(undefined);
              replace(
                <SignInForm customer={customer} onSent={() => setNotice("Sign-in link queued.")} />,
              );
            },
          }),
        ]}
      />
      {copy.error ? (
        <p className="ok-drawer-feedback ok-error wrap-anywhere" role="alert">
          {copy.error}
        </p>
      ) : null}
      {notice ? (
        <p className="ok-drawer-feedback text-[13px] text-muted" role="status">
          {notice}
        </p>
      ) : null}
    </>
  );
}

function SignInForm({ customer, onSent }: { customer: Customer; onSent: () => void }) {
  const brands = useOp("brands.list", {}, { retryOnMount: false });
  const mutation = useOpMutation("emails.sendSignInLink", { invalidates: ["emails"] });
  const options = brands.data?.brands;
  if (!options?.length) {
    return (
      <DrawerForm title="Send a sign-in link">
        {brands.error ? (
          <LoadFailure error={brands.error} retry={() => void brands.refetch()} />
        ) : (
          <p role="status" className="text-muted">
            {options ? "A sign-in link needs a brand." : "Loading brands…"}
          </p>
        )}
      </DrawerForm>
    );
  }
  return (
    <ActionForm
      title="Send a sign-in link"
      lead={
        <p>
          To <span className="wrap-anywhere">{customer.email}</span>. The customer signs in to copy
          keys, free sites and renew.
        </p>
      }
      submit="Send link"
      busyLabel="Sending…"
      onSave={(fields) =>
        mutation.mutateAsync({ customer: customer.id, brand: String(fields.get("brand")) })
      }
      onSaved={onSent}
    >
      {(error) => (
        <Field
          label="Brand"
          help="The email and the account page use this brand’s name and look."
          error={error}
        >
          {(props) => (
            <select {...props} name="brand" required className={nativeSelectClass}>
              {options.map((brand) => (
                <option key={brand.id} value={brand.id}>
                  {brand.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
    </ActionForm>
  );
}
