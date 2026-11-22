import {
  createContext,
  type FormEventHandler,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Sheet, SheetContent, SheetTitle } from "../components/ui/sheet.tsx";
import { cn } from "../lib/utils.ts";
import { CloseButton } from "./button.tsx";
import { Back } from "./navigation.tsx";

export type DrawerView = {
  title: string;
  children: ReactNode;
  lead?: ReactNode;
  footer?: ReactNode;
  onSubmit?: FormEventHandler<HTMLFormElement>;
};

const DrawerViewContext = createContext<{
  replace: (view: DrawerView) => void;
  back: () => void;
} | null>(null);

export function useDrawerView() {
  const context = useContext(DrawerViewContext);
  if (!context) throw new Error("useDrawerView requires a Drawer");
  return context;
}

type DrawerProps = {
  title: string;
  rest?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  open?: boolean;
};

export function Drawer({ open = true, ...props }: DrawerProps) {
  return open ? <DrawerFrame {...props} /> : null;
}

function DrawerFrame({ title, rest, actions, tabs, children, footer, onClose }: DrawerProps) {
  const [view, setView] = useState<DrawerView | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const formOpener = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLDivElement>(null);

  function replace(next: DrawerView) {
    if (!view)
      formOpener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setView(next);
  }

  function back() {
    setView(null);
  }

  function close() {
    if (view) back();
    else onClose();
  }

  useLayoutEffect(() => {
    if (view) {
      const target =
        form.current?.querySelector<HTMLElement>(
          "[data-autofocus], input:not([type=hidden]):not(:disabled), select:not(:disabled), textarea:not(:disabled)",
        ) ?? panel.current;
      target?.focus({ preventScroll: true });
    } else if (formOpener.current) {
      const target = formOpener.current.isConnected ? formOpener.current : panel.current;
      formOpener.current = null;
      target?.focus({ preventScroll: true });
    }
  }, [view]);

  return (
    <DrawerViewContext.Provider value={{ replace, back }}>
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <SheetContent
          ref={panel}
          aria-describedby={undefined}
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
          <header
            className={cn(
              "flex shrink-0 flex-wrap items-start justify-between gap-x-4 gap-y-3 pt-6 pr-5 pl-7 max-[760px]:px-4",
              view === null && "max-[760px]:pt-5",
            )}
          >
            {view ? (
              <div className="basis-full">
                <Back onClick={back}>Back</Back>
              </div>
            ) : null}
            <SheetTitle
              className={cn(
                "min-w-0 font-normal tracking-[-0.022em] text-pretty wrap-anywhere",
                view
                  ? "flex-1 pt-[3px] text-[22px] leading-[1.5]"
                  : "flex-[1_1_240px] text-[22px] leading-[1.25]",
              )}
            >
              {view ? (
                view.title
              ) : (
                <>
                  <span className="after:content-['.']">{title}</span>
                  {rest ? <span className="ok-text-links text-muted"> {rest}</span> : null}
                </>
              )}
            </SheetTitle>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {actions ? (
                <div
                  hidden={view !== null}
                  className="flex-wrap items-center gap-2 [&:not([hidden])]:flex"
                >
                  {actions}
                </div>
              ) : null}
              <CloseButton onClick={close} />
            </div>
          </header>
          <div
            hidden={view !== null}
            className="ok-drawer-detail min-h-0 flex-1 flex-col [&:not([hidden])]:flex"
          >
            {tabs ? <div className="shrink-0 pr-5 pl-7 max-[760px]:px-4">{tabs}</div> : null}
            <div
              className={cn(
                "ok-drawer-body min-h-0 flex-1 overflow-auto pr-5 pb-12 pl-7 max-[760px]:px-4 max-[760px]:pb-10",
                tabs ? "pt-6" : "pt-1",
              )}
            >
              {children}
            </div>
            {footer ? <Footer>{footer}</Footer> : null}
          </div>
          {view ? (
            <div ref={form} className="flex min-h-0 flex-1 flex-col">
              <FormView view={view} />
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </DrawerViewContext.Provider>
  );
}

function FormView({ view }: { view: DrawerView }) {
  const className = "flex min-h-0 flex-1 flex-col";
  const content = (
    <>
      {view.lead ? (
        <div className="px-7 pt-1.5 text-muted max-[760px]:px-4">{view.lead}</div>
      ) : null}
      <div className="grid min-h-0 flex-1 content-start gap-5 overflow-auto px-7 py-6 max-[760px]:px-4">
        {view.children}
      </div>
      {view.footer ? <Footer>{view.footer}</Footer> : null}
    </>
  );
  return view.onSubmit ? (
    <form className={className} noValidate onSubmit={view.onSubmit}>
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
