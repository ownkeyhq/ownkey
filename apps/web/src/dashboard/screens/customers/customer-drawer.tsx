import { useContext, useState } from "react";
import type { Output } from "../../api.ts";
import {
  Drawer,
  DrawerForm,
  Empty,
  Field,
  Menu,
  RoleContext,
  Tabs,
  useBusyAction,
  useDrawerView,
  writeItem,
} from "../../kit/index.ts";
import { useOp, useOpMutation } from "../../query.ts";
import { LicenseBlock } from "../licenses/license-block.tsx";
import { ActionForm, nativeSelectClass } from "./action-form.tsx";
import { Emails, Payments, Profile } from "./customer-tabs.tsx";
import { LoadFailure } from "./load-failure.tsx";

type Customer = Output<"customers.get">;
const tabs = [
  { value: "profile", label: "Profile" },
  { value: "licenses", label: "Licenses" },
  { value: "payments", label: "Payments" },
  { value: "emails", label: "Emails" },
] as const;
type Tab = (typeof tabs)[number]["value"];

export function CustomerDrawer({
  id,
  tab,
  onTab,
  onClose,
}: {
  id: string;
  tab: Tab | undefined;
  onTab: (tab: Tab) => void;
  onClose: () => void;
}) {
  const customer = useOp("customers.get", { customer: id });
  const licenses = useOp("licenses.listByCustomer", { customer: id });
  const data = customer.data;
  const error = customer.error ?? licenses.error;
  const nextTab =
    tab ?? (licenses.data ? (licenses.data.licenses.length ? "licenses" : "profile") : undefined);

  return (
    <Drawer
      title={data?.name || data?.email || "Customer"}
      actions={data ? <CustomerActions customer={data} /> : null}
      tabs={
        data && nextTab ? (
          <Tabs tabs={tabs} current={nextTab} onChange={onTab} label="Customer sections" />
        ) : null
      }
      onClose={onClose}
    >
      {!data || !licenses.data ? (
        error ? (
          <LoadFailure
            error={error}
            retry={() => {
              if (customer.error) void customer.refetch();
              if (licenses.error) void licenses.refetch();
            }}
          />
        ) : (
          <p role="status" className="text-muted">
            Loading customer…
          </p>
        )
      ) : nextTab === "emails" ? (
        <Emails customer={id} />
      ) : (
        <CustomerRecords customer={data} licenses={licenses.data.licenses} tab={nextTab} />
      )}
    </Drawer>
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
    <div className="grid justify-items-end gap-1">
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
        <p className="ok-error max-w-52 text-right wrap-anywhere" role="alert">
          {copy.error}
        </p>
      ) : null}
      {notice ? (
        <p className="text-[13px] text-muted" role="status">
          {notice}
        </p>
      ) : null}
    </div>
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

function CustomerRecords({
  customer,
  licenses,
  tab,
}: {
  customer: Customer;
  licenses: Output<"licenses.listByCustomer">["licenses"];
  tab: Exclude<Tab, "emails"> | undefined;
}) {
  const connections = useOp("connections.list", {});
  const payments = useOp("payments.listByCustomerWithMoney", { customer: customer.id });
  const transactions = payments.data?.payments ?? [];
  const connectionNames = new Map<string, { provider: string }>(
    connections.data?.connections.map((item) => [item.id, item]),
  );
  const needsEddSources =
    connections.data !== undefined &&
    transactions.some((payment) => !connectionNames.has(payment.connection_id));
  const eddSources = useOp("imports.edd.listSources", {}, { enabled: needsEddSources });
  const showLicenses = tab === "licenses" && licenses.length > 0;
  const products = useOp("products.list", {}, { enabled: showLicenses });
  const plans = useOp("plans.list", {}, { enabled: showLicenses });
  const brands = useOp("brands.list", {}, { enabled: showLicenses });
  const warnings = useOp("connections.listPriceWarnings", {}, { enabled: showLicenses });
  if (tab === "licenses" && licenses.length === 0) return <Empty title="No licenses" />;

  const required = [
    connections,
    payments,
    ...(needsEddSources ? [eddSources] : []),
    ...(showLicenses ? [products, plans, brands, warnings] : []),
  ];
  const failed = required.find((query) => !query.data && query.error);
  if (failed?.error)
    return <LoadFailure error={failed.error} retry={() => void failed.refetch()} />;
  if (required.some((query) => !query.data)) {
    return (
      <p role="status" className="text-muted">
        Loading {tab ?? "profile"}…
      </p>
    );
  }

  for (const { id } of eddSources.data?.sources ?? []) {
    if (!connectionNames.has(id)) connectionNames.set(id, { provider: "edd" });
  }
  if (tab === "payments") {
    return <Payments payments={transactions} connections={connectionNames} licenses={licenses} />;
  }
  if (tab !== "licenses") {
    return <Profile customer={customer} payments={transactions} connections={connectionNames} />;
  }

  const byPayment = new Map(transactions.map((payment) => [payment.id, payment]));
  const byProduct = new Map(products.data?.products.map((product) => [product.id, product]));
  const byPlan = new Map(plans.data?.plans.map((plan) => [plan.id, plan]));
  const byBrand = new Map(brands.data?.brands.map((brand) => [brand.id, brand]));
  const warningConnections = new Set(warnings.data?.connection_ids);
  return licenses.toReversed().map((license) => {
    const product = byProduct.get(license.product_id);
    const connection = product && byBrand.get(product.brand_id)?.checkout_connection_id;
    const priceWarning = connection != null && warningConnections.has(connection);
    return (
      <LicenseBlock
        key={license.id}
        summary={license}
        product={product}
        plan={byPlan.get(license.plan_id)}
        priceWarning={priceWarning}
        connections={connectionNames}
        payments={byPayment}
      />
    );
  });
}
