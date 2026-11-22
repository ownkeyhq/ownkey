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
        <span className="after:content-['.']">{title}</span>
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

export function PageHead({ title, rest, actions, className }: PageHeadProps) {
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

export type Stat = { value: ReactNode; label: string; href?: string; hint?: ReactNode };

export function Stats({ items }: { items: readonly [Stat?, Stat?, Stat?, Stat?] }) {
  return (
    <dl className="ok-stats mb-(--gap-section) flex flex-wrap gap-x-16 gap-y-5 max-[760px]:mb-9 max-[760px]:gap-x-6">
      {items.map((item) =>
        item ? (
          <div
            key={item.label}
            className="flex min-w-0 flex-col max-[760px]:flex-[1_1_calc(50%-24px)]"
          >
            <dt className="order-2 mt-1.5 text-[13px] text-muted">{item.label}</dt>
            <dd className="order-1 text-(length:--stat-size) leading-[1.1] tracking-[-0.03em] tabular-nums max-[760px]:text-[28px]">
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
          </div>
        ) : null,
      )}
    </dl>
  );
}
