import { useState } from "react";
import { formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import { DrawerSection } from "../../kit/drawer.tsx";
import {
  count,
  Facts,
  Mono,
  ProviderMark,
  providerName,
  Status,
  Table,
  Truncate,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { ProviderIcon } from "../../kit/provider-label.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { DesktopPlan } from "./desktop-plan.tsx";
import { PlanForm } from "./plan-form.tsx";
import {
  type MappingAction,
  PriceMappingDialog,
  PriceMappingMenu,
} from "./provider-price-actions.tsx";
import { ProviderPriceForm } from "./provider-price-form.tsx";

type Plan = Output<"plans.list">["plans"][number];
type Price = Plan["provider_prices"][number];
const priceKinds = { new: "New purchase", renewal: "Renewal", locked: "Locked" };

function billing(interval: Plan["interval"], count: number | null) {
  if (interval === null) return "Lifetime";
  if (count !== null && count !== 1) return `Every ${count} ${interval}s`;
  return interval === "year" ? "Yearly" : "Monthly";
}

function planPrice(amount: number | null, currency: Plan["currency"]) {
  return amount !== null && currency ? formatMoney(amount, currency) : "—";
}

export function ProductPlans({
  product,
  plans,
}: {
  product: Output<"products.get">;
  plans: ReturnType<typeof useOp<"plans.list">>;
}) {
  const { replace } = useDrawerView();
  const [open, setOpen] = useState<string>();
  const ownPlans = plans.data?.plans.filter((plan) => plan.product_id === product.id);
  const connections = useOp(
    "connections.list",
    { brand: product.brand_id, include_shared: true },
    {
      enabled: ownPlans?.some((plan) => plan.provider_prices.length > 0) ?? false,
    },
  );
  const connectionById = new Map(
    connections.data?.connections.map((connection) => [connection.id, connection]),
  );

  return (
    <DrawerSection id="product-plans">
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h2 className="text-[15px] font-medium">Plans</h2>
        {ownPlans ? (
          <WriteButton size="sm" onClick={() => replace(<PlanForm product={product} />)}>
            Create plan
          </WriteButton>
        ) : null}
      </div>
      {!ownPlans ? (
        plans.error ? (
          <LoadFailure error={plans.error} retry={() => void plans.refetch()} />
        ) : (
          <Skeleton label="Loading plans…" />
        )
      ) : ownPlans.length === 0 ? (
        <p className="text-muted">No plans yet</p>
      ) : (
        <Table
          chevron
          hideHead
          head={[
            { key: "plan", label: "Plan", wide: true },
            { key: "price", label: "Price", className: "w-[1%] text-right tabular-nums" },
          ]}
          rows={ownPlans.map((plan) => {
            const providers = new Map(
              plan.provider_prices.flatMap((price) => {
                const connection = connectionById.get(price.connection_id);
                return connection
                  ? [[`${connection.provider}:${connection.mode}`, connection] as const]
                  : [];
              }),
            );
            return {
              key: plan.id,
              onOpen: () => setOpen(open === plan.id ? undefined : plan.id),
              disclosure: {
                expanded: open === plan.id,
                content: <PlanDetails product={product} plan={plan} plans={ownPlans} />,
              },
              cells: [
                <>
                  <span className="flex min-w-0 items-center gap-2">
                    {open === plan.id ? (
                      <span className="min-w-0 wrap-anywhere">{plan.name}</span>
                    ) : (
                      <Truncate>{plan.name}</Truncate>
                    )}
                    {Array.from(providers, ([key, { provider, mode }]) => (
                      <ProviderIcon
                        key={key}
                        provider={provider}
                        suffix={mode === "sandbox" ? " · Test" : ""}
                      />
                    ))}
                  </span>
                  <span className="block text-[13px] font-normal text-muted">
                    {product.sales_only
                      ? null
                      : `${plan.kind === "bundle" ? "Bundle" : "Single"} · `}
                    {billing(plan.interval, plan.interval_count)}
                  </span>
                </>,
                planPrice(plan.price_amount, plan.currency),
              ],
            };
          })}
        />
      )}
    </DrawerSection>
  );
}

function PlanDetails({
  product,
  plan,
  plans,
}: {
  product: Output<"products.get">;
  plan: Plan;
  plans: Plan[];
}) {
  const { replace } = useDrawerView();
  return (
    <div className="wrap-anywhere">
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h3 className="font-medium">Plan terms</h3>
        <WriteButton
          variant="ghost"
          size="sm"
          onClick={() => replace(<PlanForm product={product} plan={plan} />)}
        >
          Edit plan
        </WriteButton>
      </div>
      <Facts
        items={[
          ["Price", planPrice(plan.price_amount, plan.currency)],
          ["Renewal price", planPrice(plan.renewal_amount, plan.currency)],
          ["Billing", billing(plan.interval, plan.interval_count)],
          ...(product.sales_only
            ? []
            : [
                ["Production sites", plan.activation_limit ?? "Unlimited"] as const,
                ["Free local and staging sites", plan.free_sites] as const,
                ["Downloads", plan.downloads === "lifetime" ? "For life" : "While paid"] as const,
                [
                  "Support",
                  plan.support_interval
                    ? count(plan.support_interval_count ?? 1, plan.support_interval)
                    : "No support period",
                ] as const,
              ]),
          ["Plan ID", <Mono key="plan-id">{plan.id}</Mono>],
        ]}
      />
      {plan.kind === "bundle" && !product.sales_only ? <Grants ids={plan.grants} /> : null}
      {!product.sales_only && <DesktopPlan product={product} plan={plan} />}
      <ProviderPrices plan={plan} plans={plans} product={product} />
    </div>
  );
}

function Grants({ ids }: { ids: string[] }) {
  const products = useOp("products.list", {});
  return (
    <div className="mt-5">
      <h3 className="mb-1 font-medium">Granted products</h3>
      {products.data ? (
        <ul className="grid gap-0.5">
          {ids.map((id) => (
            <li key={id} className="wrap-anywhere">
              {products.data.products.find((product) => product.id === id)?.name ??
                "Unknown product"}
            </li>
          ))}
        </ul>
      ) : products.error ? (
        <LoadFailure error={products.error} retry={() => void products.refetch()} />
      ) : (
        <Skeleton label="Loading granted products…" />
      )}
    </div>
  );
}

function ProviderPrices({
  plan,
  plans,
  product,
}: {
  plan: Plan;
  plans: Plan[];
  product: Output<"products.get">;
}) {
  const { replace } = useDrawerView();
  const prices = plan.provider_prices;
  const [removedRows, setRemoved] = useState<Price[]>([]);
  const removed = removedRows.filter(
    (row) =>
      !prices.some(
        (price) =>
          price.connection_id === row.connection_id &&
          price.kind === row.kind &&
          price.external_product_id === row.external_product_id &&
          price.external_price_id === row.external_price_id,
      ),
  );
  const [dialog, setDialog] = useState<{
    action: MappingAction;
    plan: Plan;
    price: Price;
    provider: string;
    priceName: string;
  } | null>(null);
  const connections = useOp(
    "connections.list",
    { brand: product.brand_id, include_shared: true },
    {
      enabled: prices.length + removed.length > 0,
    },
  );
  const connectionFor = (price: Price) =>
    connections.data?.connections.find(({ id }) => id === price.connection_id);
  const name = (price: Price) => {
    const connection = connectionFor(price);
    if (!connection) return "Unknown connection";
    return (
      <span className="flex min-w-0 items-center gap-2">
        <ProviderMark provider={connection.provider} />
        <Truncate>
          {providerName(connection.provider)}
          {connection.mode === "sandbox" ? " · Test" : ""}
        </Truncate>
      </span>
    );
  };
  // A sales-only plan has new prices only, besides the ones kept from its earlier Polar products.
  const kind = (price: Price) =>
    product.sales_only && price.kind === "new" ? null : priceKinds[price.kind];
  const mapButton = `map-price-${plan.id}`;
  const actionButton = (price: Price) => `price-actions-${price.id}`;
  const remapButton = (price: Price) => `remap-price-${price.id}`;

  return (
    <div className="mt-5">
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h3 className="font-medium">Provider prices</h3>
        {prices.length > 0 || removed.length === 0 ? (
          <WriteButton
            id={mapButton}
            variant="ghost"
            size="sm"
            onClick={() => replace(<ProviderPriceForm plan={plan} product={product} />)}
          >
            {prices.length === 0 ? "Map to plan" : "Map price"}
          </WriteButton>
        ) : null}
      </div>
      {prices.length + removed.length === 0 ? (
        <p className="text-muted">
          {product.sales_only
            ? "No provider prices. Polar orders can't find this plan yet."
            : "No provider prices. Checkouts and webhooks can't find this plan yet."}
        </p>
      ) : !connections.data ? (
        connections.error ? (
          <LoadFailure error={connections.error} retry={() => void connections.refetch()} />
        ) : (
          <Skeleton label="Loading provider prices…" />
        )
      ) : (
        <>
          <Table
            head={[
              { key: "connection", label: "Connection", wide: true, className: "pr-2" },
              { key: "amount", label: "Amount", className: "pr-2 text-right tabular-nums" },
              {
                key: "actions",
                label: <span className="sr-only">Actions</span>,
                className: "w-px",
              },
            ]}
            rows={[
              ...prices.map((price) => {
                const connection = connectionFor(price);
                const provider = connection ? providerName(connection.provider) : "Provider";
                const amount = formatMoney(price.amount, price.currency);
                const priceName = `${provider} ${(kind(price) ?? "price").toLowerCase()} (${amount})`;
                return {
                  key: price.id,
                  cells: [
                    <>
                      {name(price)}
                      <div className="text-[13px] text-muted">
                        {[kind(price), billing(price.interval, price.interval_count)]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </>,
                    amount,
                    connection ? (
                      <PriceMappingMenu
                        key="actions"
                        id={actionButton(price)}
                        plan={plan}
                        plans={plans}
                        label={`Actions for ${priceName}`}
                        onAction={(action) =>
                          setDialog({ action, plan, price, provider, priceName })
                        }
                      />
                    ) : null,
                  ],
                };
              }),
              ...removed.map((price) => ({
                key: price.id,
                cells: [
                  <div key="status" className="grid gap-0.5">
                    {name(price)}
                    <Status tone="warn">Not mapped</Status>
                  </div>,
                  formatMoney(price.amount, price.currency),
                  <WriteButton
                    key="remap"
                    id={remapButton(price)}
                    variant="ghost"
                    size="sm"
                    onClick={() => replace(<ProviderPriceForm plan={plan} product={product} />)}
                  >
                    Map to plan
                  </WriteButton>,
                ],
              })),
            ]}
          />
          {prices.length > 0 ? (
            <DetailSection title="Details" collapsible>
              <ul className="grid gap-4">
                {prices.map((price) => (
                  <li key={price.id}>
                    <div className="mb-1 text-muted">
                      {name(price)} {kind(price)}
                    </div>
                    <Facts
                      items={[
                        [
                          "Provider product ID",
                          <Mono key="product-id">{price.external_product_id ?? "—"}</Mono>,
                        ],
                        [
                          "Provider price ID",
                          <Mono key="price-id">{price.external_price_id ?? "—"}</Mono>,
                        ],
                      ]}
                    />
                  </li>
                ))}
              </ul>
            </DetailSection>
          ) : null}
        </>
      )}
      {dialog ? (
        <PriceMappingDialog
          {...dialog}
          onClose={() => setDialog(null)}
          onSuccess={() => {
            if (dialog.action.kind === "remove") {
              setRemoved((rows) => [...rows, dialog.price]);
            }
            setDialog(null);
          }}
          focusAfterClose={() =>
            document.getElementById(actionButton(dialog.price)) ??
            document.getElementById(remapButton(dialog.price)) ??
            document.getElementById(mapButton)
          }
        />
      ) : null}
    </div>
  );
}
