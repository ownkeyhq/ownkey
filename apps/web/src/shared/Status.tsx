import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "danger" | "muted" | "info" | "renewal";

export function Status({
  tone,
  children,
  dot = true,
}: {
  tone: Tone;
  children: ReactNode;
  dot?: boolean;
}) {
  return (
    <span className={`status status-pill status-${tone}${dot ? "" : " status-no-dot"}`}>
      {children}
    </span>
  );
}
