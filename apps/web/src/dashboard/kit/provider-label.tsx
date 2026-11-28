import { ProviderMark, providerName } from "../../shared/provider-mark.tsx";
import { Truncate } from "./content.tsx";
import type { FilterOption } from "./filter-menu.tsx";
import { Tooltip } from "./tooltip.tsx";

export function ProviderLabel({ provider, suffix = "" }: { provider: string; suffix?: string }) {
  const label = providerName(provider) + suffix;
  const fullName = providerName(provider, "full") + suffix;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-2">
      <span className="grid w-5 shrink-0 place-items-center">
        <ProviderMark provider={provider} fallback={false} />
      </span>
      <Truncate title={label}>
        {label === fullName ? (
          label
        ) : (
          <>
            <span aria-hidden="true">{label}</span>
            <span className="sr-only">{fullName}</span>
          </>
        )}
      </Truncate>
    </span>
  );
}

export function ProviderIcon({ provider, suffix = "" }: { provider: string; suffix?: string }) {
  const label = providerName(provider, "full") + suffix;
  return (
    <Tooltip content={label}>
      <span className="inline-flex min-h-[21px] shrink-0 items-center">
        <ProviderMark provider={provider} />
        <span className="sr-only">{label}</span>
      </span>
    </Tooltip>
  );
}

export function providerFilterOption(
  provider: string,
  value = provider,
  suffix = "",
): FilterOption {
  return {
    value,
    label: providerName(provider) + suffix,
    accessibleLabel: providerName(provider, "full") + suffix,
    icon: <ProviderMark provider={provider} fallback={false} />,
  };
}
