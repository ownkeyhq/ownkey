export const barWidth = 8;
const segmentGap = 2;

export type SegmentBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  payload: Record<string, unknown>;
};

type SegmentShape =
  | { kind: "dot"; cx: number; cy: number; r: number }
  | { kind: "path"; d: string };

const amountOf = (payload: Record<string, unknown>, key: string) => {
  const value = payload[key];
  return typeof value === "number" ? value : 0;
};

export function segmentShape(
  { x, y, width, height, payload }: SegmentBox,
  key: string,
  order: readonly string[],
  gap = segmentGap,
): SegmentShape | null {
  if (!width) return null;
  const value = amountOf(payload, key);
  if (!value) {
    if (key !== order[0] || order.some((other) => amountOf(payload, other) !== 0)) return null;
    const r = Math.min(2, width / 2);
    return { kind: "dot", cx: x + width / 2, cy: y - r, r };
  }
  const sign = Math.sign(value);
  const index = order.indexOf(key);
  const sameSign = (other: string) => Math.sign(amountOf(payload, other)) === sign;
  const inner = order.slice(0, index).some(sameSign);
  const outer = !order.slice(index + 1).some(sameSign);
  let top = Math.min(y, y + height);
  let size = Math.abs(height);
  const cut = !inner ? 0 : outer ? gap : Math.min(gap, Math.max(0, size - 1));
  size -= cut;
  if (sign < 0) top += cut;
  if (outer && size < width) {
    if (sign > 0) top -= width - size;
    size = width;
  }
  if (size < 1) return null;
  const round = Math.min(width / 2, size / 2);
  const joined = gap === 0;
  const far = joined && !outer ? 0 : round;
  const near = joined && inner ? 0 : round;
  const [rt, rb] = sign > 0 ? [far, near] : [near, far];
  return { kind: "path", d: pill(x, top, width, size, rt, rb) };
}

function pill(x: number, top: number, width: number, height: number, rt: number, rb: number) {
  const right = x + width;
  const bottom = top + height;
  return `M${x},${top + rt}A${rt},${rt} 0 0 1 ${x + rt},${top}H${right - rt}A${rt},${rt} 0 0 1 ${right},${top + rt}V${bottom - rb}A${rb},${rb} 0 0 1 ${right - rb},${bottom}H${x + rb}A${rb},${rb} 0 0 1 ${x},${bottom - rb}Z`;
}

export function valueTicks(values: number[]) {
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const rough = Math.max((high - low) / 3, 1);
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = magnitude * ([1, 2, 5, 10].find((factor) => factor * magnitude >= rough) ?? 10);
  const first = Math.floor(low / step);
  const last = Math.max(Math.ceil(high / step), first + 1);
  return Array.from({ length: last - first + 1 }, (_, index) => (first + index) * step);
}
