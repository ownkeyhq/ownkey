import type { LemonSqueezy, LsResource } from "./client";

interface LsStore {
  id: string;
  name: string;
  currency: string;
}

export interface LsVariant {
  id: string;
  productId: string;
  name: string;
  status: string;
  price: number;
  isSubscription: boolean;
  interval: "day" | "week" | "month" | "year" | null;
  intervalCount: number;
  activationLimit: number | null;
  sort: number;
}

export interface LsFile {
  id: string;
  variantId: string;
  name: string;
  version: string | null;
  size: number;
  status: string;
  downloadUrl: string;
  createdAt: string;
}

export interface LsProduct {
  id: string;
  name: string;
  slug: string;
  status: string;
  variants: LsVariant[];
}

interface VariantAttributes {
  product_id: number;
  name: string;
  status: string;
  price: number;
  is_subscription: boolean;
  interval: LsVariant["interval"];
  interval_count: number;
  license_activation_limit: number;
  is_license_limit_unlimited: boolean;
  sort: number;
}

interface FileAttributes {
  variant_id: number;
  name: string;
  version: string | null;
  size: number;
  status: string;
  download_url: string;
  createdAt: string;
}

export async function fetchStore(client: LemonSqueezy, storeId: string): Promise<LsStore> {
  const store = await client.get<{
    data: LsResource<{ name: string; currency: string }>;
  }>(`/v1/stores/${storeId}`);
  return {
    id: store.data.id,
    name: store.data.attributes.name,
    currency: store.data.attributes.currency,
  };
}

function toVariant(v: LsResource<VariantAttributes>): LsVariant {
  const a = v.attributes;
  return {
    id: v.id,
    productId: String(a.product_id),
    name: a.name,
    status: a.status,
    price: a.price,
    isSubscription: a.is_subscription,
    interval: a.interval,
    intervalCount: a.interval_count,
    activationLimit:
      a.is_license_limit_unlimited || a.license_activation_limit <= 0
        ? null
        : a.license_activation_limit,
    sort: a.sort,
  };
}

export async function fetchProducts(client: LemonSqueezy, storeId: string): Promise<LsProduct[]> {
  const products = await client.all<{ name: string; slug: string; status: string }>(
    `/v1/products?filter[store_id]=${storeId}&page[size]=100`,
  );
  const out: LsProduct[] = [];
  for (const p of products) {
    const variants = await client.all<VariantAttributes>(
      `/v1/variants?filter[product_id]=${p.id}&page[size]=100`,
    );
    out.push({
      id: p.id,
      name: p.attributes.name,
      slug: p.attributes.slug,
      status: p.attributes.status,
      variants: variants.map(toVariant).sort((a, b) => a.sort - b.sort),
    });
  }
  return out;
}

// A product with published variants also carries a hidden Default variant (status pending);
// a product without variants sells through that Default alone.
export function sellableVariants(product: LsProduct): LsVariant[] {
  const published = product.variants.filter((v) => v.status === "published");
  return published.length > 0 ? published : product.variants;
}

export async function fetchFiles(client: LemonSqueezy, variantId: string): Promise<LsFile[]> {
  const files = await client.all<FileAttributes>(
    `/v1/files?filter[variant_id]=${variantId}&page[size]=100`,
  );
  return files.map((f) => ({
    id: f.id,
    variantId: String(f.attributes.variant_id),
    name: safeFilename(f.attributes.name),
    version: f.attributes.version,
    size: f.attributes.size,
    status: f.attributes.status,
    downloadUrl: f.attributes.download_url,
    createdAt: f.attributes.createdAt,
  }));
}

export function planNameOf(product: LsProduct, variant: LsVariant): string {
  return sellableVariants(product).length === 1 && variant.name === "Default"
    ? "Standard"
    : variant.name;
}

function safeFilename(name: string): string {
  const clean = (part: string) =>
    part
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/\.{2,}/g, ".")
      .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? clean(name.slice(dot + 1)).slice(0, 10) : "";
  const stem = clean(dot > 0 ? name.slice(0, dot) : name).slice(0, 180) || "file";
  return ext === "" ? stem : `${stem}.${ext}`;
}
