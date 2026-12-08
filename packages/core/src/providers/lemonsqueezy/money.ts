import { currencyCode, minorUnits, type ProviderMoney } from "../money";

interface SaleMoney {
  currency?: unknown;
  total?: unknown;
  tax?: unknown;
  tax_inclusive?: unknown;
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
