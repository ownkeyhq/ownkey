import { Dialog } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

export const Sheet = Dialog.Root;
export const SheetTitle = Dialog.Title;

export function SheetContent({ className, ...props }: ComponentProps<typeof Dialog.Content>) {
  return (
    <Dialog.Portal>
      <Dialog.Overlay data-slot="sheet-overlay" className="ok-scrim fixed inset-0 z-40 bg-scrim" />
      <Dialog.Content
        data-slot="sheet-content"
        className={cn(
          "ok-drawer fixed inset-y-0 right-0 z-40 flex w-[560px] max-w-full flex-col overflow-hidden border-l border-border bg-bg focus:outline-none max-[640px]:w-full max-[760px]:border-l-0",
          className,
        )}
        {...props}
      />
    </Dialog.Portal>
  );
}
