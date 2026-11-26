import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import type { Output } from "../../api.ts";
import { BrandLabel, BrandLogoTile } from "../../kit/brand-logo.tsx";
import { count, Empty, Page, Select, Table, Truncate, WriteButton } from "../../kit/index.ts";
import { dateSortOptions, ListFilters } from "../../kit/list-filters.tsx";
import { Skeleton } from "../../kit/skeleton.tsx";
import type { TableRow } from "../../kit/table.tsx";
import { useOp } from "../../query.ts";
import { useBrandSelection } from "../../shell/brand.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { ProductDrawer } from "./product-drawer.tsx";
import { ProductForm } from "./product-form.tsx";
import { ReadinessBadge, useCheckoutReadiness } from "./readiness.tsx";

export function Products() {
  const { id } = useParams({ strict: false });
  const { tab, sort } = useSearch({ from: "/products" });
  const { filter: brand, filterReady, selected } = useBrandSelection();
  const navigate = useNavigate({ from: "/products" });
  const [creating, setCreating] = useState(false);
  const brands = useOp("brands.list", {});
  const allBrands = brands.data?.brands;
  const defaultBrand = selected?.id ?? allBrands?.[0]?.id;
  const list = useOp("products.list", brand === undefined ? {} : { brand }, {
    enabled: filterReady,
  });
  const hasProducts = Boolean(list.data?.products.length);
  const plans = useOp("plans.list", {}, { enabled: hasProducts });
  const readiness = useCheckoutReadiness(hasProducts);

  const planCounts = new Map<string, number>();
  for (const { product_id } of plans.data?.plans ?? []) {
    planCounts.set(product_id, (planCounts.get(product_id) ?? 0) + 1);
  }
  function productRow(product: Output<"products.list">["products"][number]): TableRow {
    return {
      key: product.id,
      onOpen: () =>
        void navigate({
          to: "/products/$id",
          params: { id: product.id },
          search: (previous) => ({ ...previous, tab: undefined }),
        }),
      cells: [
        <span key="product" className="flex min-w-0 items-start gap-2">
          {product.logo_url ? (
            <BrandLogoTile brand={product} />
          ) : (
            <span className="size-5 shrink-0" />
          )}
          <span className="min-w-0">
            <span className="flex min-w-0 items-center gap-2">
              <Truncate>{product.name}</Truncate>
              <ReadinessBadge readiness={readiness(product)} />
            </span>
            <span className="text-[13px] font-normal text-muted">
              <Truncate>{product.slug}</Truncate>
            </span>
          </span>
        </span>,
        plans.data ? (planCounts.get(product.id) ?? 0) : "—",
      ],
    };
  }

  const rowsByBrand = new Map<string, TableRow[]>();
  const productRows = (list.data?.products ?? [])
    .toSorted((a, b) => {
      if (sort === "newest")
        return b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id);
      if (sort === "oldest")
        return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
      return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    })
    .map((product) => {
      const row = productRow(product);
      const rows = rowsByBrand.get(product.brand_id);
      if (rows) rows.push(row);
      else rowsByBrand.set(product.brand_id, [row]);
      return row;
    });
  const tableRows =
    !selected &&
    allBrands &&
    allBrands.length > 1 &&
    [...rowsByBrand.keys()].every((id) => allBrands.some((brand) => brand.id === id))
      ? {
          groups: allBrands
            .toSorted((left, right) => left.name.localeCompare(right.name))
            .flatMap((brand) => {
              const rows = rowsByBrand.get(brand.id);
              if (!rows) return [];
              return [
                {
                  key: brand.id,
                  rows,
                  label: (
                    <span className="flex items-center gap-2">
                      <BrandLabel brand={brand} />
                      <span className="shrink-0 text-[13px] font-normal text-muted">
                        {count(rows.length, "product")}
                      </span>
                    </span>
                  ),
                },
              ];
            }),
        }
      : { rows: productRows };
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
      {list.data?.products.length ? (
        <ListFilters
          sort={
            <Select
              label="Sort"
              options={[{ value: "name", label: "Name A–Z" }, ...dateSortOptions]}
              value={sort ?? "name"}
              onChange={(value) =>
                void navigate({
                  search: (previous) => ({
                    ...previous,
                    sort: value === "oldest" || value === "newest" ? value : undefined,
                  }),
                })
              }
            />
          }
        />
      ) : null}
      {!list.data ? (
        list.error ? (
          <LoadFailure error={list.error} retry={() => void list.refetch()} />
        ) : (
          <Skeleton label="Loading products…" />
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
          <Skeleton label="Loading brands…" />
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
            {...tableRows}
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
              to: "/products/$id",
              params: { id: productId },
              search: (previous) => ({ ...previous, tab: "plans" }),
            });
          }}
        />
      ) : id ? (
        <ProductDrawer
          key={id}
          id={id}
          tab={tab ?? "overview"}
          onClose={() =>
            void navigate({
              to: "/products",
              search: (previous) => ({ ...previous, tab: undefined }),
            })
          }
        />
      ) : null}
    </Page>
  );
}
