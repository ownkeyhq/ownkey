import { cn } from "../lib/utils.ts";

type Tab<T extends string> = T | { value: T; label: string };
type TabsProps<T extends string> = {
  tabs: readonly Tab<T>[];
  current: NoInfer<T>;
  label?: string;
  onChange: (tab: T) => void;
};

export function Tabs<T extends string>({
  tabs,
  current,
  label = "Sections",
  onChange,
}: TabsProps<T>) {
  return (
    <nav
      aria-label={label}
      className="mt-[var(--tabs-top,32px)] flex gap-6 overflow-x-auto border-b border-border [scrollbar-width:none]"
    >
      {tabs.map((tab) => {
        const value = typeof tab === "string" ? tab : tab.value;
        const text = typeof tab === "string" ? tab : tab.label;
        const selected = value === current;
        const className = cn(
          "inline-flex items-center gap-1.5 border-b border-transparent pt-2 pb-[10px] whitespace-nowrap hover:text-fg focus-visible:outline-offset-[-2px]",
          selected ? "border-fg text-fg" : "text-muted",
        );
        return (
          <button
            key={value}
            type="button"
            aria-current={selected || undefined}
            className={cn(className, "cursor-pointer")}
            onClick={() => onChange(value)}
          >
            {text}
          </button>
        );
      })}
    </nav>
  );
}
