import { formatMoney } from "../../../shared/format.ts";

export function missingRevenue(count: number) {
  return count > 0
    ? `${count.toLocaleString("en")} estimated ${count === 1 ? "amount" : "amounts"}`
    : undefined;
}

export function displayPayment(payment: {
  amount: number;
  currency: string;
  net_amount: number | null;
}) {
  return {
    value: formatMoney(payment.net_amount ?? payment.amount, payment.currency),
    label: payment.net_amount === null ? "Sale amount" : "Net proceeds",
  };
}
