import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useContext, useState } from "react";
import type { Output } from "../../api.ts";
import {
  Button,
  Drawer,
  Empty,
  Facts,
  Mono,
  Page,
  READ_ONLY,
  RoleContext,
  Rows,
  Section,
  Select,
  Status,
  Table,
  Truncate,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { useOp, useOpMutation } from "../../query.ts";
import {
  type ActivityConnection,
  ConnectionName,
  distinguishConnections,
} from "../activity/connections.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { PriceWarning } from "../price-warning.tsx";

type Brand = Output<"brands.list">["brands"][number];
const none = "none";

export function Brands() {
  const { brand, id } = useSearch({ from: "/settings/brands" });
  const navigate = useNavigate({ from: "/settings/brands" });
  const brands = useOp("brands.list", {});
  const connections = useOp("connections.list", {});
  const all = brands.data?.brands;
  const named = connections.data ? distinguishConnections(connections.data.connections) : undefined;
  const byId = new Map(named?.map((item) => [item.id, item]));
  const visible = all?.filter((item) => !brand || item.id === brand || item.slug === brand);
  const selected = all?.find((item) => item.id === id);

  function open(next: string | undefined) {
    void navigate({ search: (previous) => ({ ...previous, id: next }) });
  }

  const error = (!brands.data && brands.error) || (!connections.data && connections.error);
  const loading = error ? (
    <LoadFailure
      error={error}
      retry={() => {
        if (brands.error) void brands.refetch();
        if (connections.error) void connections.refetch();
      }}
    />
  ) : (
    <p className="text-muted" role="status">
      Loading brands…
    </p>
  );

  return (
    <Page title="Brands">
      {!all || !named ? (
        loading
      ) : visible?.length ? (
        <Table
          chevron
          head={[
            { key: "name", label: "Name", wide: true },
            { key: "domain", label: "Domain", wide: true },
            { key: "checkout", label: "Checkout", wide: true },
          ]}
          rows={visible.map((item) => ({
            key: item.id,
            onOpen: () => open(item.id),
            cells: [
              <Truncate key="name">{item.name}</Truncate>,
              <Truncate key="domain">{item.domain ?? "—"}</Truncate>,
              item.checkout_connection_id ? (
                <ConnectionName key="checkout" connection={byId.get(item.checkout_connection_id)} />
              ) : (
                <Status key="checkout" tone="warn">
                  No checkout
                </Status>
              ),
            ],
          }))}
        />
      ) : (
        <Empty title="No brands yet" text="Create a brand with the API, the CLI or MCP." />
      )}
      {id ? (
        <Drawer key={id} title={selected?.name ?? "Brand"} onClose={() => open(undefined)}>
          {!all || !named ? (
            loading
          ) : selected ? (
            <BrandDetails brand={selected} connections={named} />
          ) : (
            <Empty title="This brand was not found" />
          )}
        </Drawer>
      ) : null}
    </Page>
  );
}

function BrandDetails({ brand, connections }: { brand: Brand; connections: ActivityConnection[] }) {
  const primary = brand.colors?.primary;
  const sender = [brand.from_name, brand.from_email].filter(Boolean).join(" · ");
  return (
    <>
      <Section title="Checkout">
        <CheckoutConnection brand={brand} connections={connections} />
      </Section>
      <Section title="Details">
        <Facts
          items={[
            ["Slug", <Mono key="slug">{brand.slug}</Mono>],
            ["Domain", brand.domain ?? "—"],
            ["Account URL", brand.account_url ?? "—"],
            ["Sender", sender || "—"],
            [
              "Logo",
              brand.logo_url ? <BrandLogo key={brand.logo_url} url={brand.logo_url} /> : "—",
            ],
            [
              "Primary color",
              primary ? (
                <span key="primary" className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="size-4 rounded-sm border border-border"
                    style={{ backgroundColor: primary }}
                  />
                  <Mono>{primary}</Mono>
                </span>
              ) : (
                "—"
              ),
            ],
            [
              "Embed origins",
              brand.embed_origins.length ? (
                <ul key="origins">
                  {brand.embed_origins.map((origin) => (
                    <li key={origin}>{origin}</li>
                  ))}
                </ul>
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

function BrandLogo({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-block underline underline-offset-3"
    >
      {failed ? (
        "Open logo"
      ) : (
        <img
          src={url}
          alt="Open logo"
          className="max-h-10 max-w-full object-contain"
          onError={() => setFailed(true)}
        />
      )}
    </a>
  );
}

function CheckoutConnection({
  brand,
  connections,
}: {
  brand: Brand;
  connections: ActivityConnection[];
}) {
  const { canWrite } = useContext(RoleContext);
  const [draft, setDraft] = useState<string | null>();
  const { busy, error, run, setError } = useBusyAction();
  const warnings = useOp("connections.listPriceWarnings", {});
  const save = useOpMutation("brands.setCheckoutConnection", { invalidates: ["brands"] });
  const saved = brand.checkout_connection_id;
  const choice = draft === undefined ? saved : draft;
  const changed = choice !== saved;
  const current = connections.find((connection) => connection.id === choice);
  const choices = [
    { value: none, label: "None" },
    ...connections
      .filter(
        ({ brand_id, state, provider }) =>
          brand_id === brand.id &&
          state === "active" &&
          provider !== "lemonsqueezy" &&
          provider !== "paddle_classic" &&
          provider !== "edd",
      )
      .map(({ id, label }) => ({ value: id, label })),
  ];
  const value = choice ?? none;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!changed || !canWrite) return;
    const result = await run(() => save.mutateAsync({ brand: brand.id, connection_id: choice }));
    if (result.ok) setDraft(undefined);
  }

  return (
    <form onSubmit={submit}>
      <Rows
        items={[
          {
            label: "Checkout connection",
            value: (
              <Select
                aria-label="Checkout connection"
                aria-invalid={error ? true : undefined}
                title={canWrite ? undefined : READ_ONLY}
                value={choices.some((option) => option.value === value) ? value : ""}
                placeholder={current?.label ?? "Unknown connection"}
                options={choices}
                disabled={!canWrite || busy}
                onChange={(next) => {
                  setDraft(next === none ? null : next);
                  setError(null);
                }}
              />
            ),
            action: (
              <div className="flex flex-wrap items-center gap-2">
                {changed ? (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setDraft(undefined);
                      setError(null);
                    }}
                  >
                    Cancel
                  </Button>
                ) : null}
                <WriteButton
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={!changed}
                  busy={busy}
                  busyLabel="Saving…"
                >
                  Save
                </WriteButton>
              </div>
            ),
          },
        ]}
      />
      {error ? (
        <p className="ok-error mt-2 text-[13px] wrap-anywhere" role="alert">
          {error}
        </p>
      ) : null}
      {choice && warnings.data?.connection_ids.includes(choice) ? (
        <PriceWarning className="mt-3" />
      ) : null}
      {warnings.error && !warnings.data ? (
        <div className="mt-3">
          <LoadFailure error={warnings.error} retry={() => void warnings.refetch()} />
        </div>
      ) : null}
      {saved === null && choices.length === 1 ? (
        <p className="ok-text-links mt-3 text-[13px] text-muted">
          This brand has no connection that can take payments.{" "}
          <Link to="/settings/connections">View connections</Link>.
        </p>
      ) : null}
    </form>
  );
}
