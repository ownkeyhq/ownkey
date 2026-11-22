import { Link } from "@tanstack/react-router";

const sections = [
  ["/events", "Events"],
  ["/match-queue", "Match queue"],
] as const;

export function ActivityTabs() {
  return (
    <nav aria-label="Activity" className="flex gap-4 text-muted">
      {sections.map(([to, label]) => (
        <Link
          key={to}
          to={to}
          activeOptions={{ exact: true, includeSearch: false }}
          className="border-b border-transparent pb-2 hover:text-fg aria-[current=page]:border-fg aria-[current=page]:text-fg"
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
