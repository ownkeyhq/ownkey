import { instructionText } from "@ownkey/core/instruction-text";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { formatDate } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { BrandLabel, BrandLogoTile } from "../../kit/brand-logo.tsx";
import { DetailSection } from "../../kit/detail-section.tsx";
import { DrawerSection, scrollDrawerSection } from "../../kit/drawer.tsx";
import {
  Drawer,
  DrawerForm,
  Facts,
  Mono,
  Rows,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { loaded, useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";
import { CatalogLogoField } from "../settings/brand-logo-field.tsx";
import { PastSales } from "./past-sales.tsx";
import { ProductPlans } from "./plans.tsx";
import { type EditableProductField, ProductForm } from "./product-form.tsx";
import { ReadinessSection } from "./readiness.tsx";
import { ProductReleases } from "./releases.tsx";

type ProductTab = "overview" | "plans" | "releases";
type Product = Output<"products.get">;

export function ProductDrawer({
  id,
  tab,
  onClose,
}: {
  id: string;
  tab: ProductTab;
  onClose: () => void;
}) {
  const product = useOp(
    "products.get",
    { product: id },
    {
      placeholderData: () =>
        loaded<Output<"products.list">>("products.list")
          .flatMap(({ data }) => data.products)
          .find((product) => product.id === id),
    },
  );
  const brands = useOp("brands.list", {});
  const brand = brands.data?.brands.find(({ id }) => id === product.data?.brand_id);
  return (
    <Drawer
      title={product.data?.name ?? "Product"}
      identity={product.data?.logo_url ? <BrandLogoTile brand={product.data} /> : null}
      metadata={
        brand ? (
          <BrandLabel brand={brand} />
        ) : product.data && !brands.data && !brands.error ? (
          <Skeleton label="Loading brand…" />
        ) : product.data && brands.data ? (
          "Unknown brand"
        ) : null
      }
      onClose={onClose}
    >
      {product.data ? (
        <ProductSections product={product.data} tab={tab}>
          {brands.error && !brands.data ? (
            <LoadFailure error={brands.error} retry={() => void brands.refetch()} />
          ) : null}
        </ProductSections>
      ) : product.error ? (
        <LoadFailure error={product.error} retry={() => void product.refetch()} />
      ) : (
        <Skeleton label="Loading product…" />
      )}
    </Drawer>
  );
}

function EditProductField({
  product,
  field,
  label = "Edit",
}: {
  product: Product;
  field: EditableProductField;
  label?: string;
}) {
  const { replace, back } = useDrawerView();
  return (
    <WriteButton
      variant="ghost"
      size="sm"
      onClick={() => replace(<ProductForm product={product} focus={field} onClose={back} />)}
    >
      {label}
    </WriteButton>
  );
}

function ProductLogoForm({ id }: { id: string }) {
  const product = useOp("products.get", { product: id });
  return (
    <DrawerForm title="Product logo">
      {product.data ? (
        <CatalogLogoField kind="product" owner={product.data} />
      ) : product.error ? (
        <LoadFailure error={product.error} retry={() => void product.refetch()} />
      ) : (
        <Skeleton label="Loading product…" />
      )}
    </DrawerForm>
  );
}

function ProductSections({
  product,
  tab,
  children,
}: {
  product: Product;
  tab: ProductTab;
  children: ReactNode;
}) {
  const sections = useRef<HTMLDivElement>(null);
  const { replace } = useDrawerView();
  const plans = useOp("plans.list", {});
  const releases = useOp(
    "releases.list",
    { product: product.id },
    { enabled: !product.sales_only },
  );
  const sectionsReady = !plans.isPending && (product.sales_only || !releases.isPending);
  useLayoutEffect(() => {
    if (tab === "overview") scrollDrawerSection(sections.current);
    else if (sectionsReady) scrollDrawerSection(sections.current, `product-${tab}`);
  }, [tab, sectionsReady]);

  const instructions = [
    ["Install", product.install_instructions],
    ["Activate", product.activate_instructions],
  ].flatMap(([label, text]) => (text?.trim() ? [[label, instructionText(text)]] : []));

  function row(label: string, field: EditableProductField, value: ReactNode) {
    return { label, value, action: <EditProductField product={product} field={field} /> };
  }

  return (
    <div ref={sections} className="[&>#product-overview>dl>div:last-child]:border-b-0">
      <DrawerSection id="product-overview">
        <ReadinessSection product={product} releases={releases.data?.releases} />
        <div className="mb-2 flex items-baseline justify-between gap-4">
          <h2 className="text-[15px] font-medium">Overview</h2>
          <EditProductField product={product} field="name" label="Edit name" />
        </div>
        {children}
        <Rows
          items={[
            {
              label: "Logo",
              value: product.logo_url ? (
                <BrandLogoTile brand={product} className="align-top" />
              ) : (
                <span className="text-muted">Not set</span>
              ),
              action: (
                <WriteButton
                  variant="ghost"
                  size="sm"
                  onClick={() => replace(<ProductLogoForm id={product.id} />)}
                >
                  Edit logo
                </WriteButton>
              ),
            },
            row("Type", "sales_only", product.sales_only ? "Sales only" : "With licenses"),
            ...(product.sales_only
              ? []
              : [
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
                    "Buyer key visibility",
                    "key_visible",
                    product.key_visible !== false ? "Shown" : "Hidden",
                  ),
                  row(
                    "Buyer instructions",
                    "instructions",
                    instructions.length ? (
                      <details className="group">
                        <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
                          Read instructions
                          <ChevronDown
                            size={15}
                            aria-hidden="true"
                            className="shrink-0 text-muted group-open:rotate-180"
                          />
                        </summary>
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
                ]),
          ]}
        />
      </DrawerSection>
      <ProductPlans product={product} plans={plans} />
      {product.sales_only ? (
        <PastSales product={product} plans={plans.data?.plans} />
      ) : (
        <ProductReleases product={product.id} releases={releases} />
      )}
      <DrawerSection>
        <DetailSection title="Product details" collapsible>
          <Facts
            items={[
              ["Slug", <Mono key="slug">{product.slug}</Mono>],
              ["Product ID", <Mono key="product-id">{product.id}</Mono>],
              ["Created", formatDate(product.created_at)],
            ]}
          />
        </DetailSection>
      </DrawerSection>
    </div>
  );
}
