import { hostedTierPrice, hostedTiers } from "@ownkey/core/billing/tiers";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { formatDate } from "../../../shared/format.ts";
import { type Output, op } from "../../api.ts";
import {
  Empty,
  Page,
  Rows,
  Section,
  Status,
  Table,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { queryClient, useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { formatBytes } from "../products/format-bytes.ts";

type StorageUsage = Output<"releases.storageUsage">;

function tierLabel(tier: StorageUsage["tier"]) {
  if (tier === "operator_managed") return "Operator managed";
  if (tier === "trial") return "Trial";
  if (tier === "inactive") return "Inactive";
  return hostedTiers[tier].name;
}

function storageSize(bytes: number | null) {
  return bytes === null ? "Unlimited" : formatBytes(bytes, 1000);
}

export function Usage() {
  const usage = useOp("releases.storageUsage", {});

  return (
    <Page title="Usage" rest="Release storage across all brands.">
      {usage.error ? (
        <LoadFailure
          error={usage.error}
          retry={() => void usage.refetch({ cancelRefetch: false })}
        />
      ) : usage.data ? (
        <>
          <AccountStorage usage={usage.data} />
          <HostedBilling />
          <ProductStorage usage={usage.data.products} />
        </>
      ) : (
        <Skeleton label="Loading storage usage…" />
      )}
    </Page>
  );
}

const price = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

function HostedBilling() {
  const [returnedFromPolar] = useState(
    () => new URLSearchParams(location.search).get("billing") === "return",
  );
  const [checkingPayment, setCheckingPayment] = useState(returnedFromPolar);
  const billing = useOp(
    "hostedBilling.get",
    {},
    {
      refetchInterval: (query) => {
        const state = query.state.data?.state;
        return checkingPayment && (state === "checkout_open" || state === "subscribe")
          ? 3000
          : false;
      },
    },
  );
  const { busy, error, run } = useBusyAction();
  const account = billing.data;
  const state = account?.state;
  useEffect(() => {
    if (!checkingPayment || state === "subscribed") return;
    const timer = setTimeout(() => setCheckingPayment(false), 60_000);
    return () => clearTimeout(timer);
  }, [checkingPayment, state]);
  useEffect(() => {
    if (returnedFromPolar && state === "subscribed") {
      void queryClient.invalidateQueries({ queryKey: ["releases.storageUsage"] });
    }
  }, [returnedFromPolar, state]);
  if (!account || account.state === "unavailable") return null;

  const subscribe = account.state === "subscribe" || account.state === "checkout_open";
  async function openBilling() {
    await run(async () => {
      const { url } = subscribe
        ? await op("hostedBilling.checkout", { check_payment: returnedFromPolar })
        : await op("hostedBilling.portal", {});
      location.assign(url);
    });
  }

  let value: React.ReactNode;
  const paymentStatus = checkingPayment
    ? "Waiting for Polar to confirm your payment."
    : "Payment confirmation is pending.";
  switch (account.state) {
    case "trial":
      value = `Trial ends ${formatDate(account.ends_at)}`;
      break;
    case "custom":
      value = <a href="mailto:support@ownkey.dev">Contact us about a Custom plan</a>;
      break;
    case "checkout_open":
      value = returnedFromPolar ? paymentStatus : "Checkout started";
      break;
    case "subscribe":
      value = returnedFromPolar
        ? paymentStatus
        : `${hostedTiers[account.tier].name} · ${price.format(hostedTierPrice(account.tier, "month") / 100)}/month or ${price.format(hostedTierPrice(account.tier, "year") / 100)}/year`;
      break;
    case "subscribed":
      value = account.payment_due ? (
        <Status tone="warn">Payment past due</Status>
      ) : (
        "Managed in Polar"
      );
      break;
  }
  return (
    <Section title="Billing">
      <Rows
        items={[
          {
            label: "Subscription",
            value,
            action:
              subscribe || account.state === "subscribed" ? (
                <WriteButton
                  busy={busy}
                  busyLabel="Opening Polar…"
                  onClick={() => void openBilling()}
                >
                  {account.state === "subscribed"
                    ? "Manage billing"
                    : returnedFromPolar
                      ? "Check payment"
                      : account.state === "checkout_open"
                        ? "Resume checkout"
                        : "Subscribe"}
                </WriteButton>
              ) : null,
          },
        ]}
      />
      {error ? (
        <p className="mt-3 wrap-anywhere text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

function AccountStorage({ usage }: { usage: StorageUsage }) {
  const {
    tier,
    storage_limit_bytes,
    file_limit_bytes,
    committed_bytes,
    reserved_bytes,
    available_bytes,
  } = usage;
  const overage =
    storage_limit_bytes === null ? 0 : committed_bytes + reserved_bytes - storage_limit_bytes;

  return (
    <Section title="Account storage">
      <div className="tabular-nums">
        <Rows
          items={[
            { label: "Plan", value: tierLabel(tier) },
            { label: "Storage limit", value: storageSize(storage_limit_bytes) },
            { label: "File size limit", value: storageSize(file_limit_bytes) },
            { label: "Stored", value: storageSize(committed_bytes) },
            { label: "Reserved for uploads", value: storageSize(reserved_bytes) },
            { label: "Available", value: storageSize(available_bytes) },
          ]}
        />
        {overage > 0 ? (
          <p className="mt-3">
            <Status tone="warn">{storageSize(overage)} over the storage limit</Status>
          </p>
        ) : null}
      </div>
    </Section>
  );
}

function ProductStorage({ usage }: { usage: StorageUsage["products"] }) {
  const products = useOp("products.list", {}, { enabled: usage.length > 0 });
  const names = new Map(products.data?.products.map(({ id, name }) => [id, name]));

  return (
    <Section title="Storage by product">
      {usage.length === 0 ? (
        <Empty
          title="No release storage yet"
          text="Files and uploads appear here when you add them to a release."
          action={<Link to="/products">View products</Link>}
        />
      ) : products.error ? (
        <LoadFailure
          error={products.error}
          retry={() => void products.refetch({ cancelRefetch: false })}
        />
      ) : products.data ? (
        <Table
          head={[
            { key: "product", label: "Product", wide: true, className: "w-full wrap-anywhere" },
            { key: "stored", label: "Stored", className: "text-right tabular-nums" },
            { key: "reserved", label: "Reserved", className: "text-right tabular-nums" },
          ]}
          rows={usage.map(({ product_id, committed_bytes, reserved_bytes }) => ({
            key: product_id,
            cells: [
              names.get(product_id) ?? "Unknown product",
              storageSize(committed_bytes),
              storageSize(reserved_bytes),
            ],
          }))}
        />
      ) : (
        <Skeleton label="Loading products…" />
      )}
    </Section>
  );
}
