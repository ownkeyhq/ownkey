import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

export const DropdownMenu = DropdownMenuPrimitive.Root;
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

export function DropdownMenuContent({
  className,
  sideOffset = 6,
  style,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        data-slot="dropdown-menu-content"
        sideOffset={sideOffset}
        style={{ outline: "var(--raised-outline, none)", ...style }}
        className={cn(
          "z-50 grid max-h-(--radix-dropdown-menu-content-available-height) w-max min-w-[232px] max-w-[min(320px,calc(100vw-16px))] gap-px overflow-auto rounded-frame bg-frame p-1 shadow-raised-md outline-none",
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export function DropdownMenuItem({
  className,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Item>) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      className={cn(
        "grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 rounded-lg bg-transparent px-2.5 py-[7px] text-left wrap-anywhere outline-none data-highlighted:bg-hover data-disabled:cursor-not-allowed data-disabled:text-muted",
        className,
      )}
      {...props}
    />
  );
}
