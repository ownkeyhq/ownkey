import { rollingPeriods, shiftDays } from "../../kit/period.ts";

export const paymentProviders = [
  "lemonsqueezy",
  "polar",
  "paddle_classic",
  "paddle_billing",
  "stripe",
  "edd",
] as const;

export const paymentTypes = ["new", "renewal", "upgrade", "refunded"] as const;

/** When a rolling period of the list starts: a calendar year back for 12 months. */
export function rollingStart(period: string | undefined, time: number) {
  const rolling = rollingPeriods.find(({ value }) => value === period);
  if (rolling?.value !== "12m") return rolling && shiftDays(time, -rolling.days);
  const start = new Date(time);
  const month = start.getUTCMonth();
  start.setUTCFullYear(start.getUTCFullYear() - 1);
  if (start.getUTCMonth() !== month) start.setUTCDate(0);
  return start.toISOString();
}
