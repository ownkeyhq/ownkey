import { ChevronLeft, ChevronRight } from "lucide-react";
import { Popover } from "radix-ui";
import { type FormEvent, useId, useRef, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";
import { Field, Input } from "./field.tsx";
import { FilterMenu } from "./filter-menu.tsx";
import {
  datesError,
  dayOf,
  formatDates,
  monthEnd,
  type PeriodSearch,
  periods,
  shownDates,
} from "./period.ts";
import { useSearchChoice } from "./search-choice.ts";

const months = Array.from({ length: 12 }, (_, index) => {
  const date = new Date(Date.UTC(2000, index));
  const name = (month: "short" | "long") =>
    new Intl.DateTimeFormat("en-GB", { month, timeZone: "UTC" }).format(date);
  return { number: String(index + 1).padStart(2, "0"), short: name("short"), long: name("long") };
});

/**
 * The one period control. A report covers the last 30 days until another period is chosen, and at
 * most a year. A list covers all time, and one end of its dates can stay open.
 */
export function PeriodFilter({ report, period, from, to }: PeriodSearch & { report: boolean }) {
  const anchor = useRef<HTMLDivElement>(null);
  const customPicked = useRef(false);
  const [open, setOpen] = useState(false);
  const choice = useSearchChoice();
  const initial = report ? "30d" : "all";
  const custom = from !== undefined || to !== undefined;
  const preset = choice((value: string) => ({
    period: periods.find((option) => option.value === value && value !== initial)?.value,
    from: undefined,
    to: undefined,
  }));
  const dates = choice((next: { from?: string | undefined; to?: string | undefined }) => ({
    period: undefined,
    from: next.from,
    to: next.to,
  }));

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Anchor ref={anchor} className="min-w-0 max-w-full">
        <FilterMenu
          label="Period"
          options={[
            ...(report ? [] : [{ value: "all", label: "All time" }]),
            ...periods,
            { value: "custom", label: "Custom dates" },
          ]}
          value={custom ? "custom" : (period ?? initial)}
          text={custom ? formatDates(from, to) : undefined}
          onChange={(value) => {
            if (value === "custom") customPicked.current = true;
            else preset.onChange(value);
          }}
          onIntent={(value) => {
            if (value !== "custom") preset.onIntent(value);
          }}
          onClosed={() => {
            if (customPicked.current) setOpen(true);
            customPicked.current = false;
          }}
        />
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          aria-label="Custom dates"
          align="start"
          sideOffset={6}
          collisionPadding={16}
          className="z-50 max-h-(--radix-popover-content-available-height) w-[min(312px,calc(100vw-32px))] overflow-y-auto rounded-frame bg-frame p-3 shadow-raised-md outline-none"
          style={{ outline: "var(--raised-outline, none)" }}
          onOpenAutoFocus={(event) => {
            // On the panel itself, so a mouse does not leave a focus ring on its first button.
            event.preventDefault();
            if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (document.activeElement === document.body)
              anchor.current?.querySelector("button")?.focus({ preventScroll: true });
          }}
        >
          <CustomDates
            report={report}
            shown={shownDates({ period, from, to }, report)}
            onApply={(next) => {
              dates.onChange(next);
              setOpen(false);
            }}
          />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function CustomDates({
  report,
  shown,
  onApply,
}: {
  report: boolean;
  shown: { from?: string | undefined; to?: string | undefined };
  onApply: (dates: { from: string | undefined; to: string | undefined }) => void;
}) {
  const today = dayOf(Date.now());
  const [from, setFrom] = useState(shown.from ?? "");
  const [to, setTo] = useState(shown.to ?? "");
  const thisYear = Number(today.slice(0, 4));
  const [year, setYear] = useState(Number((shown.to ?? shown.from ?? today).slice(0, 4)));
  // The month a first click chose, until a second click makes it one end of the range.
  const [start, setStart] = useState<string>();
  const [error, setError] = useState<string>();
  const errorId = useId();

  function pickMonth(month: string) {
    const [first = month, last = month] = [start ?? month, month].sort();
    setFrom(`${first}-01`);
    setTo(monthEnd(last));
    setStart(start === undefined ? month : undefined);
    setError(undefined);
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A half-typed date reads as an empty one, which would leave that end of a list open.
    const unfinished = Array.from(event.currentTarget.querySelectorAll("input")).some(
      ({ validity }) => validity.badInput,
    );
    const next = { from: from || undefined, to: to || undefined };
    const problem = unfinished ? "Finish the date or clear it." : datesError(next, report);
    if (problem) setError(problem);
    else onApply(next);
  }

  const arrow =
    "grid size-8 cursor-pointer place-items-center rounded-full not-aria-disabled:hover:bg-hover aria-disabled:cursor-not-allowed aria-disabled:opacity-40";
  return (
    <form onSubmit={apply} noValidate>
      <div className="flex items-center justify-between">
        <button
          type="button"
          aria-label="Previous year"
          className={arrow}
          onClick={() => setYear(year - 1)}
        >
          <ChevronLeft size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
        <span aria-live="polite" className="tabular-nums">
          {year}
        </span>
        <button
          type="button"
          aria-label="Next year"
          className={arrow}
          // Not `disabled`, which would drop the keyboard focus on reaching this year.
          aria-disabled={year >= thisYear}
          onClick={() => setYear(Math.min(year + 1, thisYear))}
        >
          <ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      <fieldset className="mt-2 grid grid-cols-4 gap-1">
        <legend className="sr-only">Pick a month, or the first and the last one</legend>
        {months.map(({ number, short, long }) => {
          const month = `${year}-${number}`;
          const first = `${month}-01`;
          const end = monthEnd(month);
          const touched = from !== "" && to !== "" && from <= end && to >= first;
          const whole = touched && from <= first && to >= end;
          return (
            <button
              key={month}
              type="button"
              aria-label={`${long} ${year}`}
              aria-pressed={whole}
              disabled={first > today}
              onClick={() => pickMonth(month)}
              className={cn(
                "h-9 cursor-pointer rounded-lg enabled:hover:bg-hover disabled:cursor-not-allowed disabled:text-muted disabled:opacity-40",
                touched && "bg-well",
                whole && "bg-fg text-bg enabled:hover:bg-fg",
              )}
            >
              {short}
            </button>
          );
        })}
      </fieldset>
      <div className="mt-3 grid grid-cols-2 gap-2">
        {(
          [
            ["From", from, setFrom],
            ["To", to, setTo],
          ] as const
        ).map(([label, value, set]) => (
          <Field key={label} label={label}>
            {(props) => (
              <Input
                {...props}
                type="date"
                max={today}
                value={value}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                className="min-w-0 px-2 tabular-nums"
                onChange={(event) => {
                  set(event.target.value);
                  setStart(undefined);
                  setError(undefined);
                }}
              />
            )}
          </Field>
        ))}
      </div>
      {error ? (
        <p id={errorId} role="alert" className="ok-error mt-2">
          {error}
        </p>
      ) : null}
      <Button type="submit" variant="primary" className="mt-3 w-full">
        Apply
      </Button>
    </form>
  );
}
