type Point = { date: string; value: number };

const dayMs = 86_400_000;

export function Sparkline({
  label,
  points,
  from,
  to,
  color,
}: {
  label: string;
  points: Point[];
  from: string;
  to: string;
  color: string;
}) {
  if (points.length < 2) return null;
  const start = Date.parse(from.slice(0, 10));
  const span = Math.max(dayMs, Date.parse(to.slice(0, 10)) - start);
  const values = points.map(({ value }) => value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const commands = [];
  let previous = -Infinity;
  for (const { date, value } of points) {
    const day = Date.parse(date);
    const x = 2 + ((day - start) / span) * 136;
    const y = max === min ? 16 : 30 - ((value - min) / (max - min)) * 28;
    const coordinate = `${x.toFixed(2)},${y.toFixed(2)}`;
    if (day - previous > dayMs) commands.push(`M${coordinate}`);
    commands.push(`L${coordinate}`);
    previous = day;
  }

  return (
    <svg
      role="img"
      aria-label={label}
      className="block h-8 w-full forced-colors:[--sparkline-stroke:CanvasText]"
      viewBox="0 0 140 32"
      preserveAspectRatio="none"
    >
      <path
        d={commands.join(" ")}
        fill="none"
        stroke={`var(--sparkline-stroke, ${color})`}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
