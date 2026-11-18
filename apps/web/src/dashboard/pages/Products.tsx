import { useCallback } from "react";
import { formatDate, formatMoney } from "../../shared/format.ts";
import { op } from "../api.ts";
import { Empty, LoadError, Loading, Table, useLoad } from "../ui.tsx";

const listProducts = () => op("products.list", {});

export function Products() {
  const [state, reload] = useLoad(listProducts);
  return (
    <div className="stack page">
      <h1>Products</h1>
      {state.kind === "loading" && <Loading what="products" />}
      {state.kind === "error" && (
        <LoadError what="Products" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" &&
        (state.data.products.length === 0 ? (
          <Empty>No products yet. Create one with the API, the CLI or MCP.</Empty>
        ) : (
          <Table label="Products">
            <thead>
              <tr>
                <th>Name</th>
                <th>Kind</th>
                <th>Slug</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {state.data.products.map((product) => (
                <tr key={product.id}>
                  <td className="cell-main">
                    <a
                      className="row-link"
                      href={`#/products/${encodeURIComponent(product.id)}`}
                      title={product.name}
                    >
                      {product.name}
                    </a>
                  </td>
                  <td className="capitalize">{product.kind}</td>
                  <td className="mono truncate" title={product.slug}>
                    {product.slug}
                  </td>
                  <td className="nowrap">{formatDate(product.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        ))}
    </div>
  );
}

function every(interval: "month" | "year" | null, count: number): string {
  if (interval === null) return "Lifetime";
  return count === 1 ? `Every ${interval}` : `Every ${count} ${interval}s`;
}

export function Product({ id }: { id: string }) {
  const load = useCallback(
    () =>
      Promise.all([
        op("products.get", { product: id }),
        op("plans.list", { product: id }),
        op("releases.list", { product: id }),
      ]),
    [id],
  );
  const [state, reload] = useLoad(load);
  return (
    <div className="stack page">
      <p>
        <a href="#/products" className="small muted">
          ← Products
        </a>
      </p>
      {state.kind === "loading" && <Loading what="the product" />}
      {state.kind === "error" && (
        <LoadError what="The product" message={state.message} retry={() => reload()} />
      )}
      {state.kind === "ok" && (
        <>
          <header>
            <h1 className="wrap">{state.data[0].name}</h1>
            <p className="muted">
              <span className="capitalize">{state.data[0].kind}</span> ·{" "}
              <span className="mono">{state.data[0].slug}</span>
            </p>
          </header>
          <section className="stack">
            <h2>Plans</h2>
            {state.data[1].plans.length === 0 ? (
              <Empty>No plans for this product.</Empty>
            ) : (
              <Table label="Plans">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Billing</th>
                    <th>Sites</th>
                    <th className="num">Price</th>
                    <th className="num">Renewal</th>
                  </tr>
                </thead>
                <tbody>
                  {state.data[1].plans.map((plan) => (
                    <tr key={plan.id}>
                      <td className="truncate cell-main" title={plan.name}>
                        {plan.name}
                      </td>
                      <td className="nowrap">{every(plan.interval, plan.interval_count)}</td>
                      <td className="nowrap">{plan.activation_limit ?? "No limit"}</td>
                      <td className="num nowrap">
                        {plan.price_amount === null || plan.currency === null
                          ? "—"
                          : formatMoney(plan.price_amount, plan.currency)}
                      </td>
                      <td className="num nowrap">
                        {plan.renewal_amount === null || plan.currency === null
                          ? "—"
                          : formatMoney(plan.renewal_amount, plan.currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </section>
          <section className="stack">
            <h2>Releases</h2>
            {state.data[2].releases.length === 0 ? (
              <Empty>No releases yet. Publish one with the CLI.</Empty>
            ) : (
              <Table label="Releases">
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>Channel</th>
                    <th>Released</th>
                    <th>Yanked</th>
                  </tr>
                </thead>
                <tbody>
                  {state.data[2].releases.map((release) => (
                    <tr key={release.id} className={release.yanked_at === null ? "" : "voided"}>
                      <td className="mono">{release.version}</td>
                      <td className="capitalize">{release.channel}</td>
                      <td className="nowrap">{formatDate(release.released_at)}</td>
                      <td className="nowrap">
                        {release.yanked_at === null ? (
                          <span className="muted">—</span>
                        ) : (
                          <span className="status status-danger">
                            {formatDate(release.yanked_at)}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </section>
        </>
      )}
    </div>
  );
}
