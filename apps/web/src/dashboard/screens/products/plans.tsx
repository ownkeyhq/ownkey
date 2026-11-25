import { useState } from "react";
import { formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { DetailSection } from "../../kit/detail-section.tsx";
import {
  count,
  Empty,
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
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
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

export function ProductPlans({ product }: { product: Output<"products.get"> }) {
  const { replace } = useDrawerView();
  const plans = useOp("plans.list", {});
  if (!plans.data) {
    return plans.error ? (
      <LoadFailure error={plans.error} retry={() => void plans.refetch()} />
    ) : (
      <p className="text-muted" role="status">
        Loading plans…
      </p>
    );
  }

  const create = () => replace(<PlanForm product={product} />);
  const ownPlans = plans.data.plans.filter((plan) => plan.product_id === product.id);
  if (ownPlans.length === 0) {
    return (
      <Empty
        title="No plans yet"
        text="A plan sets the price, the site limit and how long updates last."
        action={<WriteButton onClick={create}>Create plan</WriteButton>}
      />
    );
  }

  return (
    <div className="wrap-anywhere">
      <div className="mb-4 flex justify-end">
        <WriteButton size="sm" onClick={create}>
          Create plan
        </WriteButton>
      </div>
      {ownPlans.map((plan) => (
        <DetailSection
          key={plan.id}
          title={plan.name}
          aside={
            <WriteButton
              variant="ghost"
              size="sm"
              onClick={() => replace(<PlanForm product={product} plan={plan} />)}
            >
              Edit
            </WriteButton>
          }
        >
          <Facts
            items={[
              ["Type", plan.kind === "bundle" ? "Bundle" : "Single"],
              ["Production sites", plan.activation_limit ?? "Unlimited"],
              ["Free local and staging sites", plan.free_sites],
              ["Billing", billing(plan.interval, plan.interval_count)],
              ["Downloads", plan.downloads === "lifetime" ? "For life" : "While paid"],
              [
                "Support",
                plan.support_interval
                  ? count(plan.support_interval_count ?? 1, plan.support_interval)
                  : "No support period",
              ],
              [
                "Price",
                plan.price_amount !== null && plan.currency
                  ? formatMoney(plan.price_amount, plan.currency)
                  : "—",
              ],
              [
                "Renewal price",
                plan.renewal_amount !== null && plan.currency
                  ? formatMoney(plan.renewal_amount, plan.currency)
                  : "—",
              ],
            ]}
          />
          {plan.kind === "bundle" ? <Grants ids={plan.grants} /> : null}
          <ProviderPrices plan={plan} plans={ownPlans} brand={product.brand_id} />
        </DetailSection>
      ))}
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
        <p className="text-muted" role="status">
          Loading granted products…
        </p>
      )}
    </div>
  );
}

function ProviderPrices({ plan, plans, brand }: { plan: Plan; plans: Plan[]; brand: string }) {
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
    { brand },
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
            onClick={() => replace(<ProviderPriceForm plan={plan} brand={brand} />)}
          >
            {prices.length === 0 ? "Map to plan" : "Map price"}
          </WriteButton>
        ) : null}
      </div>
      {prices.length + removed.length === 0 ? (
        <p className="text-muted">
          No provider prices. Checkouts and webhooks can't find this plan yet.
        </p>
      ) : !connections.data ? (
        connections.error ? (
          <LoadFailure error={connections.error} retry={() => void connections.refetch()} />
        ) : (
          <p className="text-muted" role="status">
            Loading provider prices…
          </p>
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
                const amount = formatMoney(price.amount, price.currency, "code");
                const priceName = `${provider} ${priceKinds[price.kind].toLowerCase()} (${amount})`;
                return {
                  key: price.id,
                  cells: [
                    <>
                      {name(price)}
                      <div className="text-[13px] text-muted">
                        {priceKinds[price.kind]} · {billing(price.interval, price.interval_count)}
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
                  formatMoney(price.amount, price.currency, "code"),
                  <WriteButton
                    key="remap"
                    id={remapButton(price)}
                    variant="ghost"
                    size="sm"
                    onClick={() => replace(<ProviderPriceForm plan={plan} brand={brand} />)}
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
                      {name(price)} {priceKinds[price.kind]}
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
