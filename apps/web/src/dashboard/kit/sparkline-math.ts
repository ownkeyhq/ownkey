export type Point = { date: string; value: number };

const dayMs = 86_400_000;
export const sparklineWidth = 140;
export const sparklineHeight = 32;

export function sparklineShape(points: readonly Point[], from: string, to: string, stepDays = 1) {
  const start = Date.parse(from.slice(0, 10));
  const span = Math.max(dayMs, Date.parse(to.slice(0, 10)) - start);
  const values = points.map(({ value }) => value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const xs = points.map(({ date }) => 2 + ((Date.parse(date) - start) / span) * 136);
  const ys = values.map((value) => (max === min ? 16 : 30 - ((value - min) / (max - min)) * 28));
  const runs: number[][] = [];
  let previous = -Infinity;
  for (const [index, { date }] of points.entries()) {
    const day = Date.parse(date);
    if (day - previous > stepDays * dayMs) runs.push([]);
    runs.at(-1)?.push(index);
    previous = day;
  }
  const path = runs
    .map((run) =>
      monotonePath(
        run.map((index) => xs[index] ?? 0),
        run.map((index) => ys[index] ?? 0),
      ),
    )
    .join(" ");
  return { path, xs, ys };
}

function monotoneTangents(xs: readonly number[], ys: readonly number[]) {
  const n = xs.length;
  const secant = (i: number) => {
    const h = (xs[i + 1] ?? 0) - (xs[i] ?? 0);
    return h ? ((ys[i + 1] ?? 0) - (ys[i] ?? 0)) / h : 0;
  };
  const t = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const s0 = secant(i - 1);
    const s1 = secant(i);
    const h0 = (xs[i] ?? 0) - (xs[i - 1] ?? 0);
    const h1 = (xs[i + 1] ?? 0) - (xs[i] ?? 0);
    const p = (s0 * h1 + s1 * h0) / (h0 + h1);
    t[i] =
      s0 * s1 <= 0
        ? 0
        : (Math.sign(s0) + Math.sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(p));
  }
  if (n === 2) {
    t[0] = secant(0);
    t[1] = secant(0);
  } else if (n > 2) {
    t[0] = (3 * secant(0) - (t[1] ?? 0)) / 2;
    t[n - 1] = (3 * secant(n - 2) - (t[n - 2] ?? 0)) / 2;
  }
  return t;
}

function monotonePath(xs: readonly number[], ys: readonly number[]) {
  const f = (value: number | undefined) => (value ?? 0).toFixed(2);
  const start = `M${f(xs[0])},${f(ys[0])}`;
  if (xs.length === 1) return `${start} L${f(xs[0])},${f(ys[0])}`;
  const t = monotoneTangents(xs, ys);
  const parts = [start];
  for (let i = 0; i < xs.length - 1; i++) {
    const x0 = xs[i] ?? 0;
    const x1 = xs[i + 1] ?? 0;
    const dx = (x1 - x0) / 3;
    const c1 = `${f(x0 + dx)},${f((ys[i] ?? 0) + dx * (t[i] ?? 0))}`;
    const c2 = `${f(x1 - dx)},${f((ys[i + 1] ?? 0) - dx * (t[i + 1] ?? 0))}`;
    parts.push(`C${c1} ${c2} ${f(x1)},${f(ys[i + 1])}`);
  }
  return parts.join(" ");
}

export function trailingAverage(points: readonly Point[], days = 7): Point[] {
  let first = 0;
  let sum = 0;
  return points.map(({ date, value }, index) => {
    sum += value;
    const since = Date.parse(date) - days * dayMs;
    while (Date.parse(points[first]?.date ?? date) <= since) sum -= points[first++]?.value ?? 0;
    return { date, value: sum / (index - first + 1) };
  });
}

export function nearestIndex(xs: readonly number[], x: number): number | null {
  let best: number | null = null;
  for (const [index, at] of xs.entries()) {
    if (best === null || Math.abs(at - x) < Math.abs((xs[best] ?? 0) - x)) best = index;
  }
  return best;
}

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

export function popoverLeft(anchor: number, width: number, viewport: number, margin = 8) {
  return Math.max(margin, Math.min(anchor - width / 2, viewport - margin - width));
}
