import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

type HeadingProps = {
  title: string;
  rest?: ReactNode;
  level?: 1 | 2;
  className?: string;
};

export function Heading({ title, rest, level = 1, className }: HeadingProps) {
  const Tag = level === 1 ? "h1" : "h2";
  return (
    <div className={cn("min-w-0", className)}>
      <Tag
        className={cn(
          "max-w-[880px] font-normal tracking-[-0.022em] text-pretty wrap-anywhere",
          level === 1
            ? "text-(length:--title-size) leading-[1.2] max-[760px]:text-2xl"
            : "text-[22px] leading-[1.25]",
        )}
      >
        <span className={title.trim() && "after:content-['.']"}>{title}</span>
        {rest ? <span className="ok-text-links text-muted"> {rest}</span> : null}
      </Tag>
    </div>
  );
}

type PageHeadProps = Omit<HeadingProps, "level"> & { actions?: ReactNode };

export function Page({ children, ...head }: PageHeadProps & { children?: ReactNode }) {
  return (
    <div className="mx-auto max-w-[calc(1120px+2*var(--page-pad))] px-(--page-pad) pt-(--page-top) pb-24 max-[760px]:[--page-pad:16px] max-[760px]:[--page-top:28px]">
      <PageHead {...head} />
      {children}
    </div>
  );
}

function PageHead({ title, rest, actions, className }: PageHeadProps) {
  return (
    <header
      className={cn(
        "ok-page-head flex flex-wrap items-start justify-between gap-x-8 gap-y-4",
        className,
      )}
    >
      <Heading title={title} rest={rest} className="flex-[1_1_360px]" />
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export type Stat = {
  value: ReactNode;
  label: string;
  href?: string;
  hint?: ReactNode;
  trend?: ReactNode;
};

/** Holds the place of a number and its sparkline until they load. */
export function loadingStat(label: string): Stat {
  return {
    label,
    value: (
      <span className="flex h-[33px] items-center max-[760px]:h-[26px]">
        <span className="h-3.5 w-2/3 rounded-full bg-well" />
      </span>
    ),
    trend: <span className="block h-8" />,
  };
}

export function Stats({
  items,
  compact = false,
}: {
  items: readonly [Stat?, Stat?, Stat?, Stat?];
  compact?: boolean;
}) {
  return (
    <dl
      className={cn(
        "ok-stats flex gap-px overflow-hidden rounded-frame border border-border bg-border",
        compact ? "mb-4" : "mb-(--gap-section) flex-wrap max-[760px]:mb-7",
      )}
    >
      {items.map((item) =>
        item ? (
          <div
            key={item.label}
            className={cn(
              "flex min-w-0 flex-col bg-bg",
              compact
                ? "flex-1 px-2.5 py-3 sm:px-3.5"
                : "flex-[1_1_160px] px-5 py-4 max-[760px]:flex-[1_1_45%] max-[760px]:px-3",
            )}
          >
            <dt className="order-2 mt-1.5 text-[13px] text-muted">{item.label}</dt>
            <dd
              className={cn(
                "order-1 leading-[1.1] tracking-[-0.03em] wrap-anywhere tabular-nums",
                compact ? "text-lg" : "text-(length:--stat-size) max-[760px]:text-2xl",
              )}
            >
              {item.href ? (
                <a href={item.href} className="hover:text-muted">
                  {item.value}
                </a>
              ) : (
                item.value
              )}
            </dd>
            {item.hint ? (
              <dd className="order-3 text-[13px] text-muted tabular-nums">{item.hint}</dd>
            ) : null}
            {item.trend ? <dd className="order-4 mt-auto min-w-0 pt-3">{item.trend}</dd> : null}
          </div>
        ) : null,
      )}
    </dl>
  );
}
