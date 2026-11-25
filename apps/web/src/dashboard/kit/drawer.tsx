import { ChevronLeft } from "lucide-react";
import {
  createContext,
  type FormEventHandler,
  type ReactElement,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Sheet, SheetContent, SheetTitle } from "../components/ui/sheet.tsx";
import { cn } from "../lib/utils.ts";
import { CloseButton } from "./button.tsx";

const DrawerViewContext = createContext<{
  replace: (view: ReactElement) => void;
  back: () => void;
  setFormBusy: (busy: boolean) => void;
} | null>(null);

export function useDrawerView() {
  const context = useContext(DrawerViewContext);
  if (!context) throw new Error("useDrawerView requires a Drawer");
  return context;
}

type DrawerProps = {
  title: string;
  rest?: ReactNode;
  identity?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  open?: boolean;
  busy?: boolean;
};

export function Drawer({ open = true, ...props }: DrawerProps) {
  return open ? <DrawerFrame {...props} /> : null;
}

function DrawerFrame({
  title,
  rest,
  identity,
  badge,
  actions,
  tabs,
  children,
  footer,
  onClose,
  busy,
}: DrawerProps) {
  const [view, setView] = useState<ReactElement | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const dismissalBlocked = busy || formBusy;
  const opener = useRef<HTMLElement | null>(null);
  const formOpener = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLDivElement>(null);

  function replace(next: ReactElement) {
    if (!view)
      formOpener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setView(next);
  }

  function back() {
    setFormBusy(false);
    setView(null);
  }

  function close() {
    if (dismissalBlocked) return;
    if (view) back();
    else onClose();
  }

  useLayoutEffect(() => {
    if (view) {
      const autofocus = form.current?.querySelector<HTMLElement>("[data-autofocus]");
      if (autofocus) {
        autofocus.focus();
      } else {
        const target =
          form.current?.querySelector<HTMLElement>(
            "input:not([type=hidden]):not(:disabled), select:not(:disabled), textarea:not(:disabled)",
          ) ?? panel.current;
        target?.focus({ preventScroll: true });
      }
    } else if (formOpener.current) {
      const target = formOpener.current.isConnected ? formOpener.current : panel.current;
      formOpener.current = null;
      target?.focus({ preventScroll: true });
    }
  }, [view]);

  return (
    <DrawerViewContext.Provider value={{ replace, back, setFormBusy }}>
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <SheetContent
          ref={panel}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            if (
              dismissalBlocked ||
              event.repeat ||
              (event.target instanceof HTMLElement &&
                event.target.closest("[data-drawer-handles-escape]"))
            ) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (dismissalBlocked) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            opener.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            event.preventDefault();
            panel.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            if (!opener.current?.isConnected) return;
            event.preventDefault();
            opener.current.focus({ preventScroll: true });
          }}
        >
          <div
            hidden={view !== null}
            className="ok-drawer-detail min-h-0 flex-1 flex-col [&:not([hidden])]:flex"
          >
            <header className="ok-drawer-header grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-x-1 gap-y-2 px-7 pt-6 max-[760px]:px-4 max-[760px]:pt-5">
              {!view ? (
                <div className="col-start-1 row-start-1 flex min-w-0 items-start gap-3 pr-2">
                  {identity}
                  <SheetTitle className="min-w-0 pt-0.5 text-[22px] leading-[1.25] font-normal tracking-[-0.022em] text-pretty wrap-anywhere">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span>{title}</span>
                      {badge}
                    </span>
                    {rest ? (
                      <span className="ok-text-links mt-1 block text-sm tracking-normal text-muted">
                        {rest}
                      </span>
                    ) : null}
                  </SheetTitle>
                </div>
              ) : null}
              {actions}
              <div className="col-start-3 row-start-1">
                <CloseButton onClick={close} disabled={Boolean(dismissalBlocked)} />
              </div>
            </header>
            {tabs ? <div className="shrink-0 px-7 max-[760px]:px-4">{tabs}</div> : null}
            <div
              className={cn(
                "ok-drawer-body min-h-0 flex-1 overflow-auto px-7 pb-10 max-[760px]:px-4",
                tabs ? "pt-6" : "pt-5",
              )}
            >
              {children}
            </div>
            {footer ? <Footer>{footer}</Footer> : null}
          </div>
          {view ? (
            <div ref={form} className="flex min-h-0 flex-1 flex-col">
              {view}
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </DrawerViewContext.Provider>
  );
}

export function DrawerForm({
  title,
  lead,
  onSubmit,
  footer,
  children,
  busy = false,
}: {
  title: string;
  lead?: ReactNode;
  onSubmit?: FormEventHandler<HTMLFormElement>;
  footer?: ReactNode;
  children: ReactNode;
  busy?: boolean;
}) {
  const { back, setFormBusy } = useDrawerView();
  useLayoutEffect(() => setFormBusy(busy), [busy, setFormBusy]);
  const className = "flex min-h-0 flex-1 flex-col";
  const content = (
    <>
      <header className="flex shrink-0 flex-wrap items-start justify-between gap-x-4 gap-y-3 pt-6 pr-5 pl-7 max-[760px]:px-4">
        <div className="basis-full">
          <button
            type="button"
            className="-ml-1 inline-flex cursor-pointer items-center gap-1 text-[13px] text-muted enabled:hover:text-fg disabled:cursor-default disabled:opacity-50"
            disabled={busy}
            onClick={back}
          >
            <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
            Back
          </button>
        </div>
        <SheetTitle className="min-w-0 flex-1 pt-[3px] text-[22px] leading-[1.5] font-normal tracking-[-0.022em] text-pretty wrap-anywhere">
          {title}
        </SheetTitle>
        <CloseButton onClick={back} disabled={busy} />
      </header>
      {lead ? <div className="px-7 pt-1.5 text-muted max-[760px]:px-4">{lead}</div> : null}
      <div className="grid min-h-0 flex-1 content-start gap-5 overflow-auto px-7 py-6 max-[760px]:px-4">
        {children}
      </div>
      {footer ? <Footer>{footer}</Footer> : null}
    </>
  );
  return onSubmit ? (
    <form className={className} noValidate onSubmit={onSubmit}>
      {content}
    </form>
  ) : (
    <div className={className}>{content}</div>
  );
}

function Footer({ children }: { children: ReactNode }) {
  return (
    <footer className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-3 border-t border-border py-3.5 pr-5 pl-7 max-[760px]:px-4">
      {children}
    </footer>
  );
}
