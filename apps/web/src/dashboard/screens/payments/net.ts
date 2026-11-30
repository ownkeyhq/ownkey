import { formatMoney } from "../../../shared/format.ts";

export function formatNetAmount(amount: number | null, currency: string) {
  return amount === null ? "Not reported" : formatMoney(amount, currency);
}

export function missingRevenue(count: number) {
  return count > 0
    ? `Incomplete · ${count.toLocaleString("en")} ${count === 1 ? "amount" : "amounts"} missing`
    : undefined;
}
