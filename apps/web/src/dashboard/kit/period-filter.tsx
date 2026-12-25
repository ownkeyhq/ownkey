import { oldestReportDay } from "@ownkey/core/report-buckets";
import { Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Popover } from "radix-ui";
import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { cn } from "../lib/utils.ts";
import {
  type Calendar,
  type CalendarView,
  canTurn,
  fitCalendar,
  markedDays,
  monthTitle,
  monthWeeks,
  openCalendar,
  pressKey,
  rangeTo,
  turnPage,
} from "./calendar.ts";
import { rowIntent } from "./intent.ts";
import {
  type Days,
  dayOf,
  formatDates,
  type Period,
  type PeriodSearch,
  periodDates,
  periods,
} from "./period.ts";
import { useSearchChoice } from "./search-choice.ts";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const longDay = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeZone: "UTC" });
const wideQuery = "(min-width: 760px)";

function subscribeToWidth(onChange: () => void) {
  const media = matchMedia(wideQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/**
 * The one period control: presets beside a calendar where two clicks make a range. A report covers
 * the last 30 days until another period is chosen, a list all time.
 */
export function PeriodFilter({ report, period, from, to }: PeriodSearch & { report: boolean }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const choice = useSearchChoice();
  const initial = report ? "30d" : "all";
  const custom = from !== undefined || to !== undefined;
  const current = custom ? undefined : (period ?? initial);
  const dates = periodDates({ period: current, from, to });
  const text = current === "all" ? "All time" : formatDates(dates.from, dates.to);
  const preset = choice((value: Period) => ({
    period: value === initial ? undefined : value,
    from: undefined,
    to: undefined,
  }));
  const range = choice((days: Days) => ({ period: undefined, ...days }));

  // Radix waits for the click, and by then the row under it has opened a drawer below this panel.
  useEffect(() => {
    if (!open) return;
    const close = ({ target }: PointerEvent) => {
      if (!(target instanceof Node)) return;
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={trigger}
        aria-label={`Period: ${text}`}
        className="inline-flex h-9 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-(--radius-pill) border border-border px-3 tabular-nums hover:bg-hover"
      >
        <span className="truncate">{text}</span>
        <ChevronDown size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          ref={panel}
          aria-label="Period"
          align="start"
          sideOffset={6}
          collisionPadding={16}
          className="z-50 grid max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-frame bg-frame shadow-raised-md outline-none max-[760px]:w-[min(320px,calc(100vw-32px))] min-[760px]:grid-cols-[176px_auto]"
          style={{ outline: "var(--raised-outline, none)" }}
          // The calendar puts the focus on the last day of the range.
          onOpenAutoFocus={(event) => event.preventDefault()}
          // A click outside keeps the focus only when it landed on another control.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (document.activeElement === document.body)
              trigger.current?.focus({ preventScroll: true });
          }}
        >
          <ul
            aria-label="Presets"
            className="grid content-start gap-px border-border p-2 max-[760px]:grid-cols-2 max-[760px]:border-b min-[760px]:border-r"
          >
            {periods.map(({ value, label }) => (
              <li key={value}>
                <button
                  type="button"
                  aria-pressed={value === current}
                  onClick={() => {
                    if (value !== current) preset.onChange(value);
                    setOpen(false);
                  }}
                  {...rowIntent(() => preset.onIntent(value))}
                  className="flex h-8 w-full cursor-pointer items-center justify-between gap-2 whitespace-nowrap rounded-(--radius-menu-item) px-2.5 text-left text-muted hover:bg-hover hover:text-fg focus-visible:outline-offset-0 aria-pressed:text-fg"
                >
                  {label}
                  {value === current ? (
                    <Check size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
          <Months
            shown={{ from: dates.from ?? oldestReportDay, to: dates.to ?? dayOf(Date.now()) }}
            onPick={(days) => {
              range.onChange(days);
              setOpen(false);
            }}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Months({ shown, onPick }: { shown: Days; onPick: (days: Days) => void }) {
  const wide = useSyncExternalStore(subscribeToWidth, () => matchMedia(wideQuery).matches);
  const view: CalendarView = {
    from: oldestReportDay,
    to: dayOf(Date.now()),
    months: wide ? 2 : 1,
  };
  const [opened, setCalendar] = useState(() => openCalendar(shown, view));
  const calendar = fitCalendar(opened, view);
  const box = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(true);
  const marked = markedDays(calendar, shown);

  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    const day = box.current?.querySelector<HTMLElement>(`[data-date="${calendar.focus}"]`);
    day?.focus({ preventScroll: true });
    // An opening panel has its place and height only in the next frame.
    requestAnimationFrame(() => day?.scrollIntoView({ block: "nearest" }));
  });

  function onKeyDown(event: KeyboardEvent) {
    if (!(event.target instanceof HTMLElement) || !event.target.dataset.date) return;
    const next = pressKey(calendar, event.key, view);
    if (!next) return;
    event.preventDefault();
    moveFocus.current = true;
    setCalendar(next);
  }

  function pick(date: string) {
    if (calendar.start === undefined)
      setCalendar({ ...calendar, start: date, hover: date, focus: date });
    else onPick(rangeTo(calendar.start, date));
  }

  const arrow = (by: -1 | 1) => {
    const Icon = by < 0 ? ChevronLeft : ChevronRight;
    return (
      <button
        type="button"
        aria-label={by < 0 ? "Previous month" : "Next month"}
        // Not `disabled`, which would drop the keyboard focus on reaching the last page.
        aria-disabled={!canTurn(calendar, by, view)}
        onClick={() => setCalendar(turnPage(calendar, by, view))}
        className={cn(
          "absolute top-2 grid size-8 cursor-pointer place-items-center rounded-full not-aria-disabled:hover:bg-hover aria-disabled:cursor-not-allowed aria-disabled:opacity-40",
          by < 0 ? "left-3" : "right-3",
        )}
      >
        <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
      </button>
    );
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: The arrow keys move between the days inside.
    <div
      ref={box}
      onKeyDown={onKeyDown}
      onPointerLeave={() => setCalendar({ ...calendar, hover: calendar.start })}
      className="relative flex justify-center gap-6 px-4 pt-2 pb-3"
    >
      {arrow(-1)}
      {[calendar.month, calendar.month + 1].slice(0, view.months).map((month) => (
        <Month
          key={month}
          month={month}
          focus={calendar.focus}
          marked={marked}
          view={view}
          onHover={(date) => {
            if (calendar.start !== undefined) setCalendar({ ...calendar, hover: date });
          }}
          onPick={pick}
        />
      ))}
      {arrow(1)}
    </div>
  );
}

function Month({
  month,
  focus,
  marked,
  view,
  onHover,
  onPick,
}: {
  month: number;
  focus: Calendar["focus"];
  marked: Days;
  view: CalendarView;
  onHover: (date: string) => void;
  onPick: (date: string) => void;
}) {
  const title = monthTitle(month);
  return (
    <div>
      <p className="grid h-8 place-items-center" aria-hidden="true">
        {title}
      </p>
      <table aria-label={title} className="border-collapse">
        <thead>
          <tr>
            {weekdays.map((day) => (
              <th key={day} scope="col" className="h-8 w-[34px] text-[12px] font-normal text-muted">
                {day}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {monthWeeks(month).map((week, row) => (
            <tr key={week[0]}>
              {row === 0 && week.length < 7 ? <td colSpan={7 - week.length} /> : null}
              {week.map((date) => {
                const end = date === marked.from || date === marked.to;
                return (
                  <td
                    key={date}
                    className={cn(
                      "p-0",
                      date >= marked.from && date <= marked.to && "bg-fg/10",
                      date === marked.from && "rounded-l-lg",
                      date === marked.to && "rounded-r-lg",
                    )}
                  >
                    <button
                      type="button"
                      data-date={date}
                      tabIndex={date === focus ? 0 : -1}
                      disabled={date < view.from || date > view.to}
                      aria-label={longDay.format(new Date(date))}
                      aria-pressed={end}
                      onPointerEnter={() => onHover(date)}
                      onClick={() => onPick(date)}
                      className={cn(
                        "grid size-[34px] scroll-my-2 cursor-pointer place-items-center rounded-lg text-[13px] tabular-nums disabled:cursor-not-allowed disabled:text-muted disabled:opacity-60",
                        end ? "bg-fg text-bg" : "enabled:hover:bg-fg/10",
                      )}
                    >
                      {Number(date.slice(8))}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
