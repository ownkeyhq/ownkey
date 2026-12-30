import { hostedTierPrice, hostedTiers } from "@ownkey/core/billing/tiers";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useContext, useEffect, useState } from "react";
import { formatDate } from "../../../shared/format.ts";
import { type Output, op } from "../../api.ts";
import {
  Empty,
  Page,
  RoleContext,
  Rows,
  Section,
  Status,
  Table,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { cn } from "../../lib/utils.ts";
import { queryClient, useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { formatBytes } from "../products/format-bytes.ts";

type StorageUsage = Output<"releases.storageUsage">;

function Detailed({ children, detail }: { children: ReactNode; detail: string | null }) {
  return (
    <>
      {children}
      {detail ? <span className="block text-[13px] text-muted">{detail}</span> : null}
    </>
  );
}

function planValue(tier: StorageUsage["tier"], trialEndsAt: string | null) {
  if (tier === "operator_managed") return "Operator managed";
  if (tier === "trial") {
    return <Detailed detail={trialEndsAt && `Ends ${formatDate(trialEndsAt)}`}>Trial</Detailed>;
  }
  if (tier === "inactive") return "Inactive";
  const { name, licenses } = hostedTiers[tier];
  return (
    <Detailed detail={`Up to ${licenses.toLocaleString("en")} valid licenses`}>{name}</Detailed>
  );
}

function storageSize(bytes: number | null) {
  return bytes === null ? "Unlimited" : formatBytes(bytes, 1000);
}

export function Usage() {
  const usage = useOp("releases.storageUsage", {});

  return (
    <Page title="Plan and usage">
      {usage.error ? (
        <LoadFailure
          error={usage.error}
          retry={() => void usage.refetch({ cancelRefetch: false })}
        />
      ) : usage.data ? (
        <>
          <Subscription tier={usage.data.tier} />
          {usage.data.tier === "trial" || usage.data.tier === "inactive" ? <TrialLimits /> : null}
          <StorageBar usage={usage.data} />
          <ProductStorage usage={usage.data.products} />
        </>
      ) : (
        <Skeleton label="Loading plan and usage…" />
      )}
    </Page>
  );
}

const price = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

function Subscription({ tier }: { tier: StorageUsage["tier"] }) {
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
        return checkingPayment && state === "checkout_open" ? 3000 : false;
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
  const trialEndsAt = account && "trial_ends_at" in account ? account.trial_ends_at : null;
  const plan = { label: "Plan", value: planValue(tier, trialEndsAt) };
  if (!account || account.state === "unavailable")
    return (
      <Section title="Subscription">
        <Rows items={[plan]} />
      </Section>
    );

  const subscribe = account.state === "subscribe" || account.state === "checkout_open";
  const checkPayment = account.state === "checkout_open" && returnedFromPolar;
  async function openBilling() {
    await run(async () => {
      const { url } = subscribe
        ? await op("hostedBilling.checkout", { check_payment: checkPayment })
        : await op("hostedBilling.portal", {});
      location.assign(url);
    });
  }

  let value: ReactNode;
  const paymentStatus = checkingPayment
    ? "Waiting for Polar to confirm your payment."
    : "Payment confirmation is pending.";
  switch (account.state) {
    case "custom":
      value = <a href="mailto:support@ownkey.dev">Contact us about a Custom plan</a>;
      break;
    case "checkout_open":
      value = checkPayment ? paymentStatus : "Checkout started";
      break;
    case "subscribe":
      value = `${hostedTiers[account.tier].name} · ${price.format(hostedTierPrice(account.tier, "month") / 100)}/month or ${price.format(hostedTierPrice(account.tier, "year") / 100)}/year`;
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
    <Section title="Subscription">
      <Rows
        items={[
          plan,
          {
            label: "Billing",
            value: (
              <Detailed
                detail={
                  subscribe && !checkPayment && trialEndsAt
                    ? "You pay today and the paid plan starts today. The rest of the trial is not added."
                    : null
                }
              >
                {value}
              </Detailed>
            ),
            action:
              subscribe || account.state === "subscribed" ? (
                <WriteButton
                  busy={busy}
                  busyLabel="Opening Polar…"
                  onClick={() => void openBilling()}
                >
                  {account.state === "subscribed"
                    ? "Manage billing"
                    : checkPayment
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
        <p className="ok-error mt-3 wrap-anywhere" role="alert">
          {error}
        </p>
      ) : null}
    </Section>
  );
}

function TrialLimits() {
  const { owner } = useContext(RoleContext);
  const limits = useOp("hostedBilling.trialLimits", {}).data?.limits;
  const noCheckout = useOp("hostedBilling.get", {}).data?.state === "unavailable";
  if (!limits) return null;
  const { licenses, license_limit, event_bytes, event_byte_limit, requests_per_minute } = limits;
  const count = (value: number) => value.toLocaleString("en");
  const licensesFull = licenses >= license_limit;
  // Most events are smaller than 10 KB.
  const eventsFull = event_bytes > event_byte_limit - 10_000;
  return (
    <Section title="Trial limits">
      <Rows
        items={[
          {
            label: "Licenses",
            value: (
              <Limit
                full={licensesFull}
                text={
                  licensesFull
                    ? "Payments still create licenses. The API and imports cannot add more."
                    : undefined
                }
              >
                {count(licenses)} of {count(license_limit)}
              </Limit>
            ),
          },
          {
            label: "Payment events",
            value: (
              <Limit
                full={eventsFull}
                text="Space frees up through the day. Your payment provider sends refused events again, but in Lemon Squeezy you resend them from its webhook settings."
              >
                {storageSize(event_bytes)} of {storageSize(event_byte_limit)} a day
              </Limit>
            ),
          },
          {
            label: "API and dashboard",
            value: `Up to ${count(requests_per_minute)} requests a minute`,
          },
        ]}
      />
      <p className="ok-text-links mt-3 text-[13px] text-muted">
        A paid plan lifts these limits.
        {noCheckout && !owner ? " The account owner can start one." : null}
        {noCheckout && owner ? (
          <>
            {" "}
            To start one, write to <a href="mailto:support@ownkey.dev">support@ownkey.dev</a>.
          </>
        ) : null}
      </p>
    </Section>
  );
}

function Limit(props: { full: boolean; text: string | undefined; children: ReactNode }) {
  return (
    <>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="tabular-nums">{props.children}</span>
        {props.full && <Status tone="warn">Limit reached</Status>}
      </span>
      {props.text && <span className="mt-1 block text-[13px] text-muted">{props.text}</span>}
    </>
  );
}

function StorageBar({ usage }: { usage: StorageUsage }) {
  const { storage_limit_bytes: limit, file_limit_bytes, committed_bytes, reserved_bytes } = usage;
  const used = committed_bytes + reserved_bytes;
  const over = limit === null ? 0 : used - limit;
  return (
    <Section title="Release storage">
      <div className="pt-1 tabular-nums">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p>
            <span className="text-[22px] tracking-[-0.022em]">{storageSize(used)}</span>
            <span className="text-muted">
              {limit === null ? " used, no limit" : ` of ${storageSize(limit)} used`}
            </span>
          </p>
          {limit === null ? null : over > 0 ? (
            <Status tone="warn">{storageSize(over)} over the storage limit</Status>
          ) : (
            <p className="text-muted">{storageSize(usage.available_bytes)} left</p>
          )}
        </div>
        {limit === null ? null : (
          <div aria-hidden="true" className="mt-3 h-2 overflow-hidden rounded-full bg-well">
            <div
              className={cn("h-full rounded-full", over > 0 ? "bg-warn" : "bg-primary")}
              style={{ width: `${used ? Math.min(100, (used / limit) * 100) : 0}%` }}
            />
          </div>
        )}
        <p className="mt-3 text-[13px] text-muted">
          {file_limit_bytes ? `One file can be up to ${storageSize(file_limit_bytes)}. ` : null}
          {reserved_bytes
            ? `${storageSize(reserved_bytes)} is reserved for uploads in progress.`
            : null}
        </p>
      </div>
    </Section>
  );
}

function ProductStorage({ usage }: { usage: StorageUsage["products"] }) {
  const products = useOp("products.list", {}, { enabled: usage.length > 0 });
  const names = new Map(products.data?.products.map(({ id, name }) => [id, name]));
  const reserved = usage.some(({ reserved_bytes }) => reserved_bytes > 0);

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
            ...(reserved
              ? [{ key: "reserved", label: "Reserved", className: "text-right tabular-nums" }]
              : []),
          ]}
          rows={usage.map(({ product_id, committed_bytes, reserved_bytes }) => ({
            key: product_id,
            cells: [
              names.get(product_id) ?? "Unknown product",
              storageSize(committed_bytes),
              ...(reserved ? [storageSize(reserved_bytes)] : []),
            ],
          }))}
        />
      ) : (
        <Skeleton label="Loading products…" />
      )}
    </Section>
  );
}
