import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { Avatar } from "../../../shared/Avatar.tsx";
import { ApiError } from "../../../shared/errors.ts";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Truncate } from "../../kit/content.tsx";
import {
  Button,
  Field,
  Input,
  Mono,
  Section,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp, useOpMutation } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";

type License = Output<"licenses.find">;
type Customer = Output<"customers.find">;

export type LinkTarget = { id: string; title: string; maskedKey: string; customer: string };

type LinkAction = {
  onLink?: (target: LinkTarget) => void;
  linking?: boolean;
};

export function MatchLicenseById({ id, ...action }: { id: string } & LinkAction) {
  const license = useOp("licenses.get", { license: id });
  if (license.data) return <MatchLicenseRow license={license.data} {...action} />;
  return license.error ? (
    <LoadFailure error={license.error} retry={() => void license.refetch()} />
  ) : (
    <Skeleton label="Loading license…" />
  );
}

function MatchLicenseRow({
  license,
  customer: knownCustomer,
  onLink,
  linking,
}: {
  license: License;
  customer?: Customer | undefined;
} & LinkAction) {
  const products = useOp("products.list", {});
  const plans = useOp("plans.list", {});
  const customerQuery = useOp(
    "customers.get",
    { customer: license.customer_id },
    { enabled: !knownCustomer },
  );
  const customer = knownCustomer ?? customerQuery.data;
  if (!products.data || !plans.data || !customer) {
    const failed = [products, plans, customerQuery].find((query) => !query.data && query.error);
    return failed?.error ? (
      <LoadFailure error={failed.error} retry={() => void failed.refetch()} />
    ) : (
      <Skeleton label="Loading license…" />
    );
  }

  const product = products.data.products.find(({ id }) => id === license.product_id);
  const plan = plans.data.plans.find(({ id }) => id === license.plan_id);
  const target = {
    id: license.id,
    title: `${product?.name ?? "Unknown product"} · ${plan?.name ?? "Unknown plan"}`,
    maskedKey: license.key.length > 4 ? `•••• ${license.key.slice(-4)}` : "••••",
    customer: customer.name || customer.email,
  };

  return (
    <>
      <div className="flex flex-col items-start gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="flex min-w-0 max-w-full items-start gap-2.5">
          <span className="flex h-[21px] shrink-0 items-center">
            <Avatar name={customer.name} email={customer.email} size={28} />
          </span>
          <div className="min-w-0">
            <Truncate className="text-fg">{target.title}</Truncate>
            <p className="mt-0.5 text-[13px] text-muted wrap-anywhere">
              <Mono>{target.maskedKey}</Mono> · {target.customer} ·{" "}
              {license.paid_until ? `Paid until ${formatDate(license.paid_until)}` : "Lifetime"}
            </p>
          </div>
        </div>
        {onLink ? (
          <WriteButton disabled={linking} onClick={() => onLink(target)}>
            Link to this license
          </WriteButton>
        ) : null}
      </div>
      {onLink ? null : (
        <div className="ok-text-links text-[13px]">
          <Link
            to="/customers/$id"
            params={{ id: customer.id }}
            search={(previous) => ({ brand: previous.brand })}
          >
            Open customer
          </Link>
        </div>
      )}
    </>
  );
}

type SearchResult = { message: string } | { licenses: License[]; customer?: Customer };

export function FindLicense({ onLink, linking }: Required<LinkAction>) {
  const [value, setValue] = useState("");
  const [result, setResult] = useState<SearchResult | null>(null);
  const { busy, error, run } = useBusyAction();
  const findCustomer = useOpMutation("customers.find", { invalidates: [] });
  const findLicense = useOpMutation("licenses.find", { invalidates: [] });
  const listLicenses = useOpMutation("licenses.listByCustomer", { invalidates: [] });

  const query = value.trim();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!query) return;
    const byEmail = query.includes("@");
    await run(async () => {
      setResult(null);
      try {
        if (!byEmail) {
          const license = await findLicense.mutateAsync({ key: query });
          setResult({ licenses: [license] });
          return;
        }
        const customer = await findCustomer.mutateAsync({ email: query });
        const { licenses } = await listLicenses.mutateAsync({ customer: customer.id });
        setResult(
          licenses.length ? { licenses, customer } : { message: "This customer has no licenses." },
        );
      } catch (failure) {
        if (!(failure instanceof ApiError) || failure.status !== 404) throw failure;
        setResult({
          message: byEmail ? "No customer with this email." : "No license with this key.",
        });
      }
    });
  }

  return (
    <Section title="Find another license">
      <form onSubmit={submit}>
        <Field label="License key or customer email" error={error}>
          {(props) => (
            <div className="flex min-w-0 items-center gap-2">
              <Input
                {...props}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder="Key or email"
              />
              <Button type="submit" disabled={!query} busy={busy} busyLabel="Finding…">
                Find
              </Button>
            </div>
          )}
        </Field>
      </form>
      {result ? (
        "message" in result ? (
          <p className="mt-3 text-[13px] text-muted" role="status">
            {result.message}
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-border border-y border-border">
            {result.licenses.map((license) => (
              <li key={license.id}>
                <MatchLicenseRow
                  license={license}
                  customer={result.customer}
                  onLink={onLink}
                  linking={linking}
                />
              </li>
            ))}
          </ul>
        )
      ) : null}
    </Section>
  );
}
