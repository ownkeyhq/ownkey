import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { Empty, Page, Table, Truncate, WriteButton } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { ProductDrawer } from "./product-drawer.tsx";
import { ProductForm } from "./product-form.tsx";

export function Products() {
  const { id, tab } = useSearch({ from: "/products" });
  const { filter: brand, filterReady, selected } = useBrandSelection();
  const navigate = useNavigate({ from: "/products" });
  const [creating, setCreating] = useState(false);
  const brands = useOp("brands.list", {});
  const allBrands = brands.data?.brands;
  const defaultBrand = selected?.id ?? allBrands?.[0]?.id;
  const list = useOp("products.list", brand === undefined ? {} : { brand }, {
    enabled: filterReady,
  });
  const plans = useOp("plans.list", {}, { enabled: Boolean(list.data?.products.length) });

  const planCounts = new Map<string, number>();
  for (const { product_id } of plans.data?.plans ?? []) {
    planCounts.set(product_id, (planCounts.get(product_id) ?? 0) + 1);
  }
  return (
    <Page
      title="Products"
      actions={
        <WriteButton
          variant="primary"
          disabled={!defaultBrand}
          title={allBrands?.length === 0 ? "Add a brand first." : undefined}
          onClick={() => setCreating(true)}
        >
          Create product
        </WriteButton>
      }
    >
      {!list.data ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <p className="text-muted" role="status">
            Loading products…
          </p>
        )
      ) : list.data.products.length === 0 ? (
        allBrands ? (
          <Empty
            title="No products yet"
            text={
              defaultBrand
                ? "Create a product, then add its plans and its first release."
                : "A product belongs to a brand. Add a brand first."
            }
            action={
              defaultBrand ? (
                <WriteButton onClick={() => setCreating(true)}>Create product</WriteButton>
              ) : (
                <Link to="/settings/brands">Add a brand</Link>
              )
            }
          />
        ) : brands.error ? (
          <LoadFailure error={brands.error} retry={() => void brands.refetch()} />
        ) : (
          <p className="text-muted" role="status">
            Loading brands…
          </p>
        )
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
              ],
            }))}
          />
        </div>
      )}
      {creating && allBrands && defaultBrand ? (
        <ProductForm
          brands={allBrands}
          defaultBrand={defaultBrand}
          onClose={() => setCreating(false)}
          onCreated={(productId) => {
            setCreating(false);
            void navigate({
              search: (previous) => ({ ...previous, id: productId, tab: "plans" }),
            });
          }}
        />
      ) : id ? (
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
