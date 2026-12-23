import type { ReactNode } from "react";

/** Content of the previous choice, kept in place until the new one loads. */
export function Updating({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <div className="ok-updating" aria-busy={active || undefined}>
      {children}
    </div>
  );
}
