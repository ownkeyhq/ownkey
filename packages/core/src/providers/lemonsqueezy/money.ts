import { currencyCode, minorUnits, type ProviderMoney } from "../money";

interface SaleMoney {
  currency?: unknown;
  total?: unknown;
  tax?: unknown;
  tax_inclusive?: unknown;
}

interface SaleRefundMoney extends SaleMoney {
  status?: unknown;
  refunded_amount?: unknown;
}

export function lemonSqueezyPaymentMoney(sale: SaleMoney): ProviderMoney {
  const currency = currencyCode(sale.currency);
  const total = currency === null ? null : minorUnits(sale.total);
  const taxAmount = currency === null ? null : minorUnits(sale.tax);

  return {
    amount: total !== null && taxAmount !== null && taxAmount <= total ? total - taxAmount : null,
    taxAmount,
    feeAmount: null,
    netAmount: null,
    currency,
    taxBehavior:
      typeof sale.tax_inclusive === "boolean"
        ? sale.tax_inclusive
          ? "inclusive"
          : "exclusive"
        : null,
  };
}

export function lemonSqueezyRefundSnapshotMoney(sale: SaleRefundMoney): ProviderMoney {
  const payment = lemonSqueezyPaymentMoney(sale);
  const refunded = minorUnits(sale.refunded_amount);

  if (payment.amount !== null && refunded !== null && refunded > 0) {
    if (sale.status === "refunded" && refunded === sale.total) return payment;
    if (payment.taxAmount === 0 && refunded < payment.amount)
      return { ...payment, amount: refunded };
  }

  return { ...payment, amount: null, taxAmount: null };
}
