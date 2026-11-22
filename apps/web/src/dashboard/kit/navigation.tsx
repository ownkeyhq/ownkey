import { ChevronLeft } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

type Tab<T extends string> = T | { value: T; label: string };
type TabsProps<T extends string> = {
  tabs: readonly Tab<T>[];
  current: NoInfer<T>;
  label?: string;
} & ({ onChange: (tab: T) => void; href?: never } | { href: (tab: T) => string; onChange?: never });

export function Tabs<T extends string>({
  tabs,
  current,
  label = "Sections",
  href,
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
        return href ? (
          <a
            key={value}
            href={href(value)}
            aria-current={selected ? "page" : undefined}
            className={className}
          >
            {text}
          </a>
        ) : (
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

export function Back({
  children,
  href,
  onClick,
}: { children: ReactNode } & (
  | { href: string; onClick?: never }
  | { href?: never; onClick: () => void }
)) {
  const className = "-ml-1 inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg";
  const content = (
    <>
      <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
      {children}
    </>
  );
  return href === undefined ? (
    <button type="button" className={cn(className, "cursor-pointer")} onClick={onClick}>
      {content}
    </button>
  ) : (
    <a className={cn(className, "mt-[calc(var(--page-top)*-0.5)] mb-5")} href={href}>
      {content}
    </a>
  );
}
