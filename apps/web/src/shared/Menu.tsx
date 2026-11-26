import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

type Item = { label: string; onSelect: () => void };
type Props = {
  label: string;
  trigger: ReactNode;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  triggerClassName?: string;
  disabled?: boolean;
} & (
  | { role: "menu"; items: Item[]; metadata?: ReactNode }
  | { role: "dialog"; children: ReactNode | ((close: () => void) => ReactNode) }
);

export function Menu(props: Props) {
  const { label, role, trigger } = props;
  const ownButton = useRef<HTMLButtonElement>(null);
  const button = props.triggerRef ?? ownButton;
  const anchor = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const [open, setOpen] = useState<"first" | "last" | "panel" | null>(null);

  useEffect(() => {
    if (open === null) return;
    const items = Array.from(
      panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [],
    );
    const target =
      open === "panel" ? panel.current : (items.at(open === "first" ? 0 : -1) ?? panel.current);
    target?.focus({ preventScroll: true });
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  function close() {
    setOpen(null);
    button.current?.focus({ preventScroll: true });
  }

  function keyboard(event: KeyboardEvent) {
    if (open === null) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (role !== "menu") return;
    if (event.key === "Tab") close();
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(panel.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? []);
    if (items.length === 0) return;
    const selected =
      document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1;
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? (selected + 1) % items.length
            : selected <= 0
              ? items.length - 1
              : selected - 1;
    items[next]?.focus({ preventScroll: true });
  }

  return (
    <div className="menu-anchor" ref={anchor}>
      <button
        type="button"
        ref={button}
        className={props.triggerClassName ?? "icon-button menu-trigger"}
        aria-disabled={props.disabled || undefined}
        aria-label={label}
        aria-haspopup={role}
        aria-expanded={open !== null}
        aria-controls={open === null ? undefined : id}
        onClick={(event) => {
          if (props.disabled) return;
          setOpen(open === null ? (role === "menu" && event.detail > 0 ? "panel" : "first") : null);
        }}
        onKeyDown={(event) => {
          if (
            props.disabled ||
            role !== "menu" ||
            open !== null ||
            !["ArrowDown", "ArrowUp"].includes(event.key)
          )
            return;
          event.preventDefault();
          setOpen(event.key === "ArrowUp" ? "last" : "first");
        }}
      >
        {trigger}
      </button>
      {open !== null &&
        (props.role === "dialog" ? (
          <div
            id={id}
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            ref={panel}
            className="account-menu"
            onKeyDown={keyboard}
          >
            {typeof props.children === "function" ? props.children(close) : props.children}
          </div>
        ) : (
          <div
            id={id}
            role="menu"
            aria-label={label}
            tabIndex={-1}
            ref={panel}
            className="account-menu"
            onKeyDown={keyboard}
          >
            {props.metadata && (
              <div className="menu-meta small muted" role="presentation">
                {props.metadata}
              </div>
            )}
            {props.items.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  close();
                  item.onSelect();
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        ))}
    </div>
  );
}
