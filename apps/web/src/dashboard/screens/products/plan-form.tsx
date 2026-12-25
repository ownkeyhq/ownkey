import { type FormEvent, useContext, useId, useState } from "react";
import type { DashboardInput, Output } from "../../api.ts";
import {
  Button,
  Choice,
  Confirm,
  DrawerForm,
  Field,
  Input,
  RoleContext,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { nativeSelectClass } from "../customers/action-form.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { PriceWarning } from "../price-warning.tsx";
import { formatMinor, isCurrency, isPriceAmount, moneyExample, parseMinor } from "./money.ts";

type Product = Output<"products.get">;
type Plan = Output<"plans.list">["plans"][number];
type PlanFields = Required<Omit<DashboardInput<"plans.create">, "product">>;
type FieldErrors = Partial<Record<keyof PlanFields | "grants", string>>;
type Period = { unit: Plan["interval"]; count: string };

export const currencyError = "Enter a three-letter code such as USD.";
export const intervalError = "Enter 1 to 36.";

export function validInteger(text: string, min: number, max: number): boolean {
  const value = Number(text);
  return /^\d+$/.test(text) && value >= min && value <= max;
}

function initialDraft(plan: Plan | undefined) {
  const currency = plan?.currency ?? "USD";
  const billing: Period = {
    unit: plan ? plan.interval : "year",
    count: String(plan?.interval_count ?? 1),
  };
  const support: Period = {
    unit: plan ? plan.support_interval : "year",
    count: String(plan?.support_interval_count ?? 1),
  };
  return {
    name: plan?.name ?? "",
    kind: plan?.kind ?? "single",
    limit: String(plan?.activation_limit ?? 1),
    unlimited: plan?.activation_limit === null,
    freeSites: String(plan?.free_sites ?? 10),
    billing,
    downloads: plan?.downloads ?? "while_paid",
    support,
    price: plan?.price_amount == null ? "" : formatMinor(plan.price_amount, currency),
    renewal: plan?.renewal_amount == null ? "" : formatMinor(plan.renewal_amount, currency),
    currency,
  };
}

function changedFields(values: PlanFields, saved: Plan): Partial<PlanFields> {
  const changes: Partial<PlanFields> = { ...values };
  for (const key of Object.keys(values) as (keyof PlanFields)[]) {
    if (values[key] === saved[key]) delete changes[key];
  }
  return changes;
}

export function PlanForm({ product, plan }: { product: Product; plan?: Plan }) {
  const { back } = useDrawerView();
  const { canWrite } = useContext(RoleContext);
  const create = useOpMutation("plans.create", { invalidates: ["plans"] });
  const update = useOpMutation("plans.update", { invalidates: ["plans"] });
  const setGrants = useOpMutation("plans.setGrants", { invalidates: ["plans"] });
  const { busy, error, run, setError } = useBusyAction();
  const [saved, setSaved] = useState(plan);
  const [draft, setDraft] = useState(() => initialDraft(plan));
  const [grants, setDraftGrants] = useState(() =>
    (plan?.grants ?? []).filter((id) => id !== product.id),
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [confirming, setConfirming] = useState(false);
  const salesOnly = product.sales_only;
  const bundle = draft.kind === "bundle" && !salesOnly;
  const lifetime = draft.billing.unit === null;
  const validCurrency = isCurrency(draft.currency);
  const amountCurrency = validCurrency ? draft.currency : "USD";
  const hasPrice = draft.price.trim() !== "";
  const hasRenewal = !lifetime && draft.renewal.trim() !== "";
  const price = parseMinor(draft.price, amountCurrency);
  const renewal = lifetime
    ? saved?.interval === null
      ? saved.renewal_amount
      : null
    : hasRenewal
      ? parseMinor(draft.renewal, amountCurrency)
      : saved?.renewal_amount === null &&
          price === saved.price_amount &&
          draft.billing.unit === saved.interval
        ? null
        : price;
  const currency =
    saved?.currency === null && draft.currency === "USD" && price === null && renewal === null
      ? null
      : draft.currency || null;
  const priceChanged =
    saved &&
    (price !== saved.price_amount ||
      renewal !== saved.renewal_amount ||
      currency !== saved.currency);
  const savedGrants = saved?.grants.filter((id) => id !== product.id) ?? [];
  const grantsChanged =
    bundle &&
    (grants.length !== savedGrants.length || grants.some((id) => !savedGrants.includes(id)));
  const removedGrants = savedGrants.filter((id) => !bundle || !grants.includes(id));
  const products = useOp("products.list", {}, { enabled: bundle || savedGrants.length > 0 });
  const removedProductNames = removedGrants.map(
    (id) =>
      products.data?.products.find((product) => product.id === id)?.name ?? "an unknown product",
  );
  const brands = useOp("brands.list", {});
  const warnings = useOp("connections.listPriceWarnings", {});
  const checkout = brands.data?.brands.find(
    ({ id }) => id === product.brand_id,
  )?.checkout_connection_id;
  const priceWarning =
    checkout && !salesOnly ? warnings.data?.connection_ids.includes(checkout) : false;

  const supportCount = draft.support.unit === null ? null : Number(draft.support.count);
  const values: PlanFields = {
    name: draft.name === saved?.name ? draft.name : draft.name.trim(),
    kind: draft.kind,
    activation_limit: draft.unlimited ? null : Number(draft.limit),
    free_sites: Number(draft.freeSites),
    interval: draft.billing.unit,
    interval_count: lifetime ? (saved?.interval_count ?? 1) : Number(draft.billing.count),
    downloads: draft.downloads,
    support_interval: draft.support.unit,
    support_interval_count:
      saved?.support_interval === draft.support.unit &&
      (supportCount === null || (supportCount === 1 && saved.support_interval_count === null))
        ? saved.support_interval_count
        : supportCount,
    price_amount: price,
    renewal_amount: renewal,
    currency,
  };
  const changes = saved ? changedFields(values, saved) : values;
  const hasChanges = Object.keys(changes).length > 0;

  function change<K extends keyof typeof draft>(
    field: K,
    value: (typeof draft)[K],
    ...clear: (keyof FieldErrors)[]
  ) {
    setDraft((previous) => ({ ...previous, [field]: value }));
    clearErrors(...clear);
  }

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
    if (busy || confirming || !canWrite) return;

    const next: FieldErrors = {};
    if (!values.name.trim() || values.name.length > 120) next.name = "Enter the plan name.";
    if (bundle && grants.length === 0 && (hasChanges || grantsChanged)) {
      next.grants = "Pick at least one other product, or make it a single plan.";
    }
    if (!draft.unlimited && !validInteger(draft.limit, 1, 100_000)) {
      next.activation_limit = "Enter 1 to 100,000, or choose Unlimited.";
    }
    if (!validInteger(draft.freeSites, 0, 1_000)) next.free_sites = "Enter 0 to 1,000.";
    if (!lifetime && !validInteger(draft.billing.count, 1, 36)) next.interval_count = intervalError;
    if (draft.support.unit !== null && !validInteger(draft.support.count, 1, 36)) {
      next.support_interval_count = intervalError;
    }
    const example = moneyExample(amountCurrency);
    if (hasPrice && !isPriceAmount(price)) {
      next.price_amount = `Enter an amount such as ${example}.`;
    }
    if (hasRenewal && !isPriceAmount(renewal)) {
      next.renewal_amount = `Enter an amount such as ${example}.`;
    }
    if (!validCurrency && (draft.currency !== "" || hasPrice || hasRenewal)) {
      next.currency = currencyError;
    }
    setErrors(next);
    setError(null);
    if (Object.keys(next).length > 0) return;
    if (removedGrants.length > 0) {
      setConfirming(true);
      return;
    }
    await save();
  }

  async function save() {
    if (saved && !hasChanges && !grantsChanged) {
      back();
      return;
    }
    let current = saved;
    const result = await run(async () => {
      const clearGrants = saved?.kind === "bundle" && !bundle;
      if (clearGrants) {
        current = await setGrants.mutateAsync({ plan: saved.id, products: [] });
      }
      if (!current) {
        current = await create.mutateAsync({ product: product.id, ...values });
      } else if (hasChanges) {
        const id = current.id;
        try {
          current = await update.mutateAsync({ plan: id, ...changes });
        } catch (failure) {
          if (clearGrants) {
            try {
              current = await setGrants.mutateAsync({ plan: id, products: savedGrants });
            } catch {}
          }
          throw failure;
        }
      }

      if (grantsChanged) {
        current = await setGrants.mutateAsync({ plan: current.id, products: grants });
      }
    });
    if (result.ok) back();
    else setSaved(current);
  }

  return (
    <DrawerForm
      title={saved ? `Edit ${saved.name}` : "Create plan"}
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
              busy={busy}
              busyLabel={saved ? "Saving…" : "Creating…"}
            >
              {saved ? "Save changes" : "Create plan"}
            </WriteButton>
          </div>
        </>
      }
    >
      <Field
        label="Name"
        help={salesOnly ? undefined : "Buyers see it at checkout and on the account page."}
        error={errors.name}
      >
        {(attrs) => (
          <Input
            {...attrs}
            value={draft.name}
            maxLength={120}
            required
            readOnly={busy}
            onChange={(event) => change("name", event.target.value, "name")}
          />
        )}
      </Field>
      {salesOnly ? null : (
        <>
          <div className="wrap-anywhere">
            <Choice
              legend="Type"
              value={draft.kind}
              onChange={(kind) => change("kind", kind, "grants")}
              options={[
                {
                  value: "single",
                  label: "Single",
                  hint: `A key for ${product.name}`,
                  disabled: busy,
                },
                {
                  value: "bundle",
                  label: "Bundle",
                  hint: "One key for several products",
                  disabled: busy,
                },
              ]}
            />
          </div>
          {bundle ? (
            <BundleProducts
              product={product}
              products={products}
              granted={plan?.grants ?? []}
              grants={grants}
              busy={busy}
              error={errors.grants}
              onToggle={(id, checked) => {
                setDraftGrants((previous) =>
                  checked ? [...previous, id] : previous.filter((item) => item !== id),
                );
                clearErrors("grants");
              }}
            />
          ) : null}
          <div className="grid grid-cols-2 items-start gap-3">
            <Field
              label="Production sites"
              help="Local and staging sites don't count."
              error={errors.activation_limit}
            >
              {(attrs) => (
                <>
                  <Input
                    {...attrs}
                    type="number"
                    min={1}
                    max={100_000}
                    value={draft.unlimited ? "" : draft.limit}
                    disabled={draft.unlimited}
                    readOnly={busy}
                    onChange={(event) => change("limit", event.target.value, "activation_limit")}
                  />
                  <label className="flex items-center gap-2 font-normal">
                    <input
                      type="checkbox"
                      checked={draft.unlimited}
                      disabled={busy}
                      onChange={(event) =>
                        change("unlimited", event.target.checked, "activation_limit")
                      }
                    />
                    Unlimited
                  </label>
                </>
              )}
            </Field>
            <Field
              label="Free local and staging sites"
              help="How many local and staging sites a license can hold at once."
              error={errors.free_sites}
            >
              {(attrs) => (
                <Input
                  {...attrs}
                  type="number"
                  min={0}
                  max={1_000}
                  value={draft.freeSites}
                  readOnly={busy}
                  onChange={(event) => change("freeSites", event.target.value, "free_sites")}
                />
              )}
            </Field>
          </div>
        </>
      )}
      <PeriodField
        label="Billing"
        period={draft.billing}
        busy={busy}
        error={errors.interval_count}
        onChange={(billing) =>
          change("billing", billing, "interval_count", "renewal_amount", "currency")
        }
      />
      {salesOnly ? null : (
        <>
          <Choice
            legend="Downloads"
            value={draft.downloads}
            onChange={(downloads) => change("downloads", downloads)}
            options={[
              {
                value: "while_paid",
                label: "While paid",
                hint: "Updates stop when the license expires",
                disabled: busy,
              },
              { value: "lifetime", label: "For life", hint: "Updates never stop", disabled: busy },
            ]}
          />
          <PeriodField
            label="Support"
            period={draft.support}
            busy={busy}
            error={errors.support_interval_count}
            onChange={(support) => change("support", support, "support_interval_count")}
          />
        </>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_5.25rem] items-start gap-3">
        <Field label="Price" help="Before tax." error={errors.price_amount}>
          {(attrs) => (
            <Input
              {...attrs}
              inputMode="decimal"
              value={draft.price}
              readOnly={busy}
              onChange={(event) => change("price", event.target.value, "price_amount", "currency")}
            />
          )}
        </Field>
        <Field
          label="Renewal price"
          help={lifetime ? "Lifetime plans don't renew." : "Leave empty to renew at the price."}
          error={errors.renewal_amount}
        >
          {(attrs) => (
            <Input
              {...attrs}
              inputMode="decimal"
              value={lifetime ? "" : draft.renewal}
              disabled={lifetime}
              readOnly={busy}
              onChange={(event) =>
                change("renewal", event.target.value, "renewal_amount", "currency")
              }
            />
          )}
        </Field>
        <CurrencyField
          currency={draft.currency}
          required={hasPrice || hasRenewal}
          busy={busy}
          error={errors.currency}
          onChange={(value) =>
            change("currency", value, "currency", "price_amount", "renewal_amount")
          }
        />
      </div>
      {priceWarning ? <PriceWarning /> : null}
      {priceChanged && !salesOnly ? (
        <p
          className="rounded-input border border-border px-3 py-2 text-[13px] text-muted"
          role="status"
        >
          Applies to new buyers. Existing licenses renew at their locked price.
        </p>
      ) : null}
      <Confirm
        title="Remove access?"
        text={
          <span className="wrap-anywhere">
            {`Existing keys of ${saved?.name} lose downloads, updates and activations for ${removedProductNames.join(", ")}.`}
          </span>
        }
        confirm="Save and remove access"
        busyLabel="Saving…"
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={save}
      />
    </DrawerForm>
  );
}

function BundleProducts({
  product,
  products,
  granted,
  grants,
  busy,
  error,
  onToggle,
}: {
  product: Product;
  products: ReturnType<typeof useOp<"products.list">>;
  granted: string[];
  grants: string[];
  busy: boolean;
  error: string | undefined;
  onToggle: (id: string, checked: boolean) => void;
}) {
  const messageId = useId();
  const siblings =
    products.data?.products.filter(
      ({ id, brand_id, sales_only }) =>
        id !== product.id && !sales_only && (brand_id === product.brand_id || granted.includes(id)),
    ) ?? [];

  return (
    <fieldset className="grid min-w-0 gap-2" aria-describedby={messageId}>
      <legend className="mb-2 text-[13px] font-medium">Products in the bundle</legend>
      <label className="flex items-baseline gap-2 font-normal wrap-anywhere">
        <input type="checkbox" checked disabled />
        <span>{product.name}</span>
      </label>
      {siblings.map(({ id, name }) => (
        <label key={id} className="flex items-baseline gap-2 font-normal wrap-anywhere">
          <input
            type="checkbox"
            checked={grants.includes(id)}
            disabled={busy}
            onChange={(event) => onToggle(id, event.target.checked)}
          />
          <span>{name}</span>
        </label>
      ))}
      {!products.data ? (
        products.error ? (
          <LoadFailure error={products.error} retry={() => void products.refetch()} />
        ) : (
          <Skeleton label="Loading products…" />
        )
      ) : null}
      {error ? (
        <p id={messageId} className="ok-error" role="alert">
          {error}
        </p>
      ) : (
        <p id={messageId} className="text-[13px] text-muted">
          Each product gets the site limit separately.
        </p>
      )}
    </fieldset>
  );
}

export function PeriodField({
  label,
  period,
  busy,
  error,
  onChange,
}: {
  label: "Billing" | "Support";
  period: Period;
  busy: boolean;
  error: string | undefined;
  onChange: (period: Period) => void;
}) {
  const inactive = period.unit === null;
  return (
    <Field label={label} error={error}>
      {(attrs) => (
        <div className="flex items-center gap-2">
          {label === "Billing" ? (
            <span className="text-muted" aria-hidden="true">
              Every
            </span>
          ) : null}
          <Input
            {...attrs}
            id={inactive ? undefined : attrs.id}
            className="w-20 shrink-0"
            type="number"
            min={1}
            max={36}
            value={inactive ? "" : period.count}
            disabled={inactive}
            readOnly={busy}
            onChange={(event) => onChange({ ...period, count: event.target.value })}
          />
          <select
            id={inactive ? attrs.id : undefined}
            aria-label={inactive ? undefined : `${label} unit`}
            className={nativeSelectClass}
            value={period.unit ?? ""}
            disabled={busy}
            onChange={(event) => {
              const unit = event.target.value;
              onChange({ ...period, unit: unit === "month" || unit === "year" ? unit : null });
            }}
          >
            <option value="year">{period.count === "1" ? "year" : "years"}</option>
            <option value="month">{period.count === "1" ? "month" : "months"}</option>
            <option value="">{label === "Billing" ? "Lifetime" : "No support period"}</option>
          </select>
        </div>
      )}
    </Field>
  );
}

export function CurrencyField({
  currency,
  required,
  busy,
  error,
  onChange,
}: {
  currency: string;
  required: boolean;
  busy: boolean;
  error: string | undefined;
  onChange: (currency: string) => void;
}) {
  return (
    <Field label="Currency" error={error}>
      {(attrs) => (
        <Input
          {...attrs}
          autoCapitalize="characters"
          maxLength={3}
          required={required}
          value={currency}
          readOnly={busy}
          onChange={(event) => onChange(event.target.value.toUpperCase())}
        />
      )}
    </Field>
  );
}
