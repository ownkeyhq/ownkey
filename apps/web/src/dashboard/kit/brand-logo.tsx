import { useState } from "react";
import { cn } from "../lib/utils.ts";
import { maxProducts } from "./filter-values.ts";

export type BrandIdentity = { name: string; logo_url: string | null };
const graphemes = new Intl.Segmenter();

export function BrandLogoTile({
  brand,
  size = 20,
  plate = false,
  onError,
  className,
}: {
  brand: BrandIdentity;
  size?: 20 | 48;
  plate?: boolean;
  onError?: () => void;
  className?: string;
}) {
  return <Tile key={brand.logo_url} {...{ brand, size, plate, onError, className }} />;
}

function Tile({
  brand,
  size,
  plate,
  onError,
  className,
}: {
  brand: BrandIdentity;
  size: 20 | 48;
  plate: boolean;
  onError?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const [broken, setBroken] = useState(false);
  const initial = graphemes.segment(brand.name.trim())[Symbol.iterator]().next().value?.segment;
  const image = broken ? null : brand.logo_url;

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-grid shrink-0 place-items-center overflow-hidden font-medium text-(--logo-fg,var(--fg))",
        (!image || plate) &&
          "bg-(--logo-plate,var(--plate)) after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:shadow-[inset_0_0_0_0.5px_var(--logo-ring,var(--ring))]",
        size === 48 ? "size-12 rounded-[12px] text-lg" : "size-5 rounded-[6px] text-[10px]",
        className,
      )}
    >
      {image ? (
        <img
          src={image}
          alt=""
          referrerPolicy="no-referrer"
          className="size-full object-contain"
          onError={() => {
            setBroken(true);
            onError?.();
          }}
        />
      ) : (
        initial?.toLocaleUpperCase()
      )}
    </span>
  );
}

export function BrandLabel({ brand }: { brand: BrandIdentity }) {
  return (
    <span className="flex min-w-0 items-start gap-2">
      <BrandLogoTile brand={brand} />
      <span className="min-w-0 wrap-anywhere">{brand.name}</span>
    </span>
  );
}

export const rowLogo = "size-3.5 rounded-[4px] text-[8px]";

export function productFilterOptions(
  catalog: readonly (BrandIdentity & { id: string })[],
  selected: readonly string[],
) {
  const full = selected.length >= maxProducts;
  return [
    ...catalog.map((product) => ({
      value: product.id,
      label: product.name,
      icon: <BrandLogoTile brand={product} />,
      disabled: full && !selected.includes(product.id),
    })),
    ...selected
      .filter((id) => !catalog.some((product) => product.id === id))
      .map((id) => ({ value: id, label: "Unknown product" })),
  ];
}
