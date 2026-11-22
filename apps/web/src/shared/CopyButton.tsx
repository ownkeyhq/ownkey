import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function CopyButton({ value }: { value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      attempt.current++;
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  async function copy() {
    const current = ++attempt.current;
    if (timer.current !== null) clearTimeout(timer.current);
    let result: "copied" | "error";
    try {
      await navigator.clipboard.writeText(value);
      result = "copied";
    } catch {
      result = "error";
    }
    if (attempt.current !== current) return;
    setState(result);
    timer.current = setTimeout(() => setState("idle"), 1600);
  }

  return (
    <button
      type="button"
      aria-label="Copy key"
      className="icon-button copy-button"
      data-state={state}
      onClick={copy}
    >
      <Copy className="copy-icon" aria-hidden="true" size={16} strokeWidth={1.75} />
      <Check className="copied-icon" aria-hidden="true" size={16} strokeWidth={1.75} />
      <span className="visually-hidden" role="status">
        {state === "copied" ? "Copied" : state === "error" ? "Copy failed" : ""}
      </span>
    </button>
  );
}
