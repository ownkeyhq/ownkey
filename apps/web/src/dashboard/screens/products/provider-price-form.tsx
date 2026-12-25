import { Link } from "@tanstack/react-router";
import { type FormEvent, useContext, useState } from "react";
import type { DashboardInput, Output } from "../../api.ts";
import {
  Button,
  Choice,
  DrawerForm,
  Field,
  Input,
  providerName,
  RoleContext,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { distinguishConnections } from "../activity/connections.tsx";
import { nativeSelectClass } from "../customers/action-form.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { formatMinor, isCurrency, isPriceAmount, moneyExample, parseMinor } from "./money.ts";
import {
  CurrencyField,
  currencyError,
  intervalError,
  PeriodField,
  validInteger,
} from "./plan-form.tsx";

type Plan = Output<"plans.list">["plans"][number];
type Mapping = DashboardInput<"plans.mapProviderPrice">;
type FieldErrors = Partial<
  Record<
    "amount" | "currency" | "interval_count" | "external_product_id" | "external_price_id",
    string
  >
>;

const kindNames = { new: "new-purchase", renewal: "renewal", locked: "locked" };

export function ProviderPriceForm({
  plan,
  product: { brand_id: brand, sales_only: salesOnly },
}: {
  plan: Plan;
  product: Output<"products.get">;
}) {
  const { back } = useDrawerView();
  const { canWrite } = useContext(RoleContext);
  const connections = useOp("connections.list", { brand, include_shared: true });
  const plans = useOp("plans.list", {});
  const brands = useOp("brands.list", {});
  const checkout = brands.data?.brands.find(({ id }) => id === brand)?.checkout_connection_id;
  const brandNames = new Map(brands.data?.brands.map(({ id, name }) => [id, name]));
  const connectionError =
    (!connections.data && connections.error) || (!brands.data && brands.error);
  const mapPrice = useOpMutation("plans.mapProviderPrice", { invalidates: ["plans"] });
  const { busy, error, run, setError } = useBusyAction();
  const [connection, setConnection] = useState<string>();
  const [kind, setKind] = useState<Mapping["kind"]>("new");
  const [amounts, setAmounts] = useState(() => {
    const currency = plan.currency ?? "USD";
    const renewal = plan.renewal_amount ?? plan.price_amount;
    return {
      new: plan.price_amount === null ? "" : formatMinor(plan.price_amount, currency),
      renewal: renewal === null ? "" : formatMinor(renewal, currency),
      locked: "",
    };
  });
  const [currency, setCurrency] = useState(plan.currency ?? "USD");
  const [billing, setBilling] = useState({
    unit: plan.interval,
    count: String(plan.interval_count),
  });
  const [externalProduct, setExternalProduct] = useState("");
  const [externalPrice, setExternalPrice] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});

  const choices =
    connections.data && brands.data
      ? distinguishConnections(connections.data.connections).filter(
          ({ provider, capabilities, state }) =>
            capabilities.price_mapping !== null &&
            state !== "closed" &&
            (!salesOnly || provider === "polar"),
        )
      : [];
  const selected =
    connection === undefined
      ? (choices.find(({ id }) => id === checkout) ??
        choices.find(({ brand_id }) => brand_id === brand) ??
        choices[0])
      : choices.find(({ id }) => id === connection);
  const provider = providerName(selected?.provider ?? "provider");
  const priceIdName =
    selected?.provider === "lemonsqueezy"
      ? "variant ID"
      : selected?.provider === "paddle_classic"
        ? "subscription plan ID"
        : "price ID";

  function clearErrors(...fields: (keyof FieldErrors)[]) {
    setErrors((previous) => {
      const next = { ...previous };
      for (const field of fields) delete next[field];
      return next;
    });
    setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite || !selected) return;

    const productId = externalProduct.trim() || null;
    const priceId = externalPrice.trim() || null;
    const validCurrency = isCurrency(currency);
    const amountCurrency = validCurrency ? currency : "USD";
    const amount = parseMinor(amounts[kind], amountCurrency);
    const next: FieldErrors = {};
    if (!isPriceAmount(amount))
      next.amount = `Enter an amount such as ${moneyExample(amountCurrency)}.`;
    if (!validCurrency) next.currency = currencyError;
    if (billing.unit !== null && !validInteger(billing.count, 1, 36)) {
      next.interval_count = intervalError;
    }
    if (selected.capabilities.price_mapping === "product" && productId === null) {
      next.external_product_id = `Enter the ${provider} product ID.`;
    }
    const productPurchase = selected.capabilities.price_mapping === "product" && kind === "new";
    const conflictingPrice = productPurchase
      ? plan.provider_prices.find(
          (price) =>
            price.connection_id === selected.id &&
            price.kind === "new" &&
            (priceId === null || price.external_price_id !== priceId),
        )
      : undefined;
    const otherPlan = productPurchase
      ? plans.data?.plans.find(
          (other) =>
            other.id !== plan.id &&
            other.provider_prices.some(
              (price) =>
                price.connection_id === selected.id &&
                price.kind === "new" &&
                price.external_product_id === productId,
            ),
        )
      : undefined;
    if (otherPlan) {
      next.external_product_id = `Another plan, ${otherPlan.name}, already sells this ${provider} product.`;
    }
    if (conflictingPrice) {
      const existingId = conflictingPrice.external_price_id;
      next.external_price_id =
        existingId === null
          ? `This plan already has a ${kindNames[kind]} price on this connection, and it can't be changed here yet.`
          : `This plan already has a ${kindNames[kind]} price on this connection. Enter its price ID, ${existingId}, to change it.`;
    } else if (selected.capabilities.price_mapping === "price" && priceId === null) {
      next.external_price_id = `Enter the ${provider} ${priceIdName}.`;
    }
    setErrors(next);
    setError(null);
    if (Object.keys(next).length > 0 || !isPriceAmount(amount)) return;

    const result = await run(() =>
      mapPrice.mutateAsync({
        plan: plan.id,
        connection_id: selected.id,
        kind,
        amount,
        currency,
        interval: billing.unit,
        interval_count: billing.unit === null ? null : Number(billing.count),
        external_product_id: productId,
        external_price_id: priceId,
      }),
    );
    if (result.ok) back();
  }

  return (
    <DrawerForm
      title="Map a provider price"
      lead={
        <span className="wrap-anywhere">
          {salesOnly
            ? `${plan.name}. Polar orders for this product are recorded as sales of the plan.`
            : `${plan.name}. Checkouts and webhooks find this plan by these IDs. Mapping the same price ID again updates it.`}
        </span>
      }
      busy={busy}
      onSubmit={submit}
      footer={
        <>
          {error ? (
            <p className="ok-error basis-full wrap-anywhere" role="alert">
              {error}
            </p>
          ) : null}
          <div className="ml-auto flex flex-wrap gap-2">
            <Button onClick={back} disabled={busy}>
              Cancel
            </Button>
            <WriteButton
              type="submit"
              variant="primary"
              disabled={!selected}
              busy={busy}
              busyLabel="Mapping…"
            >
              Map price
            </WriteButton>
          </div>
        </>
      }
    >
      {!connections.data || !brands.data ? (
        connectionError ? (
          <LoadFailure
            error={connectionError}
            retry={() => {
              if (connections.error) void connections.refetch();
              if (brands.error) void brands.refetch();
            }}
          />
        ) : (
          <Skeleton label="Loading connections…" />
        )
      ) : choices.length === 0 ? (
        <p className="ok-text-links text-muted">
          {salesOnly
            ? "Sales are recorded from Polar, and this brand has no Polar connection."
            : "No connections are available for mapping prices on this brand."}{" "}
          <Link to="/settings/connections">View connections</Link>
        </p>
      ) : (
        <Field label="Connection">
          {(attrs) => (
            <select
              {...attrs}
              className={nativeSelectClass}
              value={selected?.id ?? ""}
              disabled={busy}
              required
              onChange={(event) => {
                setConnection(event.target.value);
                clearErrors("external_product_id", "external_price_id");
              }}
            >
              {!selected ? <option value="" disabled /> : null}
              {choices.map(({ id, label, brand_id }) => {
                const sharedBrand = brand_id === brand ? undefined : brandNames.get(brand_id);
                return (
                  <option key={id} value={id}>
                    {sharedBrand ? `${label} · ${sharedBrand}` : label}
                  </option>
                );
              })}
            </select>
          )}
        </Field>
      )}
      {salesOnly ? null : (
        <Choice
          legend="Used for"
          value={kind}
          onChange={(value) => {
            setKind(value);
            clearErrors("amount", "external_price_id");
          }}
          options={[
            { value: "new", label: "New purchase", hint: "The first payment", disabled: busy },
            {
              value: "renewal",
              label: "Renewal",
              hint: "Renewals at the plan's price",
              disabled: busy,
            },
            {
              value: "locked",
              label: "Locked price",
              hint: "Renewals at a license's locked price",
              disabled: busy,
            },
          ]}
        />
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_5.25rem] items-start gap-3">
        <Field label="Amount" error={errors.amount}>
          {(attrs) => (
            <Input
              {...attrs}
              inputMode="decimal"
              value={amounts[kind]}
              required
              readOnly={busy}
              onChange={(event) => {
                const value = event.target.value;
                setAmounts((previous) => ({ ...previous, [kind]: value }));
                clearErrors("amount");
              }}
            />
          )}
        </Field>
        <CurrencyField
          currency={currency}
          required
          busy={busy}
          error={errors.currency}
          onChange={(value) => {
            setCurrency(value);
            clearErrors("currency", "amount");
          }}
        />
      </div>
      <PeriodField
        label="Billing"
        period={billing}
        busy={busy}
        error={errors.interval_count}
        onChange={(period) => {
          setBilling(period);
          clearErrors("interval_count");
        }}
      />
      <Field label="Provider product ID" error={errors.external_product_id}>
        {(attrs) => (
          <Input
            {...attrs}
            className="font-mono"
            maxLength={120}
            value={externalProduct}
            readOnly={busy}
            onChange={(event) => {
              setExternalProduct(event.target.value);
              clearErrors("external_product_id");
            }}
          />
        )}
      </Field>
      <Field
        label="Provider price ID"
        help={priceIdName === "price ID" ? undefined : `The ${priceIdName} in ${provider}.`}
        error={errors.external_price_id}
      >
        {(attrs) => (
          <Input
            {...attrs}
            className="font-mono"
            maxLength={120}
            value={externalPrice}
            readOnly={busy}
            onChange={(event) => {
              setExternalPrice(event.target.value);
              clearErrors("external_price_id");
            }}
          />
        )}
      </Field>
    </DrawerForm>
  );
}
