import {
  createContext,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/utils.ts";
import {
  nearestIndex,
  type Point,
  popoverLeft,
  sparklineHeight,
  sparklineShape,
  sparklineWidth,
  stepIndex,
} from "./sparkline-math.ts";

type Shape = { label: string; points: Point[]; from: string; to: string; color: string };

const touchHoldMs = 1600;
const dayLabel = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

type Group = {
  date: string | null;
  hover: boolean;
  select: (date: string | null, hover?: boolean) => void;
  hold: () => void;
  holding: () => boolean;
};
const GroupContext = createContext<Group | null>(null);

export function SparklineGroup({ children }: { children: ReactNode }) {
  const [{ date, hover }, setSelection] = useState({ date: null as string | null, hover: false });
  const timer = useRef<number | undefined>(undefined);
  const selected = date !== null;

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!selected) return;
    const clear = () => setSelection({ date: null, hover: false });
    window.addEventListener("scroll", clear, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", clear, { capture: true });
  }, [selected]);

  const group = useMemo<Group>(
    () => ({
      date,
      hover,
      select: (next, hovering = false) => {
        window.clearTimeout(timer.current);
        timer.current = undefined;
        setSelection({ date: next, hover: hovering && next !== null });
      },
      hold: () => {
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          timer.current = undefined;
          setSelection({ date: null, hover: false });
        }, touchHoldMs);
      },
      holding: () => timer.current !== undefined,
    }),
    [date, hover],
  );
  return <GroupContext.Provider value={group}>{children}</GroupContext.Provider>;
}

export function Sparkline({
  points,
  from,
  to,
  color,
  stepDays,
  className,
  flat = false,
}: Omit<Shape, "label"> & { stepDays?: number; className?: string; flat?: boolean }) {
  const empty = points.length < 2 || points.every(({ value }) => value === 0);
  if (empty && !flat) return null;
  return (
    <svg
      aria-hidden="true"
      className={cn(
        "block h-6 w-24 shrink-0 forced-colors:[--sparkline-stroke:CanvasText]",
        className,
      )}
      viewBox={`0 0 ${sparklineWidth} ${sparklineHeight}`}
      preserveAspectRatio="none"
    >
      <path
        d={
          empty
            ? `M2,${sparklineHeight - 2} L${sparklineWidth - 2},${sparklineHeight - 2}`
            : sparklineShape(points, from, to, stepDays).path
        }
        fill="none"
        stroke={`var(--sparkline-stroke, ${empty ? "var(--border)" : color})`}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

export function LinkedSparkline({
  format,
  ...shape
}: Shape & { format: (value: number, date: string) => string }) {
  const group = useContext(GroupContext);
  const box = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  if (!group) throw new Error("LinkedSparkline needs a SparklineGroup");
  const { label, points, from, to, color } = shape;
  if (points.length < 2) return null;

  const { path, xs, ys } = sparklineShape(points, from, to);
  const found = group.date === null ? -1 : points.findIndex(({ date }) => date === group.date);
  const active = found === -1 ? null : found;
  const point = active === null ? undefined : points[active];
  const x = active === null ? 0 : (xs[active] ?? 0) / sparklineWidth;
  const y = active === null ? 0 : (ys[active] ?? 0) / sparklineHeight;
  const value = point ? format(point.value, point.date) : "";
  const reading = point ? `${dayLabel.format(new Date(point.date))}: ${value}` : "";

  function pick(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.target as Node)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const index = nearestIndex(xs, ((event.clientX - rect.left) / rect.width) * sparklineWidth);
    const hovering = event.pointerType !== "touch" && event.buttons === 0;
    group?.select(index === null ? null : (points[index]?.date ?? null), hovering);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = stepIndex(event.key, active, points.length - 1);
    if (next === undefined) return;
    event.preventDefault();
    group?.select(next === null ? null : (points[next]?.date ?? null));
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups form controls, not a chart.
    <div
      ref={box}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: arrow keys read daily values.
      tabIndex={0}
      role="group"
      aria-label={`${label}. Use the left and right arrow keys to read daily values.`}
      className="relative touch-pan-y select-none"
      onPointerDown={pick}
      onPointerMove={pick}
      onPointerLeave={(event) => {
        if (event.pointerType === "touch") return;
        if (event.pointerType === "pen" && group.holding()) return;
        group.select(null);
      }}
      onPointerUp={(event) => {
        if (event.pointerType !== "mouse") group.hold();
      }}
      onPointerCancel={() => group.select(null)}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        group.select(null);
      }}
      onKeyDown={onKeyDown}
    >
      <svg
        aria-hidden="true"
        className="block h-8 w-full forced-colors:[--sparkline-stroke:CanvasText]"
        viewBox={`0 0 ${sparklineWidth} ${sparklineHeight}`}
        preserveAspectRatio="none"
      >
        <path
          d={path}
          fill="none"
          stroke={`var(--sparkline-stroke, ${color})`}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {point ? (
        <>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 w-px -translate-x-1/2 bg-muted/50"
            style={{ left: `${x * 100}%` }}
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute size-[11px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-bg forced-colors:border-[Canvas] forced-colors:bg-[CanvasText]"
            style={{ left: `${x * 100}%`, top: `${y * 100}%`, background: color }}
          />
          <Popover
            anchor={box}
            x={x}
            interactive={group.hover}
            date={dayLabel.format(new Date(point.date))}
          >
            {value}
          </Popover>
        </>
      ) : null}
      <span className="sr-only" role="status">
        {focused ? reading : ""}
      </span>
    </div>
  );
}

function Popover({
  anchor,
  x,
  interactive,
  date,
  children,
}: {
  anchor: RefObject<HTMLDivElement | null>;
  x: number;
  interactive: boolean;
  date: string;
  children: ReactNode;
}) {
  const own = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; above: boolean } | null>(null);

  useLayoutEffect(() => {
    const target = anchor.current?.getBoundingClientRect();
    const size = own.current?.getBoundingClientRect();
    if (!target || !size) return;
    const above = target.top - size.height >= 8;
    const left = popoverLeft(target.left + x * target.width, size.width, window.innerWidth);
    const top = above ? target.top - size.height : target.bottom;
    setPlace((current) =>
      current?.left === left && current.top === top ? current : { left, top, above },
    );
  });

  return createPortal(
    <div
      ref={own}
      aria-hidden="true"
      className={cn(
        "fixed z-[60]",
        place?.above === false ? "pt-2" : "pb-2",
        !interactive && "pointer-events-none",
      )}
      style={
        place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: "hidden" }
      }
    >
      <div className="grid gap-0.5 rounded-input bg-frame px-2.5 py-1.5 text-[13px] whitespace-nowrap shadow-raised-md">
        <span className="text-[12px] text-muted">{date}</span>
        <span className="text-fg tabular-nums">{children}</span>
      </div>
    </div>,
    document.body,
  );
}
