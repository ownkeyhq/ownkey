import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  fitCalendar,
  markedDays,
  monthWeeks,
  openCalendar,
  pressKey,
  rangeTo,
  turnPage,
} from "../src/dashboard/kit/calendar.ts";
import {
  type Days,
  formatDay,
  type Period,
  periodDates,
  periodSearch,
  periods,
  reportPeriod,
} from "../src/dashboard/kit/period.ts";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T12:00:00Z") }));
afterEach(() => vi.useRealTimers());

const dates = (from?: string, to?: string) => ({ from, to });

test.each([true, false])("puts reversed dates in order (report: %s)", (report) => {
  expect(periodSearch(dates("2026-11-30", "2026-11-01"), report)).toEqual(
    dates("2026-11-01", "2026-11-30"),
  );
});

test.each([
  dates("2026-12-26", "2026-12-27"),
  dates("2026-12-01", "2026-12-26"),
  dates("1999-12-31", "2026-12-01"),
  dates("2026-02-30", "2026-03-01"),
  dates("junk", "2026-12-01"),
  dates("2026-09-01"),
])("a report ignores the dates %o and keeps its period", (range) => {
  expect(periodSearch({ ...range, period: "12m" }, true)).toEqual({ period: "12m" });
});

test.each([dates("2027-01-01"), dates("2026-09-01")])(
  "a list keeps the dates %o instead of showing all time",
  (range) => {
    expect(periodSearch(range, false)).toEqual(range);
  },
);

test("every period covers the days its name says", () => {
  const covered = Object.fromEntries(
    periods.map(({ value }) => {
      const { from, to } = periodDates({ period: value });
      return [value, [from, to]];
    }),
  );
  expect(covered).toEqual({
    "7d": ["2026-12-19", "2026-12-25"],
    "30d": ["2026-11-26", "2026-12-25"],
    "90d": ["2026-09-27", "2026-12-25"],
    "12m": ["2025-12-26", "2026-12-25"],
    mtd: ["2026-12-01", "2026-12-25"],
    last_month: ["2026-11-01", "2026-11-30"],
    qtd: ["2026-10-01", "2026-12-25"],
    ytd: ["2026-01-01", "2026-12-25"],
    last_year: ["2025-01-01", "2025-12-31"],
    all: [undefined, "2026-12-25"],
  });
});

test.each([
  ["2027-01-31T12:00:00Z", "last_month", "2026-12-01", "2026-12-31"],
  ["2028-03-31T12:00:00Z", "last_month", "2028-02-01", "2028-02-29"],
  ["2026-12-01T00:00:00Z", "mtd", "2026-12-01", "2026-12-01"],
  ["2027-01-01T00:00:00Z", "qtd", "2027-01-01", "2027-01-01"],
  ["2026-05-31T23:59:59Z", "qtd", "2026-04-01", "2026-05-31"],
] as [string, Period, string, string][])("at %s %s runs from %s to %s", (now, period, from, to) => {
  vi.setSystemTime(now);
  expect(periodDates({ period })).toEqual({ from, to });
});

test("a report covers the last 30 days until a period is chosen", () => {
  expect(reportPeriod({})).toEqual({ period: "30d" });
  expect(reportPeriod({ period: "12m" })).toEqual({ period: "12m" });
  expect(reportPeriod({ period: "all" })).toEqual({ period: "all" });
  expect(reportPeriod({ period: "mtd" })).toEqual(dates("2026-12-01", "2026-12-25"));
  expect(reportPeriod(dates("2026-11-02", "2026-11-05"))).toEqual(
    dates("2026-11-02", "2026-11-05"),
  );
});

test("a day carries its year unless it is this one", () => {
  expect([formatDay("2026-11-30"), formatDay("2025-12-31T23:59:59.999Z")]).toEqual([
    "30 Nov",
    "31 Dec 2025",
  ]);
});

const view = { from: "2000-01-01", to: "2026-12-25", months: 2 };
const month = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;

test("lays a month out from Monday", () => {
  const november = monthWeeks(month("2026-11"));
  expect(november[0]).toEqual(["2026-11-01"]);
  expect(november[1]?.[0]).toBe("2026-11-02");
  expect(november.at(-1)).toEqual(["2026-11-30"]);
  expect(monthWeeks(month("2028-02")).flat()).toHaveLength(29);
});

test("opens on the last days of the range and never past this month", () => {
  const shown = { from: "2026-09-01", to: "2026-10-20" };
  expect(openCalendar(shown, view)).toEqual({ month: month("2026-09"), focus: "2026-10-20" });
  expect(openCalendar(shown, { ...view, months: 1 }).month).toBe(month("2026-10"));
  const open = openCalendar({ from: "2026-12-01", to: "2026-12-25" }, view);
  expect(turnPage(open, 1, view)).toBe(open);
  expect(turnPage(open, -1, view)).toMatchObject({
    month: month("2026-10"),
    focus: "2026-11-25",
  });
});

test("the keyboard moves by days, weeks and months, and stops at today", () => {
  const at = (focus: string) => ({ month: month("2026-11"), focus });
  expect(pressKey(at("2026-12-20"), "ArrowDown", view)?.focus).toBe("2026-12-25");
  expect(pressKey(at("2026-12-01"), "ArrowLeft", view)).toMatchObject(at("2026-11-30"));
  expect(pressKey(at("2026-11-03"), "ArrowUp", view)).toMatchObject({
    month: month("2026-10"),
    focus: "2026-10-27",
  });
  expect(pressKey(at("2026-12-31"), "PageUp", view)?.focus).toBe("2026-11-30");
  expect(pressKey(at("2026-12-20"), "Tab", view)).toBeUndefined();
});

test("keeps the focused day in sight when the window changes how many months fit", () => {
  const open = openCalendar({ from: "2026-12-01", to: "2026-12-25" }, view);
  const narrow = fitCalendar(open, { ...view, months: 1 });
  expect(narrow).toMatchObject({ month: month("2026-12"), focus: "2026-12-25" });
  expect(fitCalendar(narrow, view).month).toBe(month("2026-11"));
});

test("turning the page carries a started range along", () => {
  const started = { month: month("2026-11"), focus: "2026-12-25", start: "2026-12-25" };
  expect(markedDays(turnPage(started, -1, view), dates("", "") as Days)).toEqual(
    dates("2026-11-25", "2026-12-25"),
  );
});

test("marks the range on the page until a first click, then the one to the pointed day", () => {
  const shown = { from: "2026-12-01", to: "2026-12-25" };
  const open = openCalendar(shown, view);
  expect(markedDays(open, shown)).toBe(shown);
  const started = { ...open, start: "2026-11-10" };
  expect(markedDays(started, shown)).toEqual({ from: "2026-11-10", to: "2026-11-10" });
  expect(markedDays({ ...started, hover: "2026-11-02" }, shown)).toEqual({
    from: "2026-11-02",
    to: "2026-11-10",
  });
  expect(rangeTo("2026-11-10", "2026-11-10")).toEqual({ from: "2026-11-10", to: "2026-11-10" });
});
