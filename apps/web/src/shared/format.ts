const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const dateTimeFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  hourCycle: "h23",
  timeZone: "UTC",
});

export function formatDate(iso: string): string {
  return dateFormat.format(new Date(iso));
}

export function paymentGraceNotice(until: string): string {
  return `Payment failed. Access continues until ${formatDate(until)} while we retry the charge.`;
}

export function formatDateTime(iso: string): string {
  return `${dateTimeFormat.format(new Date(iso))} UTC`;
}

export function formatMaskedKey(key: string): string {
  return key.length > 4 ? `•••• ${key.slice(-4)}` : "••••";
}

export function fractionDigits(currency: string): number {
  return (
    new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

export function formatMoney(
  amount: number,
  currency: string,
  currencyDisplay: "symbol" | "code" = "symbol",
): string {
  const formatter = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
    currencyDisplay,
  });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  const decimal = `${amount}e-${digits}` as Intl.StringNumericLiteral;
  return formatter.format(decimal);
}
