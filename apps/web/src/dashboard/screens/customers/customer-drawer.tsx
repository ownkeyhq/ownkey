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
  Stats,
  useBusyAction,
  useDrawerView,
  writeItem,
} from "../../kit/index.ts";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { customerSummaryInput } from "../../preload.ts";
import { useOp, useOpMutation } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LicenseDrawer } from "../licenses/license-drawer.tsx";
import { failedOf, useLicenseRecords } from "../licenses/license-records.ts";
import { PaymentDrawer } from "../payments/payment-drawer.tsx";
import { ActionForm, nativeSelectClass } from "./action-form.tsx";
import {
  type Connections,
  CustomerDetails,
  CustomerLicenses,
  CustomerSubscriptions,
  Emails,
  Payments,
} from "./customer-tabs.tsx";
import { LoadFailure } from "./load-failure.tsx";
import { loadedCustomer } from "./loaded.ts";
import { CustomerRevenue, CustomerStatus } from "./summary.tsx";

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
  const summary = useOp("customers.listSummaries", customerSummaryInput(id, brand), {
    enabled: filterReady,
    placeholderData: () => {
      const row = loadedCustomer(id, brand);
      return (
        row && {
          customers: [row],
          currencies: [],
          next_cursor: null,
          exact_license_id: null,
          query_has_key_match: false,
        }
      );
    },
  });
  const licenses = useOp("licenses.listByCustomer", { customer: id });
  const totals = summary.data?.customers[0];
  const data = customer.data ?? (customer.error ? undefined : totals);
  const records = useLicenseRecords(id);
  const connections = records.connectionsReady ? records.connectionNames : undefined;
  const licensesFailed = failedOf(licenses) ?? records.catalogFailed;
  const ownLicenses =
    filterReady && (!brand || records.catalogReady)
      ? licenses.data?.licenses.filter(
          (license) => !brand || records.catalog(license).product?.brand_id === brand,
        )
      : undefined;
  const ownPayments = filterReady
    ? records.transactions?.filter((payment) => !brand || payment.brand_id === brand)
    : undefined;
  const hasSubscriptions =
    ownPayments?.some((payment) => payment.plan_id && payment.external_subscription_id) ?? false;
  const subscriptions = useOp(
    "customers.listSubscriptions",
    { customer: id },
    { enabled: hasSubscriptions },
  );
  const ownSubscriptions = records.catalogReady
    ? subscriptions.data?.subscriptions.filter(
        (item) => !brand || records.catalog(item).product?.brand_id === brand,
      )
    : undefined;
  const subscriptionsFailed = failedOf(subscriptions) ?? records.catalogFailed;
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
  const ready =
    !summary.isPending &&
    Boolean(licensesFailed || (licenses.data && records.catalogReady)) &&
    !records.payments.isPending;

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
          <CustomerMetadata
            customer={data}
            accounts={customer.data?.accounts}
            connections={records.connectionNames}
          />
        ) : null
      }
      headerStatus={totals ? <CustomerStatus status={totals.status} /> : null}
      actions={data ? <CustomerActions customer={data} /> : null}
      detail={detail}
      onClose={onClose}
    >
      {customer.error && !customer.data ? (
        <LoadFailure error={customer.error} retry={() => void customer.refetch()} />
      ) : (
        <div ref={section}>
          {totals ? (
            <Stats
              compact
              items={[
                { label: "Revenue", value: <CustomerRevenue revenue={totals.revenue} /> },
                { label: "Payments", value: totals.payment_count.toLocaleString("en") },
                { label: "Licenses", value: totals.license_count.toLocaleString("en") },
              ]}
            />
          ) : summary.error ? (
            <LoadFailure error={summary.error} retry={() => void summary.refetch()} />
          ) : summary.isPending ? (
            <Skeleton label="Loading customer summary…" />
          ) : null}
          <DrawerSection id="customer-licenses" title="Licenses">
            {ownLicenses?.length === 0 ? (
              <p className="text-muted">No licenses</p>
            ) : licensesFailed?.error ? (
              <LoadFailure
                error={licensesFailed.error}
                retry={() => void licensesFailed.refetch()}
              />
            ) : ownLicenses && records.catalogReady ? (
              <CustomerLicenses
                licenses={ownLicenses}
                catalog={records.catalog}
                onPick={
                  onPickLicense ?? ((id) => void navigate({ to: "/licenses/$id", params: { id } }))
                }
              />
            ) : (
              <Skeleton label="Loading licenses…" />
            )}
          </DrawerSection>
          {hasSubscriptions && ownSubscriptions?.length !== 0 ? (
            <DrawerSection id="customer-subscriptions" title="Subscriptions">
              {ownSubscriptions ? (
                <CustomerSubscriptions
                  subscriptions={ownSubscriptions}
                  catalog={records.catalog}
                  connections={records.connectionNames}
                />
              ) : subscriptionsFailed?.error ? (
                <LoadFailure
                  error={subscriptionsFailed.error}
                  retry={() => void subscriptionsFailed.refetch()}
                />
              ) : (
                <Skeleton label="Loading subscriptions…" />
              )}
            </DrawerSection>
          ) : null}
          <DrawerSection id="customer-payments" title="Payments">
            {records.payments.error && !records.transactions ? (
              <LoadFailure
                error={records.payments.error}
                retry={() => void records.payments.refetch()}
              />
            ) : ownPayments ? (
              <Payments
                payments={ownPayments}
                onPick={
                  onPickPayment ?? ((id) => void navigate({ to: "/payments/$id", params: { id } }))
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
            {records.connectionsFailed?.error ? (
              <LoadFailure
                error={records.connectionsFailed.error}
                retry={() => void records.connectionsFailed?.refetch()}
              />
            ) : customer.data && connections && records.transactions ? (
              <CustomerDetails
                customer={customer.data}
                payments={records.transactions}
                connections={connections}
              />
            ) : (
              <Skeleton label="Loading details…" />
            )}
          </DrawerSection>
        </div>
      )}
    </Drawer>
  );
}

function CustomerMetadata({
  customer,
  accounts = [],
  connections,
}: {
  customer: Pick<Customer, "name" | "email" | "country">;
  accounts: Customer["accounts"] | undefined;
  connections: Connections;
}) {
  const providers = new Set(
    accounts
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

type Recipient = Pick<Customer, "id" | "email">;

function CustomerActions({ customer }: { customer: Recipient }) {
  const role = useContext(RoleContext);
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
          writeItem(role, {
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

function SignInForm({ customer, onSent }: { customer: Recipient; onSent: () => void }) {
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
