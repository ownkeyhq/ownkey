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

const DrawerPanelContext = createContext<{
  close: () => void;
  blocked: boolean;
  formOpen: boolean;
  detailOpen: boolean;
} | null>(null);

export function useDrawerView() {
  const context = useContext(DrawerViewContext);
  if (!context) throw new Error("useDrawerView requires a Drawer");
  return context;
}

type DrawerPanelProps = {
  title: string;
  rest?: ReactNode;
  metadata?: ReactNode;
  identity?: ReactNode;
  badge?: ReactNode;
  headerStatus?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
};

type DrawerProps = DrawerPanelProps & {
  onClose: () => void;
  open?: boolean;
  busy?: boolean;
  detail?: { id: string; content: ReactElement; onBack: () => void } | undefined;
};

let lastGone = Number.NEGATIVE_INFINITY;

/** True for a drawer that takes the place of another, as when a payment links to its license. */
function useTakesOver() {
  const [takesOver, setTakesOver] = useState(false);
  useLayoutEffect(() => {
    if (performance.now() - lastGone < 100) setTakesOver(true);
    return () => {
      lastGone = performance.now();
    };
  }, []);
  return takesOver;
}

export function Drawer({ open = true, ...props }: DrawerProps) {
  return open ? <DrawerFrame {...props} /> : null;
}

function DrawerFrame({ onClose, busy, detail, ...content }: DrawerProps) {
  const detailId = detail?.id;
  const [formView, setFormView] = useState<{
    content: ReactElement;
    detailId: string | undefined;
  } | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const still = useTakesOver();
  const view = formView?.detailId === detailId ? formView?.content : undefined;
  const dismissalBlocked = Boolean(busy || (view && formBusy));
  const opener = useRef<HTMLElement | null>(null);
  const formOpener = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const previousDetail = useRef(detailId);

  function replace(next: ReactElement) {
    if (previousDetail.current !== detailId) return;
    if (!view)
      formOpener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFormView({ content: next, detailId });
  }

  function back() {
    setFormBusy(false);
    setFormView(null);
  }

  function close() {
    if (dismissalBlocked) return;
    if (view) back();
    else if (detail) detail.onBack();
    else onClose();
  }

  useLayoutEffect(() => {
    const previous = previousDetail.current;
    previousDetail.current = detailId;
    if (previous !== detailId) {
      formOpener.current = null;
      setFormView(null);
      setFormBusy(false);
      const target =
        !detailId && previous
          ? panel.current?.querySelector<HTMLElement>(
              `[data-drawer-opener="${CSS.escape(previous)}"]`,
            )
          : null;
      (target ?? panel.current)?.focus({ preventScroll: !target });
      return;
    }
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
  }, [detailId, view]);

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
          still={still}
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
          <DrawerPanelContext.Provider
            value={{
              close,
              blocked: dismissalBlocked,
              formOpen: view !== undefined,
              detailOpen: detail !== undefined,
            }}
          >
            <DrawerPanel {...content} />
            {detail?.content}
          </DrawerPanelContext.Provider>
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

export function DrawerPanel({
  title,
  rest,
  metadata,
  identity,
  badge,
  headerStatus,
  actions,
  tabs,
  children,
  footer,
  nested = false,
}: DrawerPanelProps & { nested?: boolean }) {
  const context = useContext(DrawerPanelContext);
  if (!context) throw new Error("DrawerPanel requires a Drawer");
  const { close, blocked, formOpen, detailOpen } = context;
  const hidden = formOpen || (!nested && detailOpen);
  return (
    <div
      hidden={hidden}
      className="ok-drawer-detail min-h-0 flex-1 flex-col [&:not([hidden])]:flex"
    >
      {nested ? (
        <div className="shrink-0 px-7 pt-5 max-[760px]:px-4">
          <DrawerBack onClick={close} disabled={blocked} />
        </div>
      ) : null}
      <header
        className={cn(
          "ok-drawer-header grid shrink-0 items-start gap-x-1 gap-y-2 px-7 max-[760px]:px-4",
          headerStatus
            ? "grid-cols-[minmax(0,1fr)_auto_auto_auto] max-[420px]:grid-cols-[minmax(0,1fr)_auto_auto]"
            : "grid-cols-[minmax(0,1fr)_auto_auto]",
          nested ? "pt-3" : "pt-6 max-[760px]:pt-5",
          !tabs && "pb-4",
        )}
      >
        {!hidden ? (
          <div
            className={cn(
              "col-start-1 row-start-1 flex min-w-0 items-start gap-3 pr-2",
              headerStatus && "max-[420px]:row-span-2",
            )}
          >
            {identity ? (
              <span className="flex h-[29.5px] shrink-0 items-center pt-0.5">{identity}</span>
            ) : null}
            <div className="min-w-0">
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
              {metadata ? <div className="mt-1 text-sm text-muted">{metadata}</div> : null}
            </div>
          </div>
        ) : null}
        {headerStatus ? (
          <div className="ok-drawer-status col-start-2 row-start-1 mr-1.5 pt-1.5 max-[420px]:col-span-2 max-[420px]:row-start-2 max-[420px]:mr-0 max-[420px]:justify-self-end max-[420px]:pt-0">
            {headerStatus}
          </div>
        ) : null}
        {actions}
        <div
          className={cn(
            "row-start-1",
            headerStatus ? "col-start-4 max-[420px]:col-start-3" : "col-start-3",
          )}
        >
          <CloseButton onClick={close} disabled={blocked} />
        </div>
      </header>
      {tabs ? <div className="shrink-0 px-7 max-[760px]:px-4">{tabs}</div> : null}
      <div
        className={cn(
          "ok-drawer-body ok-drawer-scroll min-h-0 flex-1 px-7 pb-10 max-[760px]:px-4",
          tabs ? "pt-6" : "pt-1",
        )}
      >
        {children}
      </div>
      {footer ? <Footer>{footer}</Footer> : null}
    </div>
  );
}

export function DrawerSection({
  id,
  title,
  children,
}: {
  id?: string;
  title?: string;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className="ok-drawer-section border-t border-border -mx-7 px-7 py-4 max-[760px]:-mx-4 max-[760px]:px-4"
    >
      {title ? <h2 className="mb-2 text-[15px] font-medium">{title}</h2> : null}
      {children}
    </section>
  );
}

export function scrollDrawerSection(sections: HTMLElement | null, id?: string) {
  const body = sections?.closest<HTMLElement>(".ok-drawer-body");
  if (!sections || !body) return;
  if (!id) {
    body.scrollTop = 0;
    return;
  }

  const anchor = sections.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
  if (!anchor) return;
  const top = body.getBoundingClientRect().top;
  const position = (element: Element) => element.getBoundingClientRect().top - top + body.scrollTop;
  const desired = position(anchor);
  const end =
    (anchor.lastElementChild ?? anchor).getBoundingClientRect().bottom - top + body.scrollTop;
  const maxTop = body.scrollHeight - body.clientHeight;
  const start = Array.from(sections.children).findLast((section) => {
    const sectionTop = position(section);
    return sectionTop <= Math.min(desired, maxTop) && end - sectionTop <= body.clientHeight;
  });
  body.scrollTop = desired <= maxTop || !start ? desired : position(start);
}

function DrawerBack({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <button
      type="button"
      className="-ml-1 inline-flex cursor-pointer items-center gap-1 text-[13px] text-muted enabled:hover:text-fg disabled:cursor-default disabled:opacity-50"
      disabled={disabled}
      onClick={onClick}
    >
      <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
      Back
    </button>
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
          <DrawerBack onClick={back} disabled={busy} />
        </div>
        <SheetTitle className="min-w-0 flex-1 pt-[3px] text-[22px] leading-[1.5] font-normal tracking-[-0.022em] text-pretty wrap-anywhere">
          {title}
        </SheetTitle>
        <CloseButton onClick={back} disabled={busy} />
      </header>
      {lead ? <div className="px-7 pt-1.5 text-muted max-[760px]:px-4">{lead}</div> : null}
      <div className="ok-drawer-scroll grid min-h-0 flex-1 content-start gap-5 px-7 py-6 max-[760px]:px-4">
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
