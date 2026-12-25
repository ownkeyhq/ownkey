import { Check, ChevronDown } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../lib/utils.ts";
import { selectionText, toggleValue } from "./filter-values.ts";
import { itemIntent } from "./intent.ts";
import { Tooltip } from "./tooltip.tsx";

export type FilterOption = {
  value: string;
  label: string;
  disabled?: boolean;
  icon?: ReactNode;
  accessibleLabel?: string;
};

const gap = 6;
const gutter = 16;
const itemHeight = 36;
const menuChrome = 10;
const itemClass =
  "flex h-9 cursor-pointer items-center gap-1.5 rounded-(--radius-menu-item) px-2.5 outline-none data-highlighted:bg-hover data-disabled:cursor-not-allowed data-disabled:text-muted";

type Selection =
  | {
      value: string;
      onChange: (value: string) => void;
      onIntent?: ((value: string) => void) | undefined;
      values?: never;
    }
  | {
      values: readonly string[];
      onChange: (values: string[]) => void;
      onIntent?: ((values: string[]) => void) | undefined;
      value?: never;
    };

export function FilterMenu({
  label,
  options,
  text,
  showLabel = true,
  portal,
  id,
  disabled,
  onClosed,
  ...selection
}: Selection & {
  label: string;
  options: readonly FilterOption[];
  /** What the closed button reads in place of the chosen option's label. */
  text?: string | undefined;
  showLabel?: boolean;
  portal?: HTMLElement | null | undefined;
  id?: string | undefined;
  disabled?: boolean | undefined;
  /** Runs once the menu has closed and settled the focus. */
  onClosed?: (() => void) | undefined;
}) {
  const { value, values } = selection;
  const trigger = useRef<HTMLButtonElement>(null);
  const startAtEnd = useRef(false);
  const focusInitial = useRef(false);
  const restoreFocus = useRef(false);
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<{ side: "bottom" | "top"; height: number }>({
    side: "bottom",
    height: 0,
  });
  const chosen = values ?? (value === undefined ? [] : [value]);
  const selected =
    chosen.length === 1 ? options.find((option) => option.value === chosen[0]) : undefined;
  const chosenText = text ?? selected?.label;
  const iconSlots = options.some((option) => option.icon);

  useLayoutEffect(() => {
    const anchor = trigger.current;
    if (!open || !anchor) return;

    const update = () => {
      const { top, bottom } = anchor.getBoundingClientRect();
      const viewport = window.visualViewport;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
      const below = Math.floor(viewportBottom - bottom - gap - gutter);
      const above = Math.floor(top - viewportTop - gap - gutter);
      const flip = below < Math.min(4, options.length) * itemHeight + menuChrome && above > below;
      const side = flip ? "top" : "bottom";
      const height = Math.max(0, flip ? above : below);
      setPlacement((previous) =>
        previous.side === side && previous.height === height ? previous : { side, height },
      );
    };

    update();
    const resize = new ResizeObserver(update);
    resize.observe(anchor);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    return () => {
      resize.disconnect();
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [open, options.length]);

  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger
        id={id}
        disabled={disabled}
        ref={trigger}
        className={cn(
          "inline-flex h-9 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-(--radius-pill) border border-border px-3 enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40",
          showLabel ? "min-[760px]:max-w-[240px]" : "max-w-[min(240px,calc(100%-36px))] shrink-0",
          // Dates of two years stay whole.
          text && "min-[760px]:max-w-[280px]",
        )}
        aria-label={
          values
            ? `${label}: ${
                values.length
                  ? options
                      .filter((option) => values.includes(option.value))
                      .map((option) => option.accessibleLabel ?? option.label)
                      .join(", ")
                  : "All"
              }`
            : selected
              ? `${label}: ${text ?? selected.accessibleLabel ?? selected.label}`
              : label
        }
        onPointerDown={(event) => {
          if (event.button === 0) event.preventDefault();
        }}
        onClick={() => {
          startAtEnd.current = false;
          focusInitial.current = true;
          setOpen(!open);
        }}
        onKeyDown={(event) => {
          if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
          event.preventDefault();
          if (event.repeat) return;
          startAtEnd.current = event.key === "ArrowUp";
          focusInitial.current = true;
          setOpen(true);
        }}
      >
        {showLabel ? <span className="shrink-0 text-muted">{label}</span> : null}
        {selected?.icon}
        <Tooltip content={open ? undefined : chosenText} overflowOnly>
          <span className="truncate">{values ? selectionText(options, values) : chosenText}</span>
        </Tooltip>
        <ChevronDown size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={portal}>
        <DropdownMenu.Content
          className="ok-filter-menu z-50 overflow-y-auto rounded-frame bg-frame p-1 shadow-raised-md"
          style={{ maxHeight: placement.height, outline: "var(--raised-outline, none)" }}
          side={placement.side}
          align="start"
          sideOffset={gap}
          sticky="always"
          collisionPadding={gutter}
          hideWhenDetached
          loop
          onFocus={(event) => {
            if (event.target !== event.currentTarget || !focusInitial.current) return;
            focusInitial.current = false;
            const menu = event.currentTarget;
            const items = Array.from(
              menu.querySelectorAll<HTMLElement>(
                '[role="menuitemradio"]:not([data-disabled]),[role="menuitemcheckbox"]:not([data-disabled])',
              ),
            );
            const item = startAtEnd.current
              ? items.at(-1)
              : (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0]);
            if (!item) return;
            event.preventDefault();
            item.focus({ preventScroll: true });
            const { top, bottom } = item.getBoundingClientRect();
            const bounds = menu.getBoundingClientRect();
            if (bottom > bounds.bottom) menu.scrollTop += bottom - bounds.bottom;
            if (top < bounds.top) menu.scrollTop -= bounds.top - top;
          }}
          onInteractOutside={(event) => {
            if (event.target instanceof Node && trigger.current?.contains(event.target)) {
              event.preventDefault();
            }
          }}
          onEscapeKeyDown={() => {
            restoreFocus.current = true;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (
              restoreFocus.current ||
              document.activeElement === document.body ||
              document.activeElement === portal
            ) {
              trigger.current?.focus({ preventScroll: true });
            }
            restoreFocus.current = false;
            onClosed?.();
          }}
          onKeyDownCapture={(event) => {
            if (event.key !== "Tab") return;
            event.stopPropagation();
            trigger.current?.focus({ preventScroll: true });
            setOpen(false);
          }}
        >
          {selection.values ? (
            <>
              {options.map((option) => (
                <DropdownMenu.CheckboxItem
                  key={option.value}
                  checked={selection.values.includes(option.value)}
                  textValue={option.label}
                  aria-label={option.accessibleLabel ?? option.label}
                  disabled={option.disabled}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={() =>
                    selection.onChange(toggleValue(selection.values, option.value))
                  }
                  {...itemIntent(
                    selection.onIntent &&
                      (() => selection.onIntent?.(toggleValue(selection.values, option.value))),
                  )}
                  className={itemClass}
                >
                  <span
                    aria-hidden="true"
                    data-on={selection.values.includes(option.value)}
                    className="grid size-4 shrink-0 place-items-center rounded-[4px] border border-border data-[on=true]:border-fg data-[on=true]:bg-fg data-[on=true]:text-bg"
                  >
                    <DropdownMenu.ItemIndicator>
                      <Check size={12} strokeWidth={2.25} />
                    </DropdownMenu.ItemIndicator>
                  </span>
                  {iconSlots ? (
                    <span className="grid w-5 shrink-0 place-items-center">{option.icon}</span>
                  ) : null}
                  <Tooltip content={option.label} overflowOnly>
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  </Tooltip>
                </DropdownMenu.CheckboxItem>
              ))}
              {selection.values.length ? (
                <>
                  <DropdownMenu.Separator className="mx-1 my-1 h-px bg-border" />
                  <DropdownMenu.Item
                    className={cn(itemClass, "text-muted")}
                    onSelect={() => {
                      restoreFocus.current = true;
                      selection.onChange([]);
                    }}
                  >
                    Clear {label.toLowerCase()}
                  </DropdownMenu.Item>
                </>
              ) : null}
            </>
          ) : (
            <DropdownMenu.RadioGroup value={selection.value} onValueChange={selection.onChange}>
              {options.map((option) => (
                <DropdownMenu.RadioItem
                  key={option.value}
                  value={option.value}
                  textValue={option.label}
                  aria-label={option.accessibleLabel ?? option.label}
                  disabled={option.disabled}
                  onSelect={() => {
                    restoreFocus.current = true;
                  }}
                  {...itemIntent(selection.onIntent && (() => selection.onIntent?.(option.value)))}
                  className={itemClass}
                >
                  {iconSlots ? (
                    <span className="grid w-5 shrink-0 place-items-center">{option.icon}</span>
                  ) : null}
                  <Tooltip content={option.label} overflowOnly>
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  </Tooltip>
                  <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
                    <DropdownMenu.ItemIndicator>
                      <Check size={14} strokeWidth={1.5} />
                    </DropdownMenu.ItemIndicator>
                  </span>
                </DropdownMenu.RadioItem>
              ))}
            </DropdownMenu.RadioGroup>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
