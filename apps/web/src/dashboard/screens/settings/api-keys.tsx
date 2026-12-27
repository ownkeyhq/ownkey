import { useNavigate, useParams } from "@tanstack/react-router";
import { type FormEvent, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ApiError } from "../../../shared/errors.ts";
import { formatDate } from "../../../shared/format.ts";
import { type Output, op, session } from "../../api.ts";
import { endExpiredSession } from "../../auth/session-state.ts";
import {
  Button,
  Choice,
  Confirm,
  CopyButton,
  count,
  Drawer,
  Empty,
  Field,
  Input,
  Mono,
  Page,
  RoleContext,
  Rows,
  Section,
  Table,
  Truncate,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { queryClient, useOp, useOpMutation } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { ZapierDeliveries } from "./zapier-deliveries.tsx";

type ApiKey = Output<"apiKeys.list">["api_keys"][number];
const scopes = {
  admin: "Admin",
  read: "Read only",
  proxy: "Update proxy",
  automation_read: "Zapier read",
  automation_write: "Zapier write",
} as const;
const scopeOptions = [
  { value: "read", label: scopes.read, hint: "Look up customers, keys and releases" },
  { value: "admin", label: scopes.admin, hint: "Everything the dashboard can do" },
  { value: "proxy", label: scopes.proxy, hint: "Forward buyers’ IPs from your update server" },
] as const;
const zapierOptions = [
  {
    value: "automation_read",
    label: scopes.automation_read,
    hint: "Search records and manage triggers for this key",
  },
  {
    value: "automation_write",
    label: scopes.automation_write,
    hint: "Also run actions to create customers, change licenses and deactivate sites",
  },
] as const;

function isZapierKey(key: ApiKey) {
  return zapierOptions.some(({ value }) => key.scope === value);
}

function KeyName({ name, prefix }: Pick<ApiKey, "name" | "prefix">) {
  return (
    <span className="block min-w-0">
      <Truncate>{name}</Truncate>
      <span className="block truncate text-[13px] font-normal text-muted">
        <Mono>{prefix}…</Mono>
      </span>
    </span>
  );
}

const nameColumn = {
  key: "name",
  label: "Name",
  wide: true,
  className: "w-full max-w-0 max-[760px]:w-auto max-[760px]:pr-2",
};

function formatLastUsed(iso: string, now: number): string {
  const dayMs = 86_400_000;
  const daysAgo = Math.floor(now / dayMs) - Math.floor(Date.parse(iso) / dayMs);
  if (daysAgo === 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  if (daysAgo > 1 && daysAgo < 7) return `${daysAgo} days ago`;
  return formatDate(iso);
}

export function ApiKeys() {
  const { id } = useParams({ strict: false });
  const navigate = useNavigate({ from: "/settings/api-keys" });
  const { canWrite, confirmed } = useContext(RoleContext);
  const list = useOp("apiKeys.list", {}, { enabled: canWrite });
  const [creating, setCreating] = useState<"api" | "zapier" | null>(null);
  const [showRevoked, setShowRevoked] = useState(false);
  const keys = list.data?.api_keys ?? [];
  const activeKeys = keys.filter((item) => !item.revoked_at);
  const revokedKeys = keys.flatMap(({ id, name, prefix, revoked_at }) =>
    revoked_at ? [{ id, name, prefix, revokedAt: revoked_at }] : [],
  );
  const selected = keys.find((item) => item.id === id);
  const now = Date.now();

  function open(next: string | undefined) {
    void (next
      ? navigate({ to: "/settings/api-keys/$id", params: { id: next }, search: true })
      : navigate({ to: "/settings/api-keys", search: true }));
  }

  const loading =
    list.error && confirmed ? (
      <LoadFailure error={list.error} retry={() => void list.refetch()} />
    ) : (
      <p className="text-muted" role="status">
        Loading API keys…
      </p>
    );

  return (
    <Page
      title="API keys"
      actions={
        <>
          {canWrite ? (
            <WriteButton onClick={() => setCreating("zapier")}>Create Zapier key</WriteButton>
          ) : null}
          <WriteButton variant="primary" onClick={() => setCreating("api")}>
            Create API key
          </WriteButton>
        </>
      }
    >
      {!canWrite ? (
        <Empty title="Only owners and admins can view API keys" />
      ) : !list.data ? (
        loading
      ) : (
        <div className="max-[760px]:[&_.ok-table]:table-fixed max-[760px]:[&_.ok-table_th:last-child]:w-[22px]">
          {activeKeys.length ? (
            <Table
              chevron
              head={[
                nameColumn,
                {
                  key: "scope",
                  label: "Scope",
                  className:
                    "min-w-[140px] pr-8 max-[760px]:w-[84px] max-[760px]:min-w-0 max-[760px]:pr-2 max-[760px]:text-[13px] max-[760px]:whitespace-normal",
                },
                {
                  key: "used",
                  label: "Last used",
                  className:
                    "min-w-[120px] max-[760px]:w-[92px] max-[760px]:min-w-0 max-[760px]:pr-2 max-[760px]:text-[13px]",
                },
              ]}
              rows={activeKeys.map((item) => ({
                key: item.id,
                onOpen: () => open(item.id),
                cells: [
                  <KeyName key="name" name={item.name} prefix={item.prefix} />,
                  scopes[item.scope],
                  item.last_used_at ? (
                    formatLastUsed(item.last_used_at, now)
                  ) : (
                    <span key="last-used" className="text-muted">
                      Never
                    </span>
                  ),
                ],
              }))}
            />
          ) : (
            <Empty
              title={revokedKeys.length ? "No active API keys" : "No API keys yet"}
              text="Create one for Zapier, the CLI, MCP or a release script."
            />
          )}
          {revokedKeys.length > 0 ? (
            <div className="mt-4 grid gap-3">
              <Button
                variant="ghost"
                size="sm"
                className="-ml-3 justify-self-start"
                aria-expanded={showRevoked}
                onClick={() => setShowRevoked((visible) => !visible)}
              >
                {showRevoked
                  ? "Hide revoked keys"
                  : `Show ${count(revokedKeys.length, "revoked key")}`}
              </Button>
              {showRevoked ? (
                <Table
                  chevron
                  head={[
                    nameColumn,
                    {
                      key: "revoked",
                      label: "Revoked",
                      className: "max-[760px]:w-[92px] max-[760px]:pr-2 max-[760px]:text-[13px]",
                    },
                  ]}
                  rows={revokedKeys.map((item) => ({
                    key: item.id,
                    onOpen: () => open(item.id),
                    cells: [
                      <KeyName key="name" name={item.name} prefix={item.prefix} />,
                      formatDate(item.revokedAt),
                    ],
                  }))}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      {canWrite && confirmed && keys.some(isZapierKey) ? <ZapierDeliveries keys={keys} /> : null}
      {canWrite &&
        (creating ? (
          <CreateKey zapier={creating === "zapier"} onClose={() => setCreating(null)} />
        ) : id ? (
          <Drawer key={id} title={selected?.name ?? "API key"} onClose={() => open(undefined)}>
            {!list.data ? (
              loading
            ) : selected ? (
              <KeyDetails apiKey={selected} />
            ) : (
              <Empty title="This API key was not found" />
            )}
          </Drawer>
        ) : null)}
    </Page>
  );
}

function KeyDetails({ apiKey }: { apiKey: ApiKey }) {
  const zapier = isZapierKey(apiKey);
  const revoke = useOpMutation("apiKeys.revoke", {
    invalidates: zapier ? ["apiKeys", "automation"] : ["apiKeys"],
  });
  return (
    <>
      <Section title="Details">
        <Rows
          items={[
            { label: "Key prefix", value: <Mono>{apiKey.prefix}…</Mono> },
            { label: "Scope", value: scopes[apiKey.scope] },
            ...(zapier ? [{ label: "Brands", value: "All brands" }] : []),
            { label: "Created", value: formatDate(apiKey.created_at) },
            {
              label: "Last used",
              value: apiKey.last_used_at ? formatDate(apiKey.last_used_at) : "Never",
            },
            ...(apiKey.revoked_at
              ? [{ label: "Revoked", value: formatDate(apiKey.revoked_at) }]
              : []),
          ]}
        />
      </Section>
      {!apiKey.revoked_at ? (
        <div className="mt-5">
          <Confirm
            title="Revoke this key?"
            text={
              zapier
                ? "All Zaps using this key lose access immediately."
                : "Requests with it are refused at once."
            }
            confirm="Revoke key"
            busyLabel="Revoking…"
            trigger={<WriteButton variant="danger">Revoke key</WriteButton>}
            onConfirm={() => revoke.mutateAsync({ api_key: apiKey.id })}
          />
        </div>
      ) : null}
    </>
  );
}

function CreateKey({ zapier, onClose }: { zapier: boolean; onClose: () => void }) {
  const options = zapier ? zapierOptions : scopeOptions;
  const [scope, setScope] = useState<ApiKey["scope"]>(options[0].value);
  const [secret, setSecret] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const { busy, error, run, setError } = useBusyAction();
  const requestGeneration = useRef(0);
  const message = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const discard = () => {
      requestGeneration.current += 1;
      flushSync(() => setSecret(null));
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) void queryClient.invalidateQueries({ queryKey: ["apiKeys.list"] });
    };
    window.addEventListener("pagehide", discard);
    window.addEventListener("pageshow", restore);
    return () => {
      requestGeneration.current += 1;
      window.removeEventListener("pagehide", discard);
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  useEffect(() => {
    if (secret || stale) message.current?.focus({ preventScroll: true });
  }, [secret, stale]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (stale) return;
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (!name) {
      setError("Enter a key name.");
      return;
    }
    const generation = requestGeneration.current;
    await run(async () => {
      try {
        const response = await op("apiKeys.create", { name, scope });
        if (generation === requestGeneration.current) setSecret(response.key);
        void queryClient.invalidateQueries({ queryKey: ["apiKeys.list"] });
      } catch (failure) {
        if (generation !== requestGeneration.current) return;
        if (failure instanceof ApiError && failure.code === "fresh_session_required") {
          setStale(true);
        } else if (failure instanceof ApiError && failure.status === 401) {
          if (endExpiredSession()) queryClient.clear();
        } else {
          throw failure;
        }
      }
    });
  }

  async function signInAgain() {
    await run(async () => {
      await session.end();
      if (endExpiredSession()) queryClient.clear();
    });
  }

  return (
    <Drawer
      title={secret ? "Copy your API key" : zapier ? "Create Zapier key" : "Create API key"}
      onClose={onClose}
      busy={busy}
      footer={
        secret ? (
          <Button className="ml-auto" variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <div className="ml-auto flex flex-wrap gap-2">
            <Button onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            {stale ? (
              <WriteButton
                variant="primary"
                busy={busy}
                busyLabel="Signing out…"
                onClick={() => void signInAgain()}
              >
                Sign in again
              </WriteButton>
            ) : (
              <WriteButton
                type="submit"
                form="create-api-key"
                variant="primary"
                busy={busy}
                busyLabel="Creating…"
              >
                Create key
              </WriteButton>
            )}
          </div>
        )
      }
    >
      {secret ? (
        <div className="mt-5 grid gap-4">
          <p ref={message} tabIndex={-1} className="text-muted">
            Copy it now. You will not see it again.
          </p>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-frame bg-plate p-3 wrap-anywhere">
            <Mono>{secret}</Mono>
            <CopyButton value={secret} label="Copy key" />
          </div>
          {zapier ? (
            <p>
              In Zapier, connect your Ownkey account. Paste this key only in the{" "}
              <strong>Zapier API Key</strong> field during sign-in. Check the seller name and
              environment before turning on your Zap.
            </p>
          ) : null}
        </div>
      ) : (
        <form id="create-api-key" className="mt-5 grid gap-5" onSubmit={create}>
          {zapier ? (
            <p>
              If you have access to Ownkey in Zapier, connect your account with this key. To
              disconnect, select the key here and choose <strong>Revoke key</strong>.
            </p>
          ) : null}
          <Field label="Name">
            {(props) => (
              <Input
                {...props}
                name="name"
                placeholder={zapier ? "e.g. Order renewals" : undefined}
                required
                maxLength={120}
                readOnly={busy || stale}
              />
            )}
          </Field>
          <Choice
            legend="Scope"
            value={scope}
            options={options.map((option) => ({ ...option, disabled: busy || stale }))}
            onChange={setScope}
            help={
              zapier
                ? "Both scopes cover all brands. Filters in a Zap don’t limit the key’s access."
                : null
            }
          />
          {scope === "automation_write" ? (
            <p>
              Test actions with a separate seller. Even a test in Zapier can change real data or
              send email.
            </p>
          ) : null}
          {stale ? (
            <p ref={message} tabIndex={-1} role="alert" className="ok-error">
              Sign in again to create an API key.
            </p>
          ) : null}
          {error ? (
            <p className="ok-error wrap-anywhere" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      )}
    </Drawer>
  );
}
