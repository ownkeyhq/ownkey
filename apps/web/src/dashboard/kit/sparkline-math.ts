export type Point = { date: string; value: number };

const dayMs = 86_400_000;
export const sparklineWidth = 140;
export const sparklineHeight = 32;

// Points are placed by date, so a missing day breaks the line instead of stretching it.
export function sparklineShape(points: readonly Point[], from: string, to: string) {
  const start = Date.parse(from.slice(0, 10));
  const span = Math.max(dayMs, Date.parse(to.slice(0, 10)) - start);
  const values = points.map(({ value }) => value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const xs = points.map(({ date }) => 2 + ((Date.parse(date) - start) / span) * 136);
  const ys = values.map((value) => (max === min ? 16 : 30 - ((value - min) / (max - min)) * 28));
  const commands = [];
  let previous = -Infinity;
  for (const [index, { date }] of points.entries()) {
    const day = Date.parse(date);
    const coordinate = `${xs[index]?.toFixed(2)},${ys[index]?.toFixed(2)}`;
    if (day - previous > dayMs) commands.push(`M${coordinate}`);
    commands.push(`L${coordinate}`);
    previous = day;
  }
  return { path: commands.join(" "), xs, ys };
}

export function nearestIndex(xs: readonly number[], x: number): number | null {
  let best: number | null = null;
  for (const [index, at] of xs.entries()) {
    if (best === null || Math.abs(at - x) < Math.abs((xs[best] ?? 0) - x)) best = index;
  }
  return best;
}

// undefined: the key does nothing here; null: the selection clears.
export function stepIndex(key: string, current: number | null, last: number) {
  switch (key) {
    case "ArrowLeft":
      return current === null ? last : Math.max(0, current - 1);
    case "ArrowRight":
      return current === null ? last : Math.min(last, current + 1);
    case "Home":
      return 0;
    case "End":
      return last;
    case "Escape":
      return current === null ? undefined : null;
    default:
      return undefined;
  }
}

// The left edge of a popover centered on the anchor, kept inside the viewport.
export function popoverLeft(anchor: number, width: number, viewport: number, margin = 8) {
  return Math.max(margin, Math.min(anchor - width / 2, viewport - margin - width));
}
