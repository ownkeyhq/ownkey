import { useContext, useState } from "react";
import { addInterval } from "../../../../../../packages/core/src/licenses/dates.ts";
import { formatDate, formatMoney, fractionDigits } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import {
  Confirm,
  Field,
  Input,
  Menu,
  RoleContext,
  useBusyAction,
  useDrawerView,
  writeItem,
} from "../../kit/index.ts";
import { useOpMutation } from "../../query.ts";
import { ActionForm, nativeSelectClass } from "../customers/action-form.tsx";

type License = Output<"licenses.get">;
type Plan = Output<"plans.list">["plans"][number];

export function LicenseActions({
  license,
  productionSites,
  plan,
  priceWarning,
}: {
  license: License;
  productionSites: number;
  plan: Plan | undefined;
  priceWarning: boolean;
}) {
  const { canWrite } = useContext(RoleContext);
  const { replace } = useDrawerView();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string>();
  const quick = useBusyAction();
  const disable = useOpMutation("licenses.disable", { invalidates: ["licenses"] });
  const enable = useOpMutation("licenses.enable", { invalidates: ["licenses"] });
  const resend = useOpMutation("emails.resendLicense", { invalidates: ["emails"] });
  const input = { license: license.id };

  async function enableLicense() {
    setNotice(undefined);
    const result = await quick.run(() => enable.mutateAsync(input));
    if (result.ok) setNotice("License enabled.");
  }

  async function resendEmail() {
    setNotice(undefined);
    const result = await quick.run(() => resend.mutateAsync(input));
    if (result.ok) setNotice(`License email queued for ${result.value.to}.`);
  }

  const lifetime = license.paid_until === null;
  const lifetimeReason = "This license is lifetime, it needs no more time.";
  const items = [
    {
      label: "Add period",
      disabled: lifetime || quick.busy,
      ...(lifetime ? { reason: lifetimeReason } : {}),
      onSelect: () => {
        if (license.paid_until !== null) {
          replace(<AddPeriod license={license.id} paidUntil={license.paid_until} />);
        }
      },
    },
    {
      label: "Set site limit",
      disabled: quick.busy,
      onSelect: () => replace(<SetLimit license={license} productionSites={productionSites} />),
    },
    {
      label: "Set locked renewal price",
      disabled: quick.busy,
      onSelect: () =>
        replace(<SetPrice license={license} plan={plan} priceWarning={priceWarning} />),
    },
    license.disabled_at === null
      ? {
          label: "Disable license",
          danger: true,
          disabled: quick.busy,
          onSelect: () => setConfirming(true),
        }
      : { label: "Enable license", disabled: quick.busy, onSelect: enableLicense },
    { label: "Resend license email", disabled: quick.busy, onSelect: resendEmail },
  ];

  return (
    <div className="grid shrink-0 justify-items-end gap-1">
      <Menu label="License actions" items={items.map((item) => writeItem(canWrite, item))} />
      {quick.error ? (
        <p role="alert" className="ok-error max-w-52 text-right wrap-anywhere">
          {quick.error}
        </p>
      ) : quick.busy || notice ? (
        <p role="status" className="max-w-52 text-right wrap-anywhere text-muted">
          {quick.busy ? "Working…" : notice}
        </p>
      ) : null}
      <Confirm
        title="Disable this license?"
        text="Sites stop getting updates and new activations are refused."
        confirm="Disable license"
        busyLabel="Disabling…"
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={() => disable.mutateAsync(input)}
      />
    </div>
  );
}

function AddPeriod({ license, paidUntil }: { license: string; paidUntil: string }) {
  const mutation = useOpMutation("licenses.addPeriod", { invalidates: ["licenses"] });
  const [count, setCount] = useState("1");
  const [interval, setIntervalUnit] = useState<"month" | "year">("year");
  const [startsAt] = useState(() => {
    const now = new Date().toISOString();
    return paidUntil > now ? paidUntil : now;
  });
  const number = Number(count);
  const preview =
    Number.isInteger(number) && number >= 1 && number <= 100
      ? formatDate(addInterval(startsAt, interval, number))
      : "Enter a valid period";

  return (
    <ActionForm
      title="Add period"
      lead={`Paid until ${formatDate(paidUntil)}. A manual period extends the license without a payment.`}
      submit="Add period"
      onSave={() => mutation.mutateAsync({ license, interval, interval_count: number })}
    >
      {(error) => (
        <>
          <div className="grid grid-cols-2 items-start gap-4">
            <Field label="Count" help="1 to 100" error={error}>
              {(props) => (
                <Input
                  {...props}
                  type="number"
                  min={1}
                  max={100}
                  required
                  value={count}
                  onChange={(event) => setCount(event.target.value)}
                />
              )}
            </Field>
            <Field label="Interval">
              {(props) => (
                <select
                  {...props}
                  className={nativeSelectClass}
                  value={interval}
                  onChange={(event) =>
                    setIntervalUnit(event.target.value === "month" ? "month" : "year")
                  }
                >
                  <option value="year">Years</option>
                  <option value="month">Months</option>
                </select>
              )}
            </Field>
          </div>
          <p className="rounded-input bg-subtle px-3 py-2 text-muted">
            New paid-until date <strong className="text-fg">{preview}</strong>
          </p>
        </>
      )}
    </ActionForm>
  );
}

function SetLimit({ license, productionSites }: { license: License; productionSites: number }) {
  const mutation = useOpMutation("licenses.setLimit", { invalidates: ["licenses"] });
  const [unlimited, setUnlimited] = useState(license.activation_limit === null);
  const [limit, setLimit] = useState(license.activation_limit?.toString() ?? "5");

  return (
    <ActionForm
      title="Set site limit"
      lead={`${productionSites} production ${productionSites === 1 ? "site" : "sites"} active now. Local and staging sites do not count.`}
      submit="Save limit"
      onSave={() =>
        mutation.mutateAsync({
          license: license.id,
          activation_limit: unlimited || limit.trim() === "" ? null : Number(limit),
        })
      }
    >
      {(error) => (
        <>
          <Field
            label="Production sites"
            help={
              unlimited || !limit || Number(limit) >= productionSites
                ? "An empty field means no limit."
                : "Sites over the new limit stay active. New sites are refused until one is freed."
            }
            error={error}
          >
            {(props) => (
              <Input
                {...props}
                type="number"
                min={0}
                value={unlimited ? "" : limit}
                disabled={unlimited}
                onChange={(event) => setLimit(event.target.value)}
              />
            )}
          </Field>
          <label className="flex items-center gap-2 font-normal">
            <input
              type="checkbox"
              checked={unlimited}
              onChange={(event) => setUnlimited(event.target.checked)}
            />
            Unlimited
          </label>
        </>
      )}
    </ActionForm>
  );
}

function SetPrice({
  license,
  plan,
  priceWarning,
}: {
  license: License;
  plan: Plan | undefined;
  priceWarning: boolean;
}) {
  const mutation = useOpMutation("licenses.setLockedPrice", { invalidates: ["licenses"] });

  return (
    <ActionForm
      title="Set locked renewal price"
      lead={
        <>
          This license renews at this price before tax, whatever the plan costs later.
          {plan?.renewal_amount != null && plan.currency
            ? ` The plan renews at ${formatMoney(plan.renewal_amount, plan.currency)} today.`
            : null}
        </>
      }
      submit="Save price"
      onSave={(fields) => {
        const currency = String(fields.get("currency")).toUpperCase();
        return mutation.mutateAsync({
          license: license.id,
          amount: Math.round(Number(fields.get("amount")) * 10 ** fractionDigits(currency)),
          currency,
        });
      }}
    >
      {(error) => (
        <>
          {priceWarning ? (
            <p
              className="rounded-input border border-warn/35 px-3 py-2 text-[13px] text-warn"
              role="status"
            >
              Ownkey recorded a tax-inclusive default for this Polar account. If inclusive tax
              applies to a checkout, tax comes out of the price and you may receive less than the
              price you set.
            </p>
          ) : null}
          <div className="grid grid-cols-2 items-start gap-4">
            <Field label="Amount" error={error}>
              {(props) => (
                <Input
                  {...props}
                  name="amount"
                  inputMode="decimal"
                  required
                  pattern="[0-9]+([.][0-9]{1,3})?"
                  defaultValue={
                    license.locked_renewal_amount === null ||
                    license.locked_renewal_currency === null
                      ? ""
                      : (
                          license.locked_renewal_amount /
                          10 ** fractionDigits(license.locked_renewal_currency)
                        ).toString()
                  }
                />
              )}
            </Field>
            <Field label="Currency">
              {(props) => (
                <Input
                  {...props}
                  name="currency"
                  required
                  pattern="[A-Za-z]{3}"
                  maxLength={3}
                  className="uppercase"
                  defaultValue={license.locked_renewal_currency ?? "USD"}
                />
              )}
            </Field>
          </div>
        </>
      )}
    </ActionForm>
  );
}
