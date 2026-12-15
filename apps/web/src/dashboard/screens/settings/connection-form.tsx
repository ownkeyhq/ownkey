import { type FormEvent, useContext, useId, useState } from "react";
import { ApiError } from "../../../shared/errors.ts";
import type { DashboardInput, Output } from "../../api.ts";
import {
  Button,
  Choice,
  Confirm,
  Drawer,
  DrawerForm,
  Field,
  Input,
  ProviderLabel,
  RoleContext,
  Select,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { useOpMutation } from "../../query.ts";
import { nativeSelectClass } from "../customers/action-form.tsx";

type Brand = Output<"brands.list">["brands"][number];
type Connection = Output<"connections.list">["connections"][number];
type CredentialField = "api_key" | "webhook_secret" | "public_key";
type CreateField = CredentialField | "store_id";
type CreateProvider = "polar" | "paddle_classic" | "paddle_billing" | "stripe";
type StripeMode = NonNullable<Connection["stripe_mode"]>;

type Credential = {
  field: CredentialField;
  label: string;
  name: string;
  minimum: number;
  missing: string;
};

const accessToken = {
  field: "api_key",
  label: "Access token",
  name: "access token",
  minimum: 20,
  missing: "Paste the whole token.",
} satisfies Credential;
const authCode = {
  field: "api_key",
  label: "Auth code",
  name: "auth code",
  minimum: 20,
  missing: "Paste the whole auth code.",
} satisfies Credential;
const apiKey = {
  ...accessToken,
  label: "API key",
  name: "API key",
} satisfies Credential;
const webhookSecret = {
  field: "webhook_secret",
  label: "Webhook secret",
  name: "webhook secret",
  minimum: 6,
  missing: "The webhook secret has at least 6 characters.",
} satisfies Credential;
const publicKey = {
  field: "public_key",
  label: "Public key",
  name: "public key",
  minimum: 1,
  missing: "Paste the public key.",
} satisfies Credential;

export function connectionFields(provider: string) {
  if (provider === "polar") {
    return { key: accessToken, verification: webhookSecret, store: "Organization ID" };
  }
  if (provider === "paddle_billing") {
    return { key: apiKey, verification: webhookSecret, store: "Account ID" };
  }
  if (provider === "paddle_classic") {
    return { key: authCode, verification: publicKey, store: "Vendor ID" };
  }
  if (provider === "stripe") {
    return {
      key: { ...apiKey, label: "Restricted API key" },
      verification: webhookSecret,
      store: "Account ID",
    };
  }
  return { key: apiKey, verification: webhookSecret, store: "Store ID" };
}

const providerOptions = [
  {
    value: "polar",
    label: <ProviderLabel provider="polar" />,
    hint: "New purchases and subscriptions",
  },
  {
    value: "paddle_billing",
    label: <ProviderLabel provider="paddle_billing" />,
    hint: "New purchases and subscriptions",
  },
  {
    value: "stripe",
    label: <ProviderLabel provider="stripe" />,
    hint: "Stripe Billing or Managed Payments",
  },
  {
    value: "paddle_classic",
    label: <ProviderLabel provider="paddle_classic" />,
    hint: "Existing subscriptions only",
  },
] as const;
const stripeOptions = [
  { value: "billing", label: "Stripe Billing", hint: "You handle tax as the merchant of record" },
  {
    value: "managed_payments",
    label: "Managed Payments",
    hint: "Stripe handles eligible taxes as the merchant of record",
  },
] as const;
const modeOptions = [
  { value: "live", label: "Live", hint: "Real payments" },
  { value: "sandbox", label: "Test", hint: "A sandbox account" },
] as const;
const verificationHelp = "Ownkey cannot verify events until it is set.";
const publicKeyHelp = "Paste the whole key, including the BEGIN and END lines.";
const invalidPublicKey = "This is not a Paddle Classic public key.";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digitsPattern = /^[0-9]+$/;
const stripeAccountPattern = /^acct_[A-Za-z0-9]+$/;
const paddleAccountPattern = /^slr_[a-z0-9]{26}$/;

function inputRefusal(error: unknown, field: CreateField) {
  return (
    error instanceof ApiError &&
    error.code === "invalid_input" &&
    (error.message.split("; ").some((issue) => issue.split(": ")[0] === field) ||
      (field === "public_key" && error.message.includes("RSA public key")))
  );
}

function CredentialInput({
  credential,
  label,
  help,
  error,
  busy,
  onChange,
}: {
  credential: Credential;
  label: string;
  help?: string | undefined;
  error?: string | undefined;
  busy: boolean;
  onChange: () => void;
}) {
  return (
    <Field label={label} help={help} error={error}>
      {(attrs) =>
        credential.field === "public_key" ? (
          <textarea
            {...attrs}
            name={credential.field}
            rows={4}
            className={`${nativeSelectClass} font-mono`}
            spellCheck={false}
            readOnly={busy}
            onChange={onChange}
          />
        ) : (
          <Input
            {...attrs}
            name={credential.field}
            type="password"
            autoComplete="off"
            spellCheck={false}
            readOnly={busy}
            onChange={onChange}
          />
        )
      }
    </Field>
  );
}

function FormFooter({
  error,
  busy,
  busyLabel = "Saving…",
  submit,
  form,
  onClose,
}: {
  error: string | null;
  busy: boolean;
  busyLabel?: string;
  submit: string;
  form?: string;
  onClose: () => void;
}) {
  return (
    <>
      {error ? (
        <p className="ok-error basis-full wrap-anywhere" role="alert">
          {error}
        </p>
      ) : null}
      <div className="ml-auto flex flex-wrap gap-2">
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <WriteButton type="submit" form={form} variant="primary" busy={busy} busyLabel={busyLabel}>
          {submit}
        </WriteButton>
      </div>
    </>
  );
}

export function AddConnection({
  brands,
  defaultBrand,
  onClose,
  onCreated,
}: {
  brands: readonly Brand[];
  defaultBrand: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const formId = useId();
  const { canWrite } = useContext(RoleContext);
  const [brand, setBrand] = useState(defaultBrand);
  const [provider, setProvider] = useState<CreateProvider>("polar");
  const [mode, setMode] = useState<Connection["mode"]>("live");
  const [stripeMode, setStripeMode] = useState<StripeMode>("billing");
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<CreateField, string>>>({});
  const { busy, error, run, setError } = useBusyAction();
  const create = useOpMutation("connections.create", { invalidates: ["connections"] });
  const polar = provider === "polar";
  const stripe = provider === "stripe";
  const classic = provider === "paddle_classic";
  const { key, verification, store } = connectionFields(provider);
  const {
    help,
    error: storeError,
    pattern,
  } = {
    polar: { help: "A UUID.", error: "Enter the organization ID, a UUID.", pattern: uuidPattern },
    paddle_billing: {
      help: "Starts with slr_.",
      error: "Enter the Paddle Billing account ID.",
      pattern: paddleAccountPattern,
    },
    stripe: {
      help: "Starts with acct_.",
      error: "Enter the Stripe account ID.",
      pattern: stripeAccountPattern,
    },
    paddle_classic: {
      help: "A number, such as 12345.",
      error: "Enter the vendor ID, a number.",
      pattern: digitsPattern,
    },
  }[provider];

  function change(field: CreateField) {
    setFieldErrors((previous) => ({ ...previous, [field]: undefined }));
    setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite) return;

    const data = new FormData(event.currentTarget);
    const api_key = String(data.get("api_key") ?? "").trim();
    const store_id = String(data.get("store_id") ?? "").trim();
    const secret = String(data.get(verification.field) ?? "").trim();
    const errors: Partial<Record<CreateField, string>> = {};
    if (api_key.length < key.minimum) errors.api_key = key.missing;
    if (!pattern.test(store_id)) errors.store_id = storeError;
    if ((classic || secret) && secret.length < verification.minimum) {
      errors[verification.field] = verification.missing;
    }
    setFieldErrors(errors);
    setError(null);
    if (Object.keys(errors).length) return;

    const input: DashboardInput<"connections.create"> = {
      brand,
      provider,
      mode,
      api_key,
      store_id,
      ...(classic ? { public_key: secret } : secret ? { webhook_secret: secret } : {}),
      ...(stripe ? { stripe_mode: stripeMode } : {}),
    };
    const result = await run(async () => {
      try {
        return await create.mutateAsync(input);
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === "conflict") {
          setFieldErrors({ store_id: "This account is connected already." });
        } else if (classic && inputRefusal(failure, "public_key")) {
          setFieldErrors({ public_key: invalidPublicKey });
        } else if (provider === "paddle_billing" && inputRefusal(failure, "api_key")) {
          setFieldErrors({ api_key: "Enter a Paddle Billing API key for this mode." });
        } else if (stripe && inputRefusal(failure, "api_key")) {
          setFieldErrors({ api_key: "Enter a restricted Stripe key for this environment." });
        } else if (stripe && inputRefusal(failure, "webhook_secret")) {
          setFieldErrors({ webhook_secret: "Enter a Stripe signing secret starting with whsec_." });
        } else if (
          stripe &&
          failure instanceof ApiError &&
          failure.code === "invalid_input" &&
          failure.message === "store_id: This restricted key belongs to a different Stripe account"
        ) {
          setFieldErrors({
            store_id: "Use a restricted key from this Stripe account and environment.",
          });
        } else if (inputRefusal(failure, "store_id")) {
          setFieldErrors({ store_id: storeError });
        } else {
          throw failure;
        }
      }
    });
    if (result.ok && result.value) onCreated(result.value.id);
  }

  const idField = (
    <Field label={store} help={help} error={fieldErrors.store_id}>
      {(attrs) => (
        <Input
          {...attrs}
          name="store_id"
          className="font-mono"
          readOnly={busy}
          onChange={() => change("store_id")}
        />
      )}
    </Field>
  );

  return (
    <Drawer
      title="Add connection"
      onClose={onClose}
      busy={busy}
      footer={
        <FormFooter
          error={error}
          busy={busy}
          busyLabel="Adding…"
          submit="Add connection"
          form={formId}
          onClose={onClose}
        />
      }
    >
      <form id={formId} noValidate onSubmit={submit} className="grid gap-5">
        <p className="text-muted">
          Ownkey stores the credentials encrypted and never shows them again.
        </p>
        <Field label="Brand">
          {(attrs) => (
            <Select
              {...attrs}
              options={brands.map(({ id, name }) => ({ value: id, label: name }))}
              value={brand}
              disabled={busy}
              onChange={(next) => {
                setBrand(next);
                setError(null);
              }}
            />
          )}
        </Field>
        <fieldset disabled={busy} className="grid min-w-0 gap-5">
          <Choice
            legend="Provider"
            value={provider}
            options={providerOptions}
            onChange={(next) => {
              setProvider(next);
              setFieldErrors({});
              setError(null);
            }}
          />
          <Choice
            legend="Mode"
            value={mode}
            options={modeOptions}
            onChange={(next) => {
              setMode(next);
              change("store_id");
            }}
          />
          {stripe && (
            <Choice
              legend="Stripe service"
              value={stripeMode}
              options={stripeOptions}
              onChange={setStripeMode}
            />
          )}
        </fieldset>
        <div key={provider} className="grid gap-5">
          {polar ? null : idField}
          <CredentialInput
            credential={key}
            label={polar ? "Organization access token" : key.label}
            help={
              stripe ? `Starts with ${mode === "sandbox" ? "rk_test_" : "rk_live_"}.` : undefined
            }
            error={fieldErrors.api_key}
            busy={busy}
            onChange={() => change("api_key")}
          />
          {polar ? idField : null}
          <CredentialInput
            credential={verification}
            label={classic ? verification.label : "Webhook secret (optional now)"}
            help={
              classic
                ? publicKeyHelp
                : stripe
                  ? "Save the connection to get its webhook URL, then add the signing secret from Stripe Workbench."
                  : `From the webhook you add in ${polar ? "Polar" : "Paddle Billing"}. ${verificationHelp}`
            }
            error={fieldErrors[verification.field]}
            busy={busy}
            onChange={() => change(verification.field)}
          />
        </div>
      </form>
    </Drawer>
  );
}

export function ConnectionSecretForm({
  connection,
  credential,
  adding = false,
  onSaved,
}: {
  connection: Connection;
  credential: Credential;
  adding?: boolean;
  onSaved: (notice: string) => void;
}) {
  const { back } = useDrawerView();
  const { canWrite } = useContext(RoleContext);
  const { busy, error, run, setError } = useBusyAction();
  const [fieldError, setFieldError] = useState<string>();
  const save = useOpMutation("connections.setCredentials", { invalidates: ["connections"] });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite) return;

    const data = new FormData(event.currentTarget);
    const value = String(data.get(credential.field) ?? "").trim();
    setError(null);
    if (value.length < credential.minimum) {
      setFieldError(credential.missing);
      return;
    }

    setFieldError(undefined);
    const result = await run(async () => {
      try {
        return await save.mutateAsync({ connection: connection.id, [credential.field]: value });
      } catch (failure) {
        if (credential.field !== "public_key" || !inputRefusal(failure, "public_key")) {
          throw failure;
        }
        setFieldError(invalidPublicKey);
      }
    });
    if (result.ok && result.value) {
      onSaved(`${credential.label} ${adding ? "saved" : "replaced"}.`);
      back();
    }
  }

  return (
    <DrawerForm
      title={`${adding ? "Add" : "Replace"} ${credential.name}`}
      lead={
        adding
          ? "Ownkey stores it encrypted and never shows it."
          : "The old value stops working when you save. Ownkey never shows either value."
      }
      onSubmit={submit}
      busy={busy}
      footer={<FormFooter error={error} busy={busy} submit="Save" onClose={back} />}
    >
      <CredentialInput
        credential={credential}
        label={`New ${credential.name}`}
        error={fieldError}
        busy={busy}
        onChange={() => {
          setFieldError(undefined);
          setError(null);
        }}
      />
    </DrawerForm>
  );
}

export function ConnectionStateForm({
  connection,
  brand,
  closeInstead,
  onSaved,
}: {
  connection: Connection;
  brand: Brand | undefined;
  closeInstead?: boolean;
  onSaved: (notice: string) => void;
}) {
  const { back } = useDrawerView();
  const { canWrite } = useContext(RoleContext);
  const [state, setState] = useState<Connection["state"]>(
    closeInstead ? "closed" : connection.state,
  );
  const initialDate = connection.closes_at?.slice(0, 10) ?? "";
  const [date, setDate] = useState(initialDate);
  const [confirming, setConfirming] = useState(false);
  const { busy: submitting, error, run, setError } = useBusyAction();
  const save = useOpMutation("connections.setState", { invalidates: ["connections", "brands"] });
  const busy = submitting || save.isPending;
  const closing = state === "closed" && connection.state !== "closed";
  const checkout = brand?.checkout_connection_id === connection.id ? brand : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite) return;
    if (closing) {
      setConfirming(true);
      return;
    }
    await run(saveState);
  }

  async function saveState() {
    const closesAt = date ? `${date}T00:00:00.000Z` : null;
    await save.mutateAsync({
      connection: connection.id,
      state,
      ...(date === initialDate ? {} : { closes_at: closesAt }),
    });
    onSaved("State saved.");
    back();
  }

  return (
    <DrawerForm
      title="Change state"
      onSubmit={submit}
      busy={busy}
      footer={
        <FormFooter
          error={error}
          busy={busy}
          submit={closing ? "Close connection" : "Save state"}
          onClose={back}
        />
      }
    >
      <fieldset disabled={busy} className="grid min-w-0 gap-5">
        <Choice
          legend="State"
          value={state}
          options={[
            {
              value: "active",
              label: "Active",
              hint:
                connection.provider === "polar"
                  ? "Takes new purchases, renewals and events"
                  : "Receives events for its subscriptions",
            },
            {
              value: "legacy",
              label: "Legacy",
              hint: "Receives events for what it still bills. No new checkouts.",
            },
            { value: "closed", label: "Closed", hint: "Ownkey ignores its events" },
          ]}
          onChange={(next) => {
            setState(next);
            setError(null);
          }}
        />
        <Field
          label="Stops charging on"
          help="Subscriptions that renew after this date get a renewal reminder and can renew through the brand's checkout."
        >
          {(attrs) => (
            <Input
              {...attrs}
              type="date"
              value={date}
              onChange={(event) => {
                setDate(event.target.value);
                setError(null);
              }}
            />
          )}
        </Field>
      </fieldset>
      {checkout && state !== "active" ? (
        <p className="rounded-input border border-warn/35 px-3 py-2 text-[13px] text-warn wrap-anywhere">
          {checkout.name}'s checkout uses this connection. New purchases and renewals fail until you
          pick another.
        </p>
      ) : null}
      {closing ? (
        <p className="text-[13px] text-muted">
          Close it only after its last subscription has moved to another provider.
        </p>
      ) : null}
      <Confirm
        title="Close this connection?"
        text={
          <p className="wrap-anywhere">
            Ownkey stops recording its events, so renewals and refunds it still bills go unrecorded.
            {checkout
              ? ` ${checkout.name}'s checkout stops taking purchases until you pick another.`
              : null}
          </p>
        }
        confirm="Close connection"
        busyLabel="Closing…"
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={saveState}
      />
    </DrawerForm>
  );
}
