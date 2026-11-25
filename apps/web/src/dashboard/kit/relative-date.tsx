import { formatDateTime } from "../../shared/format.ts";
import { Tooltip } from "./tooltip.tsx";

const units = [
  [12 * 30 * 86400, "y"],
  [30 * 86400, "mo"],
  [7 * 86400, "w"],
  [86400, "d"],
  [3600, "h"],
  [60, "m"],
] as const;

export function RelativeDate({
  value,
  prefix,
  lastSeen,
  focusable = true,
}: {
  value: string;
  prefix?: string;
  lastSeen?: string;
  focusable?: boolean;
}) {
  const elapsed = Math.max(0, (Date.now() - Date.parse(value)) / 1000);
  const unit = units.find(([seconds]) => elapsed >= seconds);
  const absolute = formatDateTime(value);
  const detail = lastSeen
    ? `Activated ${absolute} · Last seen ${formatDateTime(lastSeen)}`
    : absolute;
  return (
    <Tooltip content={detail}>
      <time dateTime={value} tabIndex={focusable ? 0 : undefined}>
        {prefix ? `${prefix} ` : null}
        <span aria-hidden="true">
          {unit ? `${Math.floor(elapsed / unit[0])}${unit[1]} ago` : "just now"}
        </span>
        <span className="sr-only">
          {lastSeen ? `${absolute}. Last seen ${formatDateTime(lastSeen)}` : absolute}
        </span>
      </time>
    </Tooltip>
  );
}
