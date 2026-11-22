import { useEffect, useState } from "react";
import { Button } from "../components/ui/button.tsx";
import { useBusyAction } from "./use-busy-action.ts";

export function CopyButton({
  value,
  label = "Copy",
  size = "sm",
}: {
  value: string | (() => Promise<string>);
  label?: string;
  size?: "sm" | "md";
}) {
  const { busy, error, run } = useBusyAction();
  const [copies, setCopies] = useState(0);
  const copied = copies > 0;

  useEffect(() => {
    if (copies === 0) return;
    const timer = setTimeout(() => setCopies(0), 1500);
    return () => clearTimeout(timer);
  }, [copies]);

  async function copy() {
    const result = await run(async () => {
      if (typeof value === "function" && typeof ClipboardItem !== "undefined") {
        const blob = value().then((text) => new Blob([text], { type: "text/plain" }));
        // WebKit requires the clipboard write to start during the user gesture.
        const write = async () =>
          navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
        const [source, clipboard] = await Promise.allSettled([blob, write()]);
        if (source.status === "rejected") throw source.reason;
        if (clipboard.status === "rejected") throw clipboard.reason;
        return;
      }

      const text = typeof value === "string" ? value : await value();
      await navigator.clipboard.writeText(text);
    });
    if (result.ok) setCopies((current) => current + 1);
  }

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size={size}
        onClick={copy}
        disabled={busy}
        aria-busy={busy || undefined}
        className="aria-busy:cursor-progress aria-busy:opacity-100"
      >
        <span className="grid text-center [&>span]:col-start-1 [&>span]:row-start-1 [&>[aria-hidden=true]]:invisible">
          <span aria-hidden={copied}>{label}</span>
          <span aria-hidden={!copied}>Copied</span>
        </span>
      </Button>
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
      {error ? (
        <span className="ok-error text-[13px]" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
