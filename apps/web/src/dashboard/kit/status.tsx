import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export type Tone = "ok" | "warn" | "danger" | "muted" | "info";

const dotClass: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  danger: "bg-danger",
  muted: "bg-muted",
  info: "border-[1.5px] border-fg",
};

export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-[7px] whitespace-nowrap">
      <span className={cn("size-1.5 shrink-0 rounded-full", dotClass[tone])} aria-hidden="true" />
      {children}
    </span>
  );
}
