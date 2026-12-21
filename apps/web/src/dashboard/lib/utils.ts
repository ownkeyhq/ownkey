import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Tailwind CSS v4 keeps an earlier `leading-*` after a font size without a `/line-height`
// modifier; tailwind-merge's default still drops it, the Tailwind CSS v3 rule.
const twMerge = extendTailwindMerge({
  override: { conflictingClassGroups: { "font-size": [] } },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
