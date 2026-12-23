import { Dialog } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

export const Sheet = Dialog.Root;
export const SheetTitle = Dialog.Title;

export function SheetContent({
  className,
  still = false,
  ...props
}: ComponentProps<typeof Dialog.Content> & { still?: boolean }) {
  return (
    <Dialog.Portal>
      <Dialog.Overlay
        data-slot="sheet-overlay"
        className={cn("ok-scrim fixed inset-0 z-40 bg-scrim", still && "ok-still")}
      />
      <Dialog.Content
        data-slot="sheet-content"
        className={cn(
          "ok-drawer fixed inset-y-0 right-0 z-40 flex w-[560px] max-w-full flex-col overflow-hidden bg-bg shadow-raised-lg focus:outline-none max-[640px]:w-full",
          still && "ok-still",
          className,
        )}
        {...props}
      />
    </Dialog.Portal>
  );
}
