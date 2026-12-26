import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import { Tooltip } from "./tooltip.tsx";

export function Empty({
  title,
  children,
  text,
  action,
}: {
  title: string;
  children?: ReactNode;
  text?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="border-t border-border py-8">
      <p className="font-medium">{title}</p>
      {text || children || action ? (
        <div className="ok-text-links mt-1 grid max-w-[560px] justify-items-start gap-4 text-muted">
          {text ? <p>{text}</p> : null}
          {children}
          {action}
        </div>
      ) : null}
    </div>
  );
}

export function Facts({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="grid grid-cols-[repeat(auto-fill,minmax(var(--fact-width,150px),1fr))] gap-x-8 gap-y-5 max-[760px]:grid-cols-2 max-[760px]:gap-4">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt className="text-[13px] text-muted">{label}</dt>
          <dd className="mt-0.5 wrap-anywhere tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Ends the word of a small ghost button on the edge of its row. */
export const rowEdge = "-mr-[13px]";

export type Row = { label: string; value: ReactNode; action?: ReactNode; help?: string };

export function Rows({ items }: { items: readonly Row[] }) {
  return (
    <dl className="ok-text-links">
      {items.map(({ label, value, action, help }) => (
        <div
          key={label}
          className="grid grid-cols-[var(--row-label-width,200px)_minmax(0,1fr)_auto] items-baseline gap-x-6 gap-y-1 border-b border-border py-3 max-[760px]:grid-cols-[minmax(0,1fr)_auto]"
        >
          <dt className="min-w-0 wrap-anywhere text-muted max-[760px]:col-start-1">
            {label}
            {help ? <Truncate className="mt-0.5 text-[13px]">{help}</Truncate> : null}
          </dt>
          <dd className="min-w-0 wrap-anywhere max-[760px]:col-start-1">{value}</dd>
          {action ? (
            <dd className="min-w-0 wrap-anywhere max-[760px]:col-start-2 max-[760px]:row-span-2 max-[760px]:row-start-1 max-[760px]:self-center">
              {action}
            </dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

export function Section({
  title,
  aside,
  children,
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="ok-section max-[760px]:[--gap-section:36px]">
      <div className="mb-2 flex items-baseline justify-between gap-4">
        <h2 className="text-[15px] leading-[1.5] font-medium tracking-[-0.005em]">{title}</h2>
        {aside ? <div className="ok-text-links text-[13px] text-muted">{aside}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Truncate({
  children,
  title,
  className,
}: {
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  return (
    <Tooltip content={title ?? (typeof children === "string" ? children : undefined)} overflowOnly>
      <span className={cn("block min-w-0 truncate", className)}>{children}</span>
    </Tooltip>
  );
}

export function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono text-[0.93em]">{children}</span>;
}

export function count(n: number, one: string, many = `${one}s`) {
  return `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
}
