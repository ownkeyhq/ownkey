import type { ReactNode } from "react";

export function Details({ children }: { children: ReactNode }) {
  return (
    <details className="mt-4">
      <summary className="w-fit cursor-pointer text-[13px] text-muted hover:text-fg">
        Details
      </summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}
