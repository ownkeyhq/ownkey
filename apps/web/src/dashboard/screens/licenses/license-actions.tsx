import { useContext, useState } from "react";
import { addInterval } from "../../../../../../packages/core/src/licenses/dates.ts";
import { formatDate, formatDateTime, formatMoney, fractionDigits } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import {
  Button,
  Choice,
  Confirm,
  CopyButton,
  count,
  DrawerForm,
  Field,
  Input,
  Menu,
  type MenuItem,
  Mono,
  RoleContext,
  useBusyAction,
  useDrawerView,
  writeItem,
} from "../../kit/index.ts";
import { useOp, useOpMutation } from "../../query.ts";
import { ActionForm, nativeSelectClass } from "../customers/action-form.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { PriceWarning } from "../price-warning.tsx";
import { ActivationUsage, useActivationUsage } from "./license-usage.tsx";

type License = Output<"licenses.get">;
type Plan = Output<"plans.list">["plans"][number];
type Checkout = Output<"checkouts.createRenewal">;

const renewalReasons = {
  disabled: "This license is disabled.",
  lifetime: "A lifetime license never needs renewing.",
  subscription_active: "An active subscription renews this license by itself.",
  subscription_paused: "A paused subscription on this license can still resume.",
  past_due: "The provider is still retrying this license's payment.",
  edd_billing_unverified: "EDD billing for this license is not verified yet.",
} satisfies Record<NonNullable<License["renewal"]["reason"]>, string>;

export function LicenseActions({
  license,
  plan,
  priceWarning,
  showRenewal = false,
  inline = false,
}: {
  license: License;
  plan: Plan | undefined;
  priceWarning: boolean;
  showRenewal?: boolean;
  inline?: boolean;
}) {
  const role = useContext(RoleContext);
  const { replace } = useDrawerView();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string>();
  const quick = useBusyAction();
  const disable = useOpMutation("licenses.disable", { invalidates: ["licenses"] });
  const enable = useOpMutation("licenses.enable", { invalidates: ["licenses"] });
  const resend = useOpMutation("emails.resendLicense", { invalidates: ["emails"] });
  const renewal = useOpMutation("checkouts.createRenewal", { invalidates: ["checkouts"] });
  const input = { license: license.id };

  async function enableLicense() {
    const result = await quick.run(() => enable.mutateAsync(input));
    if (result.ok) setNotice("License enabled.");
  }

  async function resendEmail() {
    const result = await quick.run(() => resend.mutateAsync(input));
    if (result.ok) setNotice(`License email queued for ${result.value.to}.`);
  }

  async function createRenewalLink() {
    const result = await quick.run(async () => {
      const checkout = await renewal.mutateAsync(input);
      if (!checkout.share_url) throw new Error("The checkout did not return a renewal link.");
      return { ...checkout, share_url: checkout.share_url };
    });
    if (result.ok) replace(<RenewalLink checkout={result.value} />);
  }

  const lifetime = license.paid_until === null;
  const lifetimeReason = "This license is lifetime, it needs no more time.";
  const reason = license.renewal.reason;
  const trial = license.source === "trial";
  const items: MenuItem[] = [];
  if (!trial) {
    items.push({
      label: "Add period",
      disabled: lifetime || quick.busy,
      ...(lifetime ? { reason: lifetimeReason } : {}),
      onSelect: () => {
        if (license.paid_until !== null) {
          replace(<AddPeriod license={license.id} paidUntil={license.paid_until} />);
        }
      },
    });
  }
  items.push({
    label: "Set activation limit",
    disabled: quick.busy,
    onSelect: () => replace(<SetLimit license={license} />),
  });
  if (!trial) {
    items.push({
      label: "Set locked renewal price",
      disabled: quick.busy,
      onSelect: () =>
        replace(<SetPrice license={license} plan={plan} priceWarning={priceWarning} />),
    });
  }
  items.push(
    license.disabled_at === null
      ? {
          label: "Disable license",
          danger: true,
          disabled: quick.busy,
          onSelect: () => setConfirming(true),
        }
      : { label: "Enable license", disabled: quick.busy, onSelect: enableLicense },
  );
  if (!trial) {
    items.push({ label: "Resend license email", disabled: quick.busy, onSelect: resendEmail });
  }
  if (showRenewal && !trial) {
    items.push({
      label: "Create renewal link",
      disabled: !license.renewal.renewable || quick.busy,
      ...(reason && { reason: renewalReasons[reason] }),
      onSelect: createRenewalLink,
    });
  }

  return (
    <>
      <Menu
        label="License actions"
        inline={inline}
        items={items.map((item) =>
          writeItem(role, {
            ...item,
            onSelect: () => {
              setNotice(undefined);
              quick.setError(null);
              void item.onSelect();
            },
          }),
        )}
      />
      {quick.error ? (
        <p role="alert" className="ok-drawer-feedback ok-error wrap-anywhere">
          {quick.error}
        </p>
      ) : quick.busy || notice ? (
        <p role="status" className="ok-drawer-feedback wrap-anywhere text-muted">
          {renewal.isPending ? "Creating link…" : quick.busy ? "Working…" : notice}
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
    </>
  );
}

function RenewalLink({ checkout }: { checkout: Checkout & { share_url: string } }) {
  const { back } = useDrawerView();
  const { amount, currency, expires_at, share_url } = checkout;
  return (
    <DrawerForm
      title="Renewal link"
      lead={
        <>
          Send this link to the customer. It renews the license at {formatMoney(amount, currency)}{" "}
          before tax.
          {expires_at ? ` It works until ${formatDateTime(expires_at)}.` : null}
        </>
      }
      footer={
        <Button className="ml-auto" variant="primary" onClick={back}>
          Done
        </Button>
      }
    >
      <div className="flex min-w-0 items-center justify-between gap-3 rounded-input border border-border bg-subtle px-3 py-2">
        <div className="min-w-0 wrap-anywhere">
          <Mono>{share_url}</Mono>
        </div>
        <CopyButton value={share_url} />
      </div>
    </DrawerForm>
  );
}

const invalidEndDate = "The end date must be after the start.";

function AddPeriod({ license, paidUntil }: { license: string; paidUntil: string }) {
  const mutation = useOpMutation("licenses.addPeriod", { invalidates: ["licenses"] });
  const [length, setLength] = useState<"interval" | "dates">("interval");
  const [count, setCount] = useState("1");
  const [interval, setIntervalUnit] = useState<"month" | "year">("year");
  const [startsAt] = useState(() => {
    const now = new Date().toISOString();
    return paidUntil > now ? paidUntil : now;
  });
  const [start, setStart] = useState(() => startsAt.slice(0, 10));
  const [end, setEnd] = useState(() => addInterval(startsAt, "year", 1).slice(0, 10));
  const exact = length === "dates";
  const number = Number(count);
  const starts = `${start}T00:00:00.000Z`;
  const ends = `${end}T00:00:00.000Z`;
  const validDates = Date.parse(ends) > Date.parse(starts);
  const preview = exact
    ? validDates && (Date.parse(ends) > Date.parse(paidUntil) ? ends : paidUntil)
    : Number.isInteger(number) &&
      number >= 1 &&
      number <= 100 &&
      addInterval(startsAt, interval, number);

  return (
    <ActionForm
      title="Add period"
      lead={`Paid until ${formatDate(paidUntil)}. A manual period extends the license without a payment.`}
      submit="Add period"
      onSave={async () => {
        if (!exact) {
          return mutation.mutateAsync({ license, interval, interval_count: number });
        }
        if (!validDates) throw new Error(invalidEndDate);
        return mutation.mutateAsync({ license, starts_at: starts, ends_at: ends });
      }}
    >
      {(error) => (
        <>
          <Choice
            legend="Length"
            value={length}
            options={[
              { value: "interval", label: "By interval", hint: `Starts ${formatDate(startsAt)}` },
              { value: "dates", label: "Exact dates", hint: "Pick the start and end, in UTC" },
            ]}
            onChange={setLength}
          />
          <div className="grid grid-cols-2 items-start gap-4">
            {exact ? (
              <>
                <Field label="Starts">
                  {(props) => (
                    <Input
                      {...props}
                      type="date"
                      value={start}
                      onChange={(event) => setStart(event.target.value)}
                    />
                  )}
                </Field>
                <Field label="Ends" error={validDates && error === invalidEndDate ? null : error}>
                  {(props) => (
                    <Input
                      {...props}
                      type="date"
                      value={end}
                      onChange={(event) => setEnd(event.target.value)}
                    />
                  )}
                </Field>
              </>
            ) : (
              <>
                <Field
                  label="Count"
                  help="1 to 100"
                  error={error === invalidEndDate ? null : error}
                >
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
              </>
            )}
          </div>
          <p className="rounded-input bg-subtle px-3 py-2 text-muted">
            {preview ? (
              <>
                New paid-until date <strong className="text-fg">{formatDate(preview)}</strong>
              </>
            ) : (
              "Enter a valid period"
            )}
          </p>
        </>
      )}
    </ActionForm>
  );
}

function SetLimit({ license: initial }: { license: License }) {
  const { data: license = initial } = useOp(
    "licenses.get",
    { license: initial.id },
    { retry: false },
  );
  const mutation = useOpMutation("licenses.setLimit", { invalidates: ["licenses"] });
  const [unlimited, setUnlimited] = useState(license.activation_limit === null);
  const [limit, setLimit] = useState(license.activation_limit?.toString() ?? "5");
  const usage = useActivationUsage(license);
  const next = unlimited || limit.trim() === "" ? null : Number(limit);
  const over = next !== null && usage.rows?.filter(({ used }) => used > next).length;

  return (
    <ActionForm
      title="Set activation limit"
      lead={
        <>
          Sites and devices share the limit for each product.
          {license.site_exemption && " Local and staging sites do not count."}
        </>
      }
      submit="Save limit"
      onSave={() => mutation.mutateAsync({ license: license.id, activation_limit: next })}
    >
      {(error) => (
        <>
          <Field
            label="Activations per product"
            help={
              over
                ? `This puts ${count(over, "product")} over the limit. Existing sites and devices stay active. New activations need a free slot.`
                : "An empty field means no limit."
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
          <div>
            <h3 className="mb-2 font-medium">Current usage</h3>
            {usage.devices.error ? (
              <LoadFailure error={usage.devices.error} retry={() => void usage.devices.refetch()} />
            ) : (
              <ActivationUsage usage={usage} limit={license.activation_limit} />
            )}
          </div>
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
          {priceWarning ? <PriceWarning /> : null}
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
