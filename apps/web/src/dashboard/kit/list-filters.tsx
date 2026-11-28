import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export const dateSortOptions = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
] as const;

export const wrapSearch = "max-[760px]:[&>label]:flex-[1_1_100%]";

export function ListFilters({
  children,
  sort,
  className,
}: {
  children?: ReactNode;
  sort?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mb-4 flex flex-wrap items-start gap-2", className)}>
      {children}
      {sort ? <div className="ml-auto min-w-0">{sort}</div> : null}
    </div>
  );
}
