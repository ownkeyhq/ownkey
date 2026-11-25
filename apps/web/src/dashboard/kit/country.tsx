import { Tooltip } from "./tooltip.tsx";

const regions = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });

export function Country({
  code,
  compact = false,
  size = 16,
}: {
  code: string | null;
  compact?: boolean;
  size?: number;
}) {
  const region = code?.trim().toUpperCase();
  if (!region || !/^[A-Z]{2}$/.test(region) || region === "ZZ") return null;
  const name = regions.of(region);
  if (!name) return null;
  return (
    <Tooltip content={compact ? name : undefined}>
      <span className="inline-flex shrink-0 items-center gap-1.5" data-slot="country-flag">
        <img
          src={`/assets/flags/${region.toLowerCase()}.svg`}
          width={size}
          height={size}
          alt=""
          loading="lazy"
          decoding="async"
          className="rounded-full"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
        <span className={compact ? "sr-only" : undefined}>{name}</span>
      </span>
    </Tooltip>
  );
}
