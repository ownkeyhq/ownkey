import { formatMoney } from "../../../shared/format.ts";

export function formatNetAmount(amount: number | null, currency: string) {
  return amount === null ? "Not reported" : formatMoney(amount, currency);
}

export function missingRevenue(count: number) {
  return count > 0
    ? `Incomplete · ${count.toLocaleString("en")} ${count === 1 ? "amount" : "amounts"} missing`
    : undefined;
}

export function formatRevenue(amount: number, currency: string, known: number, missing: number) {
  return formatNetAmount(known === 0 && missing > 0 ? null : amount, currency);
}
