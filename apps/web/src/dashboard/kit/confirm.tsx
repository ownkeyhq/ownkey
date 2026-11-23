import {
  type ReactElement,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../components/ui/alert-dialog.tsx";
import { Button, CloseButton, WriteButton } from "./button.tsx";
import { useBusyAction } from "./use-busy-action.ts";

export function Confirm({
  title,
  text,
  confirm,
  busyLabel,
  trigger,
  variant = "primary",
  fallbackFocus,
  open: controlledOpen,
  onOpenChange,
  onConfirm,
}: {
  title: string;
  text: ReactNode;
  confirm: string;
  busyLabel?: ReactNode;
  trigger?: ReactElement;
  variant?: "primary" | "danger";
  fallbackFocus?: () => HTMLElement | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onConfirm: () => Promise<unknown>;
}) {
  const [opened, setOpened] = useState(false);
  const open = controlledOpen ?? opened;
  const { busy, error, run, setError } = useBusyAction();
  const content = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const session = useRef(0);

  useLayoutEffect(() => {
    session.current += 1;
    if (open) setError(null);
  }, [open, setError]);

  function setOpen(next: boolean) {
    setOpened(next);
    onOpenChange?.(next);
  }
  function changeOpen(next: boolean) {
    if (!next && busy) return;
    setOpen(next);
  }
  const close = useRef(() => changeOpen(false));
  close.current = () => changeOpen(false);

  useEffect(() => {
    if (!open) return;
    // The drawer's Radix layer still handles Escape under this dialog (radix-ui 1.8.1); remove once one Escape in a Confirm inside a Drawer closes only the Confirm without this.
    function dismiss(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        !(event.target instanceof Node) ||
        !content.current?.contains(event.target)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      close.current();
    }
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [open]);

  async function submit() {
    const submittedFrom = session.current;
    const result = await run(onConfirm);
    if (result.ok && submittedFrom === session.current) setOpen(false);
  }

  return (
    <AlertDialog open={open} onOpenChange={changeOpen}>
      {trigger ? <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger> : null}
      <AlertDialogContent
        ref={content}
        onOpenAutoFocus={() => {
          opener.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          const target = opener.current?.isConnected ? opener.current : fallbackFocus?.();
          if (!target) return;
          event.preventDefault();
          target.focus({ preventScroll: true });
        }}
      >
        <header className="flex items-start justify-between gap-4 pt-5 pr-4 pl-6 max-[760px]:px-4">
          <AlertDialogTitle className="pt-[3px] text-[18px] leading-[1.5] font-normal tracking-[-0.015em] wrap-anywhere">
            {title}
          </AlertDialogTitle>
          <CloseButton disabled={busy} onClick={() => changeOpen(false)} />
        </header>
        <AlertDialogDescription asChild>
          <div className="px-6 pt-1.5 text-muted max-[760px]:px-4 [&_strong]:text-fg [&_.font-mono]:text-fg">
            {text}
          </div>
        </AlertDialogDescription>
        <footer className="mt-6 flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-3 border-t border-border py-3.5 pr-4 pl-6 max-[760px]:px-4">
          <div className="min-w-0 flex-[1_1_200px] text-[13px] wrap-anywhere">
            {error ? (
              <p className="ok-error" role="alert">
                {error}
              </p>
            ) : null}
          </div>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <AlertDialogCancel asChild>
              <Button disabled={busy}>Cancel</Button>
            </AlertDialogCancel>
            <WriteButton variant={variant} busy={busy} busyLabel={busyLabel} onClick={submit}>
              {confirm}
            </WriteButton>
          </div>
        </footer>
      </AlertDialogContent>
    </AlertDialog>
  );
}
