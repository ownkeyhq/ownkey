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

function Line({ path, color }: { path: string; color: string }) {
  return (
    <path
      d={path}
      fill="none"
      stroke={`var(--sparkline-stroke, ${color})`}
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      vectorEffect="non-scaling-stroke"
    />
  );
}

const svgClass = "block h-8 w-full forced-colors:[--sparkline-stroke:CanvasText]";
const viewBox = `0 0 ${sparklineWidth} ${sparklineHeight}`;

export function Sparkline({ label, points, from, to, color }: Shape) {
  if (points.length < 2) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      className={svgClass}
      viewBox={viewBox}
      preserveAspectRatio="none"
    >
      <Line path={sparklineShape(points, from, to).path} color={color} />
    </svg>
  );
}

type Group = { date: string | null; select: (date: string | null) => void; hold: () => void };
const GroupContext = createContext<Group | null>(null);

export function SparklineGroup({ children }: { children: ReactNode }) {
  const [date, setDate] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const selected = date !== null;

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!selected) return;
    const clear = () => setDate(null);
    window.addEventListener("scroll", clear, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", clear, { capture: true });
  }, [selected]);

  const group = useMemo<Group>(
    () => ({
      date,
      select: (next) => {
        window.clearTimeout(timer.current);
        setDate(next);
      },
      hold: () => {
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setDate(null), touchHoldMs);
      },
    }),
    [date],
  );
  return <GroupContext.Provider value={group}>{children}</GroupContext.Provider>;
}

export function LinkedSparkline({
  format,
  ...shape
}: Shape & { format: (value: number) => string }) {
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
  const reading = point ? `${dayLabel.format(new Date(point.date))}: ${format(point.value)}` : "";

  function pick(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const index = nearestIndex(xs, ((event.clientX - rect.left) / rect.width) * sparklineWidth);
    group?.select(index === null ? null : (points[index]?.date ?? null));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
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
        if (event.pointerType === "mouse") group.select(null);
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
      <svg aria-hidden="true" className={svgClass} viewBox={viewBox} preserveAspectRatio="none">
        <Line path={path} color={color} />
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
          <Popover anchor={box} x={x} date={dayLabel.format(new Date(point.date))}>
            {format(point.value)}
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
  date,
  children,
}: {
  anchor: RefObject<HTMLDivElement | null>;
  x: number;
  date: string;
  children: ReactNode;
}) {
  const own = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const target = anchor.current?.getBoundingClientRect();
    const size = own.current?.getBoundingClientRect();
    if (!target || !size) return;
    const above = target.top - 8 - size.height;
    const left = popoverLeft(target.left + x * target.width, size.width, window.innerWidth);
    const top = above >= 8 ? above : target.bottom + 8;
    setPlace((current) =>
      current?.left === left && current.top === top ? current : { left, top },
    );
  });

  return createPortal(
    <div
      ref={own}
      aria-hidden="true"
      className="pointer-events-none fixed z-[60] grid gap-0.5 rounded-input bg-frame px-2.5 py-1.5 text-[13px] whitespace-nowrap shadow-raised-md"
      style={place ?? { left: 0, top: 0, visibility: "hidden" }}
    >
      <span className="text-[12px] text-muted">{date}</span>
      <span className="text-fg tabular-nums">{children}</span>
    </div>,
    document.body,
  );
}
