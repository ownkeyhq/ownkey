import { instructionText } from "@ownkey/core/instruction-text";
import type { ReactNode } from "react";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { BrandLabel } from "../../kit/brand-logo.tsx";
import { Drawer, Facts, Mono, Rows, Tabs, useDrawerView, WriteButton } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { Details } from "./details.tsx";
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
        <p className="text-muted" role="status">
          Loading product…
        </p>
      )}
    </Drawer>
  );
}

function Overview({ product }: { product: Output<"products.get"> }) {
  const { replace, back } = useDrawerView();
  const brands = useOp("brands.list", {});
  const brand = brands.data?.brands.find(({ id }) => id === product.brand_id);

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
            product.install_instructions?.trim() || product.activate_instructions?.trim() ? (
              <div className="grid gap-2">
                {product.install_instructions?.trim() && (
                  <p className="whitespace-pre-line">
                    <span className="font-medium">Install</span>{" "}
                    {instructionText(product.install_instructions)}
                  </p>
                )}
                {product.activate_instructions?.trim() && (
                  <p className="whitespace-pre-line">
                    <span className="font-medium">Activate</span>{" "}
                    {instructionText(product.activate_instructions)}
                  </p>
                )}
              </div>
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
      <Details>
        <Facts
          items={[
            ["Slug", <Mono key="slug">{product.slug}</Mono>],
            ["Product ID", <Mono key="product-id">{product.id}</Mono>],
            ["Created", formatDate(product.created_at)],
          ]}
        />
      </Details>
    </>
  );
}
