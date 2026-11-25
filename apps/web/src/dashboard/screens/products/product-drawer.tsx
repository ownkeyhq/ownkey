import { instructionText } from "@ownkey/core/instruction-text";
import type { ReactNode } from "react";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { BrandLabel } from "../../kit/brand-logo.tsx";
import { DetailSection } from "../../kit/detail-section.tsx";
import { Drawer, Facts, Mono, Rows, Tabs, useDrawerView, WriteButton } from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { ProductPlans } from "./plans.tsx";
import { type EditableProductField, ProductForm } from "./product-form.tsx";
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
          <ProductReleases product={product.data} />
        )
      ) : product.error ? (
        <LoadFailure error={product.error} retry={() => void product.refetch()} />
      ) : (
        <Skeleton label="Loading product…" />
      )}
    </Drawer>
  );
}

function Overview({ product }: { product: Output<"products.get"> }) {
  const { replace, back } = useDrawerView();
  const brands = useOp("brands.list", {});
  const brand = brands.data?.brands.find(({ id }) => id === product.brand_id);
  const instructions = [
    ["Install", product.install_instructions],
    ["Activate", product.activate_instructions],
  ].flatMap(([label, text]) => (text?.trim() ? [[label, instructionText(text)]] : []));

  if (brands.error && !brands.data) {
    return <LoadFailure error={brands.error} retry={() => void brands.refetch()} />;
  }

  function row(label: string, field: EditableProductField, value: ReactNode) {
    return {
      label,
      value,
      action: (
        <WriteButton
          variant="ghost"
          size="sm"
          onClick={() => replace(<ProductForm product={product} focus={field} onClose={back} />)}
        >
          Edit
        </WriteButton>
      ),
    };
  }

  return (
    <>
      <Rows
        items={[
          row("Name", "name", product.name),
          row(
            "Key prefix",
            "key_prefix",
            product.key_prefix ? (
              <Mono>{product.key_prefix}</Mono>
            ) : (
              <span className="text-muted">Not set. Keys start with OK.</span>
            ),
          ),
          row(
            "Buyer instructions",
            "instructions",
            instructions.length ? (
              <details>
                <summary className="w-fit cursor-pointer">Read instructions</summary>
                <dl className="mt-2 grid gap-2">
                  {instructions.map(([label, text]) => (
                    <div key={label}>
                      <dt className="font-medium">{label}</dt>
                      <dd className="whitespace-pre-line">{text}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            ) : (
              <span className="text-muted">Not set</span>
            ),
          ),
          {
            label: "Brand",
            value: brand ? (
              <BrandLabel brand={brand} />
            ) : brands.data ? (
              "Unknown brand"
            ) : (
              "Loading…"
            ),
          },
        ]}
      />
      <DetailSection title="Details" collapsible>
        <Facts
          items={[
            ["Slug", <Mono key="slug">{product.slug}</Mono>],
            ["Product ID", <Mono key="product-id">{product.id}</Mono>],
            ["Created", formatDate(product.created_at)],
          ]}
        />
      </DetailSection>
    </>
  );
}
