import { Link } from "@tanstack/react-router";

const sections = [
  ["/events", "Events"],
  ["/match-queue", "Match queue"],
] as const;

export function ActivityTabs() {
  return (
    <nav aria-label="Activity" className="flex gap-6 border-b border-border text-muted">
      {sections.map(([to, label]) => (
        <Link
          key={to}
          to={to}
          activeOptions={{ exact: true, includeSearch: false }}
          className="border-b border-transparent pt-2 pb-[10px] hover:text-fg focus-visible:outline-offset-[-2px] aria-[current=page]:border-fg aria-[current=page]:text-fg"
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
