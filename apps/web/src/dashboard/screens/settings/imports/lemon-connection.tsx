import { type FormEvent, useContext, useId, useState } from "react";
import { ApiError, errorText } from "../../../../shared/errors.ts";
import { formatDate } from "../../../../shared/format.ts";
import type { Output } from "../../../api.ts";
import {
  Button,
  Choice,
  Drawer,
  Field,
  Input,
  RoleContext,
  Select,
  Status,
  useBusyAction,
  WriteButton,
} from "../../../kit/index.ts";
import { useOpMutation } from "../../../query.ts";
import { connectionFields } from "../connection-form.tsx";

type Brand = Output<"brands.list">["brands"][number];
type CreateField = "store_id" | "api_key";

const modes = [
  { value: "live", label: "Live", hint: "Real orders" },
  { value: "sandbox", label: "Test", hint: "A test mode store" },
] as const;
const { key } = connectionFields("lemonsqueezy");
const storeError = "Enter the store ID, a number.";
const legacyClosesAt = "2027-03-31T00:00:00.000Z";
export const lemonLegacyDate = formatDate(legacyClosesAt);
type Connection = Output<"connections.list">["connections"][number];

export function LemonLegacyStatus({ state }: Pick<Connection, "state">) {
  if (state === "active") {
    return <Status tone="warn">Switch to legacy by {lemonLegacyDate}</Status>;
  }
  if (state === "legacy") return <span className="text-muted">Active · Legacy</span>;
  return <Status tone="muted">Closed</Status>;
}

function useSetLegacy() {
  const save = useOpMutation("connections.setState", { invalidates: ["connections", "brands"] });
  return (connection: string) =>
    save.mutateAsync({
      connection,
      state: "legacy",
      closes_at: legacyClosesAt,
    });
}

export function ConnectLemonSqueezy({
  brands,
  defaultBrand,
  onClose,
  onCreated,
}: {
  brands: readonly Brand[];
  defaultBrand: string;
  onClose: () => void;
  onCreated: (connection: string, legacyError?: string) => void;
}) {
  const form = useId();
  const { canWrite } = useContext(RoleContext);
  const [brand, setBrand] = useState(defaultBrand);
  const [mode, setMode] = useState<"live" | "sandbox">("live");
  const [fields, setFields] = useState<Partial<Record<CreateField, string | undefined>>>({});
  const { busy, error, run, setError } = useBusyAction();
  const create = useOpMutation("connections.create", { invalidates: ["connections"] });
  const setLegacy = useSetLegacy();

  function change(field: CreateField) {
    setFields((previous) => ({ ...previous, [field]: undefined }));
    setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite) return;

    const data = new FormData(event.currentTarget);
    const store_id = String(data.get("store_id") ?? "").trim();
    const api_key = String(data.get("api_key") ?? "").trim();
    const errors: Partial<Record<CreateField, string>> = {};
    if (!/^\d{1,12}$/.test(store_id)) errors.store_id = storeError;
    if (api_key.length < key.minimum) errors.api_key = "Paste the whole API key.";
    setFields(errors);
    setError(null);
    if (Object.keys(errors).length) return;

    const result = await run(async () => {
      try {
        const connection = await create.mutateAsync({
          brand,
          mode,
          store_id,
          api_key,
          provider: "lemonsqueezy",
        });
        try {
          await setLegacy(connection.id);
          return { id: connection.id };
        } catch (failure) {
          return { id: connection.id, error: errorText(failure) };
        }
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 409) {
          setFields({ store_id: "This store is connected already." });
          return;
        }
        throw failure;
      }
    });
    if (result.ok && result.value) onCreated(result.value.id, result.value.error);
  }

  return (
    <Drawer
      title="Connect Lemon Squeezy"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          {error && (
            <p className="ok-error basis-full wrap-anywhere" role="alert">
              {error}
            </p>
          )}
          <div className="ml-auto flex flex-wrap gap-2">
            <Button onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <WriteButton
              type="submit"
              form={form}
              variant="primary"
              busy={busy}
              busyLabel="Connecting…"
            >
              Connect
            </WriteButton>
          </div>
        </>
      }
    >
      <form id={form} noValidate onSubmit={submit} className="grid gap-5">
        <p className="text-muted">
          Ownkey keeps the API key encrypted and uses it to read the store. The connection is
          legacy: existing keys and subscriptions keep working, and it closes on {lemonLegacyDate}.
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
        <fieldset disabled={busy} className="min-w-0">
          <Choice
            legend="Mode"
            value={mode}
            options={modes}
            onChange={(next) => {
              setMode(next);
              change("store_id");
            }}
          />
        </fieldset>
        <Field
          label="Store ID"
          help="A number. Lemon Squeezy shows it under Settings, Stores."
          error={fields.store_id}
        >
          {(attrs) => (
            <Input
              {...attrs}
              name="store_id"
              className="font-mono"
              inputMode="numeric"
              readOnly={busy}
              onChange={() => change("store_id")}
            />
          )}
        </Field>
        <Field
          label="API key"
          help="Create one in Lemon Squeezy under Settings, API."
          error={fields.api_key}
        >
          {(attrs) => (
            <Input
              {...attrs}
              name="api_key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              readOnly={busy}
              onChange={() => change("api_key")}
            />
          )}
        </Field>
      </form>
    </Drawer>
  );
}

export function LegacyNotice({
  connection,
  initialError,
}: {
  connection: string;
  initialError?: string | undefined;
}) {
  const action = useBusyAction();
  const { canWrite } = useContext(RoleContext);
  const [error, setError] = useState(initialError);
  const setLegacy = useSetLegacy();

  async function save() {
    setError(undefined);
    await action.run(() => setLegacy(connection));
  }

  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]">
      <div className="min-w-0 flex-1 basis-[260px]">
        <h2 className="font-medium">Switch this connection to legacy mode</h2>
        <p className="text-muted">
          This connection is active. It needs to be switched to legacy mode by {lemonLegacyDate}.
        </p>
      </div>
      {canWrite && (
        <WriteButton
          size="sm"
          busy={action.busy}
          busyLabel="Switching…"
          onClick={() => void save()}
        >
          Switch to legacy
        </WriteButton>
      )}
      {action.error || error ? (
        <p className="ok-error basis-full wrap-anywhere" role="alert">
          Couldn't switch to legacy. The connection is unchanged. Try again.
        </p>
      ) : null}
    </div>
  );
}
