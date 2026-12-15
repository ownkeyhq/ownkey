export const paymentProviders = [
  "lemonsqueezy",
  "polar",
  "paddle_classic",
  "paddle_billing",
  "stripe",
  "edd",
] as const;

export const paymentTypes = ["new", "renewal", "upgrade", "refunded"] as const;

export const paymentPeriods = [
  { value: "7d", label: "Last 7 days", from: (time: number) => shiftDays(time, -7) },
  { value: "30d", label: "Last 30 days", from: (time: number) => shiftDays(time, -30) },
  { value: "90d", label: "Last 90 days", from: (time: number) => shiftDays(time, -90) },
  {
    value: "12m",
    label: "Last 12 months",
    from: (time: number) => {
      const start = new Date(time);
      const month = start.getUTCMonth();
      start.setUTCFullYear(start.getUTCFullYear() - 1);
      if (start.getUTCMonth() !== month) start.setUTCDate(0);
      return start.toISOString();
    },
  },
] as const;

export function shiftDays(time: number, days: number) {
  return new Date(time + days * 86_400_000).toISOString();
}
