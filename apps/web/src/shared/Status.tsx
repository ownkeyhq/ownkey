import type { ReactNode } from "react";

export type Tone = "ok" | "warn" | "danger" | "muted" | "info";

export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`status status-pill status-${tone}`}>{children}</span>;
}
