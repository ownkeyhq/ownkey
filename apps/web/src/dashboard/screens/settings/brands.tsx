import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useContext, useState } from "react";
import { SiteFavicon } from "../../../shared/SiteFavicon.tsx";
import type { Output } from "../../api.ts";
import { BrandLogoTile } from "../../kit/brand-logo.tsx";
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
  rowEdge,
  Section,
  Select,
  Status,
  Table,
  Truncate,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import {
  type ActivityConnection,
  ConnectionName,
  distinguishConnections,
  takesPurchases,
} from "../activity/connections.tsx";
import { LoadFailure } from "../customers/load-failure.tsx";
import { PriceWarning } from "../price-warning.tsx";
import { BrandForm, ColorSwatch, type EditableBrandField } from "./brand-form.tsx";
import { BrandLogoField } from "./brand-logo-field.tsx";

type Brand = Output<"brands.list">["brands"][number];
const none = "none";

export function Brands() {
  const { id } = useParams({ strict: false });
  const { brand } = useSearch({ from: "/settings/brands" });
  const navigate = useNavigate({ from: "/settings/brands" });
  const brands = useOp("brands.list", {});
  const connections = useOp("connections.list", {});
  const [adding, setAdding] = useState(false);
  const all = brands.data?.brands;
  const named = connections.data ? distinguishConnections(connections.data.connections) : undefined;
  const byId = new Map(named?.map((item) => [item.id, item]));
  const visible = all?.filter((item) => !brand || item.id === brand || item.slug === brand);
  const selected = all?.find((item) => item.id === id);

  function open(next: string | undefined) {
    void (next
      ? navigate({ to: "/settings/brands/$id", params: { id: next }, search: true })
      : navigate({ to: "/settings/brands", search: true }));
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
    <Skeleton label="Loading brands…" />
  );

  return (
    <Page
      title="Brands"
      actions={
        <WriteButton variant="primary" onClick={() => setAdding(true)}>
          Add brand
        </WriteButton>
      }
    >
      {!all || !named ? (
        loading
      ) : visible?.length ? (
        <Table
          chevron
          head={[
            {
              key: "name",
              label: "Name",
              wide: true,
              className: "w-full max-w-0 max-[760px]:max-w-0",
            },
            {
              key: "checkout",
              label: "Checkout",
              wide: true,
              className: "min-w-[240px] max-[760px]:min-w-0",
            },
          ]}
          rows={visible.map((item) => {
            const checkout = byId.get(item.checkout_connection_id ?? "");
            return {
              key: item.id,
              onOpen: () => open(item.id),
              cells: [
                <span key="name" className="flex min-w-0 items-start gap-2">
                  <BrandLogoTile brand={item} />
                  <span className="min-w-0">
                    <Truncate>{item.name}</Truncate>
                    <Truncate className="text-[13px] font-normal text-muted">
                      {item.domain ?? "No domain"}
                    </Truncate>
                  </span>
                </span>,
                checkout && takesPurchases(checkout) ? (
                  <ConnectionName key="checkout" connection={checkout} />
                ) : (
                  <Status key="checkout" tone="warn">
                    No checkout
                  </Status>
                ),
              ],
            };
          })}
        />
      ) : (
        <Empty
          title="No brands yet"
          text="A brand is the name buyers see in emails and on the account page."
          action={<WriteButton onClick={() => setAdding(true)}>Add brand</WriteButton>}
        />
      )}
      {adding ? (
        <BrandForm
          onClose={() => setAdding(false)}
          onCreated={(brandId) => {
            setAdding(false);
            open(brandId);
          }}
        />
      ) : id ? (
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

function BrandDomain({ domain }: { domain: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <SiteFavicon site={domain} />
      <Truncate>{domain}</Truncate>
    </span>
  );
}

function BrandDetails({ brand, connections }: { brand: Brand; connections: ActivityConnection[] }) {
  const { replace, back } = useDrawerView();
  const primary = brand.colors?.primary;

  function row(label: string, field: EditableBrandField, value: ReactNode) {
    return {
      label,
      value: value ?? <span className="text-muted">Not set</span>,
      action: (
        <WriteButton
          variant="ghost"
          size="sm"
          className={rowEdge}
          onClick={() => replace(<BrandForm brand={brand} focus={field} onClose={back} />)}
        >
          Edit
        </WriteButton>
      ),
    };
  }

  return (
    <>
      <Section title="Checkout">
        <CheckoutConnection brand={brand} connections={connections} />
      </Section>
      <Section title="Account page">
        <Rows
          items={[
            row("Name", "name", brand.name),
            row("Domain", "domain", brand.domain ? <BrandDomain domain={brand.domain} /> : null),
            row("Account URL", "account_url", brand.account_url),
            row(
              "Embed origins",
              "embed_origins",
              brand.embed_origins.length ? (
                <span className="whitespace-pre-line">{brand.embed_origins.join("\n")}</span>
              ) : null,
            ),
            { label: "Logo", value: <BrandLogoField brand={brand} /> },
            row(
              "Primary color",
              "primary",
              primary ? (
                <span className="flex items-center gap-2">
                  <ColorSwatch color={primary} />
                  <Mono>{primary}</Mono>
                </span>
              ) : (
                <span className="text-muted">Default</span>
              ),
            ),
          ]}
        />
      </Section>
      <Section title="Email">
        <Rows
          items={[
            row(
              "Sender name",
              "from_name",
              brand.from_name ?? <span className="text-muted">{brand.name} (brand name)</span>,
            ),
            row("Reply-to address", "from_email", brand.from_email),
          ]}
        />
      </Section>
      <Section title="Details">
        <Facts
          items={[
            ["Slug", <Mono key="slug">{brand.slug}</Mono>],
            ["Brand ID", <Mono key="id">{brand.id}</Mono>],
          ]}
        />
      </Section>
    </>
  );
}

function CheckoutConnection({
  brand,
  connections,
}: {
  brand: Brand;
  connections: ActivityConnection[];
}) {
  const { canWrite, confirmed } = useContext(RoleContext);
  const [draft, setDraft] = useState<string | null>();
  const { busy, error, run, setError } = useBusyAction();
  const warnings = useOp("connections.listPriceWarnings", {});
  const save = useOpMutation("brands.setCheckoutConnection", { invalidates: ["brands"] });
  const saved = brand.checkout_connection_id;
  const choice = draft === undefined ? saved : draft;
  const changed = choice !== saved;
  const current = connections.find((connection) => connection.id === choice);
  const savedConnection = connections.find((connection) => connection.id === saved);
  const checkoutOptions = connections
    .filter((connection) => connection.brand_id === brand.id && takesPurchases(connection))
    .map(({ id, label, has_webhook_secret }) => {
      const disabled = !has_webhook_secret;
      return { value: id, label: disabled ? `${label} · No webhook secret` : label, disabled };
    });
  const choices = [{ value: none, label: "None" }, ...checkoutOptions];
  const unusable = savedConnection !== undefined && !takesPurchases(savedConnection);
  const noCheckout = saved === null && !checkoutOptions.some((option) => !option.disabled);
  const missingSecret = noCheckout && checkoutOptions.some((option) => option.disabled);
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
                disabled={!canWrite || !confirmed || busy}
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
      {unusable ? (
        <p className="ok-text-links mt-3 text-[13px] text-warn wrap-anywhere">
          Buyers cannot check out, because {savedConnection.label} takes no new purchases.{" "}
          <Link to="/settings/connections">View connections</Link>
        </p>
      ) : null}
      {noCheckout ? (
        <p className="ok-text-links mt-3 text-[13px] text-muted">
          This brand has no connection that can take payments.
          {missingSecret ? null : (
            <>
              {" "}
              <Link to="/settings/connections">View connections</Link>.
            </>
          )}
        </p>
      ) : null}
      {savedConnection && !unusable && !savedConnection.has_webhook_secret ? (
        <p className="ok-text-links mt-3 text-[13px] text-warn" role="alert">
          Buyers can pay, but Ownkey cannot issue their keys until this connection's webhook secret
          is set.{" "}
          <Link to="/settings/connections/$id" params={{ id: savedConnection.id }}>
            Open connection
          </Link>
        </p>
      ) : missingSecret ? (
        <p className="ok-text-links mt-3 text-[13px] text-muted">
          A connection takes payments once its webhook secret is set.{" "}
          <Link to="/settings/connections">View connections</Link>
        </p>
      ) : null}
    </form>
  );
}
