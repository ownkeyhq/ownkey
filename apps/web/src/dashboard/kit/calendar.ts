import { type Days, dayOf } from "./period.ts";

/**
 * An open calendar. `month` is the first one it shows, `focus` the day the keyboard is on, `start`
 * the end a first click fixed, and `hover` where the range would end now.
 */
export type Calendar = {
  month: number;
  focus: string;
  start?: string | undefined;
  hover?: string | undefined;
};
/** How many months stand side by side, and the days that can be picked. */
export type CalendarView = Days & { months: number };

/** Months counted from year 0, so the next one is always one more. */
function monthOf(date: string) {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

function dayIn(month: number, day: number) {
  return dayOf(Date.UTC(Math.floor(month / 12), month % 12, day));
}

const title = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

export function monthTitle(month: number) {
  return title.format(new Date(dayIn(month, 1)));
}

/** The days of a month in rows from Monday. The first row starts on the 1st. */
export function monthWeeks(month: number) {
  const weeks: string[][] = [];
  for (let day = 1; monthOf(dayIn(month, day)) === month; day++) {
    const date = dayIn(month, day);
    if (day === 1 || new Date(date).getUTCDay() === 1) weeks.push([date]);
    else weeks.at(-1)?.push(date);
  }
  return weeks;
}

function clamp(date: string, { from, to }: Days) {
  return date < from ? from : date > to ? to : date;
}

export function openCalendar(shown: Days, view: CalendarView): Calendar {
  const focus = clamp(shown.to, view);
  return { month: monthOf(focus) - view.months + 1, focus };
}

/** Turns the pages only when the day the keyboard is on is on none of them. */
export function fitCalendar(calendar: Calendar, view: CalendarView): Calendar {
  const at = monthOf(calendar.focus);
  const last = monthOf(view.to) - view.months + 1;
  const month = Math.min(at, last, Math.max(calendar.month, at - view.months + 1));
  return { ...calendar, month };
}

function focusOn(calendar: Calendar, date: string, view: CalendarView): Calendar {
  const focus = clamp(date, view);
  return fitCalendar({ ...calendar, focus, hover: calendar.start && focus }, view);
}

function monthsLater(date: string, months: number) {
  const month = monthOf(date) + months;
  const last = Number(dayIn(month + 1, 0).slice(8));
  return dayIn(month, Math.min(Number(date.slice(8)), last));
}

/** Where a key takes the keyboard, or nothing for a key the calendar has no use for. */
export function pressKey(calendar: Calendar, key: string, view: CalendarView) {
  const day = (days: number) => dayOf(Date.parse(calendar.focus), days);
  const dates: Record<string, () => string> = {
    ArrowLeft: () => day(-1),
    ArrowRight: () => day(1),
    ArrowUp: () => day(-7),
    ArrowDown: () => day(7),
    PageUp: () => monthsLater(calendar.focus, -1),
    PageDown: () => monthsLater(calendar.focus, 1),
  };
  const date = dates[key]?.();
  return date === undefined ? undefined : focusOn(calendar, date, view);
}

export function canTurn({ month }: Calendar, by: -1 | 1, view: CalendarView) {
  return by < 0 ? month > monthOf(view.from) : month + view.months - 1 < monthOf(view.to);
}

export function turnPage(calendar: Calendar, by: -1 | 1, view: CalendarView): Calendar {
  if (!canTurn(calendar, by, view)) return calendar;
  const focus = clamp(monthsLater(calendar.focus, by), view);
  return { ...calendar, month: calendar.month + by, focus, hover: calendar.start && focus };
}

/** The range from the first click to a day, in whichever order they came. */
export function rangeTo(start: string, date: string): Days {
  return date < start ? { from: date, to: start } : { from: start, to: date };
}

/** The days to mark: the range on the page, or the one being picked. */
export function markedDays({ start, hover }: Calendar, shown: Days) {
  return start === undefined ? shown : rangeTo(start, hover ?? start);
}
