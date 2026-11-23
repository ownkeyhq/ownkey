import { useState } from "react";
import { cn } from "../lib/utils.ts";

export type BrandIdentity = { name: string; logo_url: string | null };
const graphemes = new Intl.Segmenter();

export function BrandLogoTile({
  brand,
  size = 20,
  onError,
  className,
}: {
  brand: BrandIdentity;
  size?: 20 | 48;
  onError?: () => void;
  className?: string;
}) {
  return <Tile key={brand.logo_url} {...{ brand, size, onError, className }} />;
}

function Tile({
  brand,
  size,
  onError,
  className,
}: {
  brand: BrandIdentity;
  size: 20 | 48;
  onError?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const [broken, setBroken] = useState(false);
  const initial = graphemes.segment(brand.name.trim())[Symbol.iterator]().next().value?.segment;

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-grid shrink-0 place-items-center overflow-hidden bg-(--logo-plate,var(--plate)) font-medium text-(--logo-fg,var(--fg)) after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-(--logo-border,var(--border))",
        size === 48 ? "size-12 rounded-[12px] text-lg" : "size-5 rounded-[6px] text-[10px]",
        className,
      )}
    >
      {brand.logo_url && !broken ? (
        <img
          src={brand.logo_url}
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
    <span className="flex min-w-0 items-center gap-2">
      <BrandLogoTile brand={brand} />
      <span className="min-w-0 wrap-anywhere">{brand.name}</span>
    </span>
  );
}
