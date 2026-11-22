import { cn } from "../lib/utils.ts";

export function PriceWarning({ className }: { className?: string } = {}) {
  return (
    <p
      className={cn(
        "rounded-input border border-warn/35 px-3 py-2 text-[13px] text-warn",
        className,
      )}
      role="status"
    >
      Ownkey recorded a tax-inclusive default for this Polar account. If inclusive tax applies to a
      checkout, tax comes out of the price and you may receive less than the price you set.
    </p>
  );
}
