import { type FormEvent, useContext, useState } from "react";
import { formatDateTime } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import {
  Button,
  Confirm,
  CopyButton,
  count,
  DrawerForm,
  Field,
  Input,
  Mono,
  RoleContext,
  ShowMore,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { nativeSelectClass } from "../customers/action-form.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { validInteger } from "./plan-form.tsx";

type PlanProps = { product: Output<"products.get">; plan: Output<"plans.list">["plans"][number] };
type Policy = Output<"plans.desktop">;

export function DesktopPlan({ product, plan }: PlanProps) {
  const { replace } = useDrawerView();
  const desktop = useOp("plans.desktop", { plan_id: plan.id }, { retry: false });
  const policy = desktop.error ? undefined : desktop.data;
  return (
    <div className="mt-5">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="mr-auto font-medium">Desktop access</h3>
        <div className="ml-auto flex flex-wrap gap-1">
          <WriteButton
            name="edit-desktop"
            variant="ghost"
            size="sm"
            disabled={!policy || desktop.isFetching}
            onClick={() =>
              policy && replace(<DesktopSettings product={product} plan={plan} policy={policy} />)
            }
          >
            Edit access
          </WriteButton>
          <WriteButton
            name="issue-trial"
            size="sm"
            onClick={() => replace(<IssueTrial product={product} plan={plan} />)}
          >
            Issue trial
          </WriteButton>
        </div>
      </div>
      {desktop.error ? (
        <LoadFailure error={desktop.error} retry={() => void desktop.refetch()} />
      ) : policy ? (
        <>
          <p className="text-[13px] text-muted">
            {policy.offline_days
              ? `Up to ${count(policy.offline_days, "day")} offline`
              : "Online only"}
            {" · "}
            {count(policy.features.length, "feature")}
          </p>
          {policy.features.length > 0 && (
            <ShowMore items={policy.features} limit={5}>
              {(visible) => <Mono>{visible.join(", ")}</Mono>}
            </ShowMore>
          )}
        </>
      ) : (
        <Skeleton label="Loading desktop access…" />
      )}
    </div>
  );
}

function FormActions({
  busy,
  error,
  trial = false,
}: {
  busy: boolean;
  error: string | null;
  trial?: boolean;
}) {
  const { back } = useDrawerView();
  return (
    <>
      {error && (
        <p className="ok-error basis-full wrap-anywhere" role="alert">
          {error}
        </p>
      )}
      <div className="ml-auto flex flex-wrap gap-2">
        <Button onClick={back} disabled={busy}>
          Cancel
        </Button>
        <WriteButton
          type="submit"
          variant="primary"
          busy={busy}
          busyLabel={trial ? "Issuing…" : "Saving…"}
        >
          {trial ? "Issue trial" : "Save changes"}
        </WriteButton>
      </div>
    </>
  );
}

export function parseFeatures(text: string): string[] | string {
  const names = text
    .split(/[,\n]/)
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length > 64) return "Enter up to 64 features.";
  if (new Set(names).size !== names.length) return "Enter each feature only once.";
  if (names.some((name) => !/^[a-z][a-z0-9_.-]{0,63}$/.test(name))) {
    return "Start each name with a lowercase letter. Use up to 64 lowercase letters, digits, dots, underscores or hyphens.";
  }
  return names;
}

function DesktopSettings({ product, plan, policy }: PlanProps & { policy: Policy }) {
  const { back } = useDrawerView();
  const { canWrite, confirmed } = useContext(RoleContext);
  const update = useOpMutation("plans.setDesktop", { invalidates: ["plans"] });
  const { busy, error, run, setError } = useBusyAction();
  const [names, setNames] = useState(policy.features.join("\n"));
  const [days, setDays] = useState(String(policy.offline_days));
  const [submitted, setSubmitted] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const features = parseFeatures(names);
  const validDays = validInteger(days, 0, 30);

  async function save() {
    if (busy || !canWrite || !confirmed || typeof features === "string" || !validDays) return;
    const result = await run(() =>
      update.mutateAsync({ plan_id: plan.id, features, offline_days: Number(days) }),
    );
    if (result.ok) back();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || confirming || !canWrite || !confirmed) return;
    setSubmitted(true);
    if (typeof features === "string" || !validDays) return;
    if (policy.features.some((feature) => !features.includes(feature))) setConfirming(true);
    else void save();
  }

  return (
    <DrawerForm
      title="Desktop access"
      busy={busy}
      onSubmit={submit}
      footer={<FormActions busy={busy} error={error} />}
    >
      <p className="wrap-anywhere text-muted">
        {product.name} · {plan.name}
      </p>
      <Field
        label="Features"
        help="Up to 64 feature names, one per line or separated by commas. For example, export.pdf and team_sync."
        error={submitted && typeof features === "string" ? features : null}
      >
        {(attrs) => (
          <textarea
            {...attrs}
            name="features"
            rows={4}
            className={`${nativeSelectClass} min-w-0 font-mono`}
            autoCapitalize="none"
            spellCheck={false}
            readOnly={busy}
            value={names}
            onChange={(event) => {
              setNames(event.target.value);
              setError(null);
            }}
          />
        )}
      </Field>
      <Field
        label="Offline days"
        help="Allow up to 30 days offline. Requires a signing key on the server. Set to 0 to require an online check."
        error={submitted && !validDays ? "Enter a whole number from 0 to 30." : null}
      >
        {(attrs) => (
          <Input
            {...attrs}
            name="offline_days"
            type="number"
            min={0}
            max={30}
            required
            value={days}
            readOnly={busy}
            onChange={(event) => {
              setDays(event.target.value);
              setError(null);
            }}
          />
        )}
      </Field>
      {(policy.offline_days > 0 || Number(days) > 0) && (
        <p className="text-[13px] text-warn">
          Offline devices keep revoked licenses and removed features until their next online check
          or offline license expiry, whichever comes first.
        </p>
      )}
      <Confirm
        title="Remove features?"
        text="Existing licenses on this plan lose access to the removed features."
        confirm="Save and remove features"
        busyLabel="Saving…"
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={save}
      />
    </DrawerForm>
  );
}

function IssueTrial({ product, plan }: PlanProps) {
  const { replace } = useDrawerView();
  const { canWrite, confirmed } = useContext(RoleContext);
  const issue = useOpMutation("licenses.issueTrial", {
    invalidates: ["licenses", "customers", "products", "overview"],
  });
  const { busy, error, run, setError } = useBusyAction();
  const [email, setEmail] = useState("");
  const [days, setDays] = useState("14");
  const [submitted, setSubmitted] = useState(false);
  const validDays = validInteger(days, 1, 90);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite || !confirmed) return;
    setSubmitted(true);
    if (!validDays || !event.currentTarget.reportValidity()) return;
    const buyer = email.trim();
    const result = await run(() =>
      issue.mutateAsync({ plan_id: plan.id, email: buyer, days: Number(days) }),
    );
    if (result.ok)
      replace(
        <TrialKey email={buyer} trial={result.value} hidden={product.key_visible === false} />,
      );
  }

  return (
    <DrawerForm
      title="Issue trial"
      busy={busy}
      onSubmit={submit}
      footer={<FormActions busy={busy} error={error} trial />}
    >
      <div className="grid gap-1 wrap-anywhere">
        <p>
          {product.name} · {plan.name}
        </p>
        <p className="text-muted">One trial per buyer for this product. No charge or email.</p>
      </div>
      <Field label="Buyer email">
        {(attrs) => (
          <Input
            {...attrs}
            name="email"
            type="email"
            autoComplete="off"
            required
            maxLength={254}
            value={email}
            readOnly={busy}
            onChange={(event) => {
              setEmail(event.target.value);
              setError(null);
            }}
          />
        )}
      </Field>
      <Field
        label="Trial days"
        help="1 to 90 days. Access and downloads end when the trial expires."
        error={submitted && !validDays ? "Enter a whole number from 1 to 90." : null}
      >
        {(attrs) => (
          <Input
            {...attrs}
            name="days"
            type="number"
            min={1}
            max={90}
            required
            value={days}
            readOnly={busy}
            onChange={(event) => {
              setDays(event.target.value);
              setError(null);
            }}
          />
        )}
      </Field>
    </DrawerForm>
  );
}

function TrialKey({
  email,
  trial,
  hidden,
}: {
  email: string;
  trial: Output<"licenses.issueTrial">;
  hidden: boolean;
}) {
  const { back } = useDrawerView();
  const expired = Date.parse(trial.paid_until) <= Date.now();
  return (
    <DrawerForm
      title="Trial license"
      footer={
        <Button className="ml-auto" variant="primary" onClick={back}>
          Done
        </Button>
      }
    >
      <div className="grid gap-1 wrap-anywhere">
        <p>{email}</p>
        <p className="text-muted">
          {expired ? "Expired" : "Expires"} {formatDateTime(trial.paid_until)}
        </p>
      </div>
      <div className="flex min-w-0 items-center justify-between gap-3 rounded-input bg-subtle py-1.5 pr-1.5 pl-3">
        <div className="min-w-0 wrap-anywhere">
          <Mono>{trial.key}</Mono>
        </div>
        <CopyButton value={trial.key} label="Copy key" />
      </div>
      {!expired && (
        <p className="text-muted">
          {hidden
            ? "The key is hidden from buyers. Ask the buyer to sign in from the app."
            : "Share this key with the buyer. No email was sent."}
        </p>
      )}
    </DrawerForm>
  );
}
