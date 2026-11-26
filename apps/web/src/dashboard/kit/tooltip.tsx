import { Tooltip as Primitive } from "radix-ui";
import { type ReactElement, useRef, useState } from "react";

export function TooltipProvider({ children }: { children: ReactElement }) {
  return <Primitive.Provider delayDuration={350}>{children}</Primitive.Provider>;
}

export function Tooltip({
  children,
  content,
  disabledTrigger = false,
  overflowOnly = false,
}: {
  children: ReactElement;
  content?: string | undefined;
  disabledTrigger?: boolean;
  overflowOnly?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!content) return children;
  return (
    <Primitive.Root
      open={open}
      onOpenChange={(next) => setOpen(next && (!overflowOnly || overflows(trigger.current)))}
    >
      <Primitive.Trigger asChild data-row-tooltip ref={trigger}>
        {disabledTrigger ? (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard focus reveals why the control is disabled.
          <span className="inline-flex min-w-0 max-w-full" tabIndex={0}>
            {children}
          </span>
        ) : (
          children
        )}
      </Primitive.Trigger>
      <Primitive.Portal>
        <Primitive.Content
          data-slot="tooltip-content"
          side="bottom"
          sideOffset={6}
          collisionPadding={12}
          className="pointer-events-auto z-[60] max-w-[min(340px,calc(100vw-24px))] rounded-input bg-frame px-2 py-1 text-[13px] font-normal wrap-anywhere text-fg shadow-raised-md"
        >
          {content}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

function overflows(element: Element | null) {
  return Boolean(
    element &&
      (element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight),
  );
}
