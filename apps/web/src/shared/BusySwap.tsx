import { LoaderCircle } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef } from "react";

const resize = { duration: 200, easing: "cubic-bezier(0.23, 1, 0.32, 1)" };

export function BusySwap({
  busy,
  label,
  children,
}: {
  busy: boolean;
  label: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const swapped = useRef(false);
  const shown = useRef(busy);
  const width = useRef<number | null>(null);

  useLayoutEffect(() => {
    const button = ref.current?.parentElement;
    if (!button) return;
    const changed = shown.current !== busy;
    shown.current = busy;
    if (changed) {
      swapped.current = true;
      for (const running of button.getAnimations()) running.cancel();
    }
    const previous = width.current;
    const next = button.getBoundingClientRect().width;
    width.current = next;
    if (
      !changed ||
      previous === null ||
      Math.abs(previous - next) < 1 ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    button.dataset.resizing = "";
    const animation = button.animate([{ width: `${previous}px` }, { width: `${next}px` }], resize);
    const done = () => {
      if (button.getAnimations().length === 0) delete button.dataset.resizing;
    };
    animation.onfinish = done;
    animation.oncancel = done;
  });

  return (
    <span
      ref={ref}
      key={busy ? "busy" : "idle"}
      className={swapped.current || shown.current !== busy ? "busy-swap busy-swap-in" : "busy-swap"}
    >
      {busy ? (
        <>
          <LoaderCircle size={16} strokeWidth={1.75} className="busy-spinner" aria-hidden="true" />
          {label}
        </>
      ) : (
        children
      )}
    </span>
  );
}
