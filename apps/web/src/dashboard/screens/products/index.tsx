import { useNavigate, useSearch } from "@tanstack/react-router";
import { Empty, Mono, Page, Table, Truncate } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { ProductDrawer } from "./product-drawer.tsx";

export function Products() {
  const { brand, id, tab } = useSearch({ from: "/products" });
  const navigate = useNavigate({ from: "/products" });
  const list = useOp("products.list", brand === undefined ? {} : { brand });
  const plans = useOp("plans.list", {}, { enabled: Boolean(list.data?.products.length) });

  const planCounts = new Map<string, number>();
  for (const { product_id } of plans.data?.plans ?? []) {
    planCounts.set(product_id, (planCounts.get(product_id) ?? 0) + 1);
  }
  return (
    <Page title="Products">
      {!list.data ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <p className="text-muted" role="status">
            Loading products…
          </p>
        )
      ) : list.data.products.length === 0 ? (
        <Empty title="No products yet" text="Create products with the CLI or the API for now." />
      ) : (
        <div>
          {plans.error && !plans.data ? (
            <div className="mb-4">
              <LoadFailure error={plans.error} retry={() => void plans.refetch()} />
            </div>
          ) : null}
          <Table
            chevron
            head={[
              { key: "name", label: "Name", wide: true },
              { key: "plans", label: "Plans", className: "w-[1%] text-right tabular-nums" },
              { key: "release", label: "Latest release", className: "w-[1%]" },
            ]}
            rows={list.data.products.map((product) => ({
              key: product.id,
              onOpen: () =>
                void navigate({
                  search: (previous) => ({ ...previous, id: product.id, tab: undefined }),
                }),
              cells: [
                <>
                  <Truncate>{product.name}</Truncate>
                  <span className="text-[13px] font-normal text-muted">
                    <Truncate>{product.slug}</Truncate>
                  </span>
                </>,
                plans.data ? (planCounts.get(product.id) ?? 0) : "—",
                <LatestRelease key="release" product={product.id} />,
              ],
            }))}
          />
        </div>
      )}
      {id ? (
        <ProductDrawer
          key={id}
          id={id}
          tab={tab ?? "overview"}
          onTab={(tab) => void navigate({ search: (previous) => ({ ...previous, tab }) })}
          onClose={() =>
            void navigate({
              search: (previous) => ({ ...previous, id: undefined, tab: undefined }),
            })
          }
        />
      ) : null}
    </Page>
  );
}

function LatestRelease({ product }: { product: string }) {
  const list = useOp("releases.list", { product });
  const release = list.data?.releases.find(({ yanked_at }) => yanked_at === null);
  if (release) {
    return (
      <>
        <Mono>{release.version}</Mono>
        {release.channel === "beta" ? (
          <span className="block text-[13px] text-muted">Beta</span>
        ) : null}
      </>
    );
  }
  return (
    <span className="text-muted">{list.data ? "None yet" : list.error ? "Unavailable" : "—"}</span>
  );
}
