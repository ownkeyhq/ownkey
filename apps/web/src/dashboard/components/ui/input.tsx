import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return (
    <input
      data-slot="input"
      className={cn(
        "min-h-10 w-full rounded-input border border-border bg-bg px-3 py-2 text-fg placeholder:text-muted focus:border-fg focus:outline-none disabled:bg-subtle disabled:text-muted",
        className,
      )}
      {...props}
    />
  );
}
