import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../shared/errors.ts";

export type Loaded<T> =
  | { kind: "loading" }
  | { kind: "ok"; data: T }
  | { kind: "error"; message: string };

export function useLoad<T>(load: () => Promise<T>): [Loaded<T>, (quiet?: boolean) => void] {
  const [state, setState] = useState<Loaded<T>>({ kind: "loading" });
  const seq = useRef(0);
  const run = useCallback(
    (quiet = false) => {
      const mine = ++seq.current;
      if (!quiet) setState({ kind: "loading" });
      load().then(
        (data) => {
          if (seq.current === mine) setState({ kind: "ok", data });
        },
        (error: unknown) => {
          if (seq.current === mine) setState({ kind: "error", message: errorText(error, "") });
        },
      );
    },
    [load],
  );
  useEffect(() => run(), [run]);
  return [state, run];
}

export function Loading({ what }: { what: string }) {
  return (
    <p className="muted" aria-live="polite">
      Loading {what}…
    </p>
  );
}

export function LoadError({
  what,
  message,
  retry,
}: {
  what: string;
  message: string;
  retry: () => void;
}) {
  return (
    <div className="stack" role="alert">
      <p className="error">
        {what} did not load. {message}
      </p>
      <div>
        <button type="button" className="btn" onClick={retry}>
          Try again
        </button>
      </div>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty muted">{children}</p>;
}

export function Table({ children, label }: { children: ReactNode; label: string }) {
  return (
    <section className="table-wrap" aria-label={label}>
      <table>{children}</table>
    </section>
  );
}

export function Action({
  label,
  confirmLabel,
  danger = false,
  children,
  onConfirm,
  onDone,
}: {
  label: string;
  confirmLabel: string;
  danger?: boolean;
  children?: ReactNode;
  onConfirm: () => Promise<unknown>;
  onDone?: () => void;
}) {
  const [state, setState] = useState<"closed" | "open" | "busy">("closed");
  const [error, setError] = useState<string | null>(null);
  const tone = danger ? "btn-danger" : "";

  if (state === "closed") {
    return (
      <button type="button" className={`btn btn-small ${tone}`} onClick={() => setState("open")}>
        {label}
      </button>
    );
  }
  return (
    <form
      className="action-form"
      onSubmit={(event) => {
        event.preventDefault();
        setState("busy");
        setError(null);
        onConfirm().then(
          () => {
            setState("closed");
            onDone?.();
          },
          (failure: unknown) => {
            setState("open");
            setError(errorText(failure));
          },
        );
      }}
    >
      {children}
      <div className="row">
        <button
          type="submit"
          className={`btn btn-small ${danger ? "btn-danger-solid" : "btn-primary"}`}
          disabled={state === "busy"}
        >
          {state === "busy" ? "Working…" : confirmLabel}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={state === "busy"}
          onClick={() => {
            setState("closed");
            setError(null);
          }}
        >
          Cancel
        </button>
      </div>
      {error !== null && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
