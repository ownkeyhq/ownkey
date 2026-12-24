export type Point = { date: string; value: number };

const dayMs = 86_400_000;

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
