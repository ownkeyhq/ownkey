import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { type ReactNode, useContext, useState } from "react";
import { ApiError } from "../../../shared/errors.ts";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { BrandLabel, BrandLogoTile } from "../../kit/brand-logo.tsx";
import {
  Confirm,
  CopyButton,
  Drawer,
  Empty,
  Facts,
  Menu,
  Mono,
  Page,
  RoleContext,
  Rows,
  rowEdge,
  Section,
  Status,
  Table,
  Truncate,
  useBusyAction,
  useDrawerView,
  WriteButton,
  writeItem,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import {
  type ActivityConnection,
  ConnectionName,
  distinguishConnections,
  takesPurchases,
} from "../activity/connections.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { PriceWarning } from "../price-warning.tsx";
import {
  AddConnection,
  ConnectionSecretForm,
  ConnectionStateForm,
  connectionFields,
} from "./connection-form.tsx";
import { LegacyNotice, lemonLegacyDate } from "./imports/lemon-connection.tsx";

type Connection = Output<"connections.list">["connections"][number];
type Brand = Output<"brands.list">["brands"][number];
type ConnectionNotice = { message: string } | { deleteRefused: true };

export function Connections() {
  const { id } = useParams({ strict: false });
  const navigate = useNavigate({ from: "/settings/connections" });
  const { selected: sidebarBrand } = useBrandSelection();
  const [adding, setAdding] = useState(false);
  const brands = useOp("brands.list", {});
  const connections = useOp("connections.list", {});
  const named = connections.data ? distinguishConnections(connections.data.connections) : undefined;
  const selected = named?.find((item) => item.id === id);
  const allBrands = brands.data?.brands;
  const selectedBrand = allBrands?.find((item) => item.id === selected?.brand_id);
  const defaultBrand = sidebarBrand ?? allBrands?.[0];
  const groups = allBrands
    ?.filter((item) => !sidebarBrand || item.id === sidebarBrand.id)
    .map((item) => ({
      brand: item,
      connections: named?.filter(({ brand_id }) => brand_id === item.id) ?? [],
    }))
    .filter((group) => group.connections.length)
    .toSorted((left, right) => left.brand.name.localeCompare(right.brand.name));
  const error = (!brands.data && brands.error) || (!connections.data && connections.error);

  function open(next: string | undefined) {
    void (next
      ? navigate({ to: "/settings/connections/$id", params: { id: next }, search: true })
      : navigate({ to: "/settings/connections", search: true }));
  }

  const loading = error ? (
    <LoadFailure
      error={error}
      retry={() => {
        if (brands.error) void brands.refetch();
        if (connections.error) void connections.refetch();
      }}
    />
  ) : (
    <Skeleton label="Loading connections…" />
  );

  return (
    <Page
      title="Connections"
      actions={
        <WriteButton
          variant="primary"
          disabled={!defaultBrand}
          title={allBrands?.length === 0 ? "Add a brand first." : undefined}
          onClick={() => setAdding(true)}
        >
          Add connection
        </WriteButton>
      }
    >
      {!named || !allBrands ? (
        loading
      ) : groups?.length ? (
        <Table
          sections
          chevron
          head={[
            { key: "connection", label: "Connection", wide: true, className: "w-full max-w-0" },
            { key: "use", label: "Used for", className: "min-w-[236px] max-[1000px]:hidden" },
            { key: "status", label: "Status", className: "min-w-[220px] max-[1000px]:hidden" },
          ]}
          groups={groups.map(({ brand, connections }) => {
            const checkout = connections.find(
              (item) => item.id === brand.checkout_connection_id && takesPurchases(item),
            );
            return {
              key: brand.id,
              label: <BrandHeading brand={brand} checkout={checkout !== undefined} />,
              rows: connections
                .toSorted((left, right) => Number(right === checkout) - Number(left === checkout))
                .map((connection) => {
                  const use = (
                    <ConnectionUse key="use" connection={connection} checkout={checkout} />
                  );
                  const status = <ConnectionStatus key="status" connection={connection} />;
                  return {
                    key: connection.id,
                    onOpen: () => open(connection.id),
                    cells: [
                      <span key="name" className="block min-w-0 font-normal">
                        <ConnectionName connection={connection} />
                        <span className="hidden pl-7 text-[13px] whitespace-normal max-[1000px]:block">
                          {use}
                        </span>
                        <span className="mt-0.5 hidden pl-7 text-[13px] whitespace-normal max-[1000px]:block">
                          {status}
                        </span>
                      </span>,
                      use,
                      status,
                    ],
                  };
                }),
            };
          })}
        />
      ) : defaultBrand ? (
        <Empty
          title="No connections yet"
          text="Ownkey issues keys when a payment provider reports a paid order. Add Polar, Paddle Billing or Stripe for new purchases, or Paddle Classic to keep existing subscriptions renewing."
          action={<WriteButton onClick={() => setAdding(true)}>Add connection</WriteButton>}
        />
      ) : (
        <Empty
          title="No connections yet"
          text="Add a brand first, then connect its payment provider."
          action={<Link to="/settings/brands">Open brands</Link>}
        />
      )}
      {adding && allBrands && defaultBrand ? (
        <AddConnection
          brands={allBrands}
          defaultBrand={defaultBrand.id}
          onClose={() => setAdding(false)}
          onCreated={(connectionId) => {
            setAdding(false);
            open(connectionId);
          }}
        />
      ) : id ? (
        <ConnectionDrawer
          key={id}
          connection={selected}
          brand={selectedBrand}
          loading={!named || !allBrands ? loading : undefined}
          onClose={() => open(undefined)}
        />
      ) : null}
    </Page>
  );
}

function BrandHeading({ brand, checkout }: { brand: Brand; checkout: boolean }) {
  return (
    <span className="flex w-0 min-w-full items-center gap-2 max-[1000px]:flex-wrap">
      <BrandLogoTile brand={brand} />
      <span className="min-w-0 max-[1000px]:flex-[1_1_0]">
        <Truncate>{brand.name}</Truncate>
      </span>
      {checkout ? null : (
        <span className="ok-text-links flex shrink-0 items-center gap-2.5 text-[13px] font-normal tracking-normal max-[1000px]:basis-full max-[1000px]:pl-7">
          <Status tone="warn">No checkout</Status>
          <Link to="/settings/brands/$id" params={{ id: brand.id }}>
            Set checkout
          </Link>
        </span>
      )}
    </span>
  );
}

function ConnectionUse({
  connection,
  checkout,
}: {
  connection: Connection;
  checkout: Connection | undefined;
}) {
  if (connection === checkout) return "New purchases and renewals";
  return (
    <span className="text-muted">
      {connection.state === "closed" ? "Nothing" : "Existing subscriptions"}
    </span>
  );
}

/** Names a problem or a date to know about. A connection that works as expected has none. */
export function ConnectionStatus({ connection }: { connection: Connection }) {
  if (connection.state === "closed") return <Status tone="muted">Closed</Status>;
  if (connection.provider === "lemonsqueezy") {
    if (connection.state === "active")
      return <Status tone="warn">Switch to legacy by {lemonLegacyDate}</Status>;
  } else if (!connection.has_webhook_secret) {
    return (
      <Status tone="warn">
        {connection.provider === "paddle_classic" ? "No public key" : "No webhook secret"}
      </Status>
    );
  }
  if (connection.closes_at)
    return <span className="text-muted">Closes {formatDate(connection.closes_at)}</span>;
  return connection.state === "legacy" ? <span className="text-muted">Legacy</span> : null;
}

function ConnectionDrawer({
  connection,
  brand,
  loading,
  onClose,
}: {
  connection: ActivityConnection | undefined;
  brand: Brand | undefined;
  loading?: ReactNode;
  onClose: () => void;
}) {
  const [notice, setNotice] = useState<ConnectionNotice>();
  const [credentialRevision, setCredentialRevision] = useState(0);
  const checkout =
    connection && brand?.checkout_connection_id === connection.id && takesPurchases(connection);
  const onSaved = (message: string) => setNotice({ message });

  return (
    <Drawer
      title={connection?.label ?? "Connection"}
      rest={
        brand && (
          <span className="flex flex-wrap items-center gap-x-1">
            {checkout ? <span>Checkout for</span> : null}
            <BrandLabel brand={brand} />
          </span>
        )
      }
      onClose={onClose}
      actions={
        connection ? (
          <ConnectionActions
            connection={connection}
            brand={brand}
            onSaved={onSaved}
            onDeleteRefused={() => setNotice({ deleteRefused: true })}
            onClose={onClose}
          />
        ) : null
      }
      footer={
        connection ? <TestConnection key={credentialRevision} connection={connection} /> : null
      }
    >
      {loading ??
        (connection ? (
          <ConnectionDetails
            connection={connection}
            brand={brand}
            notice={notice}
            onSaved={onSaved}
            onCredentialsSaved={(message) => {
              onSaved(message);
              setCredentialRevision((revision) => revision + 1);
            }}
          />
        ) : (
          <Empty title="This connection was not found" />
        ))}
    </Drawer>
  );
}

function ConnectionActions({
  connection,
  brand,
  onSaved,
  onDeleteRefused,
  onClose,
}: {
  connection: ActivityConnection;
  brand: Brand | undefined;
  onSaved: (message: string) => void;
  onDeleteRefused: () => void;
  onClose: () => void;
}) {
  const role = useContext(RoleContext);
  const { replace } = useDrawerView();
  const [confirming, setConfirming] = useState(false);
  const remove = useOpMutation("connections.delete", { invalidates: ["connections", "brands"] });

  async function confirmDelete() {
    try {
      await remove.mutateAsync({ connection: connection.id });
      onClose();
    } catch (failure) {
      if (!(failure instanceof ApiError) || failure.status !== 409) throw failure;
      setConfirming(false);
      onDeleteRefused();
    }
  }

  return (
    <>
      <Menu
        label="Connection actions"
        items={[
          writeItem(role, {
            label: "Change state",
            onSelect: () =>
              replace(
                <ConnectionStateForm connection={connection} brand={brand} onSaved={onSaved} />,
              ),
          }),
          writeItem(role, {
            label: "Delete connection",
            danger: true,
            onSelect: () => setConfirming(true),
          }),
        ]}
      />
      <Confirm
        title="Delete this connection?"
        text={`${connection.label} for ${brand?.name ?? "—"} and its stored credentials are removed. This cannot be undone.`}
        confirm="Delete connection"
        busyLabel="Deleting…"
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={confirmDelete}
      />
    </>
  );
}

function TestConnection({ connection }: { connection: Connection }) {
  const { busy, error, run } = useBusyAction();
  const [result, setResult] = useState<Output<"connections.test">>();
  const test = useOpMutation("connections.test", { invalidates: ["connections"] });
  const failure =
    error ?? (result?.ok === false ? (result.error ?? "Could not verify the connection.") : null);

  async function runTest() {
    setResult(undefined);
    const response = await run(() => test.mutateAsync({ connection: connection.id }));
    if (response.ok) setResult(response.value);
  }

  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
      {failure ? (
        <p className="ok-error text-[13px] wrap-anywhere" role="alert">
          {failure}
        </p>
      ) : null}
      {result?.ok ? (
        <p className="text-[13px] wrap-anywhere" role="status">
          <Status tone="ok">Connection works.</Status>
          {result.store ? ` ${result.store.name}` : null}
        </p>
      ) : null}
      <WriteButton busy={busy} busyLabel="Testing…" onClick={() => void runTest()}>
        Test connection
      </WriteButton>
    </div>
  );
}

function ConnectionDetails({
  connection,
  brand,
  notice,
  onSaved,
  onCredentialsSaved,
}: {
  connection: Connection;
  brand: Brand | undefined;
  notice: ConnectionNotice | undefined;
  onSaved: (message: string) => void;
  onCredentialsSaved: (message: string) => void;
}) {
  const { replace } = useDrawerView();
  const warnings = useOp("connections.listPriceWarnings", {});
  const { key, verification, store } = connectionFields(connection.provider);
  const missing = !connection.has_webhook_secret;
  const checkout = brand?.checkout_connection_id === connection.id ? brand : undefined;
  const closed = connection.state === "closed";
  const blocked = missing && !closed && connection.provider !== "lemonsqueezy";

  function changeState(closeInstead = false) {
    replace(
      <ConnectionStateForm
        connection={connection}
        brand={brand}
        closeInstead={closeInstead}
        onSaved={onSaved}
      />,
    );
  }

  function changeVerification() {
    replace(
      <ConnectionSecretForm
        connection={connection}
        credential={verification}
        adding={missing}
        onSaved={onCredentialsSaved}
      />,
    );
  }

  return (
    <>
      {blocked ? (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-x-4 gap-y-3 rounded-input border border-border p-3">
          <div className="min-w-0 flex-[1_1_220px]">
            <p className="font-medium">{verification.label} is missing</p>
            <p className="mt-0.5 text-[13px] text-muted">
              Ownkey cannot verify events from this provider until it is set.
            </p>
          </div>
          <WriteButton size="sm" variant="primary" onClick={changeVerification}>
            Add {verification.name}
          </WriteButton>
        </div>
      ) : null}
      {connection.provider === "lemonsqueezy" && connection.state === "active" && (
        <LegacyNotice connection={connection.id} />
      )}
      {notice && "deleteRefused" in notice ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="text-[13px] text-warn wrap-anywhere" role="alert">
            {checkout
              ? `${checkout.name}'s checkout uses this connection. Pick another checkout connection, then delete it or set it closed.`
              : closed
                ? "This connection is in use, so Ownkey keeps it. It is already closed."
                : "This connection is in use. Set it closed instead."}
          </p>
          {checkout ? (
            <span className="ok-text-links">
              <Link to="/settings/brands/$id" params={{ id: checkout.id }}>
                Change checkout
              </Link>
            </span>
          ) : closed ? null : (
            <WriteButton size="sm" onClick={() => changeState(true)}>
              Set closed
            </WriteButton>
          )}
        </div>
      ) : notice ? (
        <p className="text-[13px] text-muted wrap-anywhere" role="status">
          {notice.message}
        </p>
      ) : null}
      {warnings.data?.connection_ids.includes(connection.id) ? (
        <PriceWarning {...(notice ? { className: "mt-3" } : {})} />
      ) : null}
      {warnings.error && !warnings.data ? (
        <div className="mt-3">
          <LoadFailure error={warnings.error} retry={() => void warnings.refetch()} />
        </div>
      ) : null}
      <Section title="Connection">
        <Rows
          items={[
            ...(connection.stripe_mode
              ? [
                  {
                    label: "Stripe service",
                    value:
                      connection.stripe_mode === "billing" ? "Stripe Billing" : "Managed Payments",
                  },
                  {
                    label: "Tax responsibility",
                    value:
                      connection.stripe_mode === "billing"
                        ? "Seller"
                        : "Stripe for eligible transactions",
                  },
                ]
              : []),
            { label: "Mode", value: connection.mode === "sandbox" ? "Test" : "Live" },
            {
              label: "State",
              value:
                connection.provider === "lemonsqueezy" && connection.state === "legacy" ? (
                  <span className="text-muted">Active · Legacy</span>
                ) : connection.state === "active" ? (
                  "Active"
                ) : connection.state === "legacy" ? (
                  <Status tone="warn">Legacy</Status>
                ) : (
                  <Status tone="muted">Closed</Status>
                ),
              action: (
                <WriteButton
                  variant="ghost"
                  size="sm"
                  className={rowEdge}
                  onClick={() => changeState()}
                >
                  Change
                </WriteButton>
              ),
            },
            ...(connection.closes_at
              ? [{ label: "Stops charging on", value: formatDate(connection.closes_at) }]
              : []),
            { label: "Created", value: formatDate(connection.created_at) },
          ]}
        />
      </Section>
      <Section title="Credentials">
        <div className="[&_dt>span]:whitespace-normal">
          <Rows
            items={[
              ...(connection.webhook_url
                ? [
                    {
                      label: "Webhook URL",
                      help:
                        connection.provider === "stripe"
                          ? "Add it in Stripe Workbench as a snapshot event destination."
                          : "Add it as the webhook endpoint in your provider.",
                      value: <Mono>{connection.webhook_url}</Mono>,
                      action: <CopyButton value={connection.webhook_url} />,
                    },
                  ]
                : []),
              {
                label: key.label,
                value: "Set",
                action: (
                  <WriteButton
                    variant="ghost"
                    size="sm"
                    className={rowEdge}
                    onClick={() =>
                      replace(
                        <ConnectionSecretForm
                          connection={connection}
                          credential={key}
                          onSaved={onCredentialsSaved}
                        />,
                      )
                    }
                  >
                    Replace
                  </WriteButton>
                ),
              },
              {
                label: verification.label,
                ...(missing && !blocked
                  ? { help: "Ownkey cannot verify events until it is set." }
                  : {}),
                value: missing ? <Status tone="warn">Missing</Status> : "Set",
                action: (
                  <WriteButton
                    variant="ghost"
                    size="sm"
                    className={rowEdge}
                    onClick={changeVerification}
                  >
                    {missing ? "Add" : "Replace"}
                  </WriteButton>
                ),
              },
            ]}
          />
        </div>
      </Section>
      <Section title="Details">
        <Facts
          items={[
            ["Connection ID", <Mono key="id">{connection.id}</Mono>],
            [
              store,
              connection.external_store_id ? (
                <Mono key="store">{connection.external_store_id}</Mono>
              ) : (
                "—"
              ),
            ],
          ]}
        />
      </Section>
    </>
  );
}
