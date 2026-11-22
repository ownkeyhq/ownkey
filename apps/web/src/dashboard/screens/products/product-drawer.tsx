import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Drawer, Facts, Mono, Tabs } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { Details } from "./details.tsx";
import { ProductPlans } from "./plans.tsx";
import { ProductReleases } from "./releases.tsx";

const tabs = [
  { value: "overview", label: "Overview" },
  { value: "plans", label: "Plans" },
  { value: "releases", label: "Releases" },
] as const;
type ProductTab = (typeof tabs)[number]["value"];

export function ProductDrawer({
  id,
  tab,
  onTab,
  onClose,
}: {
  id: string;
  tab: ProductTab;
  onTab: (tab: ProductTab) => void;
  onClose: () => void;
}) {
  const product = useOp("products.get", { product: id });
  return (
    <Drawer
      title={product.data?.name ?? "Product"}
      tabs={
        product.data ? (
          <Tabs tabs={tabs} current={tab} onChange={onTab} label="Product sections" />
        ) : null
      }
      onClose={onClose}
    >
      {product.data ? (
        tab === "overview" ? (
          <Overview product={product.data} />
        ) : tab === "plans" ? (
          <ProductPlans product={product.data} />
        ) : (
          <ProductReleases product={product.data.id} />
        )
      ) : product.error ? (
        <LoadFailure error={product.error} retry={() => void product.refetch()} />
      ) : (
        <p className="text-muted" role="status">
          Loading product…
        </p>
      )}
    </Drawer>
  );
}

function Overview({ product }: { product: Output<"products.get"> }) {
  const brands = useOp("brands.list", {});
  const brand = brands.data?.brands.find(({ id }) => id === product.brand_id);

  if (brands.error && !brands.data) {
    return <LoadFailure error={brands.error} retry={() => void brands.refetch()} />;
  }

  return (
    <>
      <div className="[&>dl>div:last-child]:col-span-full">
        <Facts
          items={[
            ["Name", product.name],
            ["Slug", <Mono key="slug">{product.slug}</Mono>],
            [
              "Key prefix",
              product.key_prefix === null ? (
                "Uses slug"
              ) : (
                <Mono key="key-prefix">{product.key_prefix}</Mono>
              ),
            ],
            ["Brand", brand?.name ?? (brands.data ? "Unknown brand" : "Loading…")],
          ]}
        />
      </div>
      <Details>
        <Facts
          items={[
            ["Product ID", <Mono key="product-id">{product.id}</Mono>],
            [
              "Kind",
              <span key="kind" className="capitalize">
                {product.kind}
              </span>,
            ],
            ["Created", formatDate(product.created_at)],
          ]}
        />
      </Details>
    </>
  );
}
