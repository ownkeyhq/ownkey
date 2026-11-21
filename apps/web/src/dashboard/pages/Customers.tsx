import { useCallback, useState } from "react";
import { ApiError } from "../../shared/errors.ts";
import { formatDate } from "../../shared/format.ts";
import { type Output, op } from "../api.ts";
import { Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";

type Customer = Output<"customers.list">["customers"][number];

const pageSize = 50;

function isKey(query: string): boolean {
  return query.includes("-") || (query.length > 30 && !query.includes("@"));
}

async function search(query: string): Promise<{ customers: Customer[]; more: boolean }> {
  if (query === "") {
    const { customers } = await op("customers.list", { limit: pageSize });
    return { customers, more: customers.length === pageSize };
  }
  try {
    if (isKey(query)) {
      const license = await op("licenses.find", { key: query });
      return {
        customers: [await op("customers.get", { customer: license.customer_id })],
        more: false,
      };
    }
    if (query.includes("@")) {
      return { customers: [await op("customers.find", { email: query })], more: false };
    }
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
      return { customers: [], more: false };
    }
    throw error;
  }
  return { customers: [], more: false };
}

export function Customers({ query }: { query: string }) {
  const [text, setText] = useState(query);
  const load = useCallback(() => search(query), [query]);
  const [state, reload] = useLoad(load);
  const [extra, setExtra] = useState<{ customers: Customer[]; more: boolean; busy: boolean }>({
    customers: [],
    more: true,
    busy: false,
  });

  const rows = state.kind === "ok" ? [...state.data.customers, ...extra.customers] : [];
  const more = state.kind === "ok" && state.data.more && extra.more;

  const showMore = () => {
    const last = rows.at(-1);
    if (last === undefined) return;
    setExtra((e) => ({ ...e, busy: true }));
    op("customers.list", { limit: pageSize, before: last.id }).then(
      ({ customers }) =>
        setExtra((e) => ({
          customers: [...e.customers, ...customers],
          more: customers.length === pageSize,
          busy: false,
        })),
      () => setExtra((e) => ({ ...e, busy: false })),
    );
  };

  return (
    <div className="stack page">
      <h1>Customers</h1>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const q = text.trim();
          location.hash = q === "" ? "#/customers" : `#/customers?q=${encodeURIComponent(q)}`;
        }}
      >
        <label className="field search">
          <span className="visually-hidden">Search by email or license key</span>
          <input
            className="input"
            type="search"
            placeholder="Email or license key"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
      </form>
      {state.kind === "loading" && <Loading what="customers" />}
      {state.kind === "error" && (
        <LoadError what="Customers" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" &&
        (rows.length === 0 ? (
          <Empty>
            {query === "" ? (
              "No customers yet. They appear after an import or a first purchase."
            ) : (
              <span className="wrap">Nothing matches {query}.</span>
            )}
          </Empty>
        ) : (
          <>
            <Table label="Customers">
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Name</th>
                  <th>Added to Ownkey</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((customer) => (
                  <tr key={customer.id}>
                    <td className="cell-main">
                      <a
                        className="row-link"
                        href={`#/customers/${encodeURIComponent(customer.id)}`}
                        title={customer.email}
                      >
                        {customer.email}
                      </a>
                    </td>
                    <td className="truncate" title={customer.name ?? undefined}>
                      {customer.name ?? <span className="muted">—</span>}
                    </td>
                    <td className="nowrap">{formatDate(customer.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
            {more && (
              <div>
                <button type="button" className="btn" disabled={extra.busy} onClick={showMore}>
                  {extra.busy ? "Loading…" : "Show more"}
                </button>
              </div>
            )}
          </>
        ))}
    </div>
  );
}
