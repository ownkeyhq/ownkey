import { asc, desc, eq, or, sql } from "drizzle-orm";
import { brands } from "../db/schema";
import type { OpContext } from "../ops/context";

type Brand = typeof brands.$inferSelect;

export function purchaseAccountUrl(brand: Brand): string | null {
  const url = URL.parse(brand.accountUrl ?? "");
  return url?.protocol === "https:" &&
    url.hostname.replace(/^www\./, "") === brand.domain?.toLowerCase().replace(/^www\./, "") &&
    url.username === "" &&
    url.password === "" &&
    !url.href.includes("#") &&
    brand.embedOrigins.includes(url.origin)
    ? url.href
    : null;
}

const storefrontSupport = new Map([
  ["ghostkit.io", "https://www.ghostkit.io/contact/"],
  ["lazyblocks.com", "https://www.lazyblocks.com/contact/"],
  ["visualportfolio.com", "https://www.visualportfolio.com/contact/"],
  ["priority.vision", "https://www.priority.vision/contact/#support"],
]);

export function buyerStorefront(brand: Brand) {
  const purchaseUrl = purchaseAccountUrl(brand);
  const url = purchaseUrl === null ? null : new URL(purchaseUrl);
  if (url === null || url.pathname !== "/purchase/" || url.search || url.port) return null;
  const supportUrl = storefrontSupport.get(url.hostname.replace(/^www\./, ""));
  if (supportUrl === undefined) return null;
  return {
    purchaseUrl: url.href,
    accountUrl: new URL("/account/", url).href,
    supportUrl,
  };
}

export async function publicBrand(ctx: OpContext, ref: string): Promise<Brand | null> {
  if (!/^[a-z0-9_-]{1,80}$/.test(ref)) return null;
  const [brand] = await ctx.db
    .select()
    .from(brands)
    .where(or(eq(brands.id, ref), eq(brands.slug, ref)))
    .orderBy(desc(eq(brands.id, ref)), asc(brands.createdAt), sql`${brands}.rowid`)
    .limit(1);
  return brand ?? null;
}

export async function hostedAccountUrl(ctx: OpContext, brand: Brand): Promise<string> {
  const owner = await publicBrand(ctx, brand.slug);
  const ref = owner?.id === brand.id ? brand.slug : brand.id;
  return `${ctx.apiOrigin}/account/${ref}`;
}

export async function accountUrlOf(ctx: OpContext, brand: Brand): Promise<string> {
  if (brand.accountUrl === null) return hostedAccountUrl(ctx, brand);
  const url = URL.parse(brand.accountUrl);
  if (url?.origin === ctx.apiOrigin && url.pathname === `/account/${brand.slug}`) {
    const hosted = await hostedAccountUrl(ctx, brand);
    if (hosted !== `${url.origin}${url.pathname}`) return `${hosted}${url.search}${url.hash}`;
  }
  return brand.accountUrl;
}

export async function signInTarget(
  ctx: OpContext,
  brand: Brand,
  returnUrl: string | undefined,
): Promise<string> {
  if (returnUrl !== undefined) {
    const url = URL.parse(returnUrl);
    if (url && url.protocol === "https:" && url.username === "" && url.password === "") {
      const hosted =
        url.origin === ctx.apiOrigin &&
        (url.pathname === `/account/${brand.slug}` || url.pathname === `/account/${brand.id}`);
      if (hosted && url.searchParams.get("device") === "1") {
        return `${await hostedAccountUrl(ctx, brand)}?device=1`;
      }
      const license = url.searchParams.get("license");
      if (hosted && license !== null && /^lic_[a-z0-9]{1,40}$/.test(license)) {
        const target = new URL(await hostedAccountUrl(ctx, brand));
        target.searchParams.set("license", license);
        const checkout = url.searchParams.get("checkout");
        if (checkout !== null && /^chk_[0-9a-hjkmnp-tv-z]{20}$/.test(checkout)) {
          target.searchParams.set("checkout", checkout);
        }
        return target.href;
      }
      if (!hosted && brand.embedOrigins.includes(url.origin)) {
        url.hash = "";
        return url.toString();
      }
    }
  }
  return hostedAccountUrl(ctx, brand);
}
