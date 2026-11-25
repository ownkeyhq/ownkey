import { ChevronDown, ChevronRight } from "lucide-react";
import {
  Fragment,
  type Key,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useState,
} from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";

export type TableColumn = { key: Key; label: ReactNode; className?: string; wide?: boolean };
type TableCells = { key: Key; cells: readonly ReactNode[]; title?: string };
export type TableRow = TableCells & { related?: readonly TableCells[] } & (
    | { onOpen?: never; disclosure?: never }
    | { onOpen: () => void; disclosure?: { expanded: boolean; content: ReactNode } }
  );

function clearRowPress(event: PointerEvent<HTMLElement>) {
  if (event.isPrimary) delete event.currentTarget.dataset.pressed;
}

// Chromium can retain :active after a touch opens a drawer.
export const rowPress = {
  onPointerDown(event: PointerEvent<HTMLElement>) {
    if (event.pointerType === "touch" && event.isPrimary) {
      event.currentTarget.dataset.pressed = "";
    }
  },
  onPointerUp: clearRowPress,
  onPointerCancel: clearRowPress,
  onPointerLeave: clearRowPress,
  onLostPointerCapture: clearRowPress,
};

type TableGroup = { key: Key; label: ReactNode; rows: readonly TableRow[] };

export function Table({
  head,
  rows = [],
  groups,
  chevron = false,
  quiet = false,
  hideHead = false,
  openColumn = head[0]?.key,
}: {
  head: readonly TableColumn[];
  chevron?: boolean;
  quiet?: boolean;
  hideHead?: boolean;
  openColumn?: Key;
} & (
  | { rows: readonly TableRow[]; groups?: never }
  | { rows?: never; groups: readonly TableGroup[] }
)) {
  const interactive = (groups?.flatMap((group) => group.rows) ?? rows).some(
    (row) => row.onOpen !== undefined,
  );
  const grouped = rows.some((row) => row.related?.length);

  function renderRow({ key, cells, title, onOpen, disclosure, related }: TableRow) {
    const Chevron = disclosure?.expanded ? ChevronDown : ChevronRight;
    function openFromTooltip(event: MouseEvent<HTMLTableRowElement>) {
      if (
        event.target instanceof Element &&
        event.target.closest("[data-row-tooltip]") &&
        !event.target.closest("button, a")
      ) {
        onOpen?.();
      }
    }

    return (
      <Fragment key={key}>
        <tr
          title={title}
          className={cn("relative", onOpen && "ok-action-row")}
          onClickCapture={onOpen ? openFromTooltip : undefined}
        >
          {head.map(({ key, className, wide }, index) => (
            <td
              key={key}
              className={cn(
                "border-b py-(--row-pad) pr-4 align-top last:pr-0",
                wide ? "max-w-[320px] max-[760px]:max-w-[160px]" : "whitespace-nowrap",
                className,
              )}
            >
              {key === openColumn && onOpen ? (
                <button
                  type="button"
                  onClick={onOpen}
                  {...rowPress}
                  aria-expanded={disclosure?.expanded}
                  className="ok-row-link block w-full min-w-0 cursor-pointer text-left font-medium"
                >
                  {cells[index]}
                </button>
              ) : (
                cells[index]
              )}
            </td>
          ))}
          {chevron ? (
            <td
              className="ok-row-chevron w-[1%] border-b py-(--row-pad) pl-2 align-top text-muted"
              aria-hidden="true"
            >
              {onOpen ? <Chevron size={14} strokeWidth={1.5} className="mt-[3px]" /> : null}
            </td>
          ) : null}
        </tr>
        {related?.map((row) => renderRow(row))}
        {disclosure?.expanded ? (
          <tr>
            <td colSpan={head.length + Number(chevron)} className="border-b py-4">
              {disclosure.content}
            </td>
          </tr>
        ) : null}
      </Fragment>
    );
  }

  return (
    <div className={cn("overflow-x-auto", interactive ? "ok-table-bleed" : "max-w-full")}>
      <table
        className={cn(
          "ok-table w-full border-separate border-spacing-0",
          quiet && "ok-table-quiet",
        )}
      >
        <thead>
          <tr>
            {head.map(({ key, label, className }) => (
              <th
                key={key}
                scope="col"
                className={cn(
                  !hideHead &&
                    "border-b pr-4 pb-2 text-left text-[13px] font-normal whitespace-nowrap text-muted last:pr-0",
                  className,
                )}
              >
                {hideHead ? <span className="sr-only">{label}</span> : label}
              </th>
            ))}
            {chevron ? (
              <th scope="col" className={hideHead ? undefined : "relative border-b"}>
                <span className="sr-only">Open</span>
              </th>
            ) : null}
          </tr>
        </thead>
        {groups ? (
          groups.map((group, index) => (
            <tbody key={group.key}>
              <tr>
                <th
                  scope="rowgroup"
                  colSpan={head.length + Number(chevron)}
                  className={cn("pb-1 text-left font-medium", index === 0 ? "pt-2" : "pt-6")}
                >
                  {group.label}
                </th>
              </tr>
              {group.rows.map(renderRow)}
            </tbody>
          ))
        ) : grouped ? (
          rows.map((row) => (
            <tbody
              key={row.key}
              className={cn(row.related?.length && row.onOpen && "ok-row-group")}
            >
              {renderRow(row)}
            </tbody>
          ))
        ) : (
          <tbody>{rows.map(renderRow)}</tbody>
        )}
      </table>
    </div>
  );
}

export function ShowMore<T>({
  items,
  limit,
  children,
}: {
  items: readonly T[];
  limit: number;
  children: (visible: readonly T[]) => ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      {children(expanded ? items : items.slice(0, limit))}
      {!expanded && items.length > limit ? (
        <div className="mt-4 flex items-center justify-between gap-4 text-[13px]">
          <span className="text-muted">
            Showing {limit.toLocaleString("en")} of {items.length.toLocaleString("en")}
          </span>
          <Button size="sm" onClick={() => setExpanded(true)}>
            Show all {items.length.toLocaleString("en")}
          </Button>
        </div>
      ) : null}
    </>
  );
}
