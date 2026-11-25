import { useEffect, useRef, useState } from "react";
import { changeHold, type HoldEvent, type HoldState } from "./hold.ts";
import "./hold-button.css";

const holdMs = 1200;
const resetMs = 1600;
const defaultLabels = {
  idle: "Hold to deactivate",
  pending: "Deactivating…",
  confirmed: "Deactivated",
};

export function HoldButton({
  disabled,
  onConfirm,
  onDone,
  description,
  labels = defaultLabels,
  onAssistiveConfirm,
}: {
  disabled: boolean;
  description: string;
  onConfirm: () => Promise<boolean>;
  onDone?: () => void;
  labels?: typeof defaultLabels;
  onAssistiveConfirm?: () => void;
}) {
  const [state, setState] = useState<HoldState>({ kind: "idle" });
  const current = useRef(state);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const live = useRef(true);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  }, [onDone]);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
      if (current.current.kind === "confirmed") done.current?.();
    };
  }, []);

  function send(event: HoldEvent) {
    const next = changeHold(current.current, event);
    if (next === current.current) return;
    current.current = next;
    setState(next);
    if (timer.current !== null) clearTimeout(timer.current);
    if (next.kind === "holding") {
      timer.current = setTimeout(() => send({ type: "elapsed" }), holdMs);
    } else if (next.kind === "pending") {
      void onConfirm().then((success) => {
        if (!live.current) {
          if (success) onDone?.();
          return;
        }
        send({ type: success ? "confirmed" : "reset" });
      });
    } else if (next.kind === "confirmed") {
      timer.current = setTimeout(() => {
        send({ type: "reset" });
        onDone?.();
      }, resetMs);
    }
  }

  const cancel = () => send({ type: "cancel" });
  const finished = state.kind === "pending" || state.kind === "confirmed";

  return (
    <button
      type="button"
      className="hold-button"
      data-state={state.kind}
      data-drawer-handles-escape={state.kind === "holding" ? "" : undefined}
      aria-disabled={disabled || finished}
      aria-describedby={description}
      aria-haspopup={onAssistiveConfirm ? "dialog" : undefined}
      onPointerDown={(event) => {
        if (!disabled && event.isPrimary && event.button === 0) {
          send({ type: "press", source: event.pointerId });
        }
      }}
      onPointerMove={(event) => {
        if (current.current.kind !== "holding" || current.current.source !== event.pointerId)
          return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          cancel();
      }}
      onPointerUp={(event) => send({ type: "release", source: event.pointerId })}
      onPointerLeave={(event) => send({ type: "release", source: event.pointerId })}
      onPointerCancel={(event) => send({ type: "release", source: event.pointerId })}
      onContextMenu={(event) => {
        if (current.current.kind !== "idle") event.preventDefault();
      }}
      onBlur={cancel}
      onKeyDown={(event) => {
        if (event.key === "Escape" && current.current.kind === "holding") {
          event.stopPropagation();
          cancel();
        }
        if (onAssistiveConfirm || (event.key !== " " && event.key !== "Enter")) return;
        event.preventDefault();
        if (!disabled) send({ type: "press", source: event.key, repeat: event.repeat });
      }}
      onKeyUp={(event) => {
        if (onAssistiveConfirm || (event.key !== " " && event.key !== "Enter")) return;
        event.preventDefault();
        send({ type: "release", source: event.key });
      }}
      onClick={(event) => {
        if (disabled || event.detail !== 0 || current.current.kind !== "idle") return;
        if (onAssistiveConfirm) onAssistiveConfirm();
        else send({ type: "assistive" });
      }}
    >
      <span className="hold-fill" aria-hidden="true" />
      <span className="hold-label" aria-live="polite">
        {labels[state.kind === "holding" ? "idle" : state.kind]}
      </span>
    </button>
  );
}
