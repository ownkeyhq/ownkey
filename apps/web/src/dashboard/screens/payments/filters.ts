export const paymentProviders = ["lemonsqueezy", "polar", "paddle_classic", "edd"] as const;

export const paymentPeriods = [
  { value: "7d", label: "Last 7 days", days: 7 },
  { value: "30d", label: "Last 30 days", days: 30 },
  { value: "90d", label: "Last 90 days", days: 90 },
  { value: "12m", label: "Last 12 months", days: 365 },
] as const;

export function shiftDays(time: number, days: number) {
  return new Date(time + days * 86_400_000).toISOString();
}
