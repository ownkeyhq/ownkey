import { Link } from "@tanstack/react-router";
import { useOp } from "../query.ts";
import { useBrandSelection } from "./brand.ts";

const sections = [
  ["/events", "Events"],
  ["/match-queue", "Match queue"],
] as const;

export const activityLimit = 200;

/** Failed events and open matches of one brand, or of every brand. Each number stops at the limit. */
export function useActivityCounts(brand?: string, enabled = true) {
  const failed = useOp(
    brand ? "providerEvents.listForDashboard" : "providerEvents.list",
    { status: "failed", limit: activityLimit, ...(brand && { brand }) },
    { enabled },
  ).data?.events.length;
  const open = useOp(
    brand ? "matchQueue.listForDashboard" : "matchQueue.list",
    { resolved: false, ...(brand && { brand }) },
    { enabled },
  ).data?.items.length;
  return { failed: failed ?? 0, open: open ?? 0 };
}

export function ActivityTabs() {
  const { filter: brand, filterReady } = useBrandSelection();
  const { failed, open } = useActivityCounts(brand, filterReady);
  const waiting = { "/events": [failed, "failed"], "/match-queue": [open, "open"] } as const;
  return (
    <nav aria-label="Activity" className="flex gap-6 border-b border-border text-muted">
      {sections.map(([to, label]) => {
        const [count, state] = waiting[to];
        return (
          <Link
            key={to}
            to={to}
            activeOptions={{ includeSearch: false }}
            className="border-b border-transparent pt-2 pb-[10px] hover:text-fg focus-visible:outline-offset-[-2px] aria-[current=page]:border-fg aria-[current=page]:text-fg"
          >
            {label}
            {count ? (
              <span className="ml-1.5 rounded-full bg-plate px-1.5 text-xs whitespace-nowrap text-muted tabular-nums">
                {count >= activityLimit ? `${activityLimit}+` : count}
                <span className={count < 100 ? undefined : "max-[359px]:sr-only"}> {state}</span>
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
