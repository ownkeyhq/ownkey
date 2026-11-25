import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export function DetailSection({
  title,
  aside,
  children,
  collapsible = false,
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  collapsible?: boolean;
}) {
  if (collapsible) {
    return (
      <details className="ok-detail-section">
        <summary className="ok-detail-heading cursor-pointer">
          <span className="min-w-0 wrap-anywhere">{title}</span>
          {aside ? <span className="ml-auto text-muted">{aside}</span> : null}
          <ChevronDown
            size={15}
            aria-hidden="true"
            className={cn("ok-detail-chevron shrink-0 text-muted", !aside && "ml-auto")}
          />
        </summary>
        <div className="ok-detail-content">{children}</div>
      </details>
    );
  }
  return (
    <section className="ok-detail-section">
      <div className="ok-detail-heading">
        <h2 className="min-w-0 wrap-anywhere">{title}</h2>
        {aside ? <div className="ok-text-links ml-auto text-muted">{aside}</div> : null}
      </div>
      <div className="ok-detail-content">{children}</div>
    </section>
  );
}
