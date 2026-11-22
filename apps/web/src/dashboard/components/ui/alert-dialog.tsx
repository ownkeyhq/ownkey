import { AlertDialog as AlertDialogPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

export const AlertDialog = AlertDialogPrimitive.Root;
export const AlertDialogTrigger = AlertDialogPrimitive.Trigger;
export const AlertDialogTitle = AlertDialogPrimitive.Title;
export const AlertDialogDescription = AlertDialogPrimitive.Description;
export const AlertDialogCancel = AlertDialogPrimitive.Cancel;

export function AlertDialogContent({
  className,
  children,
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Content>) {
  return (
    <AlertDialogPrimitive.Portal>
      <AlertDialogPrimitive.Overlay
        data-slot="alert-dialog-overlay"
        className="ok-scrim fixed inset-0 z-40 bg-scrim"
      />
      <div className="pointer-events-none fixed inset-0 z-40 grid place-items-center p-6 max-[760px]:items-end max-[760px]:p-2">
        <AlertDialogPrimitive.Content
          data-slot="alert-dialog-content"
          className={cn(
            "ok-alert-dialog pointer-events-auto flex max-h-full w-full max-w-[460px] flex-col overflow-auto rounded-frame border border-border bg-frame focus:outline-none",
            className,
          )}
          {...props}
        >
          {children}
        </AlertDialogPrimitive.Content>
      </div>
    </AlertDialogPrimitive.Portal>
  );
}
